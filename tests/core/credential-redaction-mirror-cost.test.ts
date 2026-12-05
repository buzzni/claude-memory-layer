import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import type { MemoryEvent } from '../../src/core/types.js';

const calls = vi.hoisted(() => ({ filter: 0 }));

// Counts the filter passes, which is what a header that does not settle costs.
vi.mock('../../src/core/privacy/filter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/privacy/filter.js')>();
  return {
    ...actual,
    applyPrivacyFilter: ((...args: Parameters<typeof actual.applyPrivacyFilter>) => {
      calls.filter += 1;
      return actual.applyPrivacyFilter(...args);
    }) as typeof actual.applyPrivacyFilter
  };
});

const { planMarkdownRedaction } = await import('../../src/core/operations/credential-redaction.js');
const { formatMirrorEntry } = await import('../../src/core/markdown-mirror.js');

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A tag assembled from a tag split by another, `depth` times: each pass of the filter takes one level apart. */
function assembledTag(depth: number): string {
  let tag = '<private>';
  for (let i = 0; i < depth; i++) tag = tag.replace('<private>', '<pri<private></private>vate>');
  return tag;
}

/** The filter passes one run takes over a mirror file holding one entry with `category`, and whether a second run changes it. */
function redactOnce(category: string): { passes: number; settled: boolean } {
  const storagePath = mkdtempSync(path.join(tmpdir(), 'cml-redact-mirror-cost-'));
  roots.push(storagePath);
  const dir = path.join(storagePath, 'memory', 'default', 'user_prompt');
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, '2026-01-01.md');
  const event = {
    id: 'e1',
    eventType: 'user_prompt',
    sessionId: 's1',
    timestamp: new Date(Date.parse('2026-01-01T00:00:00.000Z')),
    content: 'entry',
    contentHash: 'h1',
    metadata: { category }
  } as MemoryEvent;
  writeFileSync(filePath, formatMirrorEntry(event), 'utf8');

  calls.filter = 0;
  planMarkdownRedaction(storagePath, { apply: true });
  const passes = calls.filter;
  const first = readFileSync(filePath, 'utf8');
  const settled = planMarkdownRedaction(storagePath, { apply: true }).length === 0 && readFileSync(filePath, 'utf8') === first;
  return { passes, settled };
}

describe('planMarkdownRedaction on a mirror header that does not settle (#312)', () => {
  it('filters a bounded number of times however many lines keeping fewer of them would leave the same', () => {
    // `--token` takes the next line as its value, so the kept lines must shrink,
    // and the empty lines between it and the tag mask to themselves.
    const few = redactOnce(`--token${'\n'.repeat(100)}${assembledTag(150)}`);
    const many = redactOnce(`--token${'\n'.repeat(4000)}${assembledTag(150)}`);

    expect(few.settled).toBe(true);
    expect(many.settled).toBe(true);
    expect(many.passes).toBe(few.passes);
    expect(many.passes).toBeLessThan(120);
  });
});
