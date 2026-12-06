/**
 * Retroactive credential redaction for an already-populated store.
 *
 * The ingest-side fix stops new leaks, but everything written before it stays
 * in place. A partial scrub is worse than none — it reads as "cleaned" while
 * copies survive elsewhere — so this covers every place a prompt's text is
 * duplicated:
 *
 * - `events.content`
 * - `memory_helpfulness.query_preview` and `injected_content`
 * - `retrieval_traces.query_text` and `raw_query_text`
 * - the markdown mirror under `<storage>/memory/`
 * - the Lance vector store, which keeps the source text alongside the embedding
 *
 * Vectors cannot be edited in place, so affected events are deleted from the
 * vector store and re-queued for embedding; the next embedding pass rebuilds
 * them from the redacted SQLite content.
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { sqliteAll, sqliteRun, type SQLiteDatabase } from '../sqlite-wrapper.js';
import { applyPrivacyFilter } from '../privacy/filter.js';
import { sanitizeGovernanceAuditValue, writeGovernanceAuditEntrySync } from './governance-audit.js';
import type { Config } from '../types.js';

const REDACTION_PRIVACY_CONFIG: Config['privacy'] = {
  excludePatterns: ['password', 'secret', 'api_key', 'token', 'bearer'],
  anonymize: false,
  privateTags: {
    enabled: true,
    marker: '[PRIVATE]',
    preserveLineCount: false,
    supportedFormats: ['xml']
  }
};

interface TextColumnTarget {
  table: string;
  idColumn: string;
  columns: string[];
}

const SQLITE_TARGETS: TextColumnTarget[] = [
  { table: 'events', idColumn: 'id', columns: ['content'] },
  { table: 'memory_helpfulness', idColumn: 'id', columns: ['query_preview', 'injected_content'] },
  { table: 'retrieval_traces', idColumn: 'trace_id', columns: ['query_text', 'raw_query_text'] }
];

export interface RedactionRowChange {
  table: string;
  rowId: string;
  column: string;
  /** Already-redacted preview, safe to print. */
  preview: string;
  /** How output names the row, safe to print: its id, or `<table> rowid <n>` (see rowReference). */
  rowRef: string;
}

export interface RedactionFileChange {
  filePath: string;
  occurrences: number;
  /** The apply could not rewrite the file, so it still holds the credential. */
  writeFailed?: boolean;
}

export interface CredentialRedactionPlan {
  dryRun: boolean;
  rowChanges: RedactionRowChange[];
  fileChanges: RedactionFileChange[];
  /** Event ids whose vectors must be rebuilt from the redacted text. */
  affectedEventIds: string[];
  vectorsDeleted: number;
  embeddingsRequeued: number;
  /** Shared by every audit row of one apply. */
  runId?: string;
  /** Transactions the apply committed, one `credential_redact` audit row each. */
  batchesCommitted?: number;
  /** Longest time a committed batch held the write lock, in milliseconds. */
  longestBatchLockMs?: number;
  /** Rows that changed or were deleted after the scan read them; left for the next run. */
  rowsSkipped?: number;
  /** Rows whose update failed even on its own; they keep their text. */
  rowsFailed?: number;
  /** The first error behind `rowsFailed`. */
  rowError?: string;
  /** SQLite stayed busy, so the apply stopped before the rows it had not reached. */
  sqliteBusy?: string;
  /**
   * Events whose old vectors could not be deleted, as eventReference names
   * them: the event id, or its events rowid when the id itself looks like it
   * holds a credential.
   */
  vectorDeleteFailures?: string[];
  /** How many of `vectorDeleteFailures` are rowids standing in for a hidden id. */
  vectorDeleteFailuresHidden?: number;
  /** File holding every entry of `vectorDeleteFailures`, one per line, readable by the user only. */
  vectorDeleteFailuresFile?: string;
  /** Redacted events that could not be queued for re-embedding. */
  requeueFailures?: string[];
  requeueError?: string;
  /** The closing audit row of the run could not be written. */
  summaryAuditError?: string;
}

/**
 * Rows stored before #269 are not masked retroactively, so the text after an
 * unclosed tag is kept: masking it would also cut a tool_observation row's
 * JSON at the tag.
 *
 * Masking can change what the next pass matches: a credential match that
 * takes a code fence uncovers the closing tag it hid, and removing a tag
 * joins the halves of one split by it. So the text is filtered until nothing
 * changes, and running the repair again finds nothing to redact (#308). Text
 * still changing after the last pass is masked whole, its text outside any
 * private section included. So is text that changes on the last pass: no pass
 * is left to show it would not change again.
 */
export function redactText(value: string): string {
  return filterUntilSettled(
    value,
    (text) => applyPrivacyFilter(text, REDACTION_PRIVACY_CONFIG, { maskUnclosed: false }).content,
    () => MASKED_TEXT
  );
}

/** Each pass takes one level of a tag split by tags apart, so this allows tags split that deep. */
const TEXT_PASSES = 100;
/** What the filter leaves of a `[PRIVATE]` marker, so masked text stays as it is on the next run. */
const MASKED_TEXT = '[PRIVATE]\n';

/**
 * `filter` applied until its output stops changing. Text still changing on
 * the last pass is replaced by what `unsettled` makes of that pass's output.
 */
function filterUntilSettled<T>(
  text: string,
  filter: (text: string) => string,
  unsettled: (last: string) => T
): string | T {
  let current = text;
  for (let pass = 0; pass < TEXT_PASSES; pass++) {
    const next = filter(current);
    if (next === current) return current;
    current = next;
  }
  return unsettled(current);
}

/** How a string value of a row is filtered: as the hook masks tool input, keeping the lines around a marker. */
function redactValueText(value: string): string {
  return applyPrivacyFilter(value, REDACTION_PRIVACY_CONFIG, { collapseMarkers: false, maskUnclosed: false }).content;
}

/**
 * A tool_observation row holds JSON. Filtered as one string, the marker
 * cleanup put a raw newline inside a string value and the row no longer
 * parsed (#290). So each string value is filtered on its own, and only the
 * values that changed are written back, in place: keys, numbers and the
 * other values keep their exact text.
 *
 * Filtering values one by one must not show what filtering the row as one
 * string hid: a tag opened in one value and closed in another, a code span
 * across values hiding a closing tag, or a credential match running on past
 * an escape such as `\n`. So the row is first filtered as one string, as
 * before. Characters the row does not hold mark where each value starts and
 * ends, and each value starts from its own part of that result. A value whose
 * mark a mask crossed keeps only its text before the first marker or after
 * the last one. Keys are not filtered, as the hook leaves them. A row that is
 * not JSON is filtered as text.
 *
 * In that string a newline is the escape `\n`, which a credential value ran
 * on through, so a row the hook stored lost the line after `--token
 * [REDACTED]` (#323). Read as JSON, a value ends at an escape right after a
 * marker and does not start at an escaped quote. A value takes that result
 * only where it hides every character the value filtered on its own hides, so
 * it shows nothing reading the row as text hid but what the value on its own
 * shows; any other value takes the result of reading the row as text, as
 * before. A later run only hides more, as hidden text is gone.
 */
export function redactToolObservation(value: string): string {
  if (!holdsJson(value)) return redactText(value);
  // Without a backslash the row holds no escape, so reading it as JSON
  // changes nothing, and neither does what the repair writes back.
  if (!value.includes('\\')) return redactRow(value, { json: false });
  // A value from one reading next to a value from the other can change what
  // the next run matches, so the row is redacted until nothing changes.
  let current = value;
  for (let pass = 0; pass < 10; pass++) {
    const { row, mixed } = redactRowValueByValue(current);
    if (!mixed || row === current) return row;
    current = row;
  }
  return maskStringValues(value, { keepToolName: false });
}

/**
 * What the repair gives a tool_observation row reading it as text, as it did
 * before #323: what redactToolObservation keeps for a value whose JSON
 * reading shows more. Exported to compare the two.
 */
export function redactToolObservationAsText(value: string): string {
  return holdsJson(value) ? redactRow(value, { json: false }) : redactText(value);
}

/** Whether a row is a JSON object or array; any other row is filtered as text. */
function holdsJson(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return !!parsed && typeof parsed === 'object';
  } catch {
    return false;
  }
}

/**
 * The row redacted until it settles. When the values cannot be marked or do
 * not settle, the row is masked more, never left with the JSON broken or with
 * what one more run changes.
 */
function redactRow(row: string, { json }: { json: boolean }): string {
  return settle(row, json) ?? settle(maskStringValues(row, { keepToolName: true }), json) ?? maskStringValues(row, { keepToolName: false });
}

/**
 * The row redacted reading it as JSON, each value taking that result where it
 * hides all the value filtered on its own hides. Only when one does not is
 * the row read as text too, and that value takes the result of reading it as
 * text. `mixed` when the row changed and needs another run to show it settled.
 */
function redactRowValueByValue(row: string): { row: string; mixed: boolean } {
  const spans = stringValueSpans(row);
  const valuesOf = (redacted: string) => stringValueSpans(redacted).map(({ start, end }) => JSON.parse(redacted.slice(start, end)) as string);
  const originals = valuesOf(row);
  const asJson = redactRow(row, { json: true });
  const jsonValues = valuesOf(asJson);
  const showsMore = jsonValues.length === spans.length
    ? jsonValues.map((value, i) => !hidesAllItHidesAlone(originals[i], value))
    : undefined;
  if (showsMore && !showsMore.includes(true)) return { row: asJson, mixed: asJson !== row };

  const asText = redactRow(row, { json: false });
  const textValues = valuesOf(asText);
  if (!showsMore || textValues.length !== spans.length) return { row: asText, mixed: true };
  let out = '';
  let cursor = 0;
  spans.forEach(({ start, end }, i) => {
    const kept = showsMore[i] ? textValues[i] : jsonValues[i];
    if (kept === originals[i]) return;
    out += row.slice(cursor, start) + JSON.stringify(kept);
    cursor = end;
  });
  return { row: out + row.slice(cursor), mixed: true };
}

const VALUE_MARKER = /\[(?:PRIVATE(?:: unclosed)?|REDACTED)\]/g;

/**
 * Whether `redacted`, what the repair made of `original`, hides every
 * character of it that `original` filtered on its own until it settles hides
 * (#323). Both are `original` with parts put in markers, so each run of text
 * between markers comes from a run of `original`, and the two are compared by
 * those places. Where a run could come from more than one place, `redacted`
 * counts as showing every one, and the value filtered on its own only what
 * they all share. A marker in `original` is not text. A run found nowhere
 * fails the comparison.
 */
function hidesAllItHidesAlone(original: string, redacted: string): boolean {
  const shown = placesOf(original, redacted);
  if (!shown) return false;
  if (!shown.anywhere.includes(1)) return true;
  const alone = filterUntilSettled(original, redactValueText, () => '');
  if (redacted === alone) return true;
  const shownAlone = placesOf(original, alone);
  if (!shownAlone) return false;
  const marker = new Uint8Array(original.length);
  for (const match of original.matchAll(VALUE_MARKER)) marker.fill(1, match.index!, match.index! + match[0].length);
  return shown.anywhere.every((isShown, i) => !isShown || shownAlone.always[i] === 1 || marker[i] === 1);
}

/**
 * Where in `original` each run of `text` between markers can come from, the
 * runs in order and apart: every place one could be (`anywhere`), and the
 * places it is however they are placed (`always`). Null when the runs are
 * not found in order.
 */
function placesOf(original: string, text: string): { anywhere: Uint8Array; always: Uint8Array } | null {
  const runs = text.split(VALUE_MARKER).filter((run) => run !== '');
  const first: number[] = [];
  let at = 0;
  for (const run of runs) {
    const found = original.indexOf(run, at);
    if (found === -1) return null;
    first.push(found);
    at = found + run.length;
  }
  const last: number[] = [];
  let end = original.length;
  for (let k = runs.length - 1; k >= 0; k--) {
    const found = end - runs[k].length < 0 ? -1 : original.lastIndexOf(runs[k], end - runs[k].length);
    if (found === -1) return null;
    last[k] = found;
    end = found;
  }
  const anywhere = new Uint8Array(original.length);
  const always = new Uint8Array(original.length);
  runs.forEach((run, k) => {
    for (let found = first[k]; found !== -1 && found <= last[k]; found = original.indexOf(run, found + 1)) {
      anywhere.fill(1, found, found + run.length);
    }
    always.fill(1, last[k], first[k] + run.length);
  });
  return { anywhere, always };
}

/**
 * Masking can change what the next pass matches: a masked backtick ends a
 * code span that hid a tag. So the values are filtered until nothing
 * changes, and running the repair again finds nothing to redact. Null when
 * the values cannot be marked, or are still changing after the last pass.
 */
function settle(row: string, json: boolean): string | null {
  let current = row;
  for (let pass = 0; pass < 10; pass++) {
    const next = redactStringValues(current, json);
    if (next === null) return null;
    if (next === current) return current;
    current = next;
  }
  return null;
}

/**
 * Every non-empty string value replaced by a marker, which shows nothing
 * filtering the row as one text masked. With keepToolName, a toolName value
 * that filtering left in place with its key, and that the value filter leaves
 * as it is, is kept, so the row still reads as a tool record.
 */
function maskStringValues(row: string, { keepToolName }: { keepToolName: boolean }): string {
  const whole = keepToolName ? redactText(row) : '';
  let out = '';
  let cursor = 0;
  for (const { start, end, keyStart } of stringValueSpans(row)) {
    const original = JSON.parse(row.slice(start, end)) as string;
    if (original === '' || original === '[PRIVATE]') continue;
    const kept = keepToolName
      && keyStart !== undefined
      && row.slice(keyStart, start).startsWith('"toolName"')
      && redactValueText(original) === original
      && whole.includes(row.slice(keyStart, end));
    if (kept) continue;
    out += row.slice(cursor, start) + JSON.stringify('[PRIVATE]');
    cursor = end;
  }
  return out + row.slice(cursor);
}

/**
 * One pass over a JSON row's string values; null when no value can be
 * marked. An empty value is skipped: filtering the row as one text masks
 * nothing in it. When there are not enough characters to mark every value,
 * the row is filtered once for each group of values that can be marked.
 */
function redactStringValues(value: string, json: boolean): string | null {
  const spans = stringValueSpans(value).filter(({ start, end }) => end - start > 2);
  const redacted: string[] = [];
  while (redacted.length < spans.length) {
    const group = redactMarkedValues(value, spans.slice(redacted.length), json);
    if (group.length === 0) return null;
    for (const text of group) redacted.push(text);
  }

  let out = '';
  let cursor = 0;
  spans.forEach(({ start, end }, i) => {
    if (redacted[i] === JSON.parse(value.slice(start, end))) return;
    out += value.slice(cursor, start) + JSON.stringify(redacted[i]);
    cursor = end;
  });
  return cursor === 0 ? value : out + value.slice(cursor);
}

/** The redacted text of as many of `spans`, from the first, as there are characters to mark; with `json`, reading the row as JSON. */
function redactMarkedValues(value: string, spans: StringValueSpan[], json: boolean): string[] {
  const free = unusedCharacters(value);
  const marks: Array<{ start: string; end: string }> = [];
  while (marks.length < spans.length) {
    const start = free.next();
    const end = free.next();
    if (start.done || end.done) break;
    marks.push({ start: start.value, end: end.value });
  }

  let marked = '';
  let cursor = 0;
  marks.forEach((mark, i) => {
    const { start, after } = spans[i];
    marked += value.slice(cursor, start + 1) + mark.start + value.slice(start + 1, after) + mark.end;
    cursor = after;
  });
  const whole = applyPrivacyFilter(marked + value.slice(cursor), REDACTION_PRIVACY_CONFIG, { collapseMarkers: false, maskUnclosed: false, json }).content;
  const markAt = markPositions(whole, new Set(marks.flatMap(({ start, end }) => [start, end])));
  return marks.map(({ start, end }) => redactValueText(decodeStringContent(valueIn(whole, markAt, start, end))));
}

interface StringValueSpan {
  start: number;
  end: number;
  /** Where the whitespace after the closing quote ends. */
  after: number;
  /** Where the value's key starts, for a value of an object. */
  keyStart?: number;
}

/** Where each string value of valid JSON text is, quotes included; object keys are left out. */
function stringValueSpans(json: string): StringValueSpan[] {
  const spans: StringValueSpan[] = [];
  let key: { start: number; valueAt: number } | undefined;
  for (let i = 0; i < json.length; i++) {
    if (json[i] !== '"') continue;
    const start = i;
    for (i++; json[i] !== '"'; i++) if (json[i] === '\\') i++;
    let after = i + 1;
    while (' \t\n\r'.includes(json[after])) after++;
    if (json[after] === ':') {
      let valueAt = after + 1;
      while (' \t\n\r'.includes(json[valueAt])) valueAt++;
      key = { start, valueAt };
      continue;
    }
    spans.push({ start, end: i + 1, after, keyStart: key?.valueAt === start ? key.start : undefined });
    key = undefined;
  }
  return spans;
}

/** Private-use characters the text does not hold. */
function* unusedCharacters(text: string): Generator<string> {
  const used = new Set(text);
  for (const [from, to] of [[0xe000, 0xf8ff], [0xf0000, 0xffffd], [0x100000, 0x10fffd]]) {
    for (let code = from; code <= to; code++) {
      const char = String.fromCodePoint(code);
      if (!used.has(char)) yield char;
    }
  }
}

/** Where each mark the filter left is in its result, and where it ends. */
function markPositions(text: string, marks: Set<string>): Map<string, [number, number]> {
  const at = new Map<string, [number, number]>();
  let index = 0;
  for (const char of text) {
    if (marks.has(char)) at.set(char, [index, index + char.length]);
    index += char.length;
  }
  return at;
}

const MARKERS = ['[PRIVATE]', '[REDACTED]'];

/**
 * A value's raw JSON text as filtering the whole row left it. Its start mark
 * follows its opening quote, and its end mark the whitespace after its
 * closing quote: there the row holds a comma or bracket, which a credential
 * match running past the quote takes in any case, never a space. A mask that
 * crossed a mark also took text of other values or keys, so the value keeps
 * its text before the first marker after its start, or after the last marker
 * before its end; a marker found too early or late only keeps less.
 */
function valueIn(whole: string, markAt: Map<string, [number, number]>, startMark: string, endMark: string): string {
  const start = markAt.get(startMark);
  const end = markAt.get(endMark);
  const withoutQuote = (text: string) => {
    const trimmed = text.replace(/[ \t\n\r]+$/, '');
    return trimmed.endsWith('"') ? trimmed.slice(0, -1) : trimmed;
  };
  if (start && end) return withoutQuote(whole.slice(start[1], end[0]));

  // The map holds the marks in the order they appear.
  const positions = Array.from(markAt.values());
  if (start) {
    const next = positions.find(([at]) => at > start[0])?.[0] ?? whole.length;
    const text = whole.slice(start[1], next);
    let cut = Infinity;
    for (const marker of MARKERS) {
      const at = text.indexOf(marker);
      if (at >= 0) cut = Math.min(cut, at + marker.length);
    }
    return cut === Infinity ? '[PRIVATE]' : text.slice(0, cut);
  }
  if (end) {
    const previous = positions.filter(([, after]) => after <= end[0]).pop()?.[1] ?? 0;
    const text = withoutQuote(whole.slice(previous, end[0]));
    const cut = Math.max(...MARKERS.map((marker) => text.lastIndexOf(marker)));
    return cut >= 0 ? text.slice(cut) : '[PRIVATE]';
  }
  return '[PRIVATE]';
}

/**
 * The string a value's raw JSON text holds. A mask that ended inside an
 * escape (`\"`, `\n`) leaves half of it, which is dropped.
 */
function decodeStringContent(raw: string): string {
  return JSON.parse(`"${raw.replace(/\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})|\\|"/g, (match) => (match.length > 1 ? match : ''))}"`) as string;
}

function previewOf(redacted: string): string {
  const compact = redacted.replace(/\s+/g, ' ').trim();
  return compact.length > 120 ? `${compact.slice(0, 120)}…` : compact;
}

function tableExists(db: SQLiteDatabase, table: string): boolean {
  const rows = sqliteAll<{ name: string }>(
    db,
    `SELECT name FROM sqlite_master WHERE type='table' AND name = ?`,
    [table]
  );
  return rows.length > 0;
}

function columnExists(db: SQLiteDatabase, table: string, column: string): boolean {
  const rows = sqliteAll<{ name: string }>(db, `PRAGMA table_info(${table})`);
  return rows.some((row) => row.name === column);
}

interface PendingRowRedaction {
  change: RedactionRowChange;
  idColumn: string;
  original: string;
  redacted: string;
}

/**
 * Rows the apply writes per transaction. Each batch is one short IMMEDIATE
 * transaction holding its guarded updates and its own audit row, which bounds
 * three things by this number: the work done while hooks wait on the write
 * lock (100 long rows with their FTS reindex and the audit row stay in the
 * tens of milliseconds, far under the hooks' 5 s busy timeout), the redactions
 * an interrupted run loses compared with committing every row on its own, and
 * the ids in one audit row's `sourceEventIds`.
 */
export const REDACTION_BATCH_SIZE = 100;

/**
 * Scan SQLite for values the privacy filter would change. Reads only, outside
 * any write transaction, so hooks keep writing while the filter runs.
 */
export function planSqliteRedaction(db: SQLiteDatabase): { rowChanges: RedactionRowChange[]; affectedEventIds: string[] } {
  const pending = Array.from(scanSqliteRedaction(db));
  return { rowChanges: pending.map(({ change }) => change), affectedEventIds: eventIdsOf(pending) };
}

function eventIdsOf(rows: PendingRowRedaction[]): string[] {
  const ids = new Set<string>();
  for (const { change } of rows) {
    if (change.table === 'events') ids.add(change.rowId);
  }
  return Array.from(ids);
}

/** The changed events as rowReference names them, so an id that may hold a credential is never stored. */
function eventReferencesOf(rows: PendingRowRedaction[]): string[] {
  const refs = new Set<string>();
  for (const { change } of rows) {
    if (change.table === 'events') refs.add(change.rowRef);
  }
  return Array.from(refs);
}

function* scanSqliteRedaction(db: SQLiteDatabase): Generator<PendingRowRedaction> {
  for (const target of SQLITE_TARGETS) {
    if (!tableExists(db, target.table)) continue;
    for (const column of target.columns) {
      if (!columnExists(db, target.table, column)) continue;

      const isEvents = target.table === 'events';
      const rows = sqliteAll<Record<string, unknown>>(
        db,
        `SELECT ${target.idColumn} AS row_id, rowid AS row_rowid, ${column} AS value${isEvents ? ', event_type' : ''}
         FROM ${target.table}
         WHERE ${column} IS NOT NULL AND ${column} <> ''`
      );

      for (const row of rows) {
        const value = typeof row.value === 'string' ? row.value : null;
        const rowId = row.row_id === null || row.row_id === undefined ? null : String(row.row_id);
        if (!value || !rowId) continue;

        const redacted = row.event_type === 'tool_observation' ? redactToolObservation(value) : redactText(value);
        if (redacted === value) continue;

        yield {
          change: {
            table: target.table,
            rowId,
            column,
            preview: previewOf(redacted),
            rowRef: rowReference(target.table, rowId, Number(row.row_rowid)).ref
          },
          idColumn: target.idColumn,
          original: value,
          redacted
        };
      }
    }
  }
}

interface BatchAudit {
  actor: string;
  runId: string;
  batch: number;
}

/**
 * One batch: the guarded updates, the removal of the changed events' queued
 * embedding jobs (which still carry the old text) and the batch's audit row,
 * committed or rolled back together. An update applies only while the value
 * still matches what the scan read, so a row that changed or was deleted in
 * between is skipped instead of overwritten with the redacted form of its old
 * text. The audit row holds counts and event ids only — never a secret, the
 * text it was replaced in, or a preview — and is written only when a row
 * changed.
 */
function commitBatch(
  db: SQLiteDatabase,
  rows: PendingRowRedaction[],
  audit: BatchAudit
): { applied: PendingRowRedaction[]; lockMs: number } {
  let lockedAt = 0;
  const applied = db.transaction(() => {
    lockedAt = performance.now();
    const changed = rows.filter(({ change, idColumn, original, redacted }) => sqliteRun(
      db,
      `UPDATE ${change.table} SET ${change.column} = ? WHERE ${idColumn} = ? AND ${change.column} = ?`,
      [redacted, change.rowId, original]
    ).changes > 0);
    if (changed.length > 0) {
      const rowsByColumn: Record<string, number> = {};
      for (const { change } of changed) {
        const key = `${change.table}.${change.column}`;
        rowsByColumn[key] = (rowsByColumn[key] ?? 0) + 1;
      }
      const eventIds = eventIdsOf(changed);
      // A queued embedding job carries its own copy of the old text, and the worker embeds that copy.
      // Dropping it with the update means no failure later in the run can leave it queued.
      deleteQueuedJobs(db, eventIds);
      writeGovernanceAuditEntrySync(db, {
        operation: 'credential_redact',
        actor: audit.actor,
        targetType: 'store',
        targetId: 'redact-credentials',
        afterJson: {
          runId: audit.runId,
          batch: audit.batch,
          rowsRedacted: changed.length,
          rowsByColumn,
          rowsSkipped: rows.length - changed.length,
          eventsAffected: eventIds.length
        },
        // At most one batch of rows, so at most REDACTION_BATCH_SIZE ids. Named as rowReference names
        // them: the audit sanitizer does not know every token shape the privacy filter does (`ghp_…`).
        sourceEventIds: eventReferencesOf(changed)
      });
    }
    return changed;
  }).immediate();
  return { applied, lockMs: performance.now() - lockedAt };
}

/** True when the audit sanitizer or the privacy filter would change this id, so it may hold a credential. */
function idMayHoldCredential(id: string): boolean {
  return sanitizeGovernanceAuditValue(id) !== id || redactText(id) !== id;
}

/**
 * How output, the vector-failure file and the audit's `sourceEventIds` name a
 * row. Most ids are UUIDs, but imported events keep whatever id they came with.
 * One that may hold a credential is named by its rowid instead, which stays
 * valid until the next VACUUM (`forget` runs one).
 */
function rowReference(table: string, rowId: string, rowid: number | undefined): { ref: string; hidden: boolean } {
  if (!idMayHoldCredential(rowId)) return { ref: rowId, hidden: false };
  return { ref: rowid === undefined ? `a row no longer in ${table}` : `${table} rowid ${rowid}`, hidden: true };
}

function eventReference(db: SQLiteDatabase, eventId: string): { ref: string; hidden: boolean } {
  const rowid = idMayHoldCredential(eventId)
    ? sqliteAll<{ rowid: number }>(db, 'SELECT rowid FROM events WHERE id = ?', [eventId])[0]?.rowid
    : undefined;
  return rowReference('events', eventId, rowid);
}

function isBusyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The old text of a mirror file, kept under a second name while a run replaced
 * it (see replaceMirrorFile). Only this command makes such names.
 */
const KEPT_SUFFIX = /(?<=\.md)\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.old$/;

function walkMarkdown(dir: string, found: string[], kept: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdown(full, found, kept);
    else if (entry.isFile() && entry.name.endsWith('.md')) found.push(full);
    else if (entry.isFile() && KEPT_SUFFIX.test(entry.name)) kept.push(full);
  }
}

/** The lines formatMirrorEntry writes around an event's content. */
const MIRROR_CONTENT_HEADER = '  content: |';
const MIRROR_CONTENT_INDENT = '    ';

/**
 * Redact a mirror file entry by entry. Run over the whole file, the marker
 * cleanup ate the newline and indentation after each marker — the next
 * entry's `- ts:` header landed on the previous content line — and a tag
 * opened in one entry could match a close in a later one. So each content
 * block is redacted on its own, as text (a tool_observation row is redacted
 * value by value, see redactToolObservation), and everything outside
 * one (headers, or a file not in the mirror format) keeps its whitespace.
 *
 * A file whose line ends an outside tool changed to CRLF or CR, all or some,
 * showed no content block when split at `\n` alone: it ran as header text,
 * filtered once, from one entry into the next (#321). Split at its own line
 * ends, it is redacted entry by entry, as an LF file is, but a private section
 * or a code span then no longer runs from one entry into the next, and what it
 * masked there would show. So the entries are kept only when they show no
 * text that the file split at `\n` alone shows masked, and leave its lines
 * like an id as that does (#320). Otherwise what that split gives is split
 * into entries in turn, on the same terms: it can only mask more, and a run
 * after it would split it so. Failing that, the file is redacted as before,
 * and the next run may change it again.
 *
 * The comparison takes a marker for what the filter put in place of text, as
 * a marker the file holds as it is reads the same. So the entries of a file
 * in which the filter could spell one out of other text are not used (see
 * spellsMarkerWithoutTags). What the split at `\n` alone gives still may be:
 * filtering it further shows none of its text it hid, whatever it spells.
 */
function redactMirrorText(text: string): string {
  // Split at `\n`, no line of a block holds one.
  const asBefore = redactMirrorEntries(text, LF)!;
  if (!text.includes('\r')) return asBefore;
  const keeps = (entries: string | undefined): entries is string =>
    entries !== undefined && showsOnlyTextOf(asBefore, entries) && sameIdLines(asBefore, entries);
  const entries = spellsMarkerWithoutTags(text) ? undefined : redactMirrorEntries(text, ANY_LINE_END);
  if (keeps(entries)) return entries;
  const further = redactMirrorEntries(asBefore, ANY_LINE_END);
  return keeps(further) ? further : asBefore;
}

/** The line ends formatMirrorEntry writes, and those an outside tool may leave instead. */
const LF = /\n/g;
const ANY_LINE_END = /\r\n|\r|\n/g;
/** The lines of a content block end as its header does. */
const BLOCK_LINE_ENDS: Record<string, RegExp> = { '\n': LF, '\r\n': /\r\n/g, '\r': /\r/g };

interface MirrorLine {
  text: string;
  /** What ends the line: empty for the last one. */
  end: string;
  next: number;
}

function lineAt(text: string, from: number, lineEnds: RegExp): MirrorLine {
  lineEnds.lastIndex = from;
  const end = lineEnds.exec(text);
  return end
    ? { text: text.slice(from, end.index), end: end[0], next: end.index + end[0].length }
    : { text: text.slice(from), end: '', next: text.length };
}

/**
 * The mirror text split into lines at `lineEnds`, each content block redacted
 * on its own and the text between them as header text. Undefined when a block
 * whose lines end with CRLF or CR holds a `\n`: the filter's lines would not
 * be its lines.
 */
function redactMirrorEntries(text: string, lineEnds: RegExp): string | undefined {
  let out = '';
  let otherStart = 0;
  let previous: MirrorLine | undefined;
  let line = lineAt(text, 0, lineEnds);
  for (;;) {
    const block: MirrorLine[] = [];
    if (line.text === MIRROR_CONTENT_HEADER && line.end !== '') {
      const blockLineEnds = BLOCK_LINE_ENDS[line.end];
      for (let next = lineAt(text, line.next, blockLineEnds); next.text.startsWith(MIRROR_CONTENT_INDENT); next = lineAt(text, next.next, blockLineEnds)) {
        block.push(next);
        if (next.end === '') break;
      }
    }
    if (block.length === 0) {
      if (line.end === '') break;
      previous = line;
      line = lineAt(text, line.next, lineEnds);
      continue;
    }
    if (line.end !== '\n' && block.some((l) => l.text.includes('\n'))) return undefined;
    // The header line stays out of the filter: an unclosed tag in a line
    // before it (formatMirrorEntry writes the category's tags as they are)
    // masks to the end of that text, and would take the header with it.
    const headerStart = line.next - line.end.length - line.text.length;
    if (previous && headerStart > otherStart) {
      out += redactMirrorHeaderText(text.slice(otherStart, headerStart - previous.end.length), lineEnds) + previous.end;
    }
    const content = block.map((l) => l.text.slice(MIRROR_CONTENT_INDENT.length)).join('\n');
    const last = block[block.length - 1];
    out += MIRROR_CONTENT_HEADER + line.end
      + redactText(content).split('\n').map((l) => `${MIRROR_CONTENT_INDENT}${l}`).join(line.end) + last.end;
    otherStart = last.next;
    if (last.end === '') return out;
    previous = last;
    line = lineAt(text, last.next, lineEnds);
  }
  return out + redactMirrorHeaderText(text.slice(otherStart), lineEnds);
}

/** What the filter puts in place of text. */
const MARKER = /\[(?:PRIVATE(?:: unclosed)?|REDACTED)\]/g;
/** A tag the filter removes with no marker when its section is empty. */
const PRIVATE_TAG = /<\/?private>/gi;
/** What the filter removes with no marker: an empty section, or (more than it does) any private tag. */
const REMOVED_UNMARKED = /<private>\s*<\/private>|<\/?private>/gi;

/**
 * Whether removing private tags and empty sections from `text`, over and over
 * as filter passes may (a tag can be split by another), spells a marker that
 * `text` does not hold: `[PRI<private></private>VATE]`. Such a marker in what
 * the filter makes of the text is text, which the comparison would not see.
 * Text still changing after the passes the filter is allowed counts as one.
 */
function spellsMarkerWithoutTags(text: string): boolean {
  const markers = (value: string) => value.match(MARKER)?.length ?? 0;
  let joined = text;
  for (let pass = 0; pass < TEXT_PASSES; pass++) {
    const next = joined.replace(REMOVED_UNMARKED, '');
    if (next === joined) return markers(joined) !== markers(text);
    joined = next;
  }
  return true;
}

/**
 * Whether `redacted` shows only text that `shown` shows, in the same order:
 * each piece of it between markers and whitespace is found in the text of
 * `shown` between its markers, after the piece before it and never across a
 * marker. As showsAllTextOf, but a truncation notice is text here, as the
 * mirror holds it, and a private tag between markers is not: removing an
 * empty section joins the text around it, which can spell another tag. Tags
 * go only once the text is cut at its markers, so that what they join is
 * compared as text, never taken for a marker.
 */
function showsOnlyTextOf(shown: string, redacted: string): boolean {
  const textOf = (value: string) => value.split(MARKER).map((part) => part.replace(PRIVATE_TAG, ''));
  const parts = textOf(shown);
  let part = 0;
  let at = 0;
  for (const piece of textOf(redacted).flatMap((text) => text.split(/\s+/))) {
    if (!piece) continue;
    let found = parts[part].indexOf(piece, at);
    while (found === -1 && ++part < parts.length) {
      at = 0;
      found = parts[part].indexOf(piece);
    }
    if (found === -1) return false;
    at = found + piece.length;
  }
  return true;
}

/** The header keys formatMirrorEntry writes. */
const MIRROR_HEADER_KEY = /^(?:- ts|  id|  type|  session|  category): /;

/**
 * The lines outside content blocks, filtered until nothing changes, so that
 * running the repair again finds nothing to redact (#312): as in a content
 * block, masking can change what the next pass matches. They are filtered as
 * a row's string value is, keeping the newline after a marker.
 *
 * The text may hold other entries than its own: past an entry whose content
 * block is empty or damaged, or through a whole file whose line ends a tool
 * changed to CRLF or CR, where a split at `\n` alone sees no content header,
 * and nothing in the text shows where its own entry ends. So against what one
 * pass makes of the text, as before #312, the result never shows text that
 * pass masked, never loses text outside a private section or a credential
 * match, and leaves the id lines that kept-file recovery looks entries up by
 * as that pass leaves them. Masking a private section or a credential match
 * that pass missed is what settling is for.
 *
 * The settled result is that pass's output filtered further, so it shows
 * nothing that pass masked, and keeps that invariant when:
 * - it settles within the passes allowed;
 * - the text has `\n` line ends only, or the file is split at CRLF and CR as
 *   well, where redactMirrorText holds the result to that of a split at `\n`
 *   alone: with CRLF or CR, that split gives the whole file as the text, and
 *   a code span one entry opens can hide a private section of the next one
 *   from the first pass (#321);
 * - it parses as the text did, or the next run splits the file differently:
 *   removing a tag can turn a line into `  content: |` with indented lines
 *   after it, which the next run reads as a content block;
 * - its lines like an id are those of that pass.
 * Otherwise the text is filtered once, as before #312, and the next run may
 * change it again.
 */
function redactMirrorHeaderText(text: string, lineEnds: RegExp): string {
  if (lineEnds === LF && text.includes('\r')) return redactValueText(text);
  const settled = filterUntilSettled(text, redactValueText, () => undefined);
  if (settled === text) return text;
  const once = redactValueText(text);
  return settled !== undefined && keepsMirrorStructure(text, settled) && sameIdLines(once, settled) ? settled : once;
}

/** A line like an id, in any case and with any spacing, such as `  id:` or `  i d:`. */
const LIKE_ID = /^\s*i\s*d\s*:/i;

const sameIdLines = (once: string, settled: string) => {
  const idLines = (value: string) => value.split(ANY_LINE_END).filter((line) => LIKE_ID.test(line)).join('\n');
  return idLines(settled) === idLines(once);
};

/**
 * Whether `redacted` parses as `text` does in a mirror file: the same header
 * keys and content headers in the same order, no content header the next
 * run would read as starting a block, and no first line it would add to the
 * content block before it.
 */
function keepsMirrorStructure(text: string, redacted: string): boolean {
  if (redacted === text) return true;
  const structure = (value: string) => {
    const lines = value.split(ANY_LINE_END);
    return lines
      .map((line, i) => {
        if (line === MIRROR_CONTENT_HEADER) return lines[i + 1]?.startsWith(MIRROR_CONTENT_INDENT) ? 'block' : 'header';
        return MIRROR_HEADER_KEY.exec(line)?.[0];
      })
      .filter((kind) => kind !== undefined)
      .join('\n');
  };
  const indented = (value: string) => value.startsWith(MIRROR_CONTENT_INDENT);
  return structure(redacted) === structure(text) && (indented(text) || !indented(redacted));
}

/**
 * The markdown mirror is a plain-text copy of ingested events, so it leaks
 * independently of the database.
 */
export function planMarkdownRedaction(
  storagePath: string,
  options: { apply: boolean }
): RedactionFileChange[] {
  const memoryRoot = path.join(storagePath, 'memory');
  if (!fs.existsSync(memoryRoot)) return [];

  const files: string[] = [];
  const keptFiles: string[] = [];
  walkMarkdown(memoryRoot, files, keptFiles);

  const changes: RedactionFileChange[] = [];
  // Before the scan, so that a second name left on a mirror file does not make
  // it look hard-linked.
  for (const keptPath of keptFiles) {
    let old: string;
    try {
      old = fs.readFileSync(keptPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      // It may hold the old text: kept, and reported so that the run is not finished.
      changes.push({ filePath: keptPath, occurrences: 1, writeFailed: true });
      continue;
    }
    const occurrences = redactMirrorText(old).split('[REDACTED]').length - old.split('[REDACTED]').length;
    changes.push({ filePath: keptPath, occurrences: Math.max(1, occurrences) });
    if (options.apply) {
      try {
        recoverKeptFile(keptPath, keptPath.replace(KEPT_SUFFIX, ''), old);
      } catch {
        changes[changes.length - 1].writeFailed = true;
      }
    }
  }

  for (const filePath of files) {
    let fd: number;
    try {
      fd = fs.openSync(filePath, 'r');
    } catch {
      continue;
    }
    try {
      let original: string;
      try {
        original = fs.readFileSync(fd, 'utf8');
      } catch {
        continue;
      }
      const redacted = redactMirrorText(original);
      if (redacted === original) continue;

      const occurrences = redacted.split('[REDACTED]').length - original.split('[REDACTED]').length;
      changes.push({ filePath, occurrences: Math.max(1, occurrences) });
      if (options.apply) {
        const keptPath = `${filePath}.${randomUUID()}.old`;
        try {
          replaceMirrorFile(filePath, fd, redacted, keptPath);
        } catch {
          // A write failure must not abort the rest; it is reported per file.
          changes[changes.length - 1].writeFailed = true;
        }
        // Left behind only when it could be neither deleted nor put back.
        if (fs.existsSync(keptPath)) changes.push({ filePath: keptPath, occurrences, writeFailed: true });
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return changes;
}

/** How link() says the filesystem has no hard links, as opposed to a full disk or a permission. */
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/**
 * Hooks append to mirror files with no lock, so truncating and rewriting one in
 * place drops every entry appended after it was read. The redacted copy
 * replaces the file by rename instead: hooks that open the path afterwards
 * append to the copy, and `fd`, still on the replaced file and positioned where
 * the read stopped, picks up whatever was appended to it before the swap.
 */
function replaceMirrorFile(filePath: string, fd: number, redacted: string, keptPath: string): void {
  const { mode, nlink } = fs.fstatSync(fd);
  // A rename would leave the file's other names on the old text, so a
  // hard-linked file is still rewritten in place, race and all.
  if (nlink > 1) {
    fs.writeFileSync(filePath, redacted, 'utf8');
    return;
  }
  // Rename ignores the file's own permissions; keep refusing read-only files.
  fs.accessSync(filePath, fs.constants.W_OK);
  const stagingPath = `${filePath}.${randomUUID()}.tmp`;
  // The replaced file keeps `keptPath` as a second name until what the hooks
  // appended to it is in the copy. Renaming it back needs no disk space, so a
  // full disk cannot lose those entries: the file is left as it was, for a
  // re-run. If it can be neither deleted nor put back, a re-run recovers it.
  try {
    fs.linkSync(filePath, keptPath);
  } catch (error) {
    if (!NO_HARD_LINKS.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
    // A filesystem without hard links: rewrite in place, as before #267.
    fs.writeFileSync(filePath, redacted, 'utf8');
    return;
  }
  try {
    fs.writeFileSync(stagingPath, redacted, { encoding: 'utf8', flag: 'wx' });
    fs.chmodSync(stagingPath, mode & 0o777);
    fs.renameSync(stagingPath, filePath);
  } catch (error) {
    fs.rmSync(stagingPath, { force: true });
    fs.rmSync(keptPath, { force: true });
    throw error;
  }
  try {
    const appended = fs.readFileSync(fd, 'utf8');
    if (appended.length > 0) fs.appendFileSync(filePath, redactMirrorText(appended), 'utf8');
  } catch (error) {
    fs.renameSync(keptPath, filePath);
    throw error;
  }
  try {
    fs.rmSync(keptPath);
  } catch {
    // The copy is complete; the caller reports the old text left at keptPath.
  }
}

/** Repair runs over an entry's header, as written before #318, whose result a value is held to. */
const HEADER_RUNS = 3;
/** Longer header text is masked, not filtered: the hook writing the entry would pay for the passes. */
const MAX_FILTERED_HEADER = 4096;
/** What a header value is written as when filtering cannot show it hides what the repair hid. */
const MASKED_HEADER_VALUE = '[PRIVATE]';
const MARKER_OR_LINE_END = /\n|\[(?:PRIVATE|REDACTED)\]/;
/**
 * An id as randomUUID makes one, hex digits and dashes. No rule matches such
 * a line, and the id line follows only the `- ts:` line, which opens nothing
 * that reaches it: the repair leaves it as it is.
 */
const GENERATED_ID = /^[0-9a-f-]+$/i;

/**
 * The header values of a mirror entry when one of them holds a line end, for
 * formatMirrorEntry to write each on one line (#318). `header` is the entry's
 * header lines as written before #318, the values as they are; `values` are
 * those after the id, in header order.
 *
 * Written so, the values were lines of the file, and the repair showed what
 * it made of those lines. On one line, a rule that needs a line break
 * (`--token` and its value, `Bearer` and its token, a URL and the password
 * pasted under it) no longer matches, and the lines around a value no longer
 * act on it as they did: a tag closed on another line, a code span, a forged
 * content block the repair filtered apart. So each value is filtered until it
 * settles, and kept only when each piece of it between line breaks and
 * markers is text that `header` still shows after HEADER_RUNS repair runs, or
 * once the runs settle; any other value is masked whole. Each run hides only
 * more, so the repair of the entry written now shows nothing that up to
 * HEADER_RUNS runs over the entry written before #318 hid.
 *
 * The id is never filtered, as kept-file recovery finds entries by it: an id
 * changed to another id's text made two entries one to recovery (recheck 2
 * of #318). It is kept as it is when the repair leaves its line as it is,
 * which a generated id always is, header too long or not, and masked whole
 * otherwise; recovery takes an entry with a masked id for no other.
 */
export function filterMirrorHeaderValues(header: string, id: string, values: string[]): { id: string; values: string[] } {
  if (header.length > MAX_FILTERED_HEADER) {
    return { id: GENERATED_ID.test(id) ? id : MASKED_HEADER_VALUE, values: values.map(() => MASKED_HEADER_VALUE) };
  }
  let shown = header;
  for (let run = 0; run < HEADER_RUNS; run++) {
    const next = redactMirrorText(shown);
    if (next === shown) break;
    shown = next;
  }
  return {
    id: shown.includes(`\n  id: ${id}\n`) ? id : MASKED_HEADER_VALUE,
    values: values.map((value) => {
      const settled = filterUntilSettled(value, redactValueText, () => undefined);
      const kept = settled?.split(MARKER_OR_LINE_END).every((piece) => shown.includes(piece));
      return kept ? settled! : MASKED_HEADER_VALUE;
    })
  };
}

const MIRROR_ENTRY_START = '\n- ts: ';

/**
 * Finish what a run left at `keptPath`: the mirror file gets, redacted, the
 * entries of the old text it does not hold yet, and the old text goes. It only
 * ever appends to the mirror file, as the hooks do, so nothing they wrote
 * since is lost. When both names are still the same file, the run stopped
 * before the swap and the second name just goes.
 */
function recoverKeptFile(keptPath: string, filePath: string, old: string): void {
  const kept = fs.statSync(keptPath);
  let current: string | undefined;
  try {
    const mirror = fs.statSync(filePath);
    if (mirror.dev !== kept.dev || mirror.ino !== kept.ino) current = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    current = ''; // The mirror file is gone: the old text, redacted, recreates it.
  }
  if (current !== undefined) {
    const missing = redactedEntriesMissingFrom(current, old);
    if (missing.length > 0) fs.appendFileSync(filePath, missing, 'utf8');
  }
  fs.rmSync(keptPath);
}

/** An id that may stand for more than one event's, see redactedEntriesMissingFrom. */
const AMBIGUOUS_ID = /[\\[\]]/;

/**
 * `text` cut before each entry header, and before the CR of a CRLF line end
 * ahead of it, so that an entry added back ends its lines as it did; the
 * first piece may be text before any entry.
 */
function mirrorEntries(text: string): string[] {
  const starts = [0];
  for (let i = text.indexOf(MIRROR_ENTRY_START, 1); i !== -1; i = text.indexOf(MIRROR_ENTRY_START, i + 1)) {
    const start = text[i - 1] === '\r' ? i - 1 : i;
    if (start > 0) starts.push(start);
  }
  return starts.map((start, k) => text.slice(start, starts[k + 1] ?? text.length));
}

/** A content block: its header and an indented line, whatever the line ends. */
const CONTENT_BLOCK = /\n {2}content: \|\r?\n {4}/;

/**
 * `text` cut into entries, each running on to its content block. A line in a
 * header written before #318 can start a piece of its own (#318), and the
 * entry's content block then sits in a later piece: added apart, the first
 * piece had no content block, and the next entry's header joined its text,
 * where a private section it opened could mask that entry's id line.
 */
function wholeMirrorEntries(text: string): string[] {
  const entries: string[] = [];
  for (const piece of mirrorEntries(text)) {
    if (entries.length > 0 && !CONTENT_BLOCK.test(entries[entries.length - 1])) entries[entries.length - 1] += piece;
    else entries.push(piece);
  }
  return entries;
}

/**
 * The event id formatMirrorEntry writes on the line right after the entry's
 * `- ts:` header, its lines ending with LF or, changed by an outside tool,
 * with CRLF (#321).
 */
function mirrorEntryId(entry: string): string | undefined {
  const [blank, header, idLine] = entry.split('\n', 3);
  if ((blank !== '' && blank !== '\r') || !header?.startsWith('- ts: ')) return undefined;
  return /^ {2}id: (\S+)\r?$/.exec(idLine ?? '')?.[1];
}

/**
 * The entries of the old text, redacted, that `current` does not hold yet.
 * Hooks may have written entries between the copied ones, so an entry is
 * looked up by its event id, and it counts as held only when an entry with
 * that id is exactly the redacted old one: a copy cut short while the entry
 * was being written still lacks the rest. Text with no entry header counts
 * as held only when its redacted text is in `current` as it is. An entry is
 * never held when its id cannot be read (one holding a space, or a file with
 * CR line ends only) or holds a backslash or a bracket: such an entry may read like
 * another event's (an escaped id reads like one holding the escape as text, a
 * masked one reads `[PRIVATE]`, see formatMirrorEntry, and an unread one is
 * matched by its text alone), and taking one for another would drop it.
 * Anything else is added, redacted: at worst a duplicate, never the old text.
 */
function redactedEntriesMissingFrom(current: string, old: string): string {
  const held = new Map<string, string[]>();
  for (const entry of wholeMirrorEntries(current)) {
    const id = mirrorEntryId(entry);
    if (id !== undefined) held.set(id, [...(held.get(id) ?? []), entry]);
  }
  return wholeMirrorEntries(old)
    .map((entry) => ({ entry, id: mirrorEntryId(entry), redacted: redactMirrorText(entry) }))
    .filter(({ entry, id, redacted }) => {
      if (!entry.includes(MIRROR_ENTRY_START)) return !current.includes(redacted);
      return id === undefined || AMBIGUOUS_ID.test(id) || !held.get(id)?.includes(redacted);
    })
    .map(({ redacted }) => redacted)
    .join('');
}

/**
 * Delete the events' embedding jobs in one statement. `embedding_outbox` has no
 * index on `event_id`, so every DELETE scans the whole queue: one per batch
 * keeps a long backlog from stretching the write lock, where one per event
 * held it for seconds on a 15,000-job queue.
 */
function deleteQueuedJobs(db: SQLiteDatabase, eventIds: string[]): void {
  if (eventIds.length === 0 || !tableExists(db, 'embedding_outbox')) return;
  sqliteRun(
    db,
    `DELETE FROM embedding_outbox WHERE event_id IN (${eventIds.map(() => '?').join(', ')})`,
    eventIds
  );
}

/**
 * Queue redacted events for re-embedding. Callers delete the stale vectors
 * separately, since that needs the vector store rather than SQLite.
 */
export function requeueEmbeddings(
  db: SQLiteDatabase,
  eventIds: string[],
  options: { apply: boolean }
): number {
  if (eventIds.length === 0 || !tableExists(db, 'embedding_outbox')) return 0;

  if (options.apply) deleteQueuedJobs(db, eventIds);
  let queued = 0;
  for (const eventId of eventIds) {
    const rows = sqliteAll<{ content: string }>(
      db,
      `SELECT content FROM events WHERE id = ?`,
      [eventId]
    );
    const content = rows[0]?.content;
    if (typeof content !== 'string' || content.length === 0) continue;
    queued += 1;
    if (!options.apply) continue;

    sqliteRun(
      db,
      `INSERT INTO embedding_outbox (id, event_id, content, status, retry_count, created_at)
       VALUES (?, ?, ?, 'pending', 0, datetime('now'))`,
      [`redact-${eventId}`, eventId, content]
    );
  }
  return queued;
}

/**
 * The whole apply. It keeps the order the command always had — SQLite, then the
 * Markdown mirror — but commits SQLite in batches of `batchSize` rows as the
 * scan finds them, so a failure or an interruption never takes back more than
 * the batch in flight:
 *
 * 1. Each batch commits its guarded updates and its audit row together
 *    (commitBatch), then deletes the batch's old vectors and queues its events
 *    for re-embedding, in that order: queued first, the embedding worker could
 *    write a fresh vector the delete then removes.
 * 2. A batch that fails is retried row by row, so one row that cannot be
 *    written keeps only itself unredacted, as it would have with a commit per
 *    row; earlier batches stay committed. A busy database stops the SQLite
 *    pass instead, since every retry would wait out the busy timeout again.
 * 3. The mirror is rewritten whatever happened to SQLite.
 * 4. A closing audit row records the run's totals and the mirror outcome; a run
 *    with batch rows but no closing row did not finish.
 *
 * Failures come back in the plan instead of being thrown, so the caller can
 * print what did and did not change; credentialRedactionExitCode turns any of
 * them into a non-zero exit.
 */
export async function applyCredentialRedaction(
  db: SQLiteDatabase,
  storagePath: string,
  options: {
    actor: string;
    deleteEventVectors: (eventIds: string[]) => Promise<void>;
    batchSize?: number;
  }
): Promise<CredentialRedactionPlan> {
  const batchSize = options.batchSize ?? REDACTION_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > REDACTION_BATCH_SIZE) {
    // The bound is what keeps the write lock and an audit row's event ids small.
    throw new RangeError(`batchSize must be an integer from 1 to ${REDACTION_BATCH_SIZE}`);
  }
  const runId = randomUUID();
  const plan: CredentialRedactionPlan = {
    dryRun: false, rowChanges: [], fileChanges: [], affectedEventIds: [], vectorsDeleted: 0, embeddingsRequeued: 0,
    runId, batchesCommitted: 0, longestBatchLockMs: 0, rowsSkipped: 0, rowsFailed: 0,
    vectorDeleteFailures: [], requeueFailures: []
  };
  const vectorDeleteFailures: string[] = [];
  const requeueFailures: string[] = [];

  const afterCommit = async (applied: PendingRowRedaction[]): Promise<void> => {
    plan.rowChanges.push(...applied.map(({ change }) => change));
    const eventIds = eventIdsOf(applied);
    if (eventIds.length === 0) return;
    plan.affectedEventIds.push(...eventIds);
    try {
      await options.deleteEventVectors(eventIds);
      plan.vectorsDeleted += eventIds.length;
    } catch {
      vectorDeleteFailures.push(...eventIds);
    }
    try {
      plan.embeddingsRequeued += db.transaction(() => requeueEmbeddings(db, eventIds, { apply: true })).immediate();
    } catch (error) {
      requeueFailures.push(...eventIds);
      plan.requeueError ??= messageOf(error);
      // A busy store stops the SQLite pass here too, as it does for a batch.
      if (isBusyError(error)) throw error;
    }
  };

  const flush = async (rows: PendingRowRedaction[]): Promise<void> => {
    if (rows.length === 0) return;
    let outcome: { applied: PendingRowRedaction[]; lockMs: number };
    try {
      outcome = commitBatch(db, rows, { actor: options.actor, runId, batch: plan.batchesCommitted! + 1 });
    } catch (error) {
      if (isBusyError(error)) throw error;
      if (rows.length > 1) {
        for (const row of rows) await flush([row]);
      } else {
        plan.rowsFailed! += 1;
        plan.rowError ??= messageOf(error);
      }
      return;
    }
    plan.longestBatchLockMs = Math.max(plan.longestBatchLockMs!, outcome.lockMs);
    plan.rowsSkipped! += rows.length - outcome.applied.length;
    if (outcome.applied.length > 0) plan.batchesCommitted! += 1;
    await afterCommit(outcome.applied);
  };

  try {
    let batch: PendingRowRedaction[] = [];
    for (const row of scanSqliteRedaction(db)) {
      batch.push(row);
      if (batch.length < batchSize) continue;
      await flush(batch);
      batch = [];
    }
    await flush(batch);
  } catch (error) {
    if (!isBusyError(error)) throw error;
    plan.sqliteBusy = messageOf(error);
  }

  plan.fileChanges = planMarkdownRedaction(storagePath, { apply: true });
  const mirrorFilesFailed = plan.fileChanges.filter((change) => change.writeFailed).length;
  const mirrorFilesRedacted = plan.fileChanges.length - mirrorFilesFailed;

  if (plan.batchesCommitted! > 0 || mirrorFilesRedacted > 0) {
    try {
      db.transaction(() => writeGovernanceAuditEntrySync(db, {
        operation: 'credential_redact',
        actor: options.actor,
        targetType: 'store',
        targetId: 'redact-credentials',
        afterJson: {
          runId,
          summary: true,
          batches: plan.batchesCommitted,
          rowsRedacted: plan.rowChanges.length,
          rowsSkipped: plan.rowsSkipped,
          rowsFailed: plan.rowsFailed,
          stoppedBusy: plan.sqliteBusy !== undefined,
          eventsAffected: plan.affectedEventIds.length,
          mirrorFilesRedacted,
          mirrorFilesFailed,
          vectorDeleteFailures: vectorDeleteFailures.length,
          requeueFailures: requeueFailures.length
        }
      })).immediate();
    } catch (error) {
      plan.summaryAuditError = messageOf(error);
    }
  }

  const references = vectorDeleteFailures.map((eventId) => eventReference(db, eventId));
  plan.vectorDeleteFailures = references.map(({ ref }) => ref);
  plan.vectorDeleteFailuresHidden = references.filter(({ hidden }) => hidden).length;
  plan.requeueFailures = requeueFailures;
  if (references.length > 0) {
    const file = path.join(storagePath, `redact-credentials-${runId}-vector-delete-failures.txt`);
    try {
      fs.writeFileSync(file, `${plan.vectorDeleteFailures.join('\n')}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      plan.vectorDeleteFailuresFile = file;
    } catch {
      // The output then lists every entry instead.
    }
  }
  return plan;
}

/** Each way an apply can stop short, worded for the person who ran it. */
function unfinishedRedaction(plan: CredentialRedactionPlan): string[] {
  const notes: string[] = [];
  const failedFiles = plan.fileChanges.filter((change) => change.writeFailed);

  if (plan.sqliteBusy !== undefined) {
    notes.push(
      `SQLite stayed busy (${plan.sqliteBusy}), so the run stopped after ${plan.batchesCommitted ?? 0} ` +
      'committed batch(es); values it had not reached still hold their credentials. Re-run with --apply.'
    );
  }
  if ((plan.rowsFailed ?? 0) > 0) {
    notes.push(
      `${plan.rowsFailed} SQLite value(s) could not be updated (${plan.rowError}) and still hold the ` +
      'credential; the run went on with the rest. Re-run with --apply.'
    );
  }
  if ((plan.rowsSkipped ?? 0) > 0) {
    notes.push(
      `${plan.rowsSkipped} SQLite value(s) changed or were deleted after the scan read them and were left as ` +
      'they are, so they may still hold a credential. Re-run with --apply to redact them.'
    );
  }
  if (failedFiles.length > 0) {
    notes.push(
      `${failedFiles.length} Markdown file(s) could not be rewritten and still hold the credential; ` +
      'fix their permissions or free disk space, then re-run with --apply:'
    );
    for (const change of failedFiles.slice(0, 10)) notes.push(`    ${change.filePath}`);
    if (failedFiles.length > 10) notes.push(`    … and ${failedFiles.length - 10} more`);
  }
  const vectorFailures = plan.vectorDeleteFailures ?? [];
  if (vectorFailures.length > 0) {
    notes.push(
      `The old vectors of ${vectorFailures.length} event(s) could not be deleted and may still hold the ` +
      'credential. The events themselves are redacted, so a re-run of this command does not retry the delete. ' +
      (plan.vectorDeleteFailuresFile
        ? `Every event is listed in ${plan.vectorDeleteFailuresFile}`
        : 'The events:')
    );
    if (!plan.vectorDeleteFailuresFile) {
      for (const ref of vectorFailures) notes.push(`    ${ref}`);
    }
    if ((plan.vectorDeleteFailuresHidden ?? 0) > 0) {
      notes.push(
        `${plan.vectorDeleteFailuresHidden} of those event ids look like they hold a credential, so they are ` +
        'given as `events rowid <n>`; read such an id with `SELECT id FROM events WHERE rowid = <n>` before the ' +
        'next VACUUM (`forget` runs one) renumbers the rows.'
      );
    }
  }
  const requeueFailures = plan.requeueFailures ?? [];
  if (requeueFailures.length > 0) {
    notes.push(
      `${requeueFailures.length} redacted event(s) could not be queued for re-embedding ` +
      `(${plan.requeueError}), so they may have no vector now. Run \`repair backfill-vectors --apply\` to queue them.`
    );
  }
  if (plan.summaryAuditError !== undefined) {
    notes.push(
      `The run's closing audit row could not be written (${plan.summaryAuditError}). The batch audit rows are ` +
      'there; the run totals and the Markdown counts are only in this output.'
    );
  }
  return notes;
}

/** 1 whenever an apply left something undone, so scripts cannot read it as clean. */
export function credentialRedactionExitCode(plan: CredentialRedactionPlan): number {
  return unfinishedRedaction(plan).length > 0 ? 1 : 0;
}

export function formatRedactionPlan(plan: CredentialRedactionPlan): string {
  const lines: string[] = [];
  const mode = plan.dryRun ? 'DRY RUN — nothing was modified' : 'APPLIED';
  lines.push(`Credential redaction: ${mode}`);
  lines.push('');
  lines.push(`SQLite values to redact : ${plan.rowChanges.length}`);
  lines.push(`Markdown files to redact: ${plan.fileChanges.length}`);
  lines.push(`Events needing re-embed : ${plan.affectedEventIds.length}`);
  if (!plan.dryRun) {
    lines.push(`Changed since the scan  : ${plan.rowsSkipped ?? 0}`);
    lines.push(`Vectors deleted         : ${plan.vectorsDeleted}`);
    lines.push(`Embeddings re-queued    : ${plan.embeddingsRequeued}`);
    lines.push(`Batches committed       : ${plan.batchesCommitted ?? 0}`);
    lines.push(`Longest committed batch : ${Math.round(plan.longestBatchLockMs ?? 0)} ms holding the write lock`);
    if (plan.runId) lines.push(`Audit run id            : ${plan.runId}`);
  }

  if (plan.rowChanges.length > 0) {
    lines.push('', 'Rows (previews already redacted):');
    const byTable = new Map<string, number>();
    for (const change of plan.rowChanges) {
      byTable.set(`${change.table}.${change.column}`, (byTable.get(`${change.table}.${change.column}`) ?? 0) + 1);
    }
    for (const [key, count] of Array.from(byTable.entries()).sort()) {
      lines.push(`  ${key}: ${count}`);
    }
    for (const change of plan.rowChanges.slice(0, 5)) {
      const row = change.rowRef === change.rowId ? change.rowId.slice(0, 8) : change.rowRef;
      lines.push(`  - ${change.table}.${change.column} [${row}] ${change.preview}`);
    }
    if (plan.rowChanges.length > 5) lines.push(`  … and ${plan.rowChanges.length - 5} more`);
  }

  if (plan.fileChanges.length > 0) {
    lines.push('', 'Markdown files:');
    for (const change of plan.fileChanges.slice(0, 10)) {
      lines.push(`  - ${change.filePath}${change.writeFailed ? ' (write failed)' : ''}`);
    }
    if (plan.fileChanges.length > 10) lines.push(`  … and ${plan.fileChanges.length - 10} more`);
  }

  if (plan.dryRun && (plan.rowChanges.length > 0 || plan.fileChanges.length > 0)) {
    lines.push('', 'Re-run with --apply to write these changes.');
  }
  const unfinished = unfinishedRedaction(plan);
  if (unfinished.length > 0) {
    lines.push('', 'NOT FINISHED — credentials may remain:');
    for (const note of unfinished) lines.push(note.startsWith('    ') ? note : `  - ${note}`);
  }
  lines.push(
    '',
    'Redacting local copies does not un-expose a credential: rotate anything found here.'
  );
  return lines.join('\n');
}
