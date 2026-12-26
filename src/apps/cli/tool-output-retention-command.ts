/**
 * `retention trim-tool-output`: preview, or with --apply run, the tool-output
 * retention policy (src/core/operations/tool-output-retention.ts) on one
 * project store or on every store. --apply needs operations.json
 * `retention.toolOutput.enabled`; the preview does not.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  TOOL_OUTPUT_KEEP_HEAD_CHARS,
  TOOL_OUTPUT_KEEP_TAIL_CHARS,
  trimOldToolOutput,
  type ToolOutputTrimReport
} from '../../core/operations/tool-output-retention.js';
import { hashProjectPath } from '../../core/registry/project-path.js';
import { SQLiteEventStore } from '../../core/sqlite-event-store.js';
import { createSQLiteDatabase, sqliteClose } from '../../core/sqlite-wrapper.js';
import type { MemoryOperationsConfig } from '../../core/types.js';
import { discoverMemoryStores } from './memory-audit-report.js';

type ToolOutputPolicy = MemoryOperationsConfig['retention']['toolOutput'];

export interface ToolOutputRetentionOptions {
  apply: boolean;
  olderThanDays: number;
  allProjects: boolean;
  projectPath: string;
}

export interface ToolOutputRetentionStoreResult {
  /** Project hash, or `global` for the store at the memory root. */
  store: string;
  report?: ToolOutputTrimReport;
  error?: string;
}

export interface ToolOutputRetentionReport {
  apply: boolean;
  olderThanDays: number;
  cutoff: string;
  stores: ToolOutputRetentionStoreResult[];
}

export function resolveToolOutputRetentionOptions(
  raw: { project?: string; allProjects?: boolean; olderThanDays?: string; apply?: boolean },
  policy: ToolOutputPolicy
): ToolOutputRetentionOptions {
  if (raw.project !== undefined && raw.allProjects) throw new Error('use --project or --all-projects, not both');
  let olderThanDays = policy.olderThanDays;
  if (raw.olderThanDays !== undefined) {
    olderThanDays = Number(raw.olderThanDays);
    if (!/^\d+$/.test(String(raw.olderThanDays).trim()) || !Number.isSafeInteger(olderThanDays) || olderThanDays < 1) {
      throw new Error('--older-than-days must be a whole number of days, 1 or more');
    }
  }
  const apply = raw.apply === true;
  if (apply && !policy.enabled) {
    throw new Error(
      'retention.toolOutput is off, so --apply is refused. Turn it on in ~/.claude-code/memory/operations.json '
      + '({"retention":{"toolOutput":{"enabled":true}}}); the preview without --apply works either way.'
    );
  }
  return { apply, olderThanDays, allProjects: raw.allProjects === true, projectPath: raw.project ?? process.cwd() };
}

function targetStores(options: ToolOutputRetentionOptions, memoryRoot: string): Array<{ store: string; dbPath: string }> {
  if (options.allProjects) {
    return discoverMemoryStores(memoryRoot).stores
      .map(({ storeHash, dbPath }) => ({ store: storeHash === '__global__' ? 'global' : storeHash, dbPath }));
  }
  const hash = hashProjectPath(options.projectPath);
  const dbPath = path.join(memoryRoot, 'projects', hash, 'events.sqlite');
  return fs.existsSync(dbPath) ? [{ store: hash, dbPath }] : [];
}

async function runOnStore(
  dbPath: string,
  memoryRoot: string,
  options: ToolOutputRetentionOptions,
  now: Date
): Promise<ToolOutputTrimReport> {
  const trimOptions = { olderThanDays: options.olderThanDays, apply: options.apply, now, actor: 'cli' };
  if (!options.apply) {
    // The preview reads a copy, so it cannot write to a store hooks are using.
    const db = createSQLiteDatabase(dbPath, { readonly: true, snapshot: true, canonicalMemoryRoot: memoryRoot, walMode: false });
    try {
      return await trimOldToolOutput(db, trimOptions);
    } finally {
      sqliteClose(db);
    }
  }
  const store = new SQLiteEventStore(dbPath);
  try {
    await store.initialize();
    return await trimOldToolOutput(store.getDatabase(), trimOptions);
  } finally {
    await store.close().catch(() => undefined);
  }
}

export async function runToolOutputRetention(
  options: ToolOutputRetentionOptions,
  deps: { homeDir?: string; now?: Date } = {}
): Promise<ToolOutputRetentionReport> {
  const memoryRoot = path.join(deps.homeDir ?? os.homedir(), '.claude-code', 'memory');
  const now = deps.now ?? new Date();
  const stores: ToolOutputRetentionStoreResult[] = [];
  for (const target of targetStores(options, memoryRoot)) {
    try {
      stores.push({ store: target.store, report: await runOnStore(target.dbPath, memoryRoot, options, now) });
    } catch (error) {
      stores.push({ store: target.store, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return {
    apply: options.apply,
    olderThanDays: options.olderThanDays,
    cutoff: new Date(now.getTime() - options.olderThanDays * 24 * 60 * 60 * 1000).toISOString(),
    stores
  };
}

/** 1 when a store failed or stopped busy, so a scheduled run is not read as complete. */
export function toolOutputRetentionExitCode(report: ToolOutputRetentionReport): number {
  return report.stores.some((store) => store.error !== undefined || store.report?.stoppedBusy !== undefined) ? 1 : 0;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function formatToolOutputRetentionReport(report: ToolOutputRetentionReport, json = false): string {
  if (json) return JSON.stringify(report, null, 2);
  const lines = [
    `Tool-output retention: ${report.apply ? 'APPLIED' : 'DRY RUN, nothing was modified'}`,
    `tool_observation rows older than ${report.olderThanDays} days (before ${report.cutoff.slice(0, 10)}): each long value `
      + `keeps its first ${TOOL_OUTPUT_KEEP_HEAD_CHARS} and last ${TOOL_OUTPUT_KEEP_TAIL_CHARS} characters`,
    ''
  ];
  if (report.stores.length === 0) {
    lines.push('No store found.');
    return lines.join('\n');
  }
  const verb = report.apply ? 'trimmed' : 'to trim';
  const totals = { rows: 0, before: 0, after: 0 };
  let untouched = 0;
  for (const { store, report: result, error } of report.stores) {
    if (error !== undefined) {
      lines.push(`${store}: FAILED (${error})`);
      continue;
    }
    if (!result || (result.rowsTrimmed === 0 && !result.stoppedBusy && result.rowsWithUnreadableMetadata === 0)) {
      untouched += 1;
      continue;
    }
    totals.rows += result.rowsTrimmed;
    totals.before += result.bytesBefore;
    totals.after += result.bytesAfter;
    lines.push(
      `${store}: ${result.rowsTrimmed} rows ${verb}, ${formatBytes(result.bytesBefore)} -> ${formatBytes(result.bytesAfter)} `
        + `(${formatBytes(result.bytesBefore - result.bytesAfter)} less)`
    );
    if (report.apply) {
      lines.push(
        `  ${result.batchesCommitted} batches, longest held the write lock ${Math.round(result.longestBatchLockMs)} ms; `
          + `${result.embeddingJobsRemoved} queued embedding jobs dropped`
      );
    }
    if (result.rowsWithUnreadableMetadata > 0) {
      lines.push(`  ${result.rowsWithUnreadableMetadata} rows left: their metadata is not a JSON object, so the trim could not be recorded`);
    }
    if (result.rowsSkipped > 0) lines.push(`  ${result.rowsSkipped} rows changed during the run and were left for the next one`);
    if (result.stoppedBusy) lines.push(`  STOPPED: the store stayed busy (${result.stoppedBusy}); re-run to continue`);
  }
  if (untouched > 0) lines.push(`${untouched} store(s) with nothing ${verb}`);
  lines.push('', `Total: ${totals.rows} rows, ${formatBytes(totals.before - totals.after)} less content`);
  lines.push(
    'The database file does not shrink until a VACUUM of the store hands the freed pages back (SQLite reuses them for new rows meanwhile); '
      + 'see docs/OPERATIONS.md (Tool-output retention).'
  );
  if (!report.apply && totals.rows > 0) {
    lines.push('Re-run with --apply to trim (needs retention.toolOutput.enabled in operations.json).');
  }
  return lines.join('\n');
}
