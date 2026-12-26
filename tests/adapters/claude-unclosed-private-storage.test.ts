import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { normalizeAgentResponse } from '../../src/adapters/claude/hooks/agent-response-normalization.js';
import { redactForStorage } from '../../src/adapters/claude/hooks/user-prompt-submit.js';
import { buildMirrorPath } from '../../src/core/markdown-mirror.js';
import { planPromptStorage } from '../../src/core/prompt-normalizer.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import type { MemoryEventInput } from '../../src/core/types.js';

/**
 * #269: text after an unclosed `<private>` tag must reach none of the stored
 * copies: the events row, its full-text index entry and the Markdown mirror.
 * Each text goes through the function its writer stores it with: the
 * UserPromptSubmit hook, the session-history importer and the Stop hook (the
 * SessionEnd reconcile uses the same one). The tool paths are covered end to
 * end in claude-post-tool-use-privacy.test.ts.
 */

const roots: string[] = [];
const stores: SQLiteEventStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function storedCopies(input: MemoryEventInput): Promise<{ row: string; fts: string; mirror: string }> {
  const root = mkdtempSync(path.join(tmpdir(), 'cml-unclosed-private-'));
  roots.push(root);
  const store = new SQLiteEventStore(path.join(root, 'events.sqlite'), { markdownMirrorRoot: root });
  stores.push(store);
  const { eventId } = await store.append(input);

  const db = store.getDatabase();
  const row = (db.prepare('SELECT content FROM events WHERE id = ?').get(eventId) as { content: string }).content;
  const fts = (db.prepare('SELECT content FROM events_fts WHERE rowid = (SELECT rowid FROM events WHERE id = ?)').get(eventId) as { content: string }).content;
  const mirrorFile = buildMirrorPath(root, { ...input, id: eventId! } as Parameters<typeof buildMirrorPath>[1]);
  // The mirror append is fire-and-forget: wait for the whole entry (#281).
  const mirror = await vi.waitFor(() => {
    const text = readFileSync(mirrorFile, 'utf8');
    expect(text).toContain(`  id: ${eventId}\n`);
    expect(text.endsWith(`${row.split('\n').map((line) => `    ${line}`).join('\n')}\n`)).toBe(true);
    return text;
  }, { timeout: 10_000 });
  return { row, fts, mirror };
}

const event = (eventType: MemoryEventInput['eventType'], content: string): MemoryEventInput => ({
  eventType,
  sessionId: 'session-unclosed-private',
  timestamp: new Date('2026-11-21T00:00:00.000Z'),
  content
});

const PROMPT = 'Explain the approval flow. <private>The prod approver is codename-orchid\nand the backup is codename-lily';

describe('unclosed <private> tag in stored copies', () => {
  it.each([
    ['UserPromptSubmit', redactForStorage(PROMPT)],
    ['session-history importer', planPromptStorage(PROMPT).storedText]
  ])('keeps the prompt text after the tag out of the row, the index and the mirror (%s)', async (_writer, stored) => {
    const copies = await storedCopies(event('user_prompt', stored));

    expect(copies.row).toBe('Explain the approval flow. [PRIVATE: unclosed]');
    for (const copy of Object.values(copies)) {
      expect(copy).toContain('[PRIVATE: unclosed]');
      expect(copy).not.toContain('codename-orchid');
      expect(copy).not.toContain('codename-lily');
    }
  });

  it('keeps the response text after the tag out of the row, the index and the mirror', async () => {
    const { content, privacy } = normalizeAgentResponse('Deployed. <private>Signed off by codename-orchid');
    const copies = await storedCopies(event('agent_response', content));

    expect(privacy.hasUnmatchedTags).toBe(true);
    expect(copies.row).toBe('Deployed. [PRIVATE: unclosed]');
    for (const copy of Object.values(copies)) {
      expect(copy).toContain('[PRIVATE: unclosed]');
      expect(copy).not.toContain('codename-orchid');
    }
  });
});

// #288: a nested section used to end at its first closing tag, so the text up
// to the outer closing tag reached every stored copy.
const NESTED_PROMPT = 'Explain the flow. <private>approver <private>codename-orchid</private> backup codename-lily</private> Thanks.';

describe('nested <private> tags in stored copies', () => {
  it.each([
    ['UserPromptSubmit', redactForStorage(NESTED_PROMPT)],
    ['session-history importer', planPromptStorage(NESTED_PROMPT).storedText],
    ['Stop', normalizeAgentResponse(NESTED_PROMPT).content]
  ])('keeps the text up to the outer closing tag out of the row, the index and the mirror (%s)', async (_writer, stored) => {
    const copies = await storedCopies(event('user_prompt', stored));

    expect(copies.row).toBe('Explain the flow. [PRIVATE]\nThanks.');
    for (const copy of Object.values(copies)) {
      expect(copy).not.toContain('codename-orchid');
      expect(copy).not.toContain('codename-lily');
      expect(copy).not.toContain('</private>');
    }
  });
});

// #311: masking one part can uncover another, and one pass stored it. Masking
// the token gives the credential URL glued to it the word boundary its rule
// needs; a credential match that takes the code fence makes the private
// section the fence hid live.
const TOKEN_THEN_URL = `Connect with ghp_${'a1'.repeat(18)}postgres://admin:pw-orchid@db.internal/app now.`;
const FENCE_THEN_TAGS = 'Use api_key: ``` <private>secret-orchid</private>``` here.';

describe('what a second pass of the filter masks in stored copies', () => {
  it.each([
    ['UserPromptSubmit', redactForStorage],
    ['session-history importer', (text: string) => planPromptStorage(text).storedText],
    ['Stop', (text: string) => normalizeAgentResponse(text).content]
  ])('keeps it out of the row, the index and the mirror (%s)', async (_writer, store) => {
    const url = await storedCopies(event('user_prompt', store(TOKEN_THEN_URL)));
    const fence = await storedCopies(event('user_prompt', store(FENCE_THEN_TAGS)));

    expect(url.row).toBe('Connect with [REDACTED] now.');
    expect(fence.row).toBe('Use [REDACTED] [PRIVATE]\n``` here.');
    for (const copy of [...Object.values(url), ...Object.values(fence)]) {
      expect(copy).not.toContain('pw-orchid');
      expect(copy).not.toContain('secret-orchid');
    }
  });

  it('flags the private section a second pass found in the response metadata', () => {
    expect(normalizeAgentResponse(FENCE_THEN_TAGS).privacy).toMatchObject({ hasPrivateTags: true, privateTagCount: 1 });
  });
});
