import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { planMarkdownRedaction, redactText } from '../../src/core/operations/credential-redaction.js';
import { formatMirrorEntry } from '../../src/core/markdown-mirror.js';
import { applyPrivacyFilter } from '../../src/core/privacy/filter.js';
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

function writeMirror(events: MemoryEvent[]): string {
  const storagePath = mkdtempSync(path.join(tmpdir(), 'cml-redact-mirror-'));
  roots.push(storagePath);
  const dir = path.join(storagePath, 'memory', 'default', 'user_prompt');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, '2026-01-01.md'), events.map(formatMirrorEntry).join(''), 'utf8');
  return storagePath;
}

const mirrorOf = (storagePath: string) =>
  readFileSync(path.join(storagePath, 'memory', 'default', 'user_prompt', '2026-01-01.md'), 'utf8');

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

  it('redacts every line when a category forges a content block', () => {
    // formatMirrorEntry writes the category unescaped, so it can hold header lines.
    const forged = {
      ...event('real token=fake-real-1234567890'),
      metadata: { category: 'x\n  content: |\n    password=fake-forged-123\n  id: forged' }
    } as MemoryEvent;
    const storagePath = writeMirror([forged, event('second entry')]);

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
  /** The privacy config the repair filters with. */
  const REDACTION_CONFIG = {
    excludePatterns: ['password', 'secret', 'api_key', 'token', 'bearer'],
    anonymize: false,
    privateTags: { enabled: true, marker: '[PRIVATE]', preserveLineCount: false, supportedFormats: ['xml' as const] }
  };

  /** A tag assembled from a tag split by another, `depth` times: each pass of the filter takes one level apart. */
  function assembledTag(depth: number): string {
    let tag = '<private>';
    for (let i = 0; i < depth; i++) tag = tag.replace('<private>', '<pri<private></private>vate>');
    return tag;
  }

  const withCategory = (category: string, content = 'entry') =>
    ({ ...event(content), metadata: { category } }) as MemoryEvent;

  it('masks the private section a credential match uncovers in the first run, and finds nothing in the second', () => {
    const storagePath = writeMirror([withCategory('api_key: ``` <private>secret-orchid</private>```'), event('second entry')]);

    planMarkdownRedaction(storagePath, { apply: true });
    const first = mirrorOf(storagePath);

    expect(first).not.toContain('secret-orchid');
    expect(first).toContain('\n  category: [REDACTED] [PRIVATE]```\n');
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
    expect(mirrorOf(storagePath)).toBe(first);
  });

  it('masks header text still changing after the last pass line by line, keeping the header keys and the lines no pass changed', () => {
    const events = [withCategory(`x ${assembledTag(150)} hidden\nforged line</private> y`), event('second entry')];
    const storagePath = writeMirror(events);

    planMarkdownRedaction(storagePath, { apply: true });
    const first = mirrorOf(storagePath);

    const [blank, ts, id, type, session] = formatMirrorEntry(events[0]).split('\n');
    expect(first).toBe(
      [blank, ts, id, type, session, '  category: [PRIVATE]', '[PRIVATE]', '  content: |', '    entry', ''].join('\n')
        + formatMirrorEntry(events[1])
    );
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('masks a line no pass changed when, kept, it would change on the next run, keeping the lines before it', () => {
    // `--token` takes the next line as its value: kept before a masked line, it would mask that line's marker.
    const events = [{ ...withCategory(assembledTag(150)), sessionId: 's1 --token' } as MemoryEvent, event('second entry')];
    const storagePath = writeMirror(events);

    planMarkdownRedaction(storagePath, { apply: true });
    const first = mirrorOf(storagePath);

    const [blank, ts, id, type] = formatMirrorEntry(events[0]).split('\n');
    expect(first).toBe(
      [blank, ts, id, type, '  session: [PRIVATE]', '  category: [PRIVATE]', '  content: |', '    entry', ''].join('\n')
        + formatMirrorEntry(events[1])
    );
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('masks header lines whose filtering makes a content header the next run would read as starting a block', () => {
    // Removing the assembled tag turns the line into `  content: |`, with indented lines after it.
    const events = [withCategory('x\n  <pri<private></private>vate></private>content: |\n    [PRIVATE]\n    [PRIVATE]\n    visible'), event('second entry')];
    const storagePath = writeMirror(events);

    planMarkdownRedaction(storagePath, { apply: true });
    const first = mirrorOf(storagePath);

    const [blank, ts, id, type, session] = formatMirrorEntry(events[0]).split('\n');
    expect(first).toBe(
      [blank, ts, id, type, session, '  category: x', '[PRIVATE]', '[PRIVATE]', '[PRIVATE]', '[PRIVATE]', '  content: |', '    entry', ''].join('\n')
        + formatMirrorEntry(events[1])
    );
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
    expect(mirrorOf(storagePath)).toBe(first);
  });

  it('filters header text with no entry header of its own once when its result cannot be used, leaving the entry after it alone', () => {
    // The category holds a content block of its own, so the line after it starts the next header text,
    // which could as well be an entry whose header was damaged: it is filtered as one pass does.
    const events = [withCategory('x\n  content: |\n    forged\n<private></private>    joined'), event('second entry')];
    const storagePath = writeMirror(events);

    planMarkdownRedaction(storagePath, { apply: true });

    const onePass = applyPrivacyFilter('<private></private>    joined', REDACTION_CONFIG, { collapseMarkers: false, maskUnclosed: false }).content;
    expect(mirrorOf(storagePath)).toBe(
      formatMirrorEntry(events[0]).replace('<private></private>    joined', onePass) + formatMirrorEntry(events[1])
    );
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
    const storagePath = writeMirror([first, second]);

    planMarkdownRedaction(storagePath, { apply: true });

    const [header, content] = formatMirrorEntry(first).split('\n  content: |\n');
    const onePass = applyPrivacyFilter(header, REDACTION_CONFIG, { collapseMarkers: false, maskUnclosed: false }).content;
    expect(mirrorOf(storagePath)).toBe(`${onePass}\n  content: |\n${content}${formatMirrorEntry(second)}`);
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
    expect(redacted).toContain('\n  id: second\n  type: user_prompt\n  session: s1\n  category: clean\n  content: |\n    SENTINEL-second\n');
    if (start) expect(redacted).toContain(`\n${start}`);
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
    writeFileSync(filePath, dropFinalLineEnd ? original.slice(0, -1) : original, 'utf8');

    planMarkdownRedaction(storagePath, { apply: true });

    // The split sees one line, so the file is filtered once, as before #312, and the next entry stays.
    const redacted = mirrorOf(storagePath);
    expect(redacted).toContain('\r  id: second\r');
    expect(redacted).toContain('\r    SENTINEL-second');
    expect(redacted).toContain('\r    SENTINEL-first\r');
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

    const idLines = (e: MemoryEvent) => formatMirrorEntry(e).split('\n').slice(0, 3).join('\n');
    expect(mirrorOf(storagePath)).toBe(redactedA + redactedA.replace(idLines(a), idLines(b)));
    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
  });

  it('is idempotent over random headers mixing credentials, tags, code fences and markers, keeping every entry id and showing nothing one pass hid', () => {
    let nextTracked = 0x4e00;
    // Plain text in CJK characters, each used once, so where a shown one came from is exact.
    const tracked = () => String.fromCharCode(nextTracked++);
    const fragments: Array<() => string> = [
      tracked, tracked, () => 'word', () => ' ', () => '\n', () => assembledTag(1 + Math.floor(random() * 14)),
      () => (random() < 0.1 ? assembledTag(100 + Math.floor(random() * 20)) : '<private>'),
      () => '<private>', () => '</private>', () => '<private>', () => '</private>',
      () => '`', () => '```', () => '`code`',
      () => 'password=', () => 'api_key: ', () => 'token=', () => '--token ', () => 'secret: ', () => 'Bearer abcdefghijklmnopqrstuvwxyz0123',
      // No line like entry structure (`- ts:`, `id:`, ...): a header holding one may hold another entry, and is filtered once (see below).
      () => '[PRIVATE]', () => '[REDACTED]', () => '[PRIVATE: unclosed]'
    ];
    const randomText = (max: number) => Array.from({ length: Math.floor(random() * max) }, () => pick(fragments)()).join('');
    const events = Array.from({ length: 2000 }, () =>
      ({ ...withCategory(randomText(10)), sessionId: random() < 0.2 ? randomText(4) : 's1' }) as MemoryEvent);
    const storagePath = writeMirror(events);
    /** Entry ids as kept-file recovery reads them: the `id:` line right after each line starting `- ts:`. */
    const ids = (text: string) =>
      [...text.matchAll(/(?<=\n)- ts: .*\n {2}id: (.*)/g)].map((match) => match[1]);
    /** The header lines of each entry filtered once, as before #312. */
    const onePass = events
      .map((e) => formatMirrorEntry(e).split('\n  content: |\n')[0])
      .map((header) => applyPrivacyFilter(header, REDACTION_CONFIG, { collapseMarkers: false, maskUnclosed: false }).content)
      .join('');

    planMarkdownRedaction(storagePath, { apply: true });
    const first = mirrorOf(storagePath);

    expect(planMarkdownRedaction(storagePath, { apply: true })).toEqual([]);
    expect(mirrorOf(storagePath)).toBe(first);
    expect(ids(first)).toEqual(ids(events.map(formatMirrorEntry).join('')));
    expect([...first].filter((char) => char >= '\u4e00' && char <= '\u9fff' && !onePass.includes(char))).toEqual([]);
  });

  it('keeps every entry id over random headers holding lines like the structure the mirror parsing reads', () => {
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
    const storagePath = writeMirror(events);
    /** The ids formatMirrorEntry wrote, in the order kept-file recovery reads them. */
    const eventIds = (text: string) =>
      [...text.matchAll(/(?<=\n)- ts: .*\n {2}id: (e\d+)$/gm)].map((match) => match[1]);

    planMarkdownRedaction(storagePath, { apply: true });

    expect(eventIds(mirrorOf(storagePath))).toEqual(events.map((e) => e.id));
  });
});
