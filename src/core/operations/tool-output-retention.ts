/**
 * Tool-output retention: shorten old `tool_observation` rows to their head and
 * tail, so a store stops growing with every tool call it ever saw.
 *
 * Opt-in (operations.json `retention.toolOutput`) and run only by
 * `retention trim-tool-output --apply`; no hook calls this.
 *
 * - Only `tool_observation` rows older than the cutoff whose content holds a
 *   value much longer than what is kept. Ids, timestamps and every other
 *   column stay; `metadata.retentionTrim` records the trim, and rows carrying
 *   it are never trimmed again.
 * - A tool record (JSON object) keeps its shape: each long string value in it
 *   is trimmed, so readers that parse the record (tool name, command, success)
 *   still can. Other text is trimmed as a whole.
 * - Content changes only through `UPDATE events`, so the full-text triggers
 *   keep `events_fts` in step whatever its layout. Queued embedding jobs of a
 *   trimmed row hold a copy of the old text and tool output is not embedded,
 *   so they are dropped; nothing is queued.
 * - The scan reads outside any write transaction; each batch is one short
 *   IMMEDIATE transaction. A busy store stops the run, and a re-run resumes,
 *   since trimmed rows are marked.
 *
 * The file shrinks only after a VACUUM, which this never runs.
 */

import { randomUUID } from 'crypto';

import { sqliteAll, sqliteRun, type SQLiteDatabase } from '../sqlite-wrapper.js';
import { writeGovernanceAuditEntrySync } from './governance-audit.js';

export const TOOL_OUTPUT_TRIM_POLICY = 'tool-output-v1';
export const TOOL_OUTPUT_KEEP_HEAD_CHARS = 1000;
export const TOOL_OUTPUT_KEEP_TAIL_CHARS = 1000;
export const DEFAULT_TOOL_OUTPUT_RETENTION_DAYS = 90;
/** A value is trimmed only when that removes more than this, so the marker never replaces less than itself. */
const MIN_REMOVED_CHARS = 500;
const TRIM_THRESHOLD = TOOL_OUTPUT_KEEP_HEAD_CHARS + TOOL_OUTPUT_KEEP_TAIL_CHARS + MIN_REMOVED_CHARS;
/**
 * Rows per write transaction, and the content bytes after which a batch is
 * committed early. Each update also rewrites the row's full-text entry, and
 * on a 3 GB store 25 rows held the write lock 12 ms at the median and 170 ms
 * at the 99th percentile (100 rows: 65 and 425 ms), within the 100 ms a
 * skippable hook write waits for most batches.
 */
export const TOOL_OUTPUT_TRIM_BATCH_ROWS = 25;
const MAX_BATCH_ROWS = 100;
const BATCH_MAX_ORIGINAL_BYTES = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

function markerFor(removed: number): string {
  return `\n[... ${removed} characters trimmed by tool-output retention ...]\n`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function trimText(text: string): string {
  if (text.length <= TRIM_THRESHOLD) return text;
  let headEnd = TOOL_OUTPUT_KEEP_HEAD_CHARS;
  if (isHighSurrogate(text.charCodeAt(headEnd - 1))) headEnd -= 1;
  let tailStart = text.length - TOOL_OUTPUT_KEEP_TAIL_CHARS;
  if (isLowSurrogate(text.charCodeAt(tailStart))) tailStart += 1;
  return text.slice(0, headEnd) + markerFor(tailStart - headEnd) + text.slice(tailStart);
}

function trimStringValues(value: unknown, trimmed: { any: boolean }): unknown {
  if (typeof value === 'string') {
    const result = trimText(value);
    if (result !== value) trimmed.any = true;
    return result;
  }
  if (Array.isArray(value)) return value.map((item) => trimStringValues(item, trimmed));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, trimStringValues(item, trimmed)]));
  }
  return value;
}

function parseJsonObject(text: string): Record<string, unknown> | unknown[] | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The trimmed form of one tool_observation content, or null when nothing in it is long enough to trim. */
export function trimToolOutputContent(content: string): string | null {
  if (content.length <= TRIM_THRESHOLD) return null;
  const record = parseJsonObject(content);
  if (record) {
    const trimmed = { any: false };
    const result = JSON.stringify(trimStringValues(record, trimmed));
    return trimmed.any ? result : null;
  }
  const result = trimText(content);
  return result === content ? null : result;
}

export interface ToolOutputTrimOptions {
  olderThanDays: number;
  /** False reads only: the store may be opened read-only. */
  apply: boolean;
  now?: Date;
  actor?: string;
  batchRows?: number;
}

export interface ToolOutputTrimReport {
  dryRun: boolean;
  olderThanDays: number;
  cutoff: string;
  /** Rows trimmed, or that a dry run would trim. */
  rowsTrimmed: number;
  /** UTF-8 bytes of those rows' content before and after. */
  bytesBefore: number;
  bytesAfter: number;
  /** Old long rows whose metadata is not a JSON object: the trim could not be recorded, so they are left. */
  rowsWithUnreadableMetadata: number;
  /** Rows that changed between the scan and the write; left for the next run. */
  rowsSkipped: number;
  embeddingJobsRemoved: number;
  batchesCommitted: number;
  longestBatchLockMs: number;
  /** The store stayed busy past its busy timeout; the run stopped and a re-run resumes. */
  stoppedBusy?: string;
  runId?: string;
}

interface PendingTrim {
  rowid: number;
  id: string;
  original: string;
  trimmed: string;
  originalBytes: number;
}

/**
 * Old tool rows long enough to trim and not yet trimmed, in rowid order from
 * `afterRowid`. `+` keeps SQLite on the rowid order instead of the
 * (event_type, timestamp) index, so each page continues where the last ended.
 */
function readPage(db: SQLiteDatabase, cutoff: string, afterRowid: number, limit: number): Array<{
  rowid: number;
  id: string;
  content: string;
  metadata: string | null;
}> {
  return sqliteAll(
    db,
    `SELECT rowid, id, content, metadata FROM events
     WHERE rowid > ?
       AND +event_type = 'tool_observation'
       AND julianday(timestamp) < julianday(?)
       AND length(content) > ?
       AND (metadata IS NULL OR NOT json_valid(metadata) OR json_extract(metadata, '$.retentionTrim') IS NULL)
     ORDER BY rowid
     LIMIT ?`,
    [afterRowid, cutoff, TRIM_THRESHOLD, limit]
  );
}

function metadataIsObject(metadata: string | null): boolean {
  if (metadata === null) return true;
  const parsed = parseJsonObject(metadata);
  return parsed !== null && !Array.isArray(parsed);
}

function tableExists(db: SQLiteDatabase, table: string): boolean {
  return sqliteAll(db, `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, [table]).length > 0;
}

function isBusyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function commitBatch(
  db: SQLiteDatabase,
  rows: PendingTrim[],
  record: Record<string, unknown>,
  hasOutbox: boolean
): { applied: PendingTrim[]; jobsRemoved: number; lockMs: number } {
  let lockedAt = 0;
  const outcome = db.transaction(() => {
    lockedAt = performance.now();
    const applied = rows.filter((row) => sqliteRun(
      db,
      `UPDATE events
       SET content = ?,
           metadata = json_set(COALESCE(metadata, '{}'), '$.retentionTrim', json(?))
       WHERE rowid = ? AND id = ? AND content = ?`,
      [
        row.trimmed,
        JSON.stringify({ ...record, originalLength: row.original.length, originalBytes: row.originalBytes }),
        row.rowid,
        row.id,
        row.original
      ]
    ).changes > 0);
    let jobsRemoved = 0;
    if (hasOutbox && applied.length > 0) {
      jobsRemoved = sqliteRun(
        db,
        `DELETE FROM embedding_outbox WHERE event_id IN (${applied.map(() => '?').join(', ')})`,
        applied.map((row) => row.id)
      ).changes;
    }
    return { applied, jobsRemoved };
  }).immediate();
  return { ...outcome, lockMs: performance.now() - lockedAt };
}

export async function trimOldToolOutput(
  db: SQLiteDatabase,
  options: ToolOutputTrimOptions
): Promise<ToolOutputTrimReport> {
  if (!Number.isInteger(options.olderThanDays) || options.olderThanDays < 1) {
    throw new RangeError('olderThanDays must be a positive integer');
  }
  const batchRows = options.batchRows ?? TOOL_OUTPUT_TRIM_BATCH_ROWS;
  if (!Number.isInteger(batchRows) || batchRows < 1 || batchRows > MAX_BATCH_ROWS) {
    throw new RangeError(`batchRows must be an integer from 1 to ${MAX_BATCH_ROWS}`);
  }
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - options.olderThanDays * DAY_MS).toISOString();
  const report: ToolOutputTrimReport = {
    dryRun: !options.apply,
    olderThanDays: options.olderThanDays,
    cutoff,
    rowsTrimmed: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    rowsWithUnreadableMetadata: 0,
    rowsSkipped: 0,
    embeddingJobsRemoved: 0,
    batchesCommitted: 0,
    longestBatchLockMs: 0
  };
  if (!tableExists(db, 'events')) return report;

  const record = {
    policy: TOOL_OUTPUT_TRIM_POLICY,
    trimmedAt: now.toISOString(),
    olderThanDays: options.olderThanDays
  };
  const hasOutbox = options.apply && tableExists(db, 'embedding_outbox');

  const count = (rows: PendingTrim[]): void => {
    report.rowsTrimmed += rows.length;
    for (const row of rows) {
      report.bytesBefore += row.originalBytes;
      report.bytesAfter += Buffer.byteLength(row.trimmed, 'utf8');
    }
  };

  const flush = (rows: PendingTrim[]): void => {
    if (rows.length === 0) return;
    if (!options.apply) {
      count(rows);
      return;
    }
    const outcome = commitBatch(db, rows, record, hasOutbox);
    report.batchesCommitted += 1;
    report.longestBatchLockMs = Math.max(report.longestBatchLockMs, outcome.lockMs);
    report.rowsSkipped += rows.length - outcome.applied.length;
    report.embeddingJobsRemoved += outcome.jobsRemoved;
    count(outcome.applied);
  };

  try {
    let afterRowid = 0;
    let batch: PendingTrim[] = [];
    let batchBytes = 0;
    for (;;) {
      const page = readPage(db, cutoff, afterRowid, batchRows);
      if (page.length === 0) break;
      for (const row of page) {
        afterRowid = row.rowid;
        if (!metadataIsObject(row.metadata)) {
          report.rowsWithUnreadableMetadata += 1;
          continue;
        }
        const trimmed = trimToolOutputContent(row.content);
        if (trimmed === null) continue;
        const originalBytes = Buffer.byteLength(row.content, 'utf8');
        batch.push({ rowid: row.rowid, id: row.id, original: row.content, trimmed, originalBytes });
        batchBytes += originalBytes;
        if (batch.length >= batchRows || batchBytes >= BATCH_MAX_ORIGINAL_BYTES) {
          flush(batch);
          batch = [];
          batchBytes = 0;
          // Let hook processes waiting on the write lock in between batches.
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
    }
    flush(batch);
  } catch (error) {
    if (!isBusyError(error)) throw error;
    report.stoppedBusy = messageOf(error);
  }

  if (options.apply && report.rowsTrimmed > 0) {
    report.runId = randomUUID();
    try {
      db.transaction(() => writeGovernanceAuditEntrySync(db, {
        operation: 'tool_output_trim',
        actor: options.actor ?? 'cli',
        targetType: 'store',
        targetId: 'retention trim-tool-output',
        afterJson: {
          runId: report.runId,
          policy: TOOL_OUTPUT_TRIM_POLICY,
          olderThanDays: options.olderThanDays,
          cutoff,
          rowsTrimmed: report.rowsTrimmed,
          bytesBefore: report.bytesBefore,
          bytesAfter: report.bytesAfter,
          rowsSkipped: report.rowsSkipped,
          embeddingJobsRemoved: report.embeddingJobsRemoved,
          batches: report.batchesCommitted,
          stoppedBusy: report.stoppedBusy !== undefined
        }
      })).immediate();
    } catch (error) {
      if (!isBusyError(error)) throw error;
      report.stoppedBusy ??= messageOf(error);
    }
  }
  return report;
}
