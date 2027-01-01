// @load-sensitive: each case starts a node process per fixture bundle.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { HOOK_ENTRIES } from '../../scripts/build.js';
import { getHooksConfig, PLUGIN_HOOKS } from '../../src/apps/cli/claude-settings-hooks.js';
import { getCodexMemoryHooks } from '../../src/apps/cli/codex-hooks-config.js';
import { tsxArgs, tsxCommand } from '../helpers/tsx-process.js';

const smokeScript = path.join(process.cwd(), 'scripts', 'smoke-dist.ts');

// The prelude scripts/build.ts puts at the top of every bundle.
const BANNER = "import { createRequire } from 'module';\nconst require = createRequire(import.meta.url);\n";

// Hooks whose empty output means "no instructions" / "allow" to the host.
const SILENT_HOOKS = new Set(['pre-compact', 'pre-tool-use']);

const roots: string[] = [];

function writeBundle(root: string, relativePath: string, body: string) {
  const file = path.join(root, 'dist', relativePath);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, BANNER + body, 'utf8');
}

function hookBody(output: string) {
  return `process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(${JSON.stringify(output)}));\n`;
}

/**
 * The CLI of a package: its version, and the two installs. Each install writes
 * the file a real one writes, with the hook commands the real builders make
 * for `node`.
 */
function cliBody(root: string, { version = '9.9.9', node = process.execPath } = {}) {
  const dist = path.join(root, 'dist');
  const files = {
    install: ['.claude', 'settings.json', JSON.stringify({ hooks: getHooksConfig(dist, node) })],
    'codex hooks install': ['.codex', 'hooks.json', JSON.stringify({ hooks: getCodexMemoryHooks(dist, node) })]
  };
  return `
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
const args = process.argv.slice(2).join(' ');
if (args === '--version') console.log(${JSON.stringify(version)});
if (args === 'recover-install --verify-only') console.log(JSON.stringify({
  applied: false, verified: true, version: ${JSON.stringify(version)}, nodeVersion: process.version
}));
const file = ${JSON.stringify(files)}[args];
if (file) {
  mkdirSync(join(homedir(), file[0]), { recursive: true });
  writeFileSync(join(homedir(), file[0], file[1]), file[2]);
}
`;
}

/** A package root whose dist/ starts the way the real bundles do. */
function createFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'cml-dist-smoke-fixture-'));
  roots.push(root);
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module', version: '9.9.9' }), 'utf8');
  writeBundle(root, 'cli/index.js', cliBody(root));
  writeBundle(root, 'mcp/index.js', `
process.stdin.setEncoding('utf8');
process.stdin.once('data', (line) => {
  const { id } = JSON.parse(line);
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { serverInfo: { name: 'fixture', version: '9.9.9' } } }));
});
process.stdin.resume();
`);
  for (const hook of HOOK_ENTRIES) writeBundle(root, `hooks/${hook}.js`, hookBody(SILENT_HOOKS.has(hook) ? '' : '{}\n'));
  writeBundle(root, 'services/host-check.js', "console.log('host-check-ok');\n");
  writeBundle(root, 'services/install-hook-check.js', "console.log('recovery-hooks-ok');\n");
  writeBundle(root, 'core/index.js', 'export const ready = true;\n');
  return root;
}

// A smoke run in beforeAll gets the same ceiling as the cli project's tests,
// not vitest's 10s hook default.
const SMOKE_RUN_TIMEOUT_MS = 60_000;

function runSmoke(root: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync(tsxCommand, tsxArgs(smokeScript, root), { encoding: 'utf8', timeout: SMOKE_RUN_TIMEOUT_MS, env: { ...process.env, ...env } });
}

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('dist smoke', () => {
  it('passes, running every hook the Claude Code install and plugin register, when every entry point starts and answers', () => {
    const result = runSmoke(createFixture());

    expect(result.status, result.stderr).toBe(0);
    for (const file of Object.values(PLUGIN_HOOKS)) {
      expect(result.stdout).toMatch(new RegExp(`^ok {3}dist/hooks/${file} exits 0`, 'm'));
    }
  });

  // What 2.5.28 and earlier registered. A session whose PATH starts with another
  // Node then ran every hook with it; the hooks exited 0 and stored nothing.
  describe('fails a dist whose installs register the hooks as `node`', () => {
    let result: SpawnSyncReturns<string>;

    beforeAll(() => {
      const root = createFixture();
      writeBundle(root, 'cli/index.js', cliBody(root, { node: 'node' }));
      result = runSmoke(root);
    }, SMOKE_RUN_TIMEOUT_MS);

    it.runIf(process.platform !== 'win32').each([
      ['a Claude Code hook', 'FAIL dist/hooks/session-start.js'],
      ['a Codex hook', 'FAIL dist/hooks/codex-session-end.js']
    ])('%s ran with the node first on PATH instead of the one that installed it', (_case, label) => {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(label);
      const report = result.stderr.slice(result.stderr.indexOf(label)).split(/\nFAIL /)[0];
      expect(report).toContain('started by the node first on PATH');
    });
  });

  describe('fails a dist whose installs register nothing', () => {
    let result: SpawnSyncReturns<string>;

    beforeAll(() => {
      const root = createFixture();
      writeBundle(root, 'cli/index.js', "if (process.argv[2] === '--version') console.log('9.9.9'); else process.exitCode = 1;\n");
      result = runSmoke(root);
    }, SMOKE_RUN_TIMEOUT_MS);

    it.each([
      ['the CLI cannot verify the installation', 'FAIL recover-install --verify-only', 'exit=1'],
      ['the Claude Code install fails', 'FAIL dist/cli/index.js install exits 0', 'exit=1'],
      ['the Codex install fails', 'FAIL dist/cli/index.js codex hooks install exits 0', 'exit=1'],
      ['a hook has no registered command to run', 'FAIL dist/hooks/stop.js is registered by an install', 'no command']
    ])('%s', (_case, label, detail) => {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(label);
      const report = result.stderr.slice(result.stderr.indexOf(label)).split(/\nFAIL /)[0];
      expect(report).toContain(detail);
    });
  });

  it('rejects a zero-exit recovery check without a confirmed recall', () => {
    const root = createFixture();
    writeBundle(root, 'services/install-hook-check.js', 'process.exit(0);\n');
    const result = runSmoke(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('FAIL isolated recovery hooks');
  }, SMOKE_RUN_TIMEOUT_MS);

  // The smoke reports every check on its own, so one run over a dist with one
  // broken entry point of each kind shows that each kind is caught.
  describe('fails a dist where', () => {
    let result: SpawnSyncReturns<string>;

    beforeAll(() => {
      const root = createFixture();
      // A library bundle no entry point runs: only the syntax check reaches it (#198).
      writeBundle(root, 'core/index.js', "import { createRequire } from 'module';\nexport const ready = createRequire;\n");
      writeBundle(root, 'cli/index.js', cliBody(root, { version: '0.0.0' }));
      writeBundle(root, 'services/host-check.js', "console.log('codex:store_binding');process.exitCode = 1;\n");
      writeBundle(root, 'mcp/index.js', 'process.exit(1);\n');
      writeBundle(root, 'hooks/post-tool-use-failure.js', "console.log('{}'); process.exitCode = 1;\n");
      writeBundle(root, 'hooks/stop.js', "console.log('not json');\n");
      writeBundle(root, 'hooks/session-start.js', hookBody(''));
      rmSync(path.join(root, 'dist', 'hooks', 'pre-compact.js'));
      rmSync(path.join(root, 'dist', 'hooks', 'codex-session-end.js'));
      result = runSmoke(root);
    }, SMOKE_RUN_TIMEOUT_MS);

    it('exits 1 and still passes the entry points that work', () => {
      expect(result.status).toBe(1);
      expect(result.stdout).toMatch(/^ok {3}dist\/hooks\/user-prompt-submit\.js /m);
    });

    it.each([
      ['a source import collides with a name the build banner declares (#198)', "FAIL node --check dist/core/index.js\n", "Identifier 'createRequire' has already been declared"],
      ['the CLI reports a version other than package.json', 'FAIL dist/cli/index.js --version', 'stdout: 0.0.0'],
      ['the packaged host service cannot open SQLite', 'FAIL host-current', 'codex:store_binding'],
      ['the MCP server does not answer initialize', 'FAIL dist/mcp/index.js answers initialize', 'exit=1'],
      ['a hook exits non-zero after printing its envelope', 'FAIL dist/hooks/post-tool-use-failure.js', 'exit=1'],
      ['a hook does not print a JSON envelope', 'FAIL dist/hooks/stop.js', 'stdout: not json'],
      ['a hook that must answer prints nothing', 'FAIL dist/hooks/session-start.js', 'exit=0'],
      ['a registered Claude Code hook is missing', 'FAIL dist/hooks/pre-compact.js', 'Cannot find module'],
      ['a registered Codex hook is missing', 'FAIL dist/hooks/codex-session-end.js', 'Cannot find module']
    ])('%s', (_case, label, detail) => {
      expect(result.stderr).toContain(label);
      // This check's report runs up to the next failed check.
      const report = result.stderr.slice(result.stderr.indexOf(label)).split(/\nFAIL /)[0];
      expect(report).toContain(detail);
    });
  });

  // Its own run with a short timeout: under load the working entry points of
  // this fixture could also run past it, so only the hanging ones are asserted.
  describe('fails a dist where an entry point hangs', () => {
    let result: SpawnSyncReturns<string>;

    beforeAll(() => {
      const root = createFixture();
      writeBundle(root, 'mcp/index.js', 'process.stdin.resume();\n');
      writeBundle(root, 'hooks/stop.js', 'setInterval(() => {}, 1_000);\n');
      result = runSmoke(root, { SMOKE_DIST_TIMEOUT_MS: '1000' });
    }, SMOKE_RUN_TIMEOUT_MS);

    it.each([
      ['the MCP server never answers initialize', 'FAIL dist/mcp/index.js answers initialize', 'signal=SIGKILL'],
      ['a hook never exits', 'FAIL dist/hooks/stop.js', 'signal=SIGTERM']
    ])('%s', (_case, label, detail) => {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(label);
      const report = result.stderr.slice(result.stderr.indexOf(label)).split(/\nFAIL /)[0];
      expect(report).toContain(detail);
    });
  });
});
