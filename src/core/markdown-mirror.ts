import { appendFileSync, mkdirSync } from 'fs';
import * as path from 'path';
import { filterMirrorHeaderValues } from './operations/credential-redaction.js';
import type { MemoryEvent } from './types.js';

const DEFAULT_NAMESPACE = 'default';
const DEFAULT_CATEGORY = 'uncategorized';

export function sanitizeSegment(input: unknown, fallback: string): string {
  const raw = String(input ?? '').trim().toLowerCase();
  const safe = raw
    .normalize('NFKD')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!safe || safe === '.' || safe === '..') return fallback;
  return safe;
}

function getCategorySegments(metadata: Record<string, unknown> | undefined, eventType: string): string[] {
  const raw = metadata?.categoryPath;
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.map((s) => sanitizeSegment(s, DEFAULT_CATEGORY));
  }
  const single = metadata?.category;
  if (typeof single === 'string' && single.trim()) {
    return [sanitizeSegment(single, DEFAULT_CATEGORY)];
  }
  return [sanitizeSegment(eventType, DEFAULT_CATEGORY)];
}

export function buildMirrorPath(rootDir: string, event: MemoryEvent): string {
  const metadata = event.metadata as Record<string, unknown> | undefined;
  const namespace = sanitizeSegment(metadata?.namespace, DEFAULT_NAMESPACE);
  const categories = getCategorySegments(metadata, event.eventType);

  const d = event.timestamp;
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');

  return path.join(rootDir, 'memory', namespace, ...categories, `${yyyy}-${mm}-${dd}.md`);
}

/** Characters a viewer or editor may end a line at. */
const LINE_END = /[\n\r\v\f\u0085\u2028\u2029]/;
const ESCAPES: Record<string, string> = {
  '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\v': '\\v', '\f': '\\f',
  '\u0085': '\\u0085', '\u2028': '\\u2028', '\u2029': '\\u2029'
};

/** A value on one line: its line ends escaped, and its backslashes, so that an escape reads as one. */
const oneLine = (value: string) =>
  LINE_END.test(value) ? value.replace(/[\\\n\r\v\f\u0085\u2028\u2029]/g, (c) => ESCAPES[c]) : value;

const HEADER_KEYS = ['id', 'type', 'session', 'category'];

/**
 * Each header value is written on its own line. A line end in one would write
 * lines that redact-credentials reads as entry structure: a `- ts:` header
 * with an id of its own, or a `content: |` block (#318). Imported events bring
 * their id and type as they are too.
 *
 * A value with no line end is written as it is, as before #318. When one
 * holds a line end, the values are filtered (see filterMirrorHeaderValues),
 * and the ones holding a line end are written escaped. Nothing reads the
 * values back.
 *
 * The id is never filtered: kept-file recovery finds entries by the id line,
 * and an id written as before #318 cannot then be the bytes of another. An id
 * is written as it is, escaped if it holds a line end, or masked whole when
 * the repair would change its line; a generated id (randomUUID, as the store
 * makes and imports bring) never is. An escaped id reads like one holding the
 * escape as text (`a\nb`), and a masked one reads `[PRIVATE]`; recovery adds
 * an entry whose id holds a backslash or a bracket again rather than take it
 * for another (a duplicate, not a loss).
 */
export function formatMirrorEntry(event: MemoryEvent): string {
  const category = Array.isArray((event.metadata as any)?.categoryPath)
    ? ((event.metadata as any).categoryPath as unknown[]).join('/')
    : String((event.metadata as any)?.category ?? event.eventType);

  const ts = `- ts: ${event.timestamp.toISOString()}`;
  const values = [event.id, event.eventType, event.sessionId, category].map(String);
  const headerOf = (written: string[]) => ['', ts, ...HEADER_KEYS.map((key, i) => `  ${key}: ${written[i]}`)];
  const [id, ...others] = values;
  const filtered = values.some((value) => LINE_END.test(value))
    ? filterMirrorHeaderValues(headerOf(values).join('\n'), id, others)
    : undefined;
  const written = filtered ? [filtered.id, ...filtered.values].map(oneLine) : values;

  return [
    ...headerOf(written),
    '  content: |',
    ...event.content.split('\n').map((line) => `    ${line}`)
  ].join('\n') + '\n';
}

export class MarkdownMirror {
  constructor(private readonly rootDir: string) {}

  async append(event: MemoryEvent): Promise<string> {
    const outPath = buildMirrorPath(this.rootDir, event);
    // Synchronous too, so the entry is on disk before SQLiteEventStore.append
    // resolves: a caller that removes or leaves the store right after never
    // races a pending directory creation.
    mkdirSync(path.dirname(outPath), { recursive: true });
    // Open and write in one step. redact-credentials replaces mirror files by
    // rename, and an entry written through a descriptor opened before the swap
    // but written after the run read the old file is lost (#267); an async
    // append waits on the event loop between the two.
    appendFileSync(outPath, formatMirrorEntry(event), 'utf8');
    return outPath;
  }
}
