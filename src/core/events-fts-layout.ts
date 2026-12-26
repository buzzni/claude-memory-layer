/**
 * The full-text indexes over `events`: `events_fts` holds every event and
 * `events_conversation_fts` every event that is not a tool_observation.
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

export const FTS_TRIGGERS = [
  'events_fts_delete', 'events_fts_update', 'events_fts_insert',
  'events_conversation_fts_delete', 'events_conversation_fts_update', 'events_conversation_fts_insert'
];
