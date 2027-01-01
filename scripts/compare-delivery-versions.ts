// Run both tagged sources with the same offline fixture, dependency tree and tokenizer.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const modules = join(repo, 'node_modules');
const entry = 'tests/extensions/compare.test.ts';
const harness = 'tests/extensions/multisession-harness.ts';
const runner = `
import { vi } from 'vitest';
import { registerBenchmark } from './multisession-harness.js';
vi.mock('crypto', async original => {
  let sequence = 0;
  return { ...await original(), randomUUID: () =>
    '00000000-0000-4000-8000-' + String(++sequence).padStart(12, '0') };
});
registerBenchmark('comparison');
`;

function measure(tag: string) {
  const root = mkdtempSync(join(tmpdir(), 'cml-compare-'));
  try {
    const archive = join(root, 'source.tar');
    const commit = execFileSync('git', ['rev-parse', '--verify', tag + '^{commit}'],
      { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['archive', '--format=tar', '-o', archive, commit, 'src', 'package.json'], { cwd: repo });
    execFileSync('tar', ['-xf', archive, '-C', root]);
    symlinkSync(modules, join(root, 'node_modules'), 'junction');
    mkdirSync(join(root, 'tests/extensions'), { recursive: true });
    for (const file of ['vitest.config.ts', harness]) copyFileSync(join(repo, file), join(root, file));
    writeFileSync(join(root, entry), runner);
    const output = execFileSync(process.execPath, [join(modules, 'vitest/vitest.mjs'), 'run', entry, '--disableConsoleIntercept'], {
      cwd: root, encoding: 'utf8', timeout: 120000,
      env: { HOME: root, USERPROFILE: root, PATH: process.env.PATH, CML_REPORT_MULTISESSION: '1' }
    });
    const results = output.split('\n').filter(line => line.startsWith('{"benchmark"')).map(line => {
      const { benchmark, maxTokens, samples, recallAt3, mrr, delivery, meanTokens, overBudget } = JSON.parse(line);
      return { tag, commit, benchmark, maxTokens, samples, recallAt3, mrr, delivery, meanTokens, overBudget };
    });
    if (results.length !== 2 || ![250, 500].every(n => results.some(row => row.maxTokens === n))) {
      throw new Error('Incomplete benchmark for ' + tag);
    }
    return results;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(JSON.stringify(['v2.8.1', 'v2.9.0'].flatMap(measure), null, 2));
