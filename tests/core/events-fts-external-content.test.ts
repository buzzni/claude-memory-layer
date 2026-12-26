import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import type { SQLiteDatabase } from '../../src/core/sqlite-wrapper.js';
import type { EventType } from '../../src/core/types.js';

/**
 * The full-text indexes keep only the index and read the text from `events`.
 * The indexes as 2.5.30 created them each kept their own copy of it, about a
 * third of the largest store measured.
 */

/** Both indexes as 2.5.30 created them, filled from `events`. */
function makeContentCopyLayout(db: SQLiteDatabase): void {
  db.exec(`
    DROP TRIGGER IF EXISTS events_fts_insert; DROP TRIGGER IF EXISTS events_fts_delete; DROP TRIGGER IF EXISTS events_fts_update;
    DROP TRIGGER IF EXISTS events_conversation_fts_insert; DROP TRIGGER IF EXISTS events_conversation_fts_delete;
    DROP TRIGGER IF EXISTS events_conversation_fts_update;
    DROP TABLE IF EXISTS events_fts; DROP TABLE IF EXISTS events_conversation_fts;
    CREATE VIRTUAL TABLE events_fts USING fts5(content, event_id UNINDEXED, tokenize='porter unicode61');
    CREATE TRIGGER events_fts_insert AFTER INSERT ON events BEGIN
      INSERT INTO events_fts(rowid, content, event_id) VALUES (NEW.rowid, NEW.content, NEW.id);
    END;
    CREATE TRIGGER events_fts_delete AFTER DELETE ON events BEGIN
      DELETE FROM events_fts WHERE rowid = OLD.rowid;
    END;
    CREATE TRIGGER events_fts_update AFTER UPDATE ON events BEGIN
      DELETE FROM events_fts WHERE rowid = OLD.rowid;
      INSERT INTO events_fts(rowid, content, event_id) VALUES (NEW.rowid, NEW.content, NEW.id);
    END;
    CREATE VIRTUAL TABLE events_conversation_fts USING fts5(content, event_id UNINDEXED, tokenize='porter unicode61');
    CREATE TRIGGER events_conversation_fts_insert AFTER INSERT ON events WHEN NEW.event_type != 'tool_observation' BEGIN
      INSERT INTO events_conversation_fts(rowid, content, event_id) VALUES (NEW.rowid, NEW.content, NEW.id);
    END;
    CREATE TRIGGER events_conversation_fts_delete AFTER DELETE ON events WHEN OLD.event_type != 'tool_observation' BEGIN
      DELETE FROM events_conversation_fts WHERE rowid = OLD.rowid;
    END;
    CREATE TRIGGER events_conversation_fts_update AFTER UPDATE OF content ON events WHEN OLD.event_type != 'tool_observation' BEGIN
      UPDATE events_conversation_fts SET content = NEW.content WHERE rowid = OLD.rowid;
    END;
    INSERT INTO events_fts(rowid, content, event_id) SELECT rowid, content, id FROM events;
    INSERT INTO events_conversation_fts(rowid, content, event_id)
    SELECT rowid, content, id FROM events WHERE event_type != 'tool_observation';
  `);
}

const hasTable = (db: SQLiteDatabase, name: string) =>
  db.prepare(`SELECT 1 FROM sqlite_master WHERE name = ?`).get(name) !== undefined;

/** Every term with its document and occurrence counts, as FTS5 indexed it. */
function terms(db: SQLiteDatabase, schema: string, table: string): unknown[] {
  db.exec(`DROP TABLE IF EXISTS temp.vocab; CREATE VIRTUAL TABLE temp.vocab USING fts5vocab(${schema}, ${table}, row)`);
  const rows = db.prepare('SELECT term, doc, cnt FROM temp.vocab ORDER BY term').all();
  db.exec('DROP TABLE temp.vocab');
  return rows;
}

/** Each index holds exactly the rows it should, indexed from their current text. */
function expectIndexesMatchEvents(db: SQLiteDatabase): void {
  for (const [table, filter] of [
    ['events_fts', ''],
    ['events_conversation_fts', `WHERE event_type != 'tool_observation'`]
  ] as const) {
    db.exec(`
      DROP TABLE IF EXISTS temp.reference;
      CREATE VIRTUAL TABLE temp.reference USING fts5(content, tokenize='porter unicode61');
      INSERT INTO temp.reference(rowid, content) SELECT rowid, content FROM events ${filter};
    `);
    expect(db.prepare(`SELECT id FROM ${table}_docsize ORDER BY id`).pluck().all())
      .toEqual(db.prepare(`SELECT rowid FROM events ${filter} ORDER BY rowid`).pluck().all());
    expect(terms(db, 'main', table)).toEqual(terms(db, 'temp', 'reference'));
    db.exec(`INSERT INTO ${table}(${table}, rank) VALUES ('integrity-check', 0)`);
    db.exec('DROP TABLE temp.reference');
  }
  db.exec(`INSERT INTO events_fts(events_fts, rank) VALUES ('integrity-check', 1)`);
}

describe('full-text indexes that keep no copy of the event text', () => {
  let dir = '';
  let dbPath = '';
  let store: SQLiteEventStore;
  let clock = 0;

  const open = async (options?: { readonly: boolean }) => {
    const opened = new SQLiteEventStore(dbPath, options);
    await opened.initialize();
    return opened;
  };
  const add = async (eventType: EventType, content: string, sessionId = 'session-1', to = store) => {
    const result = await to.append({ eventType, sessionId, content, timestamp: new Date(Date.UTC(2026, 0, 1) + clock++ * 1000) });
    expect(result.success).toBe(true);
    return result.eventId!;
  };

  const WORDS = ['rollback', 'canary', 'deploy', 'release', 'schema', 'migration', 'index', 'search', 'token', 'cache',
    'worker', 'timeout', 'retry', 'vector', 'prompt', 'answer', 'session', 'summary', 'lesson', 'hook'];
  const TYPES: EventType[] = ['user_prompt', 'agent_response', 'tool_observation', 'tool_observation', 'session_summary'];

  /** Events of every kind over a few sessions, with overlapping words so ranks differ. */
  const seed = async (count: number, padding = '') => {
    for (let i = 0; i < count; i++) {
      const words = [WORDS[i % WORDS.length], WORDS[(i * 7) % WORDS.length], WORDS[(i * 3 + 1) % WORDS.length]];
      if (i % 4 === 0) words.push(WORDS[i % WORDS.length]);
      await add(TYPES[i % TYPES.length], `${words.join(' ')} item${i}${padding}`, `session-${i % 3}`);
    }
    const db = store.getDatabase();
    // Answers an earlier session used, for the graduated evidence lane.
    db.exec(`
      UPDATE memory_levels SET level = 'L1' WHERE event_id IN (SELECT id FROM events WHERE rowid % 2 = 0);
      INSERT INTO memory_helpfulness (id, event_id, session_id, cited_at)
      SELECT id, id, 'reader-session', '2026-01-02T00:00:00.000Z' FROM events WHERE rowid % 2 = 0;
    `);
  };

  /** What every search reading these indexes answers, with ranks. */
  const answers = async (from = store) => {
    const result: Record<string, unknown> = {};
    for (const query of ['rollback', 'canary deploy', 'schema migration index', 'item7', 'hook retry']) {
      const pick = (rows: Array<{ event: { id: string }; rank: number }>) => rows.map((row) => [row.event.id, row.rank]);
      result[`keyword ${query}`] = pick(await from.keywordSearch(query, 15));
      result[`tool ${query}`] = pick(await from.keywordSearch(query, 15, { includeToolObservations: true }));
      result[`other sessions ${query}`] = pick(await from.keywordSearch(query, 15, { excludeSessionId: 'session-1' }));
      result[`graduated ${query}`] = pick(await from.searchGraduatedEvidence(query, 10));
    }
    return result;
  };

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cml-fts-external-'));
    dbPath = path.join(dir, 'events.sqlite');
    store = await open();
  });

  afterEach(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('gives a new store indexes without their own copy of the text', async () => {
    const db = store.getDatabase();
    expect(await store.fullTextIndexLayout()).toBe('external-content');
    expect(hasTable(db, 'events_fts_content')).toBe(false);
    expect(hasTable(db, 'events_conversation_fts_content')).toBe(false);

    await add('agent_response', 'rollback answer');
    await add('tool_observation', 'rollback tool output');
    expect((await store.keywordSearch('rollback', 5)).map((row) => row.event.content)).toEqual(['rollback answer']);
    expect((await store.keywordSearch('rollback', 5, { includeToolObservations: true })).map((row) => row.event.content).sort())
      .toEqual(['rollback answer', 'rollback tool output']);
    expectIndexesMatchEvents(db);
  });

  it('keeps both indexes in step with inserts, edits and deletes, and never lets tool output into the conversation index', async () => {
    await seed(40);
    const db = store.getDatabase();
    const tool = db.prepare(`SELECT id FROM events WHERE event_type = 'tool_observation' ORDER BY rowid LIMIT 1`).pluck().get() as string;
    const prompt = db.prepare(`SELECT id FROM events WHERE event_type = 'user_prompt' ORDER BY rowid LIMIT 1`).pluck().get() as string;
    const answer = db.prepare(`SELECT id FROM events WHERE event_type = 'agent_response' ORDER BY rowid LIMIT 1`).pluck().get() as string;

    await add('agent_response', 'zebra answer');
    await add('tool_observation', 'zebra tool output');
    db.prepare('UPDATE events SET content = ? WHERE id = ?').run('okapi prompt', prompt);
    // A retention policy trims old tool output in place.
    db.prepare('UPDATE events SET content = ? WHERE id = ?').run('[trimmed okapi]', tool);
    db.prepare('UPDATE events SET access_count = access_count + 1').run();
    db.prepare('DELETE FROM events WHERE id = ?').run(answer);
    expectIndexesMatchEvents(db);

    // Changing the type moves a row into the conversation index and out again.
    db.prepare(`UPDATE events SET event_type = 'agent_response' WHERE id = ?`).run(tool);
    expectIndexesMatchEvents(db);
    db.prepare(`UPDATE events SET event_type = 'tool_observation', content = 'quagga output' WHERE id = ?`).run(tool);
    expectIndexesMatchEvents(db);

    expect((await store.keywordSearch('zebra', 5)).map((row) => row.event.content)).toEqual(['zebra answer']);
    expect((await store.keywordSearch('okapi', 5)).map((row) => row.event.content)).toEqual(['okapi prompt']);
    expect((await store.keywordSearch('quagga', 5, { includeToolObservations: true })).map((row) => row.event.content))
      .toEqual(['quagga output']);
    expect(await store.keywordSearch('quagga', 5)).toEqual([]);
  });

  it('leaves a store with the old indexes as it is, still searching and indexing new events', async () => {
    await seed(30);
    makeContentCopyLayout(store.getDatabase());
    await store.close();
    store = await open();
    const db = store.getDatabase();

    expect(await store.fullTextIndexLayout()).toBe('content-copy');
    expect(hasTable(db, 'events_fts_content')).toBe(true);
    await add('agent_response', 'zebra answer');
    db.prepare(`DELETE FROM events WHERE content LIKE '% item3'`).run();
    expect((await store.keywordSearch('zebra', 5)).map((row) => row.event.content)).toEqual(['zebra answer']);
    expect(await store.keywordSearch('item3', 5, { includeToolObservations: true })).toEqual([]);
  });

  it('converts a store with the old indexes without changing any search answer', async () => {
    await seed(200);
    makeContentCopyLayout(store.getDatabase());
    await store.close();
    store = await open();
    const before = await answers();

    const result = await store.convertFullTextIndexes({ batchRows: 37 });

    expect(result).toMatchObject({ converted: true, rows: 200 });
    expect(result.batches).toBeGreaterThan(1);
    expect(await store.fullTextIndexLayout()).toBe('external-content');
    const db = store.getDatabase();
    // The old copies stay until a VACUUM, which drops them first.
    expect(hasTable(db, 'events_fts_retired')).toBe(true);
    expect(hasTable(db, 'events_conversation_fts_retired')).toBe(true);
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'events%fts%' AND name NOT LIKE '%retired%'
      AND type IN ('table', 'trigger') ORDER BY name`).pluck().all()).toEqual([
      'events_conversation_fts', 'events_conversation_fts_config', 'events_conversation_fts_data',
      'events_conversation_fts_delete', 'events_conversation_fts_docsize', 'events_conversation_fts_idx',
      'events_conversation_fts_insert', 'events_conversation_fts_update',
      'events_fts', 'events_fts_config', 'events_fts_data', 'events_fts_delete', 'events_fts_docsize', 'events_fts_idx',
      'events_fts_insert', 'events_fts_update'
    ]);
    expectIndexesMatchEvents(db);
    expect(await answers()).toEqual(before);

    const readOnly = await open({ readonly: true });
    try {
      expect(await answers(readOnly)).toEqual(before);
    } finally {
      await readOnly.close();
    }
    expect(await store.convertFullTextIndexes()).toMatchObject({ converted: false });
    await store.vacuum();
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE name LIKE '%retired%'`).pluck().all()).toEqual([]);
    expect(await answers()).toEqual(before);
  });

  it('lets other processes write between batches, and indexes what they wrote', async () => {
    await seed(120);
    makeContentCopyLayout(store.getDatabase());
    await store.close();
    store = await open();
    const other = await open();
    const db = store.getDatabase();
    const ids = db.prepare('SELECT id FROM events ORDER BY rowid').pluck().all() as string[];
    let batch = 0;

    try {
      await store.convertFullTextIndexes({
        batchRows: 25,
        onBatch: async () => {
          if (batch++ !== 0) return;
          // Rows the conversion has not reached yet, and one it has.
          await add('agent_response', 'zebra written meanwhile', 'session-9', other);
          await add('tool_observation', 'zebra tool output meanwhile', 'session-9', other);
          const otherDb = other.getDatabase();
          otherDb.prepare('UPDATE events SET content = ? WHERE id = ?').run('okapi edited ahead', ids[100]);
          otherDb.prepare('DELETE FROM events WHERE id = ?').run(ids[110]);
          otherDb.prepare('UPDATE events SET content = ? WHERE id = ?').run('quagga edited behind', ids[3]);
          otherDb.prepare(`UPDATE events SET event_type = 'agent_response' WHERE id = ?`).run(ids[102]);
        }
      });
    } finally {
      await other.close();
    }

    expectIndexesMatchEvents(db);
    expect((await store.keywordSearch('zebra', 5)).map((row) => row.event.content)).toEqual(['zebra written meanwhile']);
    expect((await store.keywordSearch('okapi', 5, { includeToolObservations: true })).map((row) => row.event.content))
      .toEqual(['okapi edited ahead']);
    expect((await store.keywordSearch('quagga', 5, { includeToolObservations: true })).map((row) => row.event.content))
      .toEqual(['quagga edited behind']);
  });

  it('picks up after an interrupted conversion, and the old indexes answer until it finishes', async () => {
    await seed(120);
    makeContentCopyLayout(store.getDatabase());
    await store.close();
    store = await open();
    const before = await answers();
    let batch = 0;

    await expect(store.convertFullTextIndexes({
      batchRows: 25,
      onBatch: () => { if (batch++ === 1) throw new Error('interrupted'); }
    })).rejects.toThrow('interrupted');

    expect(await store.fullTextIndexLayout()).toBe('content-copy');
    expect(await answers()).toEqual(before);
    await add('agent_response', 'zebra after the interruption');
    await store.close();
    store = await open();

    expect(await store.convertFullTextIndexes({ batchRows: 25 })).toMatchObject({ converted: true });
    expectIndexesMatchEvents(store.getDatabase());
    expect((await store.keywordSearch('zebra', 5)).map((row) => row.event.content)).toEqual(['zebra after the interruption']);
  });

  it('converts an old store when a delete rebuilds the indexes anyway, without changing any search answer', async () => {
    await seed(120);
    makeContentCopyLayout(store.getDatabase());
    const before = await answers();
    const doomed = await add('agent_response', 'zebra to delete');

    expect(await store.deleteEventById(doomed)).toBe(true);

    expect(await store.fullTextIndexLayout()).toBe('external-content');
    expectIndexesMatchEvents(store.getDatabase());
    expect(await store.keywordSearch('zebra', 5)).toEqual([]);
    expect(await answers()).toEqual(before);
  });

  it('shrinks the file once converted and vacuumed, with the same answers', async () => {
    await seed(1500, ` ${'lorem ipsum dolor sit amet '.repeat(40)}`);
    makeContentCopyLayout(store.getDatabase());
    await store.close();
    store = await open();
    await store.vacuum();
    const sizeBefore = fs.statSync(dbPath).size;
    const before = await answers();

    await store.convertFullTextIndexes();
    await store.vacuum();

    const sizeAfter = fs.statSync(dbPath).size;
    expect(sizeAfter).toBeLessThan(sizeBefore * 0.75);
    expect(await answers()).toEqual(before);
    expectIndexesMatchEvents(store.getDatabase());
  });
});
