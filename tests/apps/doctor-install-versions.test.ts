import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkHookNodes, type HookNodeProbe } from '../../src/apps/cli/doctor-capture.js';
import { checkInstallVersions } from '../../src/apps/cli/doctor-install-versions.js';

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cml-doctor-versions-')));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function install(name: string, version: unknown) {
  const packageRoot = join(root, name);
  const hook = join(packageRoot, 'dist', 'hooks', 'stop.js');
  const mcp = join(packageRoot, 'dist', 'mcp', 'index.js');
  const cli = join(packageRoot, 'dist', 'cli', 'index.js');
  for (const target of [hook, mcp, cli]) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'throw new Error("doctor must not execute this file")');
  }
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: 'claude-memory-layer', version }));
  return { packageRoot, hook, mcp, cli };
}

describe('checkInstallVersions', () => {
  it('omits the check when aliases and hooks all resolve to the CLI package', () => {
    const { packageRoot } = install('current', '2.8.1');
    const alias = join(root, 'alias');
    symlinkSync(packageRoot, alias, 'junction');
    const hooks = [{ client: 'Claude Code', commands: [`node '${join(alias, 'dist', 'hooks', 'stop.js')}'`] }];
    expect(checkInstallVersions({ packageRoot, hooks, mcp: [], pathEnv: '' })).toBeUndefined();
  });

  it('distinguishes matching copies from drift and identifies the clients of each copy', () => {
    const current = install('current', '2.8.1');
    const other = install('other copy', '2.8.1');
    const input = {
      packageRoot: current.packageRoot,
      hooks: [
        { client: 'Claude Code', commands: [`node '${other.hook}'`] },
        { client: 'Codex', commands: [`node '${current.hook}'`] }
      ],
      mcp: [{
        client: 'claude-desktop' as const, configPath: join(root, 'config.json'),
        servers: [{ name: 'cml', command: 'node', args: [other.mcp, '--token', 'sensitive-arg'] }]
      }],
      pathEnv: ''
    };
    expect(checkInstallVersions(input)).toMatchObject({ name: 'install-versions', status: 'pass' });

    install('other copy', '2.5.33');
    const drift = checkInstallVersions(input);
    expect(drift).toMatchObject({ name: 'install-versions', status: 'warn' });
    for (const part of ['Claude Code', 'Codex', 'claude-desktop', '2.8.1', '2.5.33', current.packageRoot, other.packageRoot]) {
      expect(drift?.detail).toContain(part);
    }
    expect(JSON.stringify(drift)).not.toMatch(/--token|sensitive-arg/);
  });

  it('keeps runtime failure separate from matching versions and reuses each existing hook probe', () => {
    const { packageRoot } = install('current', '2.8.1');
    const other = install('other', '2.8.1');
    const hooks = [
      { client: 'Claude Code', commands: [`node '${other.hook}'`, `node "${other.hook}"`] },
      { client: 'Codex', commands: [`/other/bin/node '${other.hook}'`] },
      { client: 'Claude Code plugin', commands: [`/missing/node '${other.hook}'`] }
    ];
    const probes = new Map<string, HookNodeProbe>();
    let calls = 0;
    const runtime = checkHookNodes(hooks, {
      probeImpl: runtime => {
        calls++;
        if (runtime === '/missing/node') return { outcome: 'missing' };
        if (runtime === 'node') return { outcome: 'opens', nodeVersion: 'v22.23.1' };
        return { outcome: 'fails', nodeVersion: 'v26.0.0', reason: 'private details' };
      },
      onProbe: (command, result) => probes.set(command, result)
    });
    const versions = checkInstallVersions({ packageRoot, hooks, probes, mcp: [], pathEnv: '' });
    expect(calls).toBe(3);
    expect(probes.size).toBe(4);
    expect(versions?.detail).toContain('Claude Code plugin (Node missing, SQLite unchecked)');
    expect(runtime.status).toBe('fail');
    expect(versions?.status).toBe('pass');
    expect(versions?.detail).toContain('Claude Code (Node v22.23.1, SQLite opens)');
    expect(versions?.detail).toContain('Codex (Node v26.0.0, SQLite fails)');
    expect(versions?.detail).not.toContain('private details');
  });

  it('attributes a direct MCP executable but ignores a relative target and unrelated arguments', () => {
    const { packageRoot } = install('current', '2.8.1');
    const other = install('mcp', '2.7.0');
    const config = {
      client: 'codex' as const, configPath: join(root, 'config.toml'),
      servers: [{ name: 'cml', command: 'node', args: ['./server.js', other.mcp] }]
    };
    const input = { packageRoot, hooks: [], mcp: [config], pathEnv: '' };
    expect(checkInstallVersions(input)).toBeUndefined();
    config.servers.push({ name: 'cml-direct', command: other.mcp, args: [] });
    const result = checkInstallVersions(input);
    expect(result?.status).toBe('warn');
    expect(result?.detail).toContain(other.packageRoot);
  });

  it.each(['claude-memory-layer', 'claude-memory-layer-mcp'])('finds a different version only on PATH via %s', binary => {
    const { packageRoot } = install('current', '2.8.1');
    const other = install('on-path', '2.7.0');
    const pathEnv = join(root, 'bin');
    mkdirSync(pathEnv);
    const target = binary.endsWith('-mcp') ? other.mcp : other.cli;
    symlinkSync(target, join(pathEnv, binary));
    if (process.platform !== 'win32') {
      chmodSync(target, 0o644);
      expect(checkInstallVersions({ packageRoot, hooks: [], mcp: [], pathEnv })).toBeUndefined();
      chmodSync(target, 0o755);
    }
    const result = checkInstallVersions({ packageRoot, hooks: [], mcp: [], pathEnv });
    expect(result?.status).toBe('warn');
    expect(result?.detail).toContain('2.7.0');
    expect(result?.detail).toContain(other.packageRoot);
  });

  it('warns without echoing malformed version fields or treating them as a known match', () => {
    const { packageRoot } = install('current', '2.8.1');
    const other = install('broken', '2.8.1\nsensitive-value');
    const hooks = [{ client: 'Codex', commands: [`node '${other.hook}'`] }];
    const result = checkInstallVersions({ packageRoot, hooks, mcp: [], pathEnv: '' });
    expect(result?.status).toBe('warn');
    expect(result?.detail).toContain('unknown');
    expect(JSON.stringify(result)).not.toContain('sensitive-value');
  });
});
