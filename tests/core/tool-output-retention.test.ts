import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  TOOL_OUTPUT_KEEP_HEAD_CHARS,
  TOOL_OUTPUT_KEEP_TAIL_CHARS,
  trimOldToolOutput,
  trimToolOutputContent
} from '../../src/core/operations/tool-output-retention.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import { sqliteAll, sqliteRun } from '../../src/core/sqlite-wrapper.js';

const roots: string[] = [];
const stores: SQLiteEventStore[] = [];
const connections: Database.Database[] = [];

afterEach(async () => {
  for (const db of connections.splice(0)) db.close();
  for (const store of stores.splice(0)) await store.close().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const NOW = new Date('2026-12-26T00:00:00.000Z');
const OLD = new Date('2026-08-01T00:00:00.000Z'); // 147 days before NOW
const RECENT = new Date('2026-12-01T00:00:00.000Z'); // 25 days before NOW

/** Filler of distinct words so that only the marked words are searchable. */
function filler(length: number, word: string): string {
  return `${word} `.repeat(Math.ceil(length / (word.length + 1))).slice(0, length);
}

/** Tool output whose head, middle and tail each hold one searchable word. */
function longOutput(): string {
  return `headword ${filler(4000, 'alpha')} middleword ${filler(4000, 'beta')} tailword`;
}

function toolContent(toolOutput: string): string {
  return JSON.stringify({
    toolName: 'Bash',
    toolInput: { command: 'npm test' },
    toolOutput,
    durationMs: 12,
    success: true
  });
}

async function openStore(): Promise<{ store: SQLiteEventStore; dbPath: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'cml-tool-retention-'));
  roots.push(dir);
  const dbPath = path.join(dir, 'events.sqlite');
  const store = new SQLiteEventStore(dbPath);
  await store.initialize();
  stores.push(store);
  return { store, dbPath };
}

async function append(
  store: SQLiteEventStore,
  eventType: string,
  timestamp: Date,
  content: string,
  metadata: Record<string, unknown> = {}
): Promise<string> {
  const result = await store.append({ eventType: eventType as never, sessionId: 's1', timestamp, content, metadata });
  return result.eventId!;
}

interface EventRow {
  id: string;
  event_type: string;
  session_id: string;
  timestamp: string;
  content: string;
  metadata: string | null;
}

function rowOf(store: SQLiteEventStore, id: string): EventRow {
  return sqliteAll<EventRow>(store.getDatabase(), 'SELECT * FROM events WHERE id = ?', [id])[0];
}

function allRows(db: Database.Database | ReturnType<SQLiteEventStore['getDatabase']>): unknown[] {
  return (db as Database.Database).prepare('SELECT rowid, * FROM events ORDER BY rowid').all();
}

function ftsMatches(store: SQLiteEventStore, word: string): string[] {
  // Joined on rowid so it reads the same with or without an event_id column in the index.
  return sqliteAll<{ id: string }>(
    store.getDatabase(),
    'SELECT e.id FROM events_fts JOIN events e ON e.rowid = events_fts.rowid WHERE events_fts MATCH ?',
    [word]
  ).map((row) => row.id);
}

describe('trimToolOutputContent', () => {
  it('keeps the head and tail of long plain text with a marker naming the removed characters', () => {
    const text = 'H'.repeat(TOOL_OUTPUT_KEEP_HEAD_CHARS) + 'M'.repeat(5000) + 'T'.repeat(TOOL_OUTPUT_KEEP_TAIL_CHARS);

    const trimmed = trimToolOutputContent(text);

    expect(trimmed).not.toBeNull();
    expect(trimmed!.startsWith('H'.repeat(TOOL_OUTPUT_KEEP_HEAD_CHARS) + '\n')).toBe(true);
    expect(trimmed!.endsWith('\n' + 'T'.repeat(TOOL_OUTPUT_KEEP_TAIL_CHARS))).toBe(true);
    expect(trimmed).toContain('[... 5000 characters trimmed by tool-output retention ...]');
    expect(trimmed).not.toContain('M');
  });

  it('leaves text that is not much longer than what it keeps', () => {
    expect(trimToolOutputContent('short output')).toBeNull();
    expect(trimToolOutputContent('x'.repeat(TOOL_OUTPUT_KEEP_HEAD_CHARS + TOOL_OUTPUT_KEEP_TAIL_CHARS + 10))).toBeNull();
  });

  it('trims the long string values of a tool record and keeps it valid JSON', () => {
    const content = toolContent(longOutput());

    const trimmed = trimToolOutputContent(content);

    const parsed = JSON.parse(trimmed!);
    expect(parsed.toolName).toBe('Bash');
    expect(parsed.toolInput).toEqual({ command: 'npm test' });
    expect(parsed.success).toBe(true);
    expect(parsed.durationMs).toBe(12);
    expect(parsed.toolOutput.startsWith('headword ')).toBe(true);
    expect(parsed.toolOutput.endsWith(' tailword')).toBe(true);
    expect(parsed.toolOutput).toMatch(/\[\.\.\. \d+ characters trimmed by tool-output retention \.\.\.\]/);
    expect(parsed.toolOutput).not.toContain('middleword');
  });

  it('returns null for a tool record with no long value', () => {
    expect(trimToolOutputContent(toolContent('ok'))).toBeNull();
  });

  it('never splits a surrogate pair at the cut', () => {
    const emoji = '\u{1F600}';
    const text = 'a'.repeat(TOOL_OUTPUT_KEEP_HEAD_CHARS - 1) + emoji.repeat(4000);

    const trimmed = trimToolOutputContent(text)!;

    expect(trimmed.isWellFormed()).toBe(true);
  });
});

describe('trimOldToolOutput', () => {
  it('trims only old, long tool_observation rows and records it in their metadata', async () => {
    const { store } = await openStore();
    const oldLong = await append(store, 'tool_observation', OLD, toolContent(longOutput()), { toolName: 'Bash', success: true });
    const oldShort = await append(store, 'tool_observation', OLD, toolContent('ok'));
    const recentLong = await append(store, 'tool_observation', RECENT, toolContent(`recent ${longOutput()}`));
    const oldPrompt = await append(store, 'user_prompt', OLD, longOutput());
    const oldAnswer = await append(store, 'agent_response', OLD, longOutput());
    const oldSummary = await append(store, 'session_summary', OLD, longOutput());
    const before = Object.fromEntries([oldLong, oldShort, recentLong, oldPrompt, oldAnswer, oldSummary]
      .map((id) => [id, rowOf(store, id)]));

    const report = await trimOldToolOutput(store.getDatabase(), { olderThanDays: 90, apply: true, now: NOW });

    expect(report.rowsTrimmed).toBe(1);
    const trimmed = rowOf(store, oldLong);
    expect(trimmed.id).toBe(before[oldLong].id);
    expect(trimmed.timestamp).toBe(before[oldLong].timestamp);
    expect(trimmed.session_id).toBe(before[oldLong].session_id);
    expect(trimmed.content).toBe(trimToolOutputContent(before[oldLong].content));
    const metadata = JSON.parse(trimmed.metadata!);
    expect(metadata.toolName).toBe('Bash');
    expect(metadata.success).toBe(true);
    expect(metadata.retentionTrim).toEqual({
      policy: 'tool-output-v1',
      trimmedAt: NOW.toISOString(),
      olderThanDays: 90,
      originalLength: before[oldLong].content.length,
      originalBytes: Buffer.byteLength(before[oldLong].content, 'utf8')
    });
    for (const id of [oldShort, recentLong, oldPrompt, oldAnswer, oldSummary]) {
      expect(rowOf(store, id)).toEqual(before[id]);
    }
    expect(report.bytesBefore).toBe(Buffer.byteLength(before[oldLong].content, 'utf8'));
    expect(report.bytesAfter).toBe(Buffer.byteLength(trimmed.content, 'utf8'));
  });

  it('changes nothing more when run twice', async () => {
    const { store } = await openStore();
    await append(store, 'tool_observation', OLD, toolContent(longOutput()));
    await append(store, 'tool_observation', OLD, longOutput());
    await trimOldToolOutput(store.getDatabase(), { olderThanDays: 90, apply: true, now: NOW });
    const afterFirst = allRows(store.getDatabase());

    const second = await trimOldToolOutput(store.getDatabase(), { olderThanDays: 90, apply: true, now: NOW });

    expect(second.rowsTrimmed).toBe(0);
    expect(allRows(store.getDatabase())).toEqual(afterFirst);
  });

  it('dry run writes nothing, even through a read-only connection, and predicts the apply', async () => {
    const { store, dbPath } = await openStore();
    await append(store, 'tool_observation', OLD, toolContent(longOutput()));
    await append(store, 'tool_observation', OLD, longOutput());
    await append(store, 'tool_observation', RECENT, `recent ${longOutput()}`);
    const before = allRows(store.getDatabase());
    const readOnly = new Database(dbPath, { readonly: true });
    connections.push(readOnly);

    const preview = await trimOldToolOutput(readOnly, { olderThanDays: 90, apply: false, now: NOW });

    expect(preview.dryRun).toBe(true);
    expect(preview.rowsTrimmed).toBe(2);
    expect(preview.bytesBefore).toBeGreaterThan(preview.bytesAfter);
    expect(allRows(store.getDatabase())).toEqual(before);

    const applied = await trimOldToolOutput(store.getDatabase(), { olderThanDays: 90, apply: true, now: NOW });
    expect(applied.rowsTrimmed).toBe(preview.rowsTrimmed);
    expect(applied.bytesBefore).toBe(preview.bytesBefore);
    expect(applied.bytesAfter).toBe(preview.bytesAfter);
  });

  it('keeps keyword search on tool output finding the kept head and tail, and the index in sync', async () => {
    const { store } = await openStore();
    const id = await append(store, 'tool_observation', OLD, toolContent(longOutput()));
    expect(ftsMatches(store, 'middleword')).toEqual([id]);

    await trimOldToolOutput(store.getDatabase(), { olderThanDays: 90, apply: true, now: NOW });

    const found = async (word: string) => (await store.keywordSearch(word, 10, { includeToolObservations: true }))
      .map((result) => result.event.id);
    expect(await found('headword')).toEqual([id]);
    expect(await found('tailword')).toEqual([id]);
    expect(await found('middleword')).toEqual([]);
    expect(ftsMatches(store, 'middleword')).toEqual([]);
    expect(() => sqliteRun(store.getDatabase(), `INSERT INTO events_fts(events_fts) VALUES('integrity-check')`))
      .not.toThrow();
  });

  it('drops queued embedding jobs of trimmed rows and queues none', async () => {
    const { store } = await openStore();
    const id = await append(store, 'tool_observation', OLD, toolContent(longOutput()));
    const prompt = await append(store, 'user_prompt', OLD, 'a prompt');
    const db = store.getDatabase();
    sqliteRun(db, 'DELETE FROM embedding_outbox');
    // Stores from before the tool_observation exclusion still hold such jobs, with a copy of the old text.
    sqliteRun(db, `INSERT INTO embedding_outbox (id, event_id, content) VALUES ('job-tool', ?, 'old copy')`, [id]);
    sqliteRun(db, `INSERT INTO embedding_outbox (id, event_id, content) VALUES ('job-prompt', ?, 'a prompt')`, [prompt]);

    const report = await trimOldToolOutput(db, { olderThanDays: 90, apply: true, now: NOW });

    expect(report.embeddingJobsRemoved).toBe(1);
    expect(sqliteAll<{ id: string }>(db, 'SELECT id FROM embedding_outbox ORDER BY id').map((row) => row.id))
      .toEqual(['job-prompt']);
  });

  it('commits in small batches and writes one audit row for the run', async () => {
    const { store } = await openStore();
    for (let i = 0; i < 5; i++) await append(store, 'tool_observation', OLD, `${i} ${longOutput()}`);

    const report = await trimOldToolOutput(store.getDatabase(), { olderThanDays: 90, apply: true, now: NOW, batchRows: 2 });

    expect(report.rowsTrimmed).toBe(5);
    expect(report.batchesCommitted).toBe(3);
    const audits = sqliteAll<{ operation: string; after_json: string }>(
      store.getDatabase(),
      `SELECT operation, after_json FROM memory_governance_audit WHERE operation = 'tool_output_trim'`
    );
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0].after_json)).toMatchObject({ rowsTrimmed: 5, batches: 3, olderThanDays: 90 });
  });

  it('stops without throwing when another writer holds the lock, and a re-run finishes', async () => {
    const { store, dbPath } = await openStore();
    for (let i = 0; i < 3; i++) await append(store, 'tool_observation', OLD, `${i} ${longOutput()}`);
    store.getDatabase().pragma('busy_timeout = 20');
    const hook = new Database(dbPath);
    connections.push(hook);
    hook.exec('BEGIN IMMEDIATE');

    const stopped = await trimOldToolOutput(store.getDatabase(), { olderThanDays: 90, apply: true, now: NOW });

    expect(stopped.stoppedBusy).toBeDefined();
    expect(stopped.rowsTrimmed).toBe(0);
    hook.exec('ROLLBACK');
    const resumed = await trimOldToolOutput(store.getDatabase(), { olderThanDays: 90, apply: true, now: NOW });
    expect(resumed.stoppedBusy).toBeUndefined();
    expect(resumed.rowsTrimmed).toBe(3);
  });

  it('leaves a row whose metadata is not a JSON object and counts it', async () => {
    const { store } = await openStore();
    const id = await append(store, 'tool_observation', OLD, longOutput());
    sqliteRun(store.getDatabase(), `UPDATE events SET metadata = 'not json' WHERE id = ?`, [id]);
    const before = rowOf(store, id);

    const report = await trimOldToolOutput(store.getDatabase(), { olderThanDays: 90, apply: true, now: NOW });

    expect(report.rowsTrimmed).toBe(0);
    expect(report.rowsWithUnreadableMetadata).toBe(1);
    expect(rowOf(store, id)).toEqual(before);
  });
});
