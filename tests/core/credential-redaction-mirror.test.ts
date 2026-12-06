import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { planMarkdownRedaction, redactText } from '../../src/core/operations/credential-redaction.js';
import { formatMirrorEntry } from '../../src/core/markdown-mirror.js';
import { applyPrivacyFilter } from '../../src/core/privacy/filter.js';
import type { MemoryEvent } from '../../src/core/types.js';
import { legacyMirrorEntry } from '../helpers/legacy-mirror-entry.js';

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

function writeMirrorText(text: string): string {
  const storagePath = mkdtempSync(path.join(tmpdir(), 'cml-redact-mirror-'));
  roots.push(storagePath);
  const dir = path.join(storagePath, 'memory', 'default', 'user_prompt');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, '2026-01-01.md'), text, 'utf8');
  return storagePath;
}

const writeMirror = (events: MemoryEvent[]) => writeMirrorText(events.map(formatMirrorEntry).join(''));
/** A mirror file written before #318, whose header values could add lines of their own. */
const writeLegacyMirror = (events: MemoryEvent[]) => writeMirrorText(events.map(legacyMirrorEntry).join(''));

const mirrorOf = (storagePath: string) =>
  readFileSync(path.join(storagePath, 'memory', 'default', 'user_prompt', '2026-01-01.md'), 'utf8');

/** The privacy config the repair filters with. */
const REDACTION_CONFIG = {
  excludePatterns: ['password', 'secret', 'api_key', 'token', 'bearer'],
  anonymize: false,
  privateTags: { enabled: true, marker: '[PRIVATE]', preserveLineCount: false, supportedFormats: ['xml' as const] }
};

/** What the mirror would hold had each event been written already redacted, as its row is. */
const redactedRows = (events: MemoryEvent[]) =>
  events.map((e) => formatMirrorEntry({ ...e, content: redactText(e.content) })).join('');

describe('planMarkdownRedaction on mirror entries', () => {
  it('keeps the next entry header on its own line when a credential ends an entry', () => {
    const events = [event('token=fake-value-1234567890'), event('second entry')];
    const storagePath = writeMirror(events);

    const changes = planMarkdownRedaction(storagePath, { apply: true });

    expect(changes).toHaveLength(1);
    const mirror = mirrorOf(storagePath);
    expect(mirror).toBe(redactedRows(events));
    expect(mirror).toContain('\n\n- ts: ');
    expect(mirror).not.toContain('fake-value');
  });

  it('keeps the indentation of the line after a private tag', () => {
    const events = [event('<private>hidden note</private> ok\nnext line\nlast line'), event('second entry')];
    const storagePath = writeMirror(events);

    planMarkdownRedaction(storagePath, { apply: true });

    const mirror = mirrorOf(storagePath);
    expect(mirror).toBe(redactedRows(events));
    expect(mirror).toContain('\n    last line\n');
    expect(mirror).not.toContain('hidden note');
  });

  it('matches row-by-row redaction across mixed entries', () => {
    const events = [
      event('first\npassword=fake-pass-123 trailing\n  indented line'),
      event('clean entry'),
      event('Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123\nafter'),
      event('end with api_key=fake-key-abcdef'),
      event('<private>a</private>\n<private>b</private>\nkept')
    ];
    const storagePath = writeMirror(events);

    planMarkdownRedaction(storagePath, { apply: true });

    expect(mirrorOf(storagePath)).toBe(redactedRows(events));
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('never lets an unclosed private tag swallow the entries after it', () => {
    const events = [event('<private>opened but never closed'), event('kept entry'), event('closing </private> here')];
    const storagePath = writeMirror(events);

    planMarkdownRedaction(storagePath, { apply: true });

    expect(mirrorOf(storagePath)).toContain('    kept entry\n');
  });

  it('redacts every line when a category written before #318 forges a content block', () => {
    // Written before #318, when a header value could hold header lines.
    const forged = {
      ...event('real token=fake-real-1234567890'),
      metadata: { category: 'x\n  content: |\n    password=fake-forged-123\n  id: forged' }
    } as MemoryEvent;
    const storagePath = writeLegacyMirror([forged, event('second entry')]);

    planMarkdownRedaction(storagePath, { apply: true });

    const mirror = mirrorOf(storagePath);
    expect(mirror).not.toContain('fake-forged');
    expect(mirror).not.toContain('fake-real');
    expect(mirror).toContain('\n\n- ts: ');
    expect(mirror).toContain('    second entry\n');
  });

  it('still redacts a file that is not in the mirror format, keeping its lines', () => {
    const storagePath = mkdtempSync(path.join(tmpdir(), 'cml-redact-mirror-'));
    roots.push(storagePath);
    const dir = path.join(storagePath, 'memory', 'notes');
    mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'free.md');
    writeFileSync(filePath, '## heading\ntoken=fake-value-1234567890\n  indented\n', 'utf8');

    const changes = planMarkdownRedaction(storagePath, { apply: true });

    expect(changes).toHaveLength(1);
    expect(readFileSync(filePath, 'utf8')).toBe('## heading\n[REDACTED]\n  indented\n');
  });
});

/**
 * Masking a header line can change what the next pass matches: a credential
 * match that takes a code fence uncovers the closing tag it hid. The lines
 * outside content blocks are filtered until nothing changes, so running the
 * repair again finds nothing to redact (#312).
 */
describe('planMarkdownRedaction on mirror header lines (#312)', () => {
  let seed = 312;
  function random(): number {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];

  /** A tag assembled from a tag split by another, `depth` times: each pass of the filter takes one level apart. */
  function assembledTag(depth: number): string {
    let tag = '<private>';
    for (let i = 0; i < depth; i++) tag = tag.replace('<private>', '<pri<private></private>vate>');
    return tag;
  }

  const withCategory = (category: string, content = 'entry') =>
    ({ ...event(content), metadata: { category } }) as MemoryEvent;

  const onePass = (text: string) =>
    applyPrivacyFilter(text, REDACTION_CONFIG, { collapseMarkers: false, maskUnclosed: false }).content;

  /** What the repair made of a mirror text before #312: each header text filtered once, each content block as a row. */
  function redactedOnce(text: string): string {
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

  it('masks the private section a credential match uncovers in the first run, and finds nothing in the second', () => {
    const storagePath = writeMirror([withCategory('api_key: ``` <private>secret-orchid</private>```'), event('second entry')]);

    planMarkdownRedaction(storagePath, { apply: true });
    const first = mirrorOf(storagePath);

    expect(first).not.toContain('secret-orchid');
    expect(first).toContain('\n  category: [REDACTED] [PRIVATE]```\n');
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
    expect(mirrorOf(storagePath)).toBe(first);
  });

  // Header text whose filtered result cannot be used is filtered once, as before #312, rather than masked line by
  // line: nothing in the text shows where its own entry ends (see the CR, CRLF and empty content block cases
  // below), and masking past it took other entries. The next run may change such text again. The cases below
  // were masked line by line before (#313 and the cross review of #320), hence the changed expectations.

  it('filters header text still changing after the last pass once, as before #312', () => {
    const events = [withCategory(`x ${assembledTag(150)} hidden\nforged line</private> y`), event('second entry')];
    const storagePath = writeLegacyMirror(events);
    const original = mirrorOf(storagePath);

    planMarkdownRedaction(storagePath, { apply: true });

    expect(mirrorOf(storagePath)).toBe(redactedOnce(original));
  });

  it('filters header text that does not settle once, whatever `--token` at the end of a line takes as its value', () => {
    // `--token` takes the next line as its value.
    const events = [{ ...withCategory(assembledTag(150)), sessionId: 's1 --token' } as MemoryEvent, event('second entry')];
    const storagePath = writeMirror(events);
    const original = mirrorOf(storagePath);

    planMarkdownRedaction(storagePath, { apply: true });

    expect(mirrorOf(storagePath)).toBe(redactedOnce(original));
  });

  it('filters header text once when its settled result would split differently on the next run', () => {
    // Removing the assembled tag turns the line into `  content: |`, with indented lines after it.
    const events = [withCategory('x\n  <pri<private></private>vate></private>content: |\n    [PRIVATE]\n    [PRIVATE]\n    visible'), event('second entry')];
    const storagePath = writeLegacyMirror(events);
    const original = mirrorOf(storagePath);

    planMarkdownRedaction(storagePath, { apply: true });

    expect(mirrorOf(storagePath)).toBe(redactedOnce(original));
  });

  it('filters header text once when its settled result would join the content block before it', () => {
    // The category holds a content block of its own, so the line after it starts the next header text.
    const events = [withCategory('x\n  content: |\n    forged\n<private></private>    joined'), event('second entry')];
    const storagePath = writeLegacyMirror(events);
    const original = mirrorOf(storagePath);

    planMarkdownRedaction(storagePath, { apply: true });

    expect(mirrorOf(storagePath)).toBe(redactedOnce(original));
  });

  it('leaves the entries after a header alone in a file with CRLF line ends, whose content headers the split does not see', () => {
    const first = { ...withCategory('hidden</private>', 'SENTINEL-first'), sessionId: '<private>' } as MemoryEvent;
    const second = { ...event('SENTINEL-second'), id: 'second' } as MemoryEvent;
    const storagePath = writeMirror([first, second]);
    const filePath = path.join(storagePath, 'memory', 'default', 'user_prompt', '2026-01-01.md');
    writeFileSync(filePath, mirrorOf(storagePath).replace(/\n/g, '\r\n'), 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });
    const redacted = mirrorOf(storagePath);

    // As one pass of the filter leaves it: the private section goes, the next entry stays.
    expect(redacted).toBe(formatMirrorEntry(first).replace(/\n {2}session: [^\n]*\n {2}category: [^\n]*/, '\n  session: [PRIVATE]').replace(/\n/g, '\r\n')
      + formatMirrorEntry(second).replace(/\n/g, '\r\n'));
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
    expect(mirrorOf(storagePath)).toBe(redacted);
  });

  it('filters a header holding a line like an entry header once when its result cannot be used, leaving the entries after it as one pass does', () => {
    // A `- ts:` line could start another entry: masking from the changed line on could reach it.
    const first = withCategory(`${assembledTag(150)}\n\n- ts: forged\n  id: forged`);
    const second = { ...event('SENTINEL-second'), id: 'second' } as MemoryEvent;
    const storagePath = writeLegacyMirror([first, second]);

    const original = mirrorOf(storagePath);

    planMarkdownRedaction(storagePath, { apply: true });

    expect(mirrorOf(storagePath)).toBe(redactedOnce(original));
  });

  it.each([
    ['- TS: '],
    ['- Ts: '],
    ['-  ts: '],
    ['-\tts: '],
    ['- ts : '],
    ['']
  ])('leaves the next entry alone when an empty content block joins its header, starting %j, to the header before it', (start) => {
    // A content header with no indented line after it is no block, so both headers are one text.
    const first = { ...withCategory('hidden</private>'), sessionId: '<private>' } as MemoryEvent;
    const second = { ...withCategory('clean', 'SENTINEL-second'), id: 'second' } as MemoryEvent;
    const storagePath = writeMirror([]);
    const filePath = path.join(storagePath, 'memory', 'default', 'user_prompt', '2026-01-01.md');
    const emptied = formatMirrorEntry(first).replace('\n  content: |\n    entry\n', '\n  content: |\n');
    const restarted = formatMirrorEntry(second).replace(/- ts: [^\n]*\n/, (line) => (start ? line.replace('- ts: ', start) : ''));
    writeFileSync(filePath, emptied + restarted, 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    const redacted = mirrorOf(storagePath);
    expect(redacted).toBe(redactedOnce(emptied + restarted));
    expect(redacted).toContain('\n  id: second\n  type: user_prompt\n  session: s1\n  category: clean\n  content: |\n    SENTINEL-second\n');
  });

  it.each([
    ['an entry missing its type and content header, followed by one holding only them', [
      '', '- ts: 2026-01-01T00:00:00.000Z', '  id: first', '  session: <private>', '  category: hidden</private>',
      '', '  type: other-entry', '  content: |', '    SENTINEL-second', ''
    ], '  type: other-entry'],
    ['an entry missing its content header, followed by one starting `  i d:`', [
      '', '- ts: 2026-01-01T00:00:00.000Z', '  id: first', '  type: user_prompt', '  session: <private>', '  category: hidden</private>',
      '', '  i d: second', '  content: |', '    SENTINEL-second', ''
    ], '  i d: second'],
    ['an entry missing its content header, followed by one starting `  i\\u00a0d:`', [
      '', '- ts: 2026-01-01T00:00:00.000Z', '  id: first', '  type: user_prompt', '  session: <private>', '  category: hidden</private>',
      '', '  i\u00a0d: second', '  content: |', '    SENTINEL-second', ''
    ], '  i\u00a0d: second']
  ])('leaves the next entry as one pass leaves it after %s', (_, lines, kept) => {
    const storagePath = writeMirror([]);
    const filePath = path.join(storagePath, 'memory', 'default', 'user_prompt', '2026-01-01.md');
    const original = lines.join('\n');
    writeFileSync(filePath, original, 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    const redacted = mirrorOf(storagePath);
    expect(redacted).toBe(redactedOnce(original));
    expect(redacted).toContain(`\n${kept}\n`);
    expect(redacted).toContain('\n    SENTINEL-second\n');
  });

  it.each([
    ['with', false],
    ['without', true]
  ])('leaves the next entry alone in a file with CR line ends only, %s a final line end, whose header does not settle', (_, dropFinalLineEnd) => {
    const first = withCategory(assembledTag(150), 'SENTINEL-first');
    const second = { ...withCategory('clean', 'SENTINEL-second'), id: 'second' } as MemoryEvent;
    const crOnly = (e: MemoryEvent) => formatMirrorEntry(e).replace(/\n/g, '\r');
    const storagePath = writeMirror([]);
    const filePath = path.join(storagePath, 'memory', 'default', 'user_prompt', '2026-01-01.md');
    const original = crOnly(first) + crOnly(second);
    const readOriginal = dropFinalLineEnd ? original.slice(0, -1) : original;
    writeFileSync(filePath, readOriginal, 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    // Split at `\n` alone, the file is one line, filtered once as before #312. Split into entries, that result's
    // header, still not settled, is filtered once more, and the next entry stays.
    const redacted = mirrorOf(storagePath);
    expect(redacted).toBe(redactedOnce(redactedOnce(readOriginal)));
    expect(redacted).toContain('\r  id: second\r');
    expect(redacted).toContain('\r    SENTINEL-second');
    expect(redacted).toContain('\r    SENTINEL-first\r');
  });

  it.each([
    ['CRLF', '\r\n'],
    ['CR', '\r']
  ])('leaves the next entry in a file with %s line ends as one pass leaves it, though split into entries it would change its id', (_, lineEnd) => {
    // Split at `\n` alone, the file is one text, and the code span the first entry opens hides a private section of
    // the next entry's id from the pass. Split into entries, that section is masked, changing the id line that
    // kept-file recovery looks the entry up by.
    const events = [withCategory('api_key: ```'), { ...event('plain content```'), id: 'second<private>-suffix</private>' } as MemoryEvent];
    const storagePath = writeMirror([]);
    const filePath = path.join(storagePath, 'memory', 'default', 'user_prompt', '2026-01-01.md');
    const original = events.map(formatMirrorEntry).join('').replace(/\n/g, lineEnd);
    writeFileSync(filePath, original, 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    expect(mirrorOf(storagePath)).toBe(redactedOnce(original));
  });

  it.each([
    ['CRLF', '\r\n'],
    ['CR', '\r']
  ])('masks a private section of the next entry in a file with %s line ends as its row, which one pass over the whole file left in a code span', (_, lineEnd) => {
    const events = [withCategory('api_key: ```'), { ...event('<private>INNOCENT</private>```'), id: 'second' } as MemoryEvent];
    const storagePath = writeMirror([]);
    const filePath = path.join(storagePath, 'memory', 'default', 'user_prompt', '2026-01-01.md');
    const lf = events.map(formatMirrorEntry).join('');
    writeFileSync(filePath, lf.replace(/\n/g, lineEnd), 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    // Split into entries, the file shows no text that one pass hid: as the LF file, its line ends kept.
    expect(mirrorOf(storagePath)).toBe(redactedOnce(lf).replace(/\n/g, lineEnd));
    expect(mirrorOf(storagePath)).not.toContain('INNOCENT');
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('filters header text once when settling would change a line like an id, which kept-file recovery looks entries up by', () => {
    // The empty content block makes both headers one text, and the closing code fence in the next category lets a
    // further pass mask the private section in the next id that the first pass left inside a code span.
    const first = withCategory('api_key: ```');
    const second = { ...withCategory('x```', 'SENTINEL-second'), id: 'second<private>-suffix</private>' } as MemoryEvent;
    const storagePath = writeMirror([]);
    const filePath = path.join(storagePath, 'memory', 'default', 'user_prompt', '2026-01-01.md');
    const original = formatMirrorEntry(first).replace('\n  content: |\n    entry\n', '\n  content: |\n') + formatMirrorEntry(second);
    writeFileSync(filePath, original, 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    const redacted = mirrorOf(storagePath);
    expect(redacted).toBe(redactedOnce(original));
    expect(redacted).toContain('\n  id: second<private>-suffix</private>\n');
  });

  it('adds an entry whose header did not settle only once when a re-run recovers an old file, finding it by its id', () => {
    const category = `x ${assembledTag(150)} hidden`;
    const [a, b] = [withCategory(category), withCategory(category)];
    const storagePath = writeMirror([a]);
    planMarkdownRedaction(storagePath, { apply: true });
    const redactedA = mirrorOf(storagePath);
    // What a run that could not put the old file back leaves: the copy holds `a` only.
    const filePath = path.join(storagePath, 'memory', 'default', 'user_prompt', '2026-01-01.md');
    writeFileSync(`${filePath}.0b5e6f7a-1c2d-4e3f-8a9b-0c1d2e3f4a5b.old`, formatMirrorEntry(a) + formatMirrorEntry(b), 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    // The header does not settle, so each run filters it once more (see above), and the test cannot pin the text:
    // what holds is that `a` is found by its id and `b` is added, each once.
    expect(redactedA).toContain(`\n  id: ${a.id}\n`);
    expect([...mirrorOf(storagePath).matchAll(/\n {2}id: (\S+)\n/g)].map((match) => match[1])).toEqual([a.id, b.id]);
  });

  it('is idempotent over random headers, written before #318, mixing credentials, tags, code fences and markers, keeping every entry id and showing nothing one pass hid', () => {
    let nextTracked = 0x4e00;
    // Plain text in CJK characters, each used once, so where a shown one came from is exact.
    const tracked = () => String.fromCharCode(nextTracked++);
    const fragments: Array<() => string> = [
      // No tag split too deep to take apart in 100 passes: header text that does not settle is filtered once, as
      // before #312, and may change again (see above).
      tracked, tracked, () => 'word', () => ' ', () => '\n', () => assembledTag(1 + Math.floor(random() * 14)),
      () => '<private>', () => '</private>', () => '<private>', () => '</private>',
      () => '`', () => '```', () => '`code`',
      () => 'password=', () => 'api_key: ', () => 'token=', () => '--token ', () => 'secret: ', () => 'Bearer abcdefghijklmnopqrstuvwxyz0123',
      // No line like entry structure (`- ts:`, `id:`, ...): a header holding one may hold another entry, and is filtered once (see below).
      () => '[PRIVATE]', () => '[REDACTED]', () => '[PRIVATE: unclosed]'
    ];
    const randomText = (max: number) => Array.from({ length: Math.floor(random() * max) }, () => pick(fragments)()).join('');
    const events = Array.from({ length: 2000 }, () =>
      // The session stays plain: a private section opened in it takes the `category:` line, the text then
      // settles into another structure, and is filtered once (see above).
      withCategory(randomText(10)));
    const storagePath = writeLegacyMirror(events);
    /** Entry ids as kept-file recovery reads them: the `id:` line right after each line starting `- ts:`. */
    const ids = (text: string) =>
      [...text.matchAll(/(?<=\n)- ts: .*\n {2}id: (.*)/g)].map((match) => match[1]);
    /** The header lines of each entry filtered once, as before #312. */
    const onePass = events
      .map((e) => legacyMirrorEntry(e).split('\n  content: |\n')[0])
      .map((header) => applyPrivacyFilter(header, REDACTION_CONFIG, { collapseMarkers: false, maskUnclosed: false }).content)
      .join('');

    planMarkdownRedaction(storagePath, { apply: true });
    const first = mirrorOf(storagePath);

    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
    expect(mirrorOf(storagePath)).toBe(first);
    expect(ids(first)).toEqual(ids(events.map(legacyMirrorEntry).join('')));
    expect([...first].filter((char) => char >= '\u4e00' && char <= '\u9fff' && !onePass.includes(char))).toEqual([]);
  });

  it('keeps every entry id over random headers, written before #318, holding lines like the structure the mirror parsing reads', () => {
    // Such headers may hold other entries, so they are filtered once when their result cannot be used,
    // and a second run may change them again: what holds is that no entry is lost.
    const fragments: Array<() => string> = [
      () => 'word', () => ' ', () => '\n', () => '\n', () => '    ', () => '  content: |', () => '  content: |\n    ',
      () => '  id: ', () => '  session: ', () => '  category: ',
      () => '<private></private>', () => '<pri<private></private>vate>', () => '<private>', () => '</private>',
      () => assembledTag(1 + Math.floor(random() * 14)), () => (random() < 0.1 ? assembledTag(100 + Math.floor(random() * 20)) : '`'),
      () => '```', () => '--token ', () => 'token=', () => 'api_key: ', () => '[PRIVATE]', () => '[REDACTED]'
    ];
    const randomText = (max: number) => Array.from({ length: Math.floor(random() * max) }, () => pick(fragments)()).join('');
    const events = Array.from({ length: 2000 }, () =>
      ({ ...withCategory(randomText(12)), sessionId: random() < 0.3 ? randomText(6) : 's1' }) as MemoryEvent);
    const storagePath = writeLegacyMirror(events);
    /** The ids the writer wrote, in the order kept-file recovery reads them. */
    const eventIds = (text: string) =>
      [...text.matchAll(/(?<=\n)- ts: .*\n {2}id: (e\d+)$/gm)].map((match) => match[1]);

    planMarkdownRedaction(storagePath, { apply: true });

    expect(eventIds(mirrorOf(storagePath))).toEqual(events.map((e) => e.id));
  });
});

/**
 * Header values hold no line break once written (#318), so what a session or
 * category spells cannot add an entry, an id or a content block to the file.
 */
describe('planMarkdownRedaction on mirror headers written on one line (#318)', () => {
  const forgedCategory = 'x\n\n- ts: 2026-01-01T00:00:00.000Z\n  id: other-event\n  content: |\n    password=fake-forged-123';
  /** Entry ids as kept-file recovery reads them: the `id:` line right after each line starting `- ts:`. */
  const ids = (text: string) => [...text.matchAll(/(?<=\n)- ts: .*\n {2}id: (.*)/g)].map((match) => match[1]);
  const filePathOf = (storagePath: string) => path.join(storagePath, 'memory', 'default', 'user_prompt', '2026-01-01.md');

  it('keeps an entry a session or category spells inside its header', () => {
    const events = [
      { ...event('real token=fake-real-1234567890'), sessionId: 's1\n  category: forged', metadata: { category: forgedCategory } } as MemoryEvent,
      event('second entry')
    ];
    const storagePath = writeMirror(events);

    planMarkdownRedaction(storagePath, { apply: true });

    const mirror = mirrorOf(storagePath);
    expect(mirror).toBe(redactedRows(events));
    expect(ids(mirror)).toEqual(events.map((e) => e.id));
    expect(mirror.match(/^ {2}content: \|$/gm)).toHaveLength(2);
    expect(mirror).not.toMatch(/fake-(real|forged)/);
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('redacts a file holding entries written before #318 and after it', () => {
    const legacy = { ...event('legacy token=fake-legacy-1234567890'), metadata: { category: forgedCategory } } as MemoryEvent;
    const current = { ...event('current token=fake-current-1234567890'), metadata: { category: forgedCategory } } as MemoryEvent;
    const last = event('last entry');
    const storagePath = writeMirrorText(legacyMirrorEntry(legacy) + formatMirrorEntry(current) + formatMirrorEntry(last));

    planMarkdownRedaction(storagePath, { apply: true });

    const mirror = mirrorOf(storagePath);
    // The legacy entry still spells `other-event`; the current one writes it on its category line.
    expect(ids(mirror)).toEqual([legacy.id, 'other-event', current.id, last.id]);
    expect(mirror).toContain(redactedRows([current]));
    expect(mirror.endsWith('\n    last entry\n')).toBe(true);
    expect(mirror).not.toMatch(/fake-(legacy|current|forged)/);
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('recovers an old file entry by entry, with no entry for the id a category spells', () => {
    const a = event('first entry');
    const b = { ...event('second token=fake-b-1234567890'), metadata: { category: forgedCategory } } as MemoryEvent;
    const storagePath = writeMirror([a]);
    // What a run that could not put the old file back leaves: the copy holds `a` only.
    writeFileSync(`${filePathOf(storagePath)}.0b5e6f7a-1c2d-4e3f-8a9b-0c1d2e3f4a5b.old`, formatMirrorEntry(a) + formatMirrorEntry(b), 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    expect(mirrorOf(storagePath)).toBe(redactedRows([a, b]));
    expect(ids(mirrorOf(storagePath))).toEqual([a.id, b.id]);
  });

  it('masks a credential option that only filtering the value until it settles spells, as the repair of a file from before #318 does', () => {
    // One pass leaves `--tok<private></private>en`: written on one line, the option is no longer followed by
    // whitespace once the repair removes the tag, and its value stayed (cross review of #318).
    const session = '--tok<pri<private></private>vate></private>en\nfake-SECRET-1234567890';
    const events = [{ ...event('entry'), sessionId: session } as MemoryEvent, event('second entry')];
    const storagePath = writeMirror(events);
    const legacyPath = writeLegacyMirror(events);

    planMarkdownRedaction(storagePath, { apply: true });
    planMarkdownRedaction(legacyPath, { apply: true });

    expect(mirrorOf(legacyPath)).not.toContain('fake-SECRET');
    expect(mirrorOf(storagePath)).not.toContain('fake-SECRET');
    expect(mirrorOf(storagePath)).toContain('\n  session: --token\\n[REDACTED]\n');
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('recovers an old file entry, written before #318, whose id differs from a current one only in its backslashes', () => {
    // Doubling the backslashes of every value made `e\1` written now the bytes of `e\\1` written before (cross review of #318).
    const current = { ...event('same entry'), id: 'e\\1' } as MemoryEvent;
    const legacy = { ...current, id: 'e\\\\1' } as MemoryEvent;
    const storagePath = writeMirror([current]);
    writeFileSync(`${filePathOf(storagePath)}.0b5e6f7a-1c2d-4e3f-8a9b-0c1d2e3f4a5b.old`, formatMirrorEntry(current) + legacyMirrorEntry(legacy), 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    // An id holding a backslash may stand for more than one, so the current entry is added again: a duplicate, not a loss.
    expect(ids(mirrorOf(storagePath))).toEqual([current.id, current.id, legacy.id]);
  });

  it('recovers each entry of an old file whose header was masked whole, entries alike but for their generated ids', () => {
    // A header too long to filter is masked whole; masking the ids too made two entries the same bytes, and
    // recovery took the second for the first (recheck of #318).
    const legacy = { ...event('legacy entry'), id: randomUUID() } as MemoryEvent;
    const alike = (id: string) => ({ ...event('same entry'), id, timestamp: new Date('2026-01-02T00:00:00.000Z'), metadata: { category: `notes\n${'x'.repeat(5000)}` } }) as MemoryEvent;
    const [a, b] = [alike(randomUUID()), alike(randomUUID())];
    const storagePath = writeMirrorText(legacyMirrorEntry(legacy) + formatMirrorEntry(a));
    writeFileSync(`${filePathOf(storagePath)}.0b5e6f7a-1c2d-4e3f-8a9b-0c1d2e3f4a5b.old`, legacyMirrorEntry(legacy) + formatMirrorEntry(a) + formatMirrorEntry(b), 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    expect(ids(mirrorOf(storagePath))).toEqual([legacy.id, a.id, b.id]);
    expect(readdirSync(path.dirname(filePathOf(storagePath)))).toEqual(['2026-01-01.md']);
  });

  it('recovers an old file entry, written before #318, whose id a filtered id written now would have read as', () => {
    // Filtering ids turned `a<private></private>b` into `ab`, the bytes of another entry's id (recheck 2 of #318).
    const at = new Date('2026-01-02T00:00:00.000Z');
    const current = { ...event('same entry'), id: 'a<private></private>b', timestamp: at, metadata: { category: 'notes\nmore' } } as MemoryEvent;
    const legacy = { ...current, id: 'ab', metadata: { category: String.raw`notes\nmore` } } as MemoryEvent;
    const storagePath = writeMirror([current]);
    writeFileSync(`${filePathOf(storagePath)}.0b5e6f7a-1c2d-4e3f-8a9b-0c1d2e3f4a5b.old`, legacyMirrorEntry(legacy), 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    expect(ids(mirrorOf(storagePath))).toEqual(['[PRIVATE]', 'ab']);
  });

  it.each([
    ['an id holding a space', '<private>a b</private>', (text: string) => text],
    ['an id line ending in CRLF', '<private>ab</private>', (text: string) => text.replace(/\n/g, '\r\n')]
  ])('recovers an old file entry, written before #318, whose id recovery cannot read: %s', (_case, legacyId, lineEnds) => {
    // Its id unread, the entry counted as held once its redacted text was in the current file, where an entry
    // written now with a masked id read the same, and it was dropped (recheck 3 of #318).
    const at = new Date('2026-01-02T00:00:00.000Z');
    const current = { ...event('same entry'), id: '<private>cd</private>', timestamp: at, metadata: { category: 'notes\nmore' } } as MemoryEvent;
    const legacy = { ...current, id: legacyId, metadata: { category: String.raw`notes\nmore` } } as MemoryEvent;
    const storagePath = writeMirrorText(lineEnds(formatMirrorEntry(current)));
    writeFileSync(`${filePathOf(storagePath)}.0b5e6f7a-1c2d-4e3f-8a9b-0c1d2e3f4a5b.old`, lineEnds(legacyMirrorEntry(legacy)), 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    expect(mirrorOf(storagePath).match(/^- ts: /gm)).toHaveLength(2);
    expect(readdirSync(path.dirname(filePathOf(storagePath)))).toEqual(['2026-01-01.md']);
  });

  it('masks the end of an id line through a private section a later header value closes, as the repair of a file from before #318 does', () => {
    const events = [
      { ...event('entry'), id: 'e-open<private>fake-ID-SECRET', sessionId: 's1</private>', metadata: { category: 'notes\nmore' } } as MemoryEvent,
      event('second entry')
    ];
    const storagePath = writeMirror(events);
    const legacyPath = writeLegacyMirror(events);

    planMarkdownRedaction(storagePath, { apply: true });
    planMarkdownRedaction(legacyPath, { apply: true });

    expect(mirrorOf(legacyPath)).not.toContain('fake-ID-SECRET');
    expect(mirrorOf(storagePath)).not.toContain('fake-ID-SECRET');
  });

  it('recovers the entry after one written before #318 whose header forged an entry, the content block kept with its header', () => {
    // The forged `- ts:` line cut the old entry in two, its content block in the second piece. Added apart, the
    // first piece had no content block, the next entry's header joined its text, and the private section its id
    // opened took that entry's id line.
    const at = new Date('2026-01-02T00:00:00.000Z');
    const forging = { ...event('same entry'), id: '<private>--token\n', timestamp: at, metadata: { category: '\n- ts: x\n  id: forged' } } as MemoryEvent;
    const next = { ...event('same entry'), id: randomUUID(), timestamp: at, metadata: { category: '[PRIVATE]</private>\u2028<private>' } } as MemoryEvent;
    const storagePath = writeMirrorText(legacyMirrorEntry(forging));
    writeFileSync(`${filePathOf(storagePath)}.0b5e6f7a-1c2d-4e3f-8a9b-0c1d2e3f4a5b.old`, legacyMirrorEntry(forging) + formatMirrorEntry(next), 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    expect(mirrorOf(storagePath)).toContain(`\n  id: ${next.id}\n`);
  });

  it('keeps an escaped header value whole when the repair masks the key before it', () => {
    // The unclosed tag stays through filtering, and `--token` ending the session takes the next line's key.
    const events = [
      { ...event('entry'), sessionId: 's1 --token', metadata: { category: 'C:\\dir\n<private>note' } } as MemoryEvent,
      event('second entry')
    ];
    const storagePath = writeMirror(events);
    const written = mirrorOf(storagePath);

    planMarkdownRedaction(storagePath, { apply: true });

    const mirror = mirrorOf(storagePath);
    expect(written).toContain('\n  category: C:\\\\dir\\n<private>note\n');
    expect(mirror).toBe(written.replace('\n  category: ', '\n  [REDACTED] '));
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('keeps every entry, its id and its content over random header values holding line breaks and structure, showing nothing one pass hid', () => {
    let seed = 318;
    const random = () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let nextTracked = 0x4e00;
    // Plain text in CJK characters, each used once, so where a shown one came from is exact.
    const tracked = () => String.fromCharCode(nextTracked++);
    const fragments: Array<() => string> = [
      tracked, tracked, () => 'word', () => ' ', () => '\n', () => '\r\n', () => '\r', () => '\\', () => '\\n',
      () => '\n- ts: 2026-01-01T00:00:00.000Z', () => '\n  id: forged', () => '  content: |\n    ', () => '\n  category: ',
      () => '<private>', () => '</private>', () => '<pri<private></private>vate>', () => '`', () => '```',
      () => 'password=', () => 'api_key: ', () => 'token=', () => '--token ', () => '--token\n', () => 'Bearer\nabcdefghijklmnopqrstuvwxyz0123',
      () => '[PRIVATE]', () => '[REDACTED]'
    ];
    const randomText = (max: number) =>
      Array.from({ length: Math.floor(random() * max) }, () => fragments[Math.floor(random() * fragments.length)]()).join('');
    const events = Array.from({ length: 2000 }, (_, k) => ({
      ...event(`SENTINEL-${k}`),
      sessionId: random() < 0.3 ? randomText(6) : 's1',
      metadata: { category: randomText(12) }
    }) as MemoryEvent);
    const storagePath = writeMirror(events);
    const written = mirrorOf(storagePath);
    /** The header lines of each entry filtered once, as before #312. */
    const onePass = events
      .map((e) => formatMirrorEntry(e).split('\n  content: |\n')[0])
      .map((header) => applyPrivacyFilter(header, REDACTION_CONFIG, { collapseMarkers: false, maskUnclosed: false }).content)
      .join('');

    planMarkdownRedaction(storagePath, { apply: true });

    const mirror = mirrorOf(storagePath);
    expect(written.match(/^- ts: /gm)).toHaveLength(events.length);
    expect(ids(mirror)).toEqual(events.map((e) => e.id));
    expect(mirror.match(/^ {2}content: \|\n {4}SENTINEL-\d+$/gm)).toEqual(events.map((_, k) => `  content: |\n    SENTINEL-${k}`));
    expect(mirror).not.toContain('\r');
    expect([...mirror].filter((char) => char >= '\u4e00' && char <= '\u9fff' && !onePass.includes(char))).toEqual([]);
  });

  it('shows nothing, over random header values, that the repair of the same entries written before #318 hid', () => {
    let seed = 3181;
    const random = () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let nextTracked = 0x4e00;
    // Plain text in CJK characters, each used once, so where a shown one came from is exact.
    const tracked = () => String.fromCharCode(nextTracked++);
    const fragments: Array<() => string> = [
      tracked, tracked, tracked, () => 'word', () => ' ', () => '\n', () => '\r\n', () => '\u2028', () => '\\',
      () => '\n- ts: x', () => '\n  id: forged', () => '\n  content: |\n    ', () => '\n  category: ',
      () => '<private>', () => '</private>', () => '<pri<private></private>vate>', () => '`', () => '```',
      () => 'password=', () => 'api_key: ', () => '--token ', () => '--token\n', () => '--tok<pri<private></private>vate></private>en\n',
      () => 'Bearer\nabcdefghijklmnopqrstuvwxyz0123', () => 'https://example.test/a\n', () => '[PRIVATE]', () => '[REDACTED]'
    ];
    const randomText = (max: number) =>
      Array.from({ length: Math.floor(random() * max) }, () => fragments[Math.floor(random() * fragments.length)]()).join('');
    const events = Array.from({ length: 2000 }, () => ({
      ...event('entry'),
      sessionId: random() < 0.5 ? randomText(6) : 's1',
      metadata: { category: randomText(12) }
    }) as MemoryEvent);
    const storagePath = writeMirror(events);
    const legacyPath = writeLegacyMirror(events);

    planMarkdownRedaction(storagePath, { apply: true });
    planMarkdownRedaction(legacyPath, { apply: true });

    const legacy = mirrorOf(legacyPath);
    expect([...mirrorOf(storagePath)].filter((char) => char >= '\u4e00' && char <= '\u9fff' && !legacy.includes(char))).toEqual([]);
    expect(ids(mirrorOf(storagePath))).toEqual(events.map((e) => e.id));
  });

  it('shows nothing, over random ids and header values, that the repair of the same entries written before #318 hid', () => {
    let seed = 3182;
    const random = () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let nextTracked = 0x4e00;
    // Plain text in CJK characters, each used once, so where a shown one came from is exact.
    const tracked = () => String.fromCharCode(nextTracked++);
    const fragments: Array<() => string> = [
      tracked, tracked, tracked, () => 'word', () => ' ', () => '\n', () => '\r\n', () => '\u2028', () => '\\',
      () => '\n- ts: x', () => '\n  id: forged', () => '\n  content: |\n    ', () => '\n  category: ',
      () => '<private>', () => '</private>', () => '<pri<private></private>vate>', () => '`', () => '```',
      () => 'password=', () => 'api_key: ', () => '--token ', () => '--token\n', () => '--tok<pri<private></private>vate></private>en\n',
      () => 'Bearer\nabcdefghijklmnopqrstuvwxyz0123', () => 'https://example.test/a\n', () => '[PRIVATE]', () => '[REDACTED]'
    ];
    const randomText = (max: number) =>
      Array.from({ length: Math.floor(random() * max) }, () => fragments[Math.floor(random() * fragments.length)]()).join('');
    const events = Array.from({ length: 2000 }, () => ({
      ...event('entry'),
      ...(random() < 0.3 ? { id: `e${n}${randomText(5)}` } : {}),
      sessionId: random() < 0.5 ? randomText(6) : 's1',
      metadata: { category: randomText(12) }
    }) as MemoryEvent);
    const storagePath = writeMirror(events);
    const legacyPath = writeLegacyMirror(events);

    planMarkdownRedaction(storagePath, { apply: true });
    planMarkdownRedaction(legacyPath, { apply: true });

    const legacy = mirrorOf(legacyPath);
    expect([...mirrorOf(storagePath)].filter((char) => char >= '\u4e00' && char <= '\u9fff' && !legacy.includes(char))).toEqual([]);
    expect(mirrorOf(storagePath).match(/^- ts: /gm)).toHaveLength(events.length);
  });
});
