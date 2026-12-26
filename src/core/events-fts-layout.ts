import type { SQLiteDatabase } from './sqlite-wrapper.js';

/**
 * The full-text indexes over `events`: `events_fts` holds every event and
 * `events_conversation_fts` every event that is not a tool_observation.
 *
 * A new store's indexes keep only the index and read the text from `events`
 * by rowid (FTS5 external content). Stores from 2.5.30 and before have
 * indexes that each keep their own copy of the text, a third of the largest
 * store measured; they keep working as they are until
 * convertEventsFtsToExternalContent runs (`repair search-index --apply`) or
 * a delete rebuilds the indexes anyway.
 */

/**
 * Full-text index of everything except tool output. Tool output is most of a
 * busy store (81% on the two largest measured), and FTS5 has to read every
 * match of every search term to rank any of them, so a search that would drop
 * the tool rows anyway is about five times cheaper here than in events_fts.
 *
 * A store from before this index gets it empty: the insert trigger covers new
 * rows and extendConversationIndex the ones already there. The update trigger
 * does nothing for a row that is not in yet.
 */
const LEGACY_CONVERSATION_FTS_DDL = `
      CREATE VIRTUAL TABLE IF NOT EXISTS events_conversation_fts USING fts5(
        content,
        event_id UNINDEXED,
        tokenize='porter unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS events_conversation_fts_insert AFTER INSERT ON events
      WHEN NEW.event_type != 'tool_observation' BEGIN
        INSERT INTO events_conversation_fts(rowid, content, event_id) VALUES (NEW.rowid, NEW.content, NEW.id);
      END;

      CREATE TRIGGER IF NOT EXISTS events_conversation_fts_delete AFTER DELETE ON events
      WHEN OLD.event_type != 'tool_observation' BEGIN
        DELETE FROM events_conversation_fts WHERE rowid = OLD.rowid;
      END;

      CREATE TRIGGER IF NOT EXISTS events_conversation_fts_update AFTER UPDATE OF content ON events
      WHEN OLD.event_type != 'tool_observation' BEGIN
        UPDATE events_conversation_fts SET content = NEW.content WHERE rowid = OLD.rowid;
      END;
`;

/** Both indexes with their sync triggers, each keeping its own copy of the text. */
export const LEGACY_EVENTS_FTS_DDL = `
      -- FTS5 Full-Text Search for fast keyword search
      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
        content,
        event_id UNINDEXED,
        tokenize='porter unicode61'
      );

      -- Triggers to keep FTS in sync with events table
      CREATE TRIGGER IF NOT EXISTS events_fts_insert AFTER INSERT ON events BEGIN
        INSERT INTO events_fts(rowid, content, event_id) VALUES (NEW.rowid, NEW.content, NEW.id);
      END;

      CREATE TRIGGER IF NOT EXISTS events_fts_delete AFTER DELETE ON events BEGIN
        DELETE FROM events_fts WHERE rowid = OLD.rowid;
      END;

      CREATE TRIGGER IF NOT EXISTS events_fts_update AFTER UPDATE ON events BEGIN
        DELETE FROM events_fts WHERE rowid = OLD.rowid;
        INSERT INTO events_fts(rowid, content, event_id) VALUES (NEW.rowid, NEW.content, NEW.id);
      END;
      ${LEGACY_CONVERSATION_FTS_DDL}
`;

/** Fills both freshly created legacy indexes from `events`. */
export const LEGACY_EVENTS_FTS_POPULATE = `
      INSERT INTO events_fts(rowid, content, event_id)
      SELECT rowid, content, id FROM events;
      INSERT INTO events_conversation_fts(rowid, content, event_id)
      SELECT rowid, content, id FROM events WHERE event_type != 'tool_observation';
`;

/** Where a conversion builds the new indexes until they replace the old ones. */
const NEXT = '_next';

const triggersOf = (suffix: string) => [
  `events_fts${suffix}_delete`, `events_fts${suffix}_update`, `events_fts${suffix}_insert`,
  `events_conversation_fts${suffix}_delete`, `events_conversation_fts${suffix}_update`, `events_conversation_fts${suffix}_insert`
];

/** The sync triggers of both layouts, and of a conversion that has not finished. */
export const FTS_TRIGGERS = [...triggersOf(''), ...triggersOf(NEXT)];

/** Old indexes a conversion has swapped out but not dropped yet. */
const RETIRED = '_retired';

/** Tables a conversion that has not finished may leave behind; a rebuild drops them. */
export const CONVERSION_LEFTOVER_TABLES = [
  `events_fts${NEXT}`, `events_conversation_fts${NEXT}`, `events_fts${RETIRED}`, `events_conversation_fts${RETIRED}`
];

/**
 * One index that reads its text from `events`, with the triggers that keep it
 * in step. FTS5 removes a row by tokenizing the text it was indexed from, so
 * the triggers pass the old text; a row that is not in the index (one a
 * conversion has not reached yet) must not be removed, or the index breaks.
 * The update trigger fires on content only: the other columns, such as the
 * access count every recall updates, are not indexed.
 */
function externalIndexDdl(table: string, conversationOnly: boolean): string {
  const indexed = `EXISTS (SELECT 1 FROM ${table}_docsize WHERE id = OLD.rowid)`;
  const remove = `INSERT INTO ${table}(${table}, rowid, content) SELECT 'delete', OLD.rowid, OLD.content WHERE ${indexed};`;
  return `
      CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(
        content,
        content='events',
        content_rowid='rowid',
        tokenize='porter unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS ${table}_insert AFTER INSERT ON events
      ${conversationOnly ? "WHEN NEW.event_type != 'tool_observation' " : ''}BEGIN
        INSERT INTO ${table}(rowid, content) VALUES (NEW.rowid, NEW.content);
      END;

      CREATE TRIGGER IF NOT EXISTS ${table}_delete AFTER DELETE ON events
      ${conversationOnly ? "WHEN OLD.event_type != 'tool_observation' " : ''}BEGIN
        ${remove}
      END;

      CREATE TRIGGER IF NOT EXISTS ${table}_update AFTER UPDATE OF ${conversationOnly ? 'content, event_type' : 'content'} ON events
      ${conversationOnly ? "WHEN OLD.event_type != 'tool_observation' OR NEW.event_type != 'tool_observation' " : ''}BEGIN
        ${remove}
        INSERT INTO ${table}(rowid, content) SELECT NEW.rowid, NEW.content${conversationOnly ? " WHERE NEW.event_type != 'tool_observation'" : ''};
      END;
`;
}

const externalEventsFtsDdl = (suffix: string) =>
  externalIndexDdl(`events_fts${suffix}`, false) + externalIndexDdl(`events_conversation_fts${suffix}`, true);

/** Both indexes reading their text from `events`, with their sync triggers. */
export const EXTERNAL_EVENTS_FTS_DDL = externalEventsFtsDdl('');

/**
 * Fills a freshly created external-content conversation index. Never with the
 * FTS5 'rebuild' command: it would index tool output too.
 */
const EXTERNAL_CONVERSATION_FTS_POPULATE = `
      INSERT INTO events_conversation_fts(rowid, content)
      SELECT rowid, content FROM events WHERE event_type != 'tool_observation';
`;

/** Fills both freshly created external-content indexes. */
export const EXTERNAL_EVENTS_FTS_POPULATE = `
      INSERT INTO events_fts(rowid, content) SELECT rowid, content FROM events;
      ${EXTERNAL_CONVERSATION_FTS_POPULATE}
`;

/** Adds the rows in a range of `events` rowids that one index does not hold yet. */
function fillRange(table: string, conversationOnly: boolean): string {
  return `
      INSERT INTO ${table}(rowid, content)
      SELECT rowid, content FROM events
      WHERE rowid > @from AND rowid <= @to
        ${conversationOnly ? "AND event_type != 'tool_observation'" : ''}
        AND NOT EXISTS (SELECT 1 FROM ${table}_docsize d WHERE d.id = events.rowid)`;
}

export type FullTextIndexShape = 'missing' | 'external-content' | 'content-copy';

/** Whether an index exists, and whether it reads its text from `events` or keeps a copy. */
export function fullTextIndexShape(db: SQLiteDatabase, table: 'events_fts' | 'events_conversation_fts'): FullTextIndexShape {
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as { sql: string } | undefined;
  if (!row) return 'missing';
  // An older external-content index with an event_id column read events.event_id, which does not exist.
  return /content\s*=\s*'events'/i.test(row.sql) && !row.sql.includes('event_id') ? 'external-content' : 'content-copy';
}

export type EventsFtsLayout = 'external-content' | 'content-copy';

/** External content once both indexes read from `events`. */
export function eventsFtsLayout(db: SQLiteDatabase): EventsFtsLayout {
  return fullTextIndexShape(db, 'events_fts') === 'external-content'
    && fullTextIndexShape(db, 'events_conversation_fts') === 'external-content'
    ? 'external-content'
    : 'content-copy';
}

/**
 * Create the indexes a store opened by a writer is missing, without changing
 * the layout of the ones it has: every hook starts here, so this only writes
 * when something is missing, and never rebuilds a large index.
 */
export function ensureEventsFtsTables(db: SQLiteDatabase): void {
  const full = fullTextIndexShape(db, 'events_fts');
  const fresh = full === 'missing' && db.prepare('SELECT 1 FROM events LIMIT 1').get() === undefined;
  if (full === 'content-copy' || (full === 'missing' && !fresh)) {
    // A store from before the indexes keeps the old ones until it is converted.
    db.exec(LEGACY_EVENTS_FTS_DDL);
    return;
  }
  const conversationMissing = fullTextIndexShape(db, 'events_conversation_fts') === 'missing';
  db.transaction(() => {
    db.exec(EXTERNAL_EVENTS_FTS_DDL);
    // An external-content index has to hold every row its triggers may remove.
    if (full === 'external-content' && conversationMissing) db.exec(EXTERNAL_CONVERSATION_FTS_POPULATE);
  })();
}

export interface FullTextConversionProgress {
  /** Rows of `events` the batches have gone through. */
  doneRows: number;
  totalRows: number;
}

export interface FullTextConversionOptions {
  /** Rows of `events` in the first write transaction; later ones are sized to take about TARGET_BATCH_MS. */
  batchRows?: number;
  onBatch?: (progress: FullTextConversionProgress) => void | Promise<void>;
}

export interface FullTextConversionResult {
  converted: boolean;
  /** Rows the full index holds afterwards. */
  rows: number;
  batches: number;
  elapsedMs: number;
}

const FIRST_BATCH_ROWS = 200;
/**
 * How long one batch holds the write lock. A hook waits up to 5 s for it, and
 * rows differ a lot in size (5 KB on average on the largest store measured,
 * where batches of 2000 rows took up to 4.7 s), so batches are sized by time.
 */
const TARGET_BATCH_MS = 200;
const MAX_BATCH_ROWS = 20_000;
/** A pause between batches lets a hook waiting for the write lock take it. */
const MAX_PAUSE_MS = 100;

/**
 * Replace content-copy indexes with external-content ones while other
 * processes keep writing. The new indexes are created beside the old ones
 * with their own triggers, so every write from then on reaches both; the rows
 * already there are added in short write transactions, skipping any a
 * trigger added meanwhile; one last short transaction swaps the tables. Until
 * then the old indexes answer every search. An interrupted conversion picks up
 * where it stopped: the new indexes are kept in step all along.
 */
export async function convertEventsFtsToExternalContent(
  db: SQLiteDatabase,
  options: FullTextConversionOptions = {}
): Promise<FullTextConversionResult> {
  const startedAt = Date.now();
  let batchRows = Math.max(1, Math.floor(options.batchRows ?? FIRST_BATCH_ROWS));
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  if (eventsFtsLayout(db) === 'external-content') {
    return { converted: false, rows: count('events_fts_docsize'), batches: 0, elapsedMs: Date.now() - startedAt };
  }

  // Rows after this one are added by the new triggers.
  const lastRowid = db.transaction(() => {
    db.exec(externalEventsFtsDdl(NEXT));
    return (db.prepare('SELECT MAX(rowid) AS id FROM events').get() as { id: number | null }).id ?? 0;
  }).immediate();
  const totalRows = (db.prepare('SELECT COUNT(*) AS n FROM events WHERE rowid <= ?').get(lastRowid) as { n: number }).n;

  const fill = db.prepare(fillRange(`events_fts${NEXT}`, false));
  const fillConversation = db.prepare(fillRange(`events_conversation_fts${NEXT}`, true));
  const batchEnd = db.prepare('SELECT rowid AS id FROM events WHERE rowid > ? ORDER BY rowid LIMIT 1 OFFSET ?');
  const addBatch = db.transaction((from: number, to: number) => {
    fill.run({ from, to });
    fillConversation.run({ from, to });
  });

  const pause = (since: number) => new Promise((resolve) => setTimeout(resolve, Math.min(MAX_PAUSE_MS, Date.now() - since)));
  let from = 0;
  let doneRows = 0;
  let batches = 0;
  while (from < lastRowid) {
    const end = batchEnd.get(from, batchRows - 1) as { id: number } | undefined;
    const to = Math.min(end?.id ?? lastRowid, lastRowid);
    const batchStartedAt = Date.now();
    addBatch.immediate(from, to);
    const batchMs = Date.now() - batchStartedAt;
    batches += 1;
    doneRows = Math.min(totalRows, doneRows + batchRows);
    from = to;
    batchRows = Math.max(1, Math.min(MAX_BATCH_ROWS, Math.round(batchRows * TARGET_BATCH_MS / Math.max(batchMs, 1)), batchRows * 2));
    await options.onBatch?.({ doneRows, totalRows });
    await pause(batchStartedAt);
  }

  // Renaming is instant. Dropping the old copies has to read every page of them
  // (4 s for the 1.2 GB of copies of the largest store measured), so they are
  // kept until dropRetiredEventsFts runs right before a VACUUM, which holds the
  // write lock for longer anyway and is the only way to shrink the file.
  db.transaction(() => {
    for (const trigger of FTS_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
    for (const table of ['events_fts', 'events_conversation_fts'] as const) {
      db.exec(`DROP TABLE IF EXISTS ${table}${RETIRED}`);
      if (fullTextIndexShape(db, table) !== 'missing') db.exec(`ALTER TABLE ${table} RENAME TO ${table}${RETIRED}`);
      db.exec(`ALTER TABLE ${table}${NEXT} RENAME TO ${table}`);
    }
    db.exec(EXTERNAL_EVENTS_FTS_DDL);
  }).immediate();

  return { converted: true, rows: count('events_fts_docsize'), batches, elapsedMs: Date.now() - startedAt };
}

/** The old copies of the text a conversion swapped out, if any are left. */
export function retiredEventsFtsTables(db: SQLiteDatabase): string[] {
  return [`events_fts${RETIRED}`, `events_conversation_fts${RETIRED}`]
    .filter((table) => db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) !== undefined);
}

/** Drop the old copies a conversion swapped out. Long on a large store: run it before a VACUUM. */
export function dropRetiredEventsFts(db: SQLiteDatabase): void {
  for (const table of retiredEventsFtsTables(db)) db.exec(`DROP TABLE IF EXISTS ${table}`);
}
