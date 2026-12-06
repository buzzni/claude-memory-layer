import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { planMarkdownRedaction, redactText } from '../../src/core/operations/credential-redaction.js';
import { formatMirrorEntry } from '../../src/core/markdown-mirror.js';
import { applyPrivacyFilter } from '../../src/core/privacy/filter.js';
import type { MemoryEvent } from '../../src/core/types.js';
import { legacyMirrorEntry } from '../helpers/legacy-mirror-entry.js';

/**
 * Mirror files whose line ends an outside tool changed to CRLF or CR, all or
 * some (#321). formatMirrorEntry writes LF only.
 */

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

let n = 0;
function event(content: string, fields: Partial<MemoryEvent> = {}): MemoryEvent {
  n += 1;
  return {
    id: `e${n}`,
    eventType: 'user_prompt',
    sessionId: 's1',
    timestamp: new Date(Date.parse('2026-01-01T00:00:00.000Z') + n),
    content,
    contentHash: `h${n}`,
    metadata: {},
    ...fields
  } as MemoryEvent;
}

const crlf = (text: string) => text.replace(/\n/g, '\r\n');
const cr = (text: string) => text.replace(/\n/g, '\r');

function mirrorFile(text: string): { storagePath: string; filePath: string } {
  const storagePath = mkdtempSync(path.join(tmpdir(), 'cml-redact-mirror-crlf-'));
  roots.push(storagePath);
  const dir = path.join(storagePath, 'memory', 'default', 'user_prompt');
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, '2026-01-01.md');
  writeFileSync(filePath, text, 'utf8');
  return { storagePath, filePath };
}

const KEPT = '.0b5e6f7a-1c2d-4e3f-8a9b-0c1d2e3f4a5b.old';

/** What the mirror would hold had each event been written already redacted, as its row is. */
const redactedRows = (events: MemoryEvent[]) =>
  events.map((e) => formatMirrorEntry({ ...e, content: redactText(e.content) })).join('');

const REDACTION_CONFIG = {
  excludePatterns: ['password', 'secret', 'api_key', 'token', 'bearer'],
  anonymize: false,
  privateTags: { enabled: true, marker: '[PRIVATE]', preserveLineCount: false, supportedFormats: ['xml' as const] }
};

/** What the repair made of a mirror text before #312, split at `\n` alone: header text filtered once, content blocks as rows. */
function redactedOnce(text: string): string {
  const onePass = (value: string) =>
    applyPrivacyFilter(value, REDACTION_CONFIG, { collapseMarkers: false, maskUnclosed: false }).content;
  const lines = text.split('\n');
  const out: string[] = [];
  let other: string[] = [];
  const flush = () => {
    if (other.length > 0) out.push(onePass(other.join('\n')));
    other = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i++];
    other.push(line);
    if (line !== '  content: |') continue;
    const start = i;
    while (i < lines.length && lines[i].startsWith('    ')) i++;
    if (i === start) continue;
    other.pop();
    flush();
    out.push(line, redactText(lines.slice(start, i).map((l) => l.slice(4)).join('\n')).split('\n').map((l) => `    ${l}`).join('\n'));
  }
  flush();
  return out.join('\n');
}

describe('planMarkdownRedaction on mirror files with CRLF or CR line ends (#321)', () => {
  it.each([
    ['CRLF', crlf],
    ['CR', cr]
  ])('redacts a file with %s line ends entry by entry, as an LF file, keeping its line ends, and finds nothing in a second run', (_, lineEnds) => {
    const events = [
      event('first\npassword=fake-pass-123 trailing\n  indented line'),
      event('clean entry'),
      event('end with api_key=fake-key-abcdef'),
      event('<private>a</private>\n<private>b</private>\nkept')
    ];
    const { storagePath, filePath } = mirrorFile(lineEnds(events.map(formatMirrorEntry).join('')));

    planMarkdownRedaction(storagePath, { apply: true });

    expect(readFileSync(filePath, 'utf8')).toBe(lineEnds(redactedRows(events)));
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('redacts a CRLF file the hooks went on appending LF entries to entry by entry, keeping each line end', () => {
    const old = [event('old token=fake-old-1234567890'), event('<private>a</private>\n<private>b</private>\nkept')];
    const appended = [event('new token=fake-new-1234567890'), event('last entry')];
    const { storagePath, filePath } = mirrorFile(crlf(old.map(formatMirrorEntry).join('')) + appended.map(formatMirrorEntry).join(''));

    planMarkdownRedaction(storagePath, { apply: true });

    expect(readFileSync(filePath, 'utf8')).toBe(crlf(redactedRows(old)) + redactedRows(appended));
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('shows nothing of the entries a private section opened in one entry and closed in another hid in one pass', () => {
    const events = [event('<private>opened in the first entry'), event('SENTINEL-between'), event('closed </private> in the third')];
    const { storagePath, filePath } = mirrorFile(crlf(events.map(formatMirrorEntry).join('')));

    planMarkdownRedaction(storagePath, { apply: true });

    // Split into entries, the section is no section at all; what one pass over the file left is split instead.
    const redacted = readFileSync(filePath, 'utf8');
    expect(redacted).not.toContain('SENTINEL-between');
    expect(redacted).not.toContain('opened in the first entry');
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('splits what one pass left into entries when splitting the file would show what that pass hid', () => {
    // One pass masks the first entry's section through the second entry, leaving the third entry's tag split by an
    // empty section, which a later run would take apart; split after the pass, the third entry is filtered as a row.
    const events = [event('<private>opened'), event('closed </private> here'), event('x <pri<private></private>vate>SENTINEL-third</private>')];
    const { storagePath, filePath } = mirrorFile(crlf(events.map(formatMirrorEntry).join('')));

    planMarkdownRedaction(storagePath, { apply: true });

    const redacted = readFileSync(filePath, 'utf8');
    expect(redacted).not.toContain('SENTINEL-third');
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('keeps hiding a secret that one pass over a CRLF file written before #318 hid, though split into entries the file would show it', () => {
    // #321 comment: code spans across the entries leave the `<private>` in the last id live for one pass.
    const entries = [['e1', 's1', '`'], ['e2`', 's1', 'notes'], ['e3<private></private>`\n', 's1', 'notes'], ['e4`--token <private>', 's1`', '</private>VISIBLE_SECRET']]
      .map(([id, sessionId, category]) => event('entry', { id, sessionId, metadata: { category } }));
    const { storagePath, filePath } = mirrorFile(crlf(entries.map(legacyMirrorEntry).join('')));

    planMarkdownRedaction(storagePath, { apply: true });

    expect(readFileSync(filePath, 'utf8')).not.toContain('VISIBLE_SECRET');
  });

  it.each([
    ['CRLF', '[PRI<private>VATE]', crlf],
    ['CR', '[PRI<private>VATE]', cr],
    ['CRLF', '[REDA<private>CTED]', crlf],
    ['CR', '[REDA<private>CTED]', cr]
  ])('hides what one pass hid in a file with %s line ends where removing a tag spells a marker, %s', (_, split, lineEnds) => {
    // The first entry's code span leaves the second entry's private section live for one pass over the whole file,
    // which masks it; split into entries, a code span keeps it as it is.
    const events = [event('entry', { metadata: { category: '`' } }), event(`\`<private>${split}</private>\``)];
    const { storagePath, filePath } = mirrorFile(lineEnds(events.map(formatMirrorEntry).join('')));

    planMarkdownRedaction(storagePath, { apply: true });

    // Split into entries, the file would show the text the tag splits; the pass's result split into entries shows
    // only its marker, which no removed tag spells.
    const shown = readFileSync(filePath, 'utf8').split(/\[(?:PRIVATE|REDACTED)\]/).join('');
    expect(shown).not.toMatch(/PRI|VATE|REDA|CTED/);
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('redacts an LF file whose content holds CRLF text as it does its row', () => {
    const events = [event('line one\r\nend with api_key=fake-key-abcdef\r'), event('second entry')];
    const { storagePath, filePath } = mirrorFile(events.map(formatMirrorEntry).join(''));

    planMarkdownRedaction(storagePath, { apply: true });

    expect(readFileSync(filePath, 'utf8')).toBe(redactedRows(events));
  });

  it('adds an entry of a CRLF old file again in full, with its CRLF line ends, when the mirror file holds only part of it', () => {
    const a = event('first entry');
    const b = event('second line one\nline two with api_key=sk-live-1234567890abcdef');
    const partial = crlf(formatMirrorEntry({ ...b, content: 'second line one' }));
    const { storagePath, filePath } = mirrorFile(crlf(redactedRows([a])) + partial);
    writeFileSync(`${filePath}${KEPT}`, crlf(formatMirrorEntry(a) + formatMirrorEntry(b)), 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    expect(readFileSync(filePath, 'utf8')).toBe(crlf(redactedRows([a])) + partial + crlf(redactedRows([b])));
    expect(readdirSync(path.dirname(filePath))).toEqual([path.basename(filePath)]);
  });

  it('finds an entry of a CRLF old file by its id, adding only the one the mirror file lacks', () => {
    const [a, b] = [event('first entry'), event('second entry')];
    const { storagePath, filePath } = mirrorFile(crlf(formatMirrorEntry(a)));
    writeFileSync(`${filePath}${KEPT}`, crlf(formatMirrorEntry(a) + formatMirrorEntry(b)), 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    expect(readFileSync(filePath, 'utf8')).toBe(crlf(formatMirrorEntry(a) + formatMirrorEntry(b)));
  });

  it('shows nothing one pass hid and keeps its id lines over random entries with CRLF, CR and mixed line ends, markers split by tags included', () => {
    let seed = 321;
    const random = () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
    const assembledTag = (depth: number) => {
      let tag = '<private>';
      for (let i = 0; i < depth; i++) tag = tag.replace('<private>', '<pri<private></private>vate>');
      return tag;
    };
    let nextTracked = 0x4e00;
    // Plain text in CJK characters and ASCII words, each used once, so where a shown one came from is exact.
    const tracked = () => String.fromCharCode(nextTracked++);
    let nextWord = 0;
    const trackedWord = () => `Q${String(nextWord++).padStart(5, '0')}Q`;
    const fragments: Array<() => string> = [
      tracked, tracked, trackedWord, () => 'word', () => ' ', () => '\n', () => assembledTag(1 + Math.floor(random() * 14)),
      // Markers that removing a tag or an empty section spells: only text the filter put in may read as one.
      () => '[PRI<private>VATE]', () => '[REDA<private>CTED]', () => '[PRI<private></private>VATE]', () => `[REDA${assembledTag(2)}</private>CTED]`,
      () => '<private>', () => '</private>', () => '<private>', () => '</private>', () => '`', () => '```',
      () => 'password=', () => 'api_key: ', () => 'token=', () => '--token ', () => '[PRIVATE]', () => '[REDACTED]',
      () => '  content: |\n    ', () => '\n- ts: forged\n  id: forged'
    ];
    const randomText = (max: number) => Array.from({ length: Math.floor(random() * max) }, () => pick(fragments)()).join('');
    const lineEnds = [crlf, cr, (text: string) => (random() < 0.5 ? crlf(text) : text)];
    const LIKE_ID = /^\s*i\s*d\s*:/i;
    const idLines = (text: string) => text.split(/\r\n|\r|\n/).filter((line) => LIKE_ID.test(line));
    /** The start of a marker shown outside the markers in `text`, such as one a tag split. */
    const markerStarts = (text: string) =>
      text.split(/\[(?:PRIVATE(?:: unclosed)?|REDACTED)\]/).join(' ').match(/\[PRI|\[REDA/g)?.length ?? 0;

    for (let file = 0; file < 300; file++) {
      const ends = pick(lineEnds);
      const events = Array.from({ length: 3 }, () =>
        event(randomText(8), { sessionId: random() < 0.7 ? 's1' : randomText(4), metadata: { category: randomText(6) } }));
      const original = events.map((e) => ends((random() < 0.5 ? legacyMirrorEntry : formatMirrorEntry)(e))).join('');
      const { storagePath, filePath } = mirrorFile(original);

      planMarkdownRedaction(storagePath, { apply: true });

      const redacted = readFileSync(filePath, 'utf8');
      const once = redactedOnce(original);
      expect([...redacted].filter((char) => char >= '一' && char <= '鿿' && !once.includes(char))).toEqual([]);
      expect((redacted.match(/Q\d{5}Q/g) ?? []).filter((word) => !once.includes(word))).toEqual([]);
      expect(markerStarts(redacted)).toBeLessThanOrEqual(markerStarts(once));
      expect(idLines(redacted)).toEqual(idLines(once));
    }
  });
});
