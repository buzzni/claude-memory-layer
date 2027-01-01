import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { checkHostRuntime, safeVersion } from './doctor.js';

const name = 'claude-memory-layer';
const bins = { [name]: 'dist/cli/index.js', [name + '-mcp']: 'dist/mcp/index.js' };
const layout = path.join('lib', 'node_modules', name);
const lockName = '.cml-recovery-lock';

interface RecoveryInput {
  root: string;
  from?: string;
  expect?: string;
  apply?: boolean;
  verifyOnly?: boolean;
}

interface Dependencies {
  node?: string;
  uid?: number;
  verify?: (root: string) => void;
  rename?: typeof fs.renameSync;
}

function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

function installKind(root: string): 'managed' | 'npm' | 'other' {
  if (/(^|[/\\])(?:\.aplus|\.happy|Saycode\.app)(?:[/\\]|$)/i.test(root)) return 'managed';
  if (process.platform !== 'win32' && root.endsWith(path.sep + layout) &&
      !['/usr', '/'].includes(path.resolve(root, '../../..'))) {
    return 'npm';
  }
  return 'other';
}

function checkParentAccess(root: string): void {
  try {
    fs.accessSync(path.dirname(root), fs.constants.W_OK | fs.constants.X_OK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason = code && ['EPERM', 'EACCES', 'EROFS'].includes(code) ? ' (' + code + ')' : '';
    throw new Error('Cannot confirm write access to the npm package parent' + reason +
      '. Use this prefix’s npm and matching Node in an authorized terminal.');
  }
}

export function installAdvice(root: string): string {
  switch (installKind(root)) {
    case 'managed': return 'Update through Saycode';
    case 'npm': {
      try { checkParentAccess(root); } catch (error) { return (error as Error).message; }
      try {
        const uid = process.getuid?.();
        if (uid) {
          inspect(root, uid, false);
          checkPrefix(root, uid);
          return 'Preview recover-install with this prefix’s Node';
        }
      } catch { /* Older packages do not ship the recovery check. */ }
      return 'Update through this prefix’s npm with its matching Node';
    }
    default: return 'Update through the original installer';
  }
}

function inspect(root: string, uid: number, candidate: boolean, staged = false): string {
  if (!path.isAbsolute(root) || (!staged && !root.endsWith(path.sep + layout)) ||
      fs.realpathSync(root) !== root || fs.lstatSync(root).isSymbolicLink()) {
    throw new Error('Expected a real absolute npm global package directory');
  }
  const dir = fs.statSync(root);
  if (dir.uid !== uid || !dir.isDirectory() || (dir.mode & 0o022)) throw new Error('Unsafe package ownership or permissions');
  for (const file of ['package.json', ...Object.values(bins), 'dist/services/host-check.js',
    'dist/hooks/user-prompt-submit.js', 'dist/hooks/session-start.js', 'dist/hooks/stop.js',
    'dist/services/install-hook-check.js']) {
    const entry = path.join(root, file);
    if (!fs.lstatSync(entry).isFile() || fs.realpathSync(entry) !== entry) throw new Error('Invalid package entry ' + file);
  }
  if (candidate) {
    for (const target of Object.values(bins)) fs.accessSync(path.join(root, target), fs.constants.X_OK);
  }
  if (fs.statSync(path.join(root, 'package.json')).size > 1024 * 1024) throw new Error('Oversized package manifest');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (manifest.name !== name || !safeVersion(manifest.version) ||
      Object.entries(bins).some(([bin, target]) => manifest.bin?.[bin] !== target)) {
    throw new Error('Unexpected package, version or npm entry points');
  }
  if (candidate && !fs.lstatSync(path.join(root, 'node_modules')).isDirectory()) throw new Error('Missing dependencies');
  return manifest.version;
}

function checkPrefix(root: string, uid: number, node?: string): void {
  const parent = path.dirname(root);
  const prefix = path.resolve(parent, '../..');
  const bin = path.join(prefix, 'bin');
  for (const dir of [prefix, bin, path.dirname(parent), parent]) {
    const stat = fs.lstatSync(dir);
    const brew = prefix === '/opt/homebrew' && dir !== parent;
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & (brew ? 0o002 : 0o022))) throw new Error('Unsafe npm prefix');
  }
  const runtime = path.join(bin, 'node');
  fs.accessSync(runtime, fs.constants.X_OK);
  fs.accessSync(path.join(bin, 'npm'), fs.constants.X_OK);
  if (!fs.statSync(runtime).isFile() || (node && fs.realpathSync(runtime) !== fs.realpathSync(node)) ||
      !fs.statSync(path.join(bin, 'npm')).isFile()) throw new Error('Use the Node and npm of this prefix');
  for (const [key, target] of Object.entries(bins)) {
    const link = path.join(bin, key);
    if (!fs.lstatSync(link).isSymbolicLink() || fs.realpathSync(link) !== path.join(root, target)) {
      throw new Error('Unexpected npm bin link');
    }
  }
}

function sameDirectory(dir: string, expected: fs.Stats): boolean {
  const current = fs.lstatSync(dir, { throwIfNoEntry: false });
  return !!current && current.isDirectory() && current.dev === expected.dev && current.ino === expected.ino;
}

// npm creates relative .bin links. Preserve those verbatim, never external references.
function copyPackage(source: string, dest: string, uid: number): void {
  fs.cpSync(source, dest, {
    recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true,
    filter(file) {
      const stat = fs.lstatSync(file);
      if (stat.uid !== uid) throw new Error('Unexpected candidate owner');
      if (stat.isSymbolicLink()) {
        const link = fs.readlinkSync(file);
        if (path.isAbsolute(link) || !inside(source, path.resolve(path.dirname(file), link)) ||
            !inside(source, fs.realpathSync(file))) throw new Error('External candidate link');
      } else if ((!stat.isFile() && !stat.isDirectory()) || (stat.mode & 0o022)) {
        throw new Error('Unsafe candidate file');
      }
      return true;
    }
  });
}

function verifyPackage(root: string, version: string): void {
  const result = checkHostRuntime(process.execPath, path.join(root, 'dist/services/host-check.js'));
  if (result.status !== 'pass') throw new Error(result.detail);
  verifyInstalledHooks(root, version);
}

export function verifyInstalledHooks(root: string, version: string): void {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cml-recovery-check-')));
  try {
    const options = {
      cwd: home, encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 4096,
      env: { HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home, CML_RECOVERY_CHECK: '1' }
    } as const;
    const cli = spawnSync(process.execPath, [path.join(root, bins[name]), '--version'], options);
    if (cli.error || cli.status !== 0 || cli.stdout.trim() !== version) throw new Error('Candidate CLI version mismatch');
    const run = spawnSync(process.execPath, [path.join(root, 'dist/services/install-hook-check.js')], options);
    if (run.error || run.status !== 0 || run.stdout.trim() !== 'recovery-hooks-ok') {
      throw new Error('Isolated hook storage and recall verification failed');
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** Only the running npm copy can be replaced. The caller supplies a trusted, disposable npm package. */
export function recoverInstall(input: RecoveryInput, deps: Dependencies = {}) {
  const { root, from, expect } = input;
  const uid = deps.uid ?? process.getuid?.();
  const node = deps.node ?? process.execPath;
  const rename = deps.rename ?? fs.renameSync;
  const verify = deps.verify ?? verifyPackage;
  const parent = path.dirname(root);
  const prefix = path.resolve(parent, '../..');
  const bin = path.join(prefix, 'bin');
  if (input.verifyOnly) {
    if (input.apply || from !== undefined || expect !== undefined) {
      throw new Error('Use --verify-only without --apply, --from or --expect');
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const version = safeVersion(manifest.version);
    if (manifest.name !== name || !version) throw new Error('Unexpected package or version');
    verify(root, version);
    return { applied: false, verified: true, version, nodeVersion: process.version };
  }
  if (uid === undefined || uid === 0 || process.platform === 'win32' ||
      installKind(root) !== 'npm') {
    throw new Error(installAdvice(root) + '. Automatic replacement is unavailable.');
  }
  checkParentAccess(root);
  const version = inspect(root, uid, false);
  const original = fs.statSync(root);
  function checkTarget() {
    checkParentAccess(root);
    const current = fs.lstatSync(root);
    if (current.dev !== original.dev || current.ino !== original.ino || current.uid !== uid ||
        fs.realpathSync(root) !== root || inspect(root, uid!, false) !== version) throw new Error('Installation changed');
    checkPrefix(root, uid!, node);
  }
  checkTarget();
  const plan = { root, version, node, npm: path.join(bin, 'npm') };
  if (!from && !input.apply && !expect) return { ...plan, applied: false };
  if (!from || !expect || !safeVersion(expect)) throw new Error('Supply --from and --expect with an exact version');
  if (inside(root, from) || inside(from, root) || inspect(from, uid, true) !== expect) {
    throw new Error('Use a separate trusted npm package matching the --expect version');
  }
  if (!input.apply) return { ...plan, candidate: expect, applied: false };

  const lock = path.join(parent, lockName);
  fs.mkdirSync(lock, { mode: 0o700 });
  let failure: unknown;
  let keepLock = false;
  let staged: string | undefined;
  try {
    checkTarget();
    const work = fs.mkdtempSync(path.join(parent, '.cml-recovery-'));
    const backup = path.join(work, 'previous');
    staged = path.join(work, 'candidate');
    fs.writeFileSync(path.join(lock, 'recovery.json'), JSON.stringify({ root, backup, version, expect }), { flag: 'wx' });
    copyPackage(from, staged, uid);
    if (inspect(staged, uid, true, true) !== expect) throw new Error('Staged version changed');
    const candidate = fs.lstatSync(staged);
    verify(staged, expect);
    if (!sameDirectory(staged, candidate)) throw new Error('Staged directory changed');
    checkTarget();
    rename(root, backup);
    keepLock = true;
    try {
      rename(staged, root);
      staged = undefined;
      if (inspect(root, uid, true) !== expect) throw new Error('Installed version changed');
      verify(root, expect);
      if (!sameDirectory(root, candidate)) throw new Error('Installed directory changed');
    } catch (error) {
      try {
        // A package manager may have replaced the directory while the checks ran.
        // Never move its files aside or overwrite an unrelated directory on rollback.
        if (!sameDirectory(backup, original)) throw new Error('Backup changed');
        if (!staged && fs.lstatSync(root, { throwIfNoEntry: false })) {
          if (!sameDirectory(root, candidate)) throw new Error('Installation changed');
          rename(root, path.join(work, 'failed'));
        }
        if (fs.lstatSync(root, { throwIfNoEntry: false })) throw new Error('Target occupied');
        rename(backup, root);
      } catch {
        throw new Error('Manual recovery required. Previous package: ' + backup);
      }
      keepLock = false;
      throw new Error('Previous package restored. ' + (error instanceof Error ? error.message : 'Verification failed'));
    }
    keepLock = false;
    return { ...plan, applied: true, candidate: expect, backup };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (!keepLock) {
      try {
        fs.rmSync(lock, { recursive: true, force: true });
        if (staged) {
          fs.rmSync(staged, { recursive: true, force: true });
          fs.rmdirSync(path.dirname(staged));
        }
      } catch (error) {
        const status = failure instanceof Error ? failure.message : 'Replacement verified.';
        throw new Error(status + ' Recovery cleanup incomplete. Check the npm package parent before retrying.', { cause: error });
      }
    }
  }
}
