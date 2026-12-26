import * as fs from 'node:fs';
import * as path from 'node:path';

import type { EventsFtsLayout, FullTextConversionResult } from '../../core/events-fts-layout.js';
import { SQLiteEventStore } from '../../core/sqlite-event-store.js';
import type { SQLiteDatabase } from '../../core/sqlite-wrapper.js';

export interface SearchIndexCommandOptions {
  project?: string;
  apply?: boolean;
  vacuum?: boolean;
}

export interface ResolvedSearchIndexOptions {
  projectPath: string;
  apply: boolean;
  vacuum: boolean;
}

export function resolveSearchIndexOptions(options: SearchIndexCommandOptions, cwd: string = process.cwd()): ResolvedSearchIndexOptions {
  if (options.project !== undefined && options.project.trim().length === 0) {
    throw new Error('repair search-index --project must not be empty');
  }
  if (options.vacuum && !options.apply) throw new Error('repair search-index --vacuum requires --apply');
  return { projectPath: options.project ?? cwd, apply: options.apply === true, vacuum: options.vacuum === true };
}

export type SearchIndexReport =
  | { store: 'missing'; apply: boolean }
  | {
    store: 'existing';
    apply: boolean;
    layoutBefore: EventsFtsLayout;
    layoutAfter: EventsFtsLayout;
    events: number;
    /**
     * What VACUUM can free from the old layout: the copies of event text the old
     * indexes keep, or the whole old indexes a conversion swapped out. Null when
     * SQLite cannot tell.
     */
    reclaimableBytes: number | null;
    conversion?: FullTextConversionResult;
    vacuum?: { fileBytesBefore: number; fileBytesAfter: number; elapsedMs: number };
  };

export interface SearchIndexDeps {
  onProgress?: (line: string) => void;
  freeDiskBytes?: (directory: string) => number;
}

/** The old indexes' copies of event text, and the old indexes a conversion kept until the next VACUUM. */
const COPY_TABLES = [
  'events_fts_content', 'events_conversation_fts_content',
  ...['events_fts_retired', 'events_conversation_fts_retired']
    .flatMap((table) => ['data', 'idx', 'content', 'docsize', 'config'].map((shadow) => `${table}_${shadow}`))
];

function reclaimableBytes(db: SQLiteDatabase): number | null {
  try {
    const row = db.prepare(`SELECT COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat
      WHERE aggregate = 1 AND name IN (${COPY_TABLES.map(() => '?').join(', ')})`).get(...COPY_TABLES) as { bytes: number };
    return row.bytes;
  } catch {
    return null; // SQLite built without the dbstat table
  }
}

function freeDiskBytes(directory: string): number {
  const stats = fs.statfsSync(directory);
  return stats.bavail * stats.bsize;
}

const PROGRESS_EVERY_MS = 5_000;

/**
 * Convert a project store's full-text indexes to read event text from
 * `events` (dry-run by default). The conversion runs in short write
 * transactions, so hooks keep writing; --vacuum then drops the old copies and
 * runs VACUUM, which blocks writers until it is done and needs free disk
 * about the size of the store.
 */
export async function runSearchIndexCommand(
  storagePath: string,
  options: Pick<ResolvedSearchIndexOptions, 'apply' | 'vacuum'>,
  deps: SearchIndexDeps = {}
): Promise<SearchIndexReport> {
  const dbPath = path.join(storagePath, 'events.sqlite');
  if (!fs.existsSync(dbPath)) return { store: 'missing', apply: options.apply };
  const fileBytes = () => [dbPath, `${dbPath}-wal`]
    .reduce((total, file) => total + (fs.existsSync(file) ? fs.statSync(file).size : 0), 0);

  if (options.vacuum) {
    const free = (deps.freeDiskBytes ?? freeDiskBytes)(storagePath);
    const needed = fileBytes();
    if (free < needed) {
      throw new Error(`VACUUM needs free disk about the size of the store (${megabytes(needed)}); ${megabytes(free)} is free. Nothing was changed.`);
    }
  }

  const store = new SQLiteEventStore(dbPath, options.apply ? {} : { readonly: true });
  try {
    const db = store.getDatabase();
    const layoutBefore = await store.fullTextIndexLayout();
    const events = (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;

    let conversion: FullTextConversionResult | undefined;
    if (options.apply) {
      let reportedAt = Date.now();
      conversion = await store.convertFullTextIndexes({
        onBatch: ({ doneRows, totalRows }) => {
          if (Date.now() - reportedAt < PROGRESS_EVERY_MS) return;
          reportedAt = Date.now();
          deps.onProgress?.(`Indexed ${doneRows} of ${totalRows} events`);
        }
      });
    }

    let vacuum: { fileBytesBefore: number; fileBytesAfter: number; elapsedMs: number } | undefined;
    if (options.vacuum) {
      const fileBytesBefore = fileBytes();
      const startedAt = Date.now();
      deps.onProgress?.('Running VACUUM; other sessions cannot write until it finishes');
      await store.vacuum();
      vacuum = { fileBytesBefore, fileBytesAfter: fileBytes(), elapsedMs: Date.now() - startedAt };
    }

    return {
      store: 'existing',
      apply: options.apply,
      layoutBefore,
      layoutAfter: await store.fullTextIndexLayout(),
      events,
      reclaimableBytes: reclaimableBytes(db),
      ...(conversion ? { conversion } : {}),
      ...(vacuum ? { vacuum } : {})
    };
  } finally {
    await store.close().catch(() => undefined);
  }
}

function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export function formatSearchIndexReport(report: SearchIndexReport): string {
  const lines = ['Full-text search index', `Mode: ${report.apply ? 'apply' : 'dry-run'}`];
  if (report.store === 'missing') {
    lines.push('No project store; nothing to convert.');
    return lines.join('\n');
  }
  lines.push(
    report.layoutBefore === report.layoutAfter
      ? `Layout: ${report.layoutAfter}`
      : `Layout: ${report.layoutBefore} -> ${report.layoutAfter}`,
    `Events: ${report.events}`,
    `Old index data VACUUM can free: ${report.reclaimableBytes === null ? 'unknown' : `about ${megabytes(report.reclaimableBytes)}`}`
  );
  if (report.conversion?.converted) {
    lines.push(`Converted ${report.conversion.rows} events in ${report.conversion.batches} batches (${seconds(report.conversion.elapsedMs)}).`);
  } else if (report.conversion) {
    lines.push('Already converted.');
  }
  if (report.vacuum) {
    lines.push(`VACUUM: ${megabytes(report.vacuum.fileBytesBefore)} -> ${megabytes(report.vacuum.fileBytesAfter)} (${seconds(report.vacuum.elapsedMs)})`);
  }
  if (!report.apply && report.layoutAfter === 'content-copy') {
    lines.push(
      'Dry-run only. Re-run with --apply to convert; other sessions keep writing meanwhile.',
      'Add --vacuum to then shrink the file: it blocks writers while it runs and needs free disk about the size of the store.'
    );
  } else if (!report.vacuum && (report.reclaimableBytes ?? 0) > 0 && report.layoutAfter === 'external-content') {
    lines.push('The file shrinks only after VACUUM: re-run with --apply --vacuum when no session needs to write for a while.');
  }
  return lines.join('\n');
}
