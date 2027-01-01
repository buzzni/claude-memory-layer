// Starts the built bundles in dist/ the way users and hosts do: the CLI, the
// MCP server, and the hooks through the commands the installs register. Run
// after `npm run build`: tsx scripts/smoke-dist.ts [package-root]
//
// typecheck, lint and vitest all run against src/, so a bundle that dies at
// startup passes every one of them (#198). The known case: a source file that
// imports a name the build banner already declares (`createRequire`,
// `require`, `__filename`, `__dirname`) builds fine and then throws
// "Identifier ... has already been declared" before any code runs.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { verifyInstalledHooks } from '../src/apps/cli/install-recovery.js';
import { checkHostRuntimes } from '../src/apps/cli/doctor.js';
import { pluginHookCommands, PLUGIN_HOOKS, type ClaudeSettingsWithHooks } from '../src/apps/cli/claude-settings-hooks.js';
import { codexMemoryHookCommands, getCodexMemoryHooks, parseCodexHooksConfig } from '../src/apps/cli/codex-hooks-config.js';

interface RunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

const root = path.resolve(process.argv[2] ?? process.cwd());
const dist = path.join(root, 'dist');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string };
// How long an entry point may run before it fails as hung; tests shorten it.
const TIMEOUT_MS = Number(process.env.SMOKE_DIST_TIMEOUT_MS) || 30_000;

/**
 * The hook files `install`, the plugin's hooks.json (kept equal to
 * PLUGIN_HOOKS by plugin-manifests.test.ts) and `install --codex` register,
 * read from the same lists so a newly registered hook is run here too. Worker,
 * handler and daemon bundles are only syntax-checked: running them starts
 * background work.
 */
function registeredHookFiles(): string[] {
  const codexFiles = Object.values(getCodexMemoryHooks(dist)).flat().flatMap((entry) => entry.hooks).map(({ command }) => {
    const file = hookFileOf(command ?? '');
    if (!file) throw new Error(`cannot find the hook file in the Codex hook command: ${command}`);
    return file;
  });
  return [...new Set([...Object.values(PLUGIN_HOOKS), ...codexFiles])];
}

function hookFileOf(command: string): string | undefined {
  return /[\\/]hooks[\\/]([\w-]+\.js)\W*$/.exec(command)?.[1];
}

// An empty stdout is these hooks' answer on empty stdin: PreCompact's stdout
// becomes compaction instructions, printed only for a session it can name, and
// PreToolUse prints nothing to allow the call.
const SILENT_HOOK_FILES = new Set(['pre-compact.js', 'pre-tool-use.js']);
// Copied as-is by the build, not bundled.
const COPIED_DIRS = new Set(['ui', 'skills', '.claude-plugin']);

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cml-dist-smoke-'));
// Nothing inherited beyond PATH, so a CLAUDE_MEMORY_* override in the caller's
// environment cannot point the bundles at a real memory store.
const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home };
const failures: string[] = [];

function report(label: string, ok: boolean, detail: string) {
  if (ok) {
    console.log(`ok   ${label}`);
    return;
  }
  failures.push(label);
  console.error(`FAIL ${label}\n${detail.trim()}\n`);
}

function describeRun({ status, signal, stdout, stderr }: RunResult) {
  return `exit=${status} signal=${signal ?? 'none'}\nstdout: ${stdout.trim().slice(0, 500)}\nstderr: ${stderr.trim().slice(0, 2000)}`;
}

function run(relativePath: string, args: string[], input = ''): RunResult {
  const result = spawnSync(process.execPath, [path.join(dist, relativePath), ...args], {
    cwd: home, env, input, encoding: 'utf8', timeout: TIMEOUT_MS
  });
  return { status: result.status, signal: result.signal, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The program that starts a hook can have another Node first on its PATH than
 * the one this package was installed with: the system's beside a version
 * manager's. That Node cannot load this install's native modules, and a hook
 * it runs exits 0 with nothing stored. The installs therefore name their Node
 * in each command, and each command is run here the way a client runs it:
 * through a shell, where the first `node` on PATH is one that only fails.
 */
const otherNodeDir = path.join(home, 'other-node');

function runRegistered(command: string): RunResult {
  const result = spawnSync(command, {
    shell: true, cwd: home, input: '', encoding: 'utf8', timeout: TIMEOUT_MS,
    env: { ...env, PATH: [otherNodeDir, env.PATH].join(path.delimiter) }
  });
  return { status: result.status, signal: result.signal, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** The command the installs registered for each hook file, read from the files they wrote. */
function registeredCommands(): Map<string, string> {
  // An install that failed wrote no file; that is reported where it ran.
  const read = (...file: string[]) => {
    const written = path.join(home, ...file);
    return (fs.existsSync(written) ? parseJson(fs.readFileSync(written, 'utf8')) : undefined) ?? {};
  };
  const commands = [
    ...pluginHookCommands(read('.claude', 'settings.json') as ClaudeSettingsWithHooks, dist),
    ...codexMemoryHookCommands(parseCodexHooksConfig(read('.codex', 'hooks.json')), dist)
  ];
  return new Map(commands.map((command) => [hookFileOf(command) ?? command, command]));
}

/** Sends `initialize` and closes stdin once the reply line arrives. */
function initializeMcp(relativePath: string): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(dist, relativePath)], { cwd: home, env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    // A bundle that dies at startup closes the pipe before the write lands.
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('\n')) child.stdin.end();
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dist-smoke', version } }
    })}\n`);
  });
}

try {
  const bundles = fs.readdirSync(dist, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.js') && !COPIED_DIRS.has(file.split(path.sep)[0]))
    .sort();
  for (const bundle of bundles) {
    const checked = spawnSync(process.execPath, ['--check', path.join(dist, bundle)], { encoding: 'utf8', timeout: TIMEOUT_MS });
    report(`node --check dist/${bundle}`, checked.status === 0, checked.stderr ?? '');
  }

  for (const check of checkHostRuntimes(path.join(dist, 'services', 'host-check.js'))) {
    report(check.name, check.status === 'pass', check.detail);
  }

  try {
    verifyInstalledHooks(path.dirname(dist), version);
    report('isolated recovery hooks', true, '');
  } catch (error) {
    report('isolated recovery hooks', false, error instanceof Error ? error.message : 'check failed');
  }

  const cli = run('cli/index.js', ['--version']);
  report(`dist/cli/index.js --version prints ${version}`, cli.status === 0 && cli.stdout.trim() === version, describeRun(cli));

  const verify = run('cli/index.js', ['recover-install', '--verify-only']);
  const status = parseJson(verify.stdout) as Record<string, unknown> | undefined;
  report('recover-install --verify-only', verify.status === 0 && status?.verified === true &&
    status.applied === false && status.version === version && status.nodeVersion === process.version, describeRun(verify));

  const mcp = await initializeMcp('mcp/index.js');
  const reply = parseJson(mcp.stdout.split('\n')[0]) as { id?: unknown; result?: { serverInfo?: { version?: unknown } } } | undefined;
  report(
    'dist/mcp/index.js answers initialize',
    mcp.status === 0 && reply?.id === 1 && reply.result?.serverInfo?.version === version,
    describeRun(mcp)
  );

  for (const install of [['install'], ['codex', 'hooks', 'install']]) {
    const installed = run('cli/index.js', install);
    report(`dist/cli/index.js ${install.join(' ')} exits 0`, installed.status === 0, describeRun(installed));
  }
  fs.mkdirSync(otherNodeDir);
  fs.writeFileSync(
    path.join(otherNodeDir, 'node'),
    "#!/bin/sh\necho 'started by the node first on PATH, not the one named when the hooks were installed' >&2\nexit 97\n",
    { mode: 0o755 }
  );

  const commands = registeredCommands();
  for (const file of registeredHookFiles()) {
    const command = commands.get(file);
    if (!command) {
      report(`dist/hooks/${file} is registered by an install`, false, 'no command for it in ~/.claude/settings.json or ~/.codex/hooks.json');
      continue;
    }
    const result = runRegistered(command);
    const output = parseJson(result.stdout);
    const answered = typeof output === 'object' && output !== null && !Array.isArray(output);
    const silent = SILENT_HOOK_FILES.has(file) && result.stdout === '';
    report(
      `dist/hooks/${file} exits 0 and prints ${SILENT_HOOK_FILES.has(file) ? 'nothing or ' : ''}a JSON envelope on empty stdin, `
        + 'run as registered where another node is first on PATH',
      result.status === 0 && (answered || silent),
      describeRun(result)
    );
  }
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`dist smoke failed: ${failures.length} check(s)`);
  process.exit(1);
}
console.log('dist smoke passed');
