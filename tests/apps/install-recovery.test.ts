import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installAdvice, recoverInstall } from '../../src/apps/cli/install-recovery.js';

const NAME = 'claude-memory-layer';
const EXPECT = '2.8.2';
const DIST_FILES = [
  'dist/cli/index.js',
  'dist/mcp/index.js',
  'dist/services/host-check.js',
  'dist/services/install-hook-check.js',
  'dist/hooks/stop.js',
  'dist/hooks/user-prompt-submit.js',
  'dist/hooks/session-start.js'
];

let base: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'cml-install-recovery-')));
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

interface Fixture { prefix: string; root: string; node: string }

/** npm 전역 prefix 구조: prefix/lib/node_modules/claude-memory-layer + prefix/bin */
function makePrefix(prefix: string, version: string): Fixture {
  const root = join(prefix, 'lib', 'node_modules', NAME);
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: NAME,
    version,
    bin: { [NAME]: 'dist/cli/index.js', [`${NAME}-mcp`]: 'dist/mcp/index.js' }
  }));
  for (const file of DIST_FILES) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `// ${version} ${file}\n`, { mode: 0o755 });
  }

  const bin = join(prefix, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'node'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\n', { mode: 0o755 });
  symlinkSync(relative(bin, join(root, 'dist/cli/index.js')), join(bin, NAME));
  symlinkSync(relative(bin, join(root, 'dist/mcp/index.js')), join(bin, `${NAME}-mcp`));
  return { prefix, root, node: join(bin, 'node') };
}

/** 파일 내용과 링크 대상을 포함한 디렉터리 스냅샷 */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      const key = relative(dir, full);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) out[key] = `link:${readlinkSync(full)}`;
      else if (stat.isDirectory()) { out[key] = 'dir'; walk(full); }
      else out[key] = `file:${readFileSync(full, 'utf8')}`;
    }
  };
  walk(dir);
  return out;
}

function version(root: string): string {
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
}

/** 설치본 옆(prefix/lib/node_modules)에 남은 잠금 또는 복구 작업 폴더 */
function recoveryEntries(fixture: Fixture): string[] {
  return readdirSync(dirname(fixture.root)).filter((entry) => entry !== NAME);
}

function lockLeft(fixture: Fixture): boolean {
  return recoveryEntries(fixture).some((entry) => entry.includes('lock'));
}

/** 교체 전 실패는 다음 실행을 막는 잠금도, 후보 복사본도 남기지 않는다. */
function expectNoLeftovers(fixture: Fixture) {
  expect(recoveryEntries(fixture)).toEqual([]);
}

function setup(installedPrefix = join(base, 'global')) {
  const installed = makePrefix(installedPrefix, '2.8.1');
  const candidate = makePrefix(join(base, 'candidate'), EXPECT);
  return { installed, candidate };
}

function deps(node: string, verify: (root: string) => void = () => {}) {
  return { node, verify, uid: process.getuid!() };
}

describe('recoverInstall', () => {
  it('verifies the running managed copy without a writable npm prefix or a swap', () => {
    const { installed } = setup(join(base, '.aplus', 'npm-global'));
    const before = snapshot(base);
    const verify = vi.fn();
    const result = recoverInstall({ root: installed.root, verifyOnly: true }, deps(installed.node, verify));
    expect(verify).toHaveBeenCalledWith(installed.root, '2.8.1');
    expect(result).toMatchObject({ applied: false, verified: true, version: '2.8.1', nodeVersion: process.version });
    expect(snapshot(base)).toEqual(before);
  });

  it('rejects verification mixed with any replacement option before executing checks', () => {
    const { installed, candidate } = setup();
    const verify = vi.fn();
    for (const option of [{ apply: true }, { expect: EXPECT }, { from: candidate.root }]) {
      expect(() => recoverInstall({ root: installed.root, verifyOnly: true, ...option },
        deps(installed.node, verify))).toThrow(/--verify-only/);
    }
    expect(verify).not.toHaveBeenCalled();
  });

  it('reports a restricted install parent before creating a lock or checking the candidate', () => {
    const { installed, candidate } = setup();
    const parent = dirname(installed.root);
    const verify = vi.fn();
    chmodSync(parent, 0o555);
    try {
      expect(installAdvice(installed.root)).toContain('write access');
      expect(() => recoverInstall({ root: installed.root, from: candidate.root, expect: EXPECT, apply: true },
        deps(installed.node, verify))).toThrow(/write access/);
      expectNoLeftovers(installed);
      expect(verify).not.toHaveBeenCalled();
    } finally {
      chmodSync(parent, 0o755);
    }
  });

  it('rechecks parent access after verification and preserves the reason if cleanup fails', () => {
    const { installed, candidate } = setup();
    const parent = dirname(installed.root);
    const rename = vi.fn();
    try {
      expect(() => recoverInstall({ root: installed.root, from: candidate.root, expect: EXPECT, apply: true },
        { ...deps(installed.node, () => chmodSync(parent, 0o555)), rename })).toThrow(/write access.*cleanup incomplete/);
      expect(rename).not.toHaveBeenCalled();
      expect(version(installed.root)).toBe('2.8.1');
    } finally {
      chmodSync(parent, 0o755);
    }
  });

  it('offers recovery only for supported installations', () => {
    const { installed } = setup();
    expect(installAdvice(installed.root)).toContain('recover-install');
    rmSync(join(installed.root, 'dist/services/install-hook-check.js'));
    expect(installAdvice(installed.root)).toContain('npm');
    expect(installAdvice('/usr/lib/node_modules/claude-memory-layer')).toContain('original installer');
    expect(installAdvice('/home/user/.aplus/lib/node_modules/claude-memory-layer')).toContain('Saycode');
  });

  it('does not recommend recovery without prefix Node or with unsafe permissions', () => {
    const { installed } = setup();
    chmodSync(installed.root, 0o775);
    expect(installAdvice(installed.root)).toContain('npm');
    chmodSync(installed.root, 0o755);
    rmSync(installed.node);
    expect(installAdvice(installed.root)).toContain('npm');
  });

  it('leaves a concurrent replacement in place and retains the original backup', () => {
    const { installed, candidate } = setup();
    const displaced = join(base, 'displaced');
    expect(() => recoverInstall({ root: installed.root, from: candidate.root, expect: EXPECT, apply: true },
      deps(installed.node, root => {
        if (root !== installed.root) return;
        renameSync(root, displaced);
        mkdirSync(root);
        writeFileSync(join(root, 'unrelated'), 'preserve');
        throw new Error('verification failed');
      }))).toThrow(/Manual recovery/);
    expect(readFileSync(join(installed.root, 'unrelated'), 'utf8')).toBe('preserve');
    const journal = join(dirname(installed.root), '.cml-recovery-lock', 'recovery.json');
    expect(version(JSON.parse(readFileSync(journal, 'utf8')).backup)).toBe('2.8.1');
  });

  it('does not take over a pending or interrupted recovery', () => {
    const { installed, candidate } = setup();
    const lock = join(dirname(installed.root), '.cml-recovery-lock');
    mkdirSync(lock);
    writeFileSync(join(lock, 'recovery.json'), 'pending');
    const before = snapshot(base);
    expect(() => recoverInstall({ root: installed.root, from: candidate.root, expect: EXPECT, apply: true },
      deps(installed.node))).toThrow();
    expect(snapshot(base)).toEqual(before);
  });

  it.each([1, 2, 3])('preserves the previous installation on rename failure %i', failure => {
    const { installed, candidate } = setup();
    const before = snapshot(installed.root);
    let calls = 0;
    const run = () => recoverInstall({ root: installed.root, from: candidate.root, expect: EXPECT, apply: true }, {
      ...deps(installed.node),
      rename(src, dest) {
        calls++;
        if (calls === failure || (failure === 3 && calls === 2)) throw new Error('disk full');
        renameSync(src, dest);
      }
    });
    if (failure === 3) {
      expect(run).toThrow(/Manual recovery required/);
      const journal = join(dirname(installed.root), '.cml-recovery-lock', 'recovery.json');
      const { backup } = JSON.parse(readFileSync(journal, 'utf8'));
      expect(snapshot(backup)).toEqual(before);
      expect(existsSync(installed.root)).toBe(false);
    } else {
      expect(run).toThrow(/disk full/);
      expect(snapshot(installed.root)).toEqual(before);
      expectNoLeftovers(installed);
    }
  });

  it('refuses to swap if the original directory was replaced during verification', () => {
    const { installed, candidate } = setup();
    const displaced = join(base, 'displaced');
    expect(() => recoverInstall({ root: installed.root, from: candidate.root, expect: EXPECT, apply: true },
      deps(installed.node, () => {
        renameSync(installed.root, displaced);
        mkdirSync(installed.root);
      }))).toThrow(/changed/);
    expect(version(displaced)).toBe('2.8.1');
    expect(readdirSync(installed.root)).toEqual([]);
    expectNoLeftovers(installed);
  });

  it('previews without touching the install, the candidate or running verification', () => {
    const { installed, candidate } = setup();
    const before = snapshot(base);
    const verify = vi.fn();

    const result = recoverInstall(
      { root: installed.root, from: candidate.root, expect: EXPECT, apply: false },
      deps(installed.node, verify)
    );

    expect(result.applied).toBe(false);
    expect(result).not.toHaveProperty('backup');
    expect(verify).not.toHaveBeenCalled();
    expect(snapshot(base)).toEqual(before);
  });

  it('replaces the install with the verified candidate and keeps the old folder as a backup', () => {
    const { installed, candidate } = setup();
    const candidateBefore = snapshot(candidate.prefix);
    const verified: string[] = [];

    const result = recoverInstall(
      { root: installed.root, from: candidate.root, expect: EXPECT, apply: true },
      deps(installed.node, (root) => { verified.push(root); })
    );

    expect(result.applied).toBe(true);
    if (!('backup' in result)) throw new Error('Missing backup');
    expect(result.backup).toEqual(expect.any(String));
    expect(version(installed.root)).toBe(EXPECT);
    for (const file of DIST_FILES) {
      expect(readFileSync(join(installed.root, file), 'utf8')).toBe(`// ${EXPECT} ${file}\n`);
    }
    expect(existsSync(join(installed.root, 'node_modules'))).toBe(true);

    // 기존 bin 링크는 그대로 새 설치본을 가리킨다.
    expect(realpathSync(join(installed.prefix, 'bin', NAME))).toBe(join(installed.root, 'dist/cli/index.js'));
    expect(realpathSync(join(installed.prefix, 'bin', `${NAME}-mcp`))).toBe(join(installed.root, 'dist/mcp/index.js'));

    // 백업은 이전 버전을 온전히 보존하고 설치본과 겹치지 않는다.
    const backup = result.backup!;
    expect(version(backup)).toBe('2.8.1');
    expect(readFileSync(join(backup, 'dist/cli/index.js'), 'utf8')).toBe('// 2.8.1 dist/cli/index.js\n');
    expect(backup).not.toBe(installed.root);
    expect(backup.startsWith(`${installed.root}/`)).toBe(false);

    // 사전 검증은 설치본이 아닌 복사본, 사후 검증은 교체된 설치본에서 실행한다.
    expect(verified).toHaveLength(2);
    expect(verified[0]).not.toBe(installed.root);
    expect(verified[0]).not.toBe(candidate.root);
    expect(verified[1]).toBe(installed.root);

    expect(lockLeft(installed)).toBe(false);

    // 후보는 복사만 하고 변경하지 않는다.
    expect(snapshot(candidate.prefix)).toEqual(candidateBefore);
  });

  it('keeps the install untouched when pre-verification of the staged candidate fails', () => {
    const { installed, candidate } = setup();
    const before = snapshot(installed.root);
    const verify = vi.fn<(root: string) => void>(() => { throw new Error('store/recall failed'); });

    expect(() => recoverInstall(
      { root: installed.root, from: candidate.root, expect: EXPECT, apply: true },
      deps(installed.node, verify)
    )).toThrow();

    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0][0]).not.toBe(installed.root);
    expect(snapshot(installed.root)).toEqual(before);
    expectNoLeftovers(installed);
  });

  it('restores the previous folder when post-verification of the replaced install fails', () => {
    const { installed, candidate } = setup();
    const before = snapshot(installed.root);
    const verify = vi.fn((root: string) => {
      if (root === installed.root) throw new Error('post check failed');
    });

    expect(() => recoverInstall(
      { root: installed.root, from: candidate.root, expect: EXPECT, apply: true },
      deps(installed.node, verify)
    )).toThrow();

    expect(verify).toHaveBeenCalledTimes(2);
    expect(version(installed.root)).toBe('2.8.1');
    expect(snapshot(installed.root)).toEqual(before);
    expect(realpathSync(join(installed.prefix, 'bin', NAME))).toBe(join(installed.root, 'dist/cli/index.js'));
    expect(lockLeft(installed)).toBe(false);
  });

  it('refuses a Saycode-managed install under .aplus', () => {
    const { installed, candidate } = setup(join(base, '.aplus', 'runtime', 'npm-global'));
    const before = snapshot(base);
    const verify = vi.fn();

    for (const apply of [false, true]) {
      expect(() => recoverInstall(
        { root: installed.root, from: candidate.root, expect: EXPECT, apply },
        deps(installed.node, verify)
      )).toThrow();
    }

    expect(verify).not.toHaveBeenCalled();
    expect(snapshot(base)).toEqual(before);
  });

  it.each([
    ['absolute', () => '/etc/hosts'],
    ['relative escaping the package', () => '../../../../../../outside.js']
  ])('refuses a candidate containing an %s external link', (_label, target) => {
    const { installed, candidate } = setup();
    writeFileSync(join(base, 'outside.js'), 'outside');
    symlinkSync(target(), join(candidate.root, 'dist', 'cli', 'escape.js'));
    const before = snapshot(installed.root);
    const verify = vi.fn();

    expect(() => recoverInstall(
      { root: installed.root, from: candidate.root, expect: EXPECT, apply: true },
      deps(installed.node, verify)
    )).toThrow();

    expect(verify).not.toHaveBeenCalled();
    expect(snapshot(installed.root)).toEqual(before);
    expectNoLeftovers(installed);
  });

  it('keeps internal relative links in the candidate', () => {
    const { installed, candidate } = setup();
    symlinkSync('index.js', join(candidate.root, 'dist', 'cli', 'alias.js'));

    const result = recoverInstall(
      { root: installed.root, from: candidate.root, expect: EXPECT, apply: true },
      deps(installed.node)
    );

    expect(result.applied).toBe(true);
    expect(readlinkSync(join(installed.root, 'dist', 'cli', 'alias.js'))).toBe('index.js');
  });

  it('refuses a candidate that is the install itself or nested inside it', () => {
    const { installed } = setup();
    const nested = join(installed.root, 'node_modules', NAME);
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'package.json'), JSON.stringify({ name: NAME, version: EXPECT }));
    const before = snapshot(installed.prefix);
    const verify = vi.fn();

    for (const from of [installed.root, nested]) {
      expect(() => recoverInstall(
        { root: installed.root, from, expect: EXPECT, apply: true },
        deps(installed.node, verify)
      )).toThrow();
    }

    expect(verify).not.toHaveBeenCalled();
    expect(snapshot(installed.prefix)).toEqual(before);
  });

  it('refuses a candidate whose version differs from --expect', () => {
    const installed = makePrefix(join(base, 'global'), '2.8.1');
    const candidate = makePrefix(join(base, 'candidate'), '2.8.3');
    const before = snapshot(base);
    const verify = vi.fn();

    for (const apply of [false, true]) {
      expect(() => recoverInstall(
        { root: installed.root, from: candidate.root, expect: EXPECT, apply },
        deps(installed.node, verify)
      )).toThrow();
    }

    expect(verify).not.toHaveBeenCalled();
    expect(snapshot(base)).toEqual(before);
  });
});
