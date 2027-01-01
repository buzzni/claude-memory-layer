import { describe, expect, it } from 'vitest';
import { fitTokenBudget, loadTokenBudget } from '../../src/extensions/mcp/context-token-budget.js';

// Reference counts from Python tiktoken.encode_ordinary, not the JS implementation.
const samples = [
  ['배포 전에 데이터베이스 연결을 확인하고 실패하면 이전 버전으로 복구하세요.', 32, 20],
  ['Check the database connection before deploying and roll back if it fails.', 13, 13],
  ['const ready = await db.ping();\nif (!ready) await rollback();', 14, 15],
  ['👩‍💻 <|endoftext|>', 13, 12]
] as const;

describe('context pack BPE budget', () => {
  it.each(['cl100k_base', 'o200k_base'])('matches reference counts for %s', async encoding => {
    for (const [text, cl, o] of samples) {
      const count = encoding === 'cl100k_base' ? cl : o;
      expect((await loadTokenBudget(encoding, count)).fits(text)).toBe(true);
      expect((await loadTokenBudget(encoding, count - 1)).fits(text)).toBe(false);
    }
  });

  it('keeps ordinary text above four characters per token and enforces the independent character cap', async () => {
    const text = 'a'.repeat(1600);
    const budget = await loadTokenBudget('o200k_base', 250);
    expect(fitTokenBudget(text, '', 50000, budget).text).toBe(text);
    const limited = fitTokenBudget(text, '', 1000, budget);
    expect(limited.text.length).toBe(1000);
    expect(limited.text.slice(0, limited.retainedPrefixLength)).toBe(text.slice(0, limited.retainedPrefixLength));
    expect(budget.fits(limited.text)).toBe(true);
  });

  it('backs up before a citation that straddles the cut', async () => {
    const budget = await loadTokenBudget('o200k_base', 250);
    const prefix = 'a'.repeat(953) + ' ';
    const full = prefix + '[mem:ABC123] ' + 'b'.repeat(100);
    const result = fitTokenBudget(full, '', 1000, budget);
    expect(result.retainedPrefixLength).toBe(prefix.length);
    expect(result.text).not.toContain('[mem:');
    expect(budget.fits(result.text)).toBe(true);
  });

  it('protects surrogate boundaries, counts the tail and rejects impossible lookups', async () => {
    const budget = await loadTokenBudget('cl100k_base', 250);
    const suffix = '\n### Follow-up Lookups\n- Source refs: mem-source-ref ids=[\'ABC123\']\n';
    const full = 'a\uD83D' + '🧪'.repeat(500) + suffix;
    const { text, retainedPrefixLength } = fitTokenBudget(full, suffix, 1000, budget);
    expect(text).toMatch(/^a�🧪+/u);
    expect(text).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(text.slice(retainedPrefixLength)).toMatch(/^\s*\[context-pack truncated/);
    expect(text.endsWith(suffix)).toBe(true);
    expect(budget.fits(text)).toBe(true);
    expect(() => fitTokenBudget(full, suffix, 1000, { ...budget, fits: () => false })).toThrow('source lookups');
  });
});
