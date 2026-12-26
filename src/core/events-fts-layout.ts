import type { SQLiteDatabase } from './sqlite-wrapper.js';

/**
 * The full-text indexes over `events`: `events_fts` holds every event and
 * `events_conversation_fts` every event that is not a tool_observation.
 *
 * A new store's indexes keep only the index and read the text from `events`
 * by rowid (FTS5 external content). Stores from 2.5.30 and before have
 * indexes that each keep their own copy of the text, a third of the largest
 * store measured; they keep working as they are until a delete rebuilds the
 * indexes anyway.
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

const triggersOf = (suffix: string) => [
  `events_fts${suffix}_delete`, `events_fts${suffix}_update`, `events_fts${suffix}_insert`,
  `events_conversation_fts${suffix}_delete`, `events_conversation_fts${suffix}_update`, `events_conversation_fts${suffix}_insert`
];

/** The sync triggers of both layouts. */
export const FTS_TRIGGERS = triggersOf('');

/**
 * One index that reads its text from `events`, with the triggers that keep it
 * in step. FTS5 removes a row by tokenizing the text it was indexed from, so
 * the triggers pass the old text; a row that is not in the index must not be
 * removed, or the index breaks.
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

/** Both indexes reading their text from `events`, with their sync triggers. */
export const EXTERNAL_EVENTS_FTS_DDL = externalIndexDdl('events_fts', false) + externalIndexDdl('events_conversation_fts', true);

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
