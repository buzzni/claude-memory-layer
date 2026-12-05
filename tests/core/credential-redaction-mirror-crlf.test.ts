import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { planMarkdownRedaction, redactText } from '../../src/core/operations/credential-redaction.js';
import { formatMirrorEntry } from '../../src/core/markdown-mirror.js';
import type { MemoryEvent } from '../../src/core/types.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

let n = 0;
function event(content: string): MemoryEvent {
  n += 1;
  return {
    id: `e${n}`,
    eventType: 'user_prompt',
    sessionId: 's1',
    timestamp: new Date(Date.parse('2026-01-01T00:00:00.000Z') + n),
    content,
    contentHash: `h${n}`,
    metadata: {}
  } as MemoryEvent;
}

/** The text with its line ends changed to CRLF, as an outside tool may leave a mirror file. */
const crlf = (text: string) => text.replace(/\n/g, '\r\n');

function mirrorFile(text: string): { storagePath: string; filePath: string } {
  const storagePath = mkdtempSync(path.join(tmpdir(), 'cml-redact-mirror-crlf-'));
  roots.push(storagePath);
  const dir = path.join(storagePath, 'memory', 'default', 'user_prompt');
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, '2026-01-01.md');
  writeFileSync(filePath, text, 'utf8');
  return { storagePath, filePath };
}

/** What the mirror would hold had each event been written already redacted, as its row is. */
const redactedRows = (events: MemoryEvent[]) =>
  events.map((e) => formatMirrorEntry({ ...e, content: redactText(e.content) })).join('');

describe('planMarkdownRedaction on mirror files with CRLF line ends', () => {
  it('redacts each entry on its own and keeps the CRLF line ends', () => {
    const events = [
      event('first\npassword=fake-pass-123 trailing\n  indented line'),
      event('clean entry'),
      event('end with api_key=fake-key-abcdef'),
      event('<private>a</private>\n<private>b</private>\nkept')
    ];
    const { storagePath, filePath } = mirrorFile(crlf(events.map(formatMirrorEntry).join('')));

    planMarkdownRedaction(storagePath, { apply: true });

    expect(readFileSync(filePath, 'utf8')).toBe(crlf(redactedRows(events)));
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('never lets a private tag opened in one entry mask the entries after it', () => {
    const events = [event('<private>opened but never closed'), event('kept entry'), event('closing </private> here')];
    const { storagePath, filePath } = mirrorFile(crlf(events.map(formatMirrorEntry).join('')));

    planMarkdownRedaction(storagePath, { apply: true });

    const mirror = readFileSync(filePath, 'utf8');
    expect(mirror).toContain('    kept entry\r\n');
    expect(mirror.split('\r\n- ts: ')).toHaveLength(4);
  });

  it('redacts a file with mixed line ends entry by entry, keeping each line end', () => {
    // A CRLF file the hooks went on appending LF entries to.
    const old = [event('old token=fake-old-1234567890'), event('<private>opened in a CRLF entry')];
    const appended = [event('new token=fake-new-1234567890'), event('closing </private> in an LF entry')];
    const { storagePath, filePath } = mirrorFile(crlf(old.map(formatMirrorEntry).join('')) + appended.map(formatMirrorEntry).join(''));

    planMarkdownRedaction(storagePath, { apply: true });

    expect(readFileSync(filePath, 'utf8')).toBe(crlf(redactedRows(old)) + redactedRows(appended));
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('redacts an LF file whose content holds CRLF text as it does its row', () => {
    const events = [event('line one\r\nend with api_key=fake-key-abcdef\r'), event('second entry')];
    const { storagePath, filePath } = mirrorFile(events.map(formatMirrorEntry).join(''));

    planMarkdownRedaction(storagePath, { apply: true });

    expect(readFileSync(filePath, 'utf8')).toBe(redactedRows(events));
  });

  it('adds an entry of a CRLF old file again in full when the mirror file holds only part of it', () => {
    const a = event('first entry');
    const b = event('second line one\nline two with api_key=sk-live-1234567890abcdef');
    const partial = crlf(formatMirrorEntry({ ...b, content: 'second line one' }));
    const { storagePath, filePath } = mirrorFile(crlf(redactedRows([a])) + partial);
    writeFileSync(`${filePath}.0b5e6f7a-1c2d-4e3f-8a9b-0c1d2e3f4a5b.old`, crlf(formatMirrorEntry(a) + formatMirrorEntry(b)), 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    expect(readFileSync(filePath, 'utf8')).toBe(crlf(redactedRows([a])) + partial + crlf(redactedRows([b])));
    expect(readdirSync(path.dirname(filePath))).toEqual([path.basename(filePath)]);
  });

  it('looks an entry of a CRLF old file up by its id', () => {
    // The mirror file's entry for `a` holds a line the old one lacks, so the
    // old entry is in the file as text but no entry with its id is it.
    const a = event('first entry');
    const changed = crlf(formatMirrorEntry({ ...a, content: 'first entry\nadded line' }));
    const { storagePath, filePath } = mirrorFile(changed);
    writeFileSync(`${filePath}.0b5e6f7a-1c2d-4e3f-8a9b-0c1d2e3f4a5b.old`, crlf(formatMirrorEntry(a)), 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    expect(readFileSync(filePath, 'utf8')).toBe(changed + crlf(formatMirrorEntry(a)));
  });
});
