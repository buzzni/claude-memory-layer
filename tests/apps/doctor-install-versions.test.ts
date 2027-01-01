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

describe('checkInstallVersions policy precedence', () => {
  const SUMMARIES = [
    'Registered clients differ',
    'CLI differs from registered clients',
    'Unverified CLI or registered version',
    'PATH-only version difference',
    'Unverified PATH candidate',
    'Matching identified CML versions'
  ] as const;

  function onPath(entries: Array<[string, string]>): string {
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    for (const [binary, target] of entries) {
      chmodSync(target, 0o755);
      symlinkSync(target, join(bin, binary));
    }
    return bin;
  }

  function hook(client: string, target: string) {
    return { client, commands: [`node '${target}'`] };
  }

  function mcp(target: string) {
    return {
      client: 'claude-desktop' as const, configPath: join(root, 'config.json'),
      servers: [{ name: 'cml', command: 'node', args: [target] }]
    };
  }

  function expectSummary(result: ReturnType<typeof checkInstallVersions>, summary: typeof SUMMARIES[number]) {
    expect(result?.name).toBe('install-versions');
    expect(result?.detail.startsWith(summary)).toBe(true);
    for (const other of SUMMARIES.filter(s => s !== summary)) {
      expect(result?.detail).not.toContain(other);
    }
    if (summary === 'Matching identified CML versions') {
      expect(result?.status).toBe('pass');
      expect(result?.fix).toBeUndefined();
    } else {
      expect(result?.status).toBe('warn');
      expect(result?.fix?.trim()).toBeTruthy();
    }
  }

  it('reports mixed registered hook and MCP versions first, even with unverified and PATH-only differences', () => {
    const current = install('current', '2.8.1');
    const hookCopy = install('hook copy', '2.7.0');
    const broken = install('broken', '2.8.1\nsensitive-value');
    const pathCopy = install('path copy', '2.6.0');
    const result = checkInstallVersions({
      packageRoot: current.packageRoot,
      hooks: [hook('Claude Code', hookCopy.hook), hook('Codex', broken.hook)],
      mcp: [mcp(current.mcp)],
      pathEnv: onPath([['claude-memory-layer', pathCopy.cli]])
    });
    expectSummary(result, 'Registered clients differ');
    for (const part of ['Claude Code', 'Codex', 'claude-desktop', '2.7.0', '2.8.1', '2.6.0']) {
      expect(result?.detail).toContain(part);
    }
    expect(JSON.stringify(result)).not.toContain('sensitive-value');
  });

  it('reports a CLI that differs from matching registered clients before unverified or PATH findings', () => {
    const current = install('current', '2.8.1');
    const registered = install('registered', '2.7.0');
    const pathCopy = install('path copy', '2.6.0');
    const result = checkInstallVersions({
      packageRoot: current.packageRoot,
      hooks: [hook('Claude Code', registered.hook)],
      mcp: [mcp(registered.mcp)],
      pathEnv: onPath([['claude-memory-layer', pathCopy.cli]])
    });
    expectSummary(result, 'CLI differs from registered clients');
    expect(result?.detail).toContain(current.packageRoot);
    expect(result?.detail).toContain(registered.packageRoot);
  });

  it('treats a copy found both as registered and on PATH as registered', () => {
    const current = install('current', '2.8.1');
    const shared = install('shared', '2.7.0');
    const result = checkInstallVersions({
      packageRoot: current.packageRoot,
      hooks: [hook('Codex', shared.hook)],
      mcp: [],
      pathEnv: onPath([['claude-memory-layer', shared.cli]])
    });
    expectSummary(result, 'CLI differs from registered clients');
    expect(result?.detail).toContain('Codex');
  });

  it('reports an unverified registered version before PATH-only differences', () => {
    const current = install('current', '2.8.1');
    const broken = install('broken', { major: 2 });
    const pathCopy = install('path copy', '2.6.0');
    const result = checkInstallVersions({
      packageRoot: current.packageRoot,
      hooks: [hook('Codex', broken.hook)],
      mcp: [mcp(current.mcp)],
      pathEnv: onPath([['claude-memory-layer', pathCopy.cli]])
    });
    expectSummary(result, 'Unverified CLI or registered version');
    expect(result?.detail).toContain('unknown');
  });

  it('reports an unverified CLI version', () => {
    const current = install('current', 'not a version');
    const registered = install('registered', '2.8.1');
    const result = checkInstallVersions({
      packageRoot: current.packageRoot,
      hooks: [hook('Codex', registered.hook)],
      mcp: [],
      pathEnv: ''
    });
    expectSummary(result, 'Unverified CLI or registered version');
  });

  it('reports a PATH-only version difference when registered copies match, ahead of unverified PATH candidates', () => {
    const current = install('current', '2.8.1');
    const registered = install('registered', '2.8.1');
    const pathCopy = install('path copy', '2.7.0');
    const pathBroken = install('path broken', '2.8.1\nsensitive-value');
    const result = checkInstallVersions({
      packageRoot: current.packageRoot,
      hooks: [hook('Claude Code', registered.hook)],
      mcp: [mcp(current.mcp)],
      pathEnv: onPath([['claude-memory-layer', pathCopy.cli], ['claude-memory-layer-mcp', pathBroken.mcp]])
    });
    expectSummary(result, 'PATH-only version difference');
    expect(result?.detail).toContain('2.7.0');
    expect(result?.detail).toContain(pathCopy.packageRoot);
    expect(JSON.stringify(result)).not.toContain('sensitive-value');
  });

  it('reports a PATH-only difference against the CLI alone', () => {
    const current = install('current', '2.8.1');
    const pathCopy = install('path copy', '2.7.0');
    const result = checkInstallVersions({
      packageRoot: current.packageRoot, hooks: [], mcp: [],
      pathEnv: onPath([['claude-memory-layer', pathCopy.cli]])
    });
    expectSummary(result, 'PATH-only version difference');
    expect(result?.fix).toContain('relative commands and wrappers');
  });

  it('reports an unverified PATH candidate when every identified version matches', () => {
    const current = install('current', '2.8.1');
    const pathBroken = install('path broken', 'v2.8.1; rm -rf');
    const result = checkInstallVersions({
      packageRoot: current.packageRoot,
      hooks: [hook('Codex', current.hook)],
      mcp: [],
      pathEnv: onPath([['claude-memory-layer-mcp', pathBroken.mcp]])
    });
    expectSummary(result, 'Unverified PATH candidate');
    expect(result?.detail).toContain(pathBroken.packageRoot);
    expect(JSON.stringify(result)).not.toContain('rm -rf');
  });

  it('passes when CLI, registered and PATH copies all match, keeping both roles of a shared path', () => {
    const current = install('current', '2.8.1');
    const registered = install('registered', '2.8.1');
    const pathCopy = install('path copy', '2.8.1');
    const result = checkInstallVersions({
      packageRoot: current.packageRoot,
      hooks: [hook('Codex', current.hook), hook('Claude Code', registered.hook)],
      mcp: [mcp(registered.mcp)],
      pathEnv: onPath([['claude-memory-layer', pathCopy.cli]])
    });
    expectSummary(result, 'Matching identified CML versions');
    expect(result?.detail).toMatch(/\[CLI \(Node [^\]]*Codex/);
  });

  it('still omits the check when fewer than two identified copies exist, ignoring missing and wrapped targets', () => {
    const current = install('current', '2.8.1');
    const other = install('other', '2.7.0');
    const result = checkInstallVersions({
      packageRoot: current.packageRoot,
      hooks: [
        hook('Codex', join(root, 'missing', 'dist', 'hooks', 'stop.js')),
        { client: 'Claude Code', commands: [`sh -c 'node ${other.hook}'`] }
      ],
      mcp: [{
        client: 'codex' as const, configPath: join(root, 'config.toml'),
        servers: [{ name: 'cml', command: 'node', args: ['--no-warnings', other.mcp] }]
      }],
      pathEnv: ''
    });
    expect(result).toBeUndefined();
  });
});
