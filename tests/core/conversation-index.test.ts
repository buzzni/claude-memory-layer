import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import type { EventType } from '../../src/core/types.js';

/**
 * Tool output is most of a busy store, and ranking one full-text match costs
 * reading all of them. Searches that do not want tool output therefore use an
 * index without it, which an existing store fills in as new events arrive.
 */
describe('conversation full-text index', () => {
  let dir = '';
  let store: SQLiteEventStore;
  let clock = 0;

  const open = async (options?: { readonly: boolean }) => {
    const opened = new SQLiteEventStore(path.join(dir, 'events.sqlite'), options);
    await opened.initialize();
    return opened;
  };
  const add = async (eventType: EventType, content: string, sessionId = 'session-1', to = store) => {
    const result = await to.append({ eventType, sessionId, content, timestamp: new Date(Date.UTC(2026, 0, 1) + clock++ * 1000) });
    expect(result.success).toBe(true);
    return result.eventId!;
  };
  const found = async (query: string, limit = 10, options?: Parameters<SQLiteEventStore['keywordSearch']>[2]) =>
    (await store.keywordSearch(query, limit, options)).map((row) => row.event.content);
  const indexed = () => store.getDatabase()
    .prepare('SELECT e.content FROM events_conversation_fts_docsize d JOIN events e ON e.rowid = d.id ORDER BY d.id')
    .pluck().all() as string[];
  /** The store as 2.5.18 left it: a full index with its own copy of the text, and no conversation index. */
  const removeIndex = () => store.getDatabase().exec(`
    DROP TRIGGER events_conversation_fts_insert;
    DROP TRIGGER events_conversation_fts_delete;
    DROP TRIGGER events_conversation_fts_update;
    DROP TABLE events_conversation_fts;
    DROP TRIGGER events_fts_insert;
    DROP TRIGGER events_fts_delete;
    DROP TRIGGER events_fts_update;
    DROP TABLE events_fts;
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
    INSERT INTO events_fts(rowid, content, event_id) SELECT rowid, content, id FROM events;
  `);

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cml-conversation-index-'));
    store = await open();
  });

  afterEach(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('answers a search without tool output from the index that never held any', async () => {
    await add('tool_observation', 'rollback tool output');
    await add('agent_response', 'rollback answer');
    // With the full index emptied, only the conversation index can answer.
    store.getDatabase().exec('DELETE FROM events_fts');

    expect(await found('rollback')).toEqual(['rollback answer']);
    expect(indexed()).toEqual(['rollback answer']);
  });

  it('follows edits and deletions', async () => {
    const edited = await add('user_prompt', 'rollback the canary release');
    const deleted = await add('agent_response', 'rollback the staging release');
    store.getDatabase().prepare('UPDATE events SET content = ? WHERE id = ?').run('promote the canary release', edited);
    store.getDatabase().prepare('DELETE FROM events WHERE id = ?').run(deleted);

    expect(await found('rollback')).toEqual([]);
    expect(await found('promote')).toEqual(['promote the canary release']);

    const again = await add('agent_response', 'rollback the staging release again');
    expect(await store.deleteEventById(again)).toBe(true);
    expect(indexed()).toEqual(['promote the canary release']);
    await add('agent_response', 'rollback after a delete');
    expect(await found('rollback')).toEqual(['rollback after a delete']);
  });

  it('keeps finding old events in an upgraded store while later writes fill the index', async () => {
    for (let i = 0; i < 230; i++) {
      await add('agent_response', `rollback answer ${i}`);
      if (i % 10 === 0) await add('tool_observation', `rollback tool output ${i}`);
    }
    removeIndex();
    await store.close();
    store = await open();

    expect(indexed()).toEqual([]);
    expect(await found('answer 7')).toContain('rollback answer 7');

    let writes = 0;
    while (indexed().length < 230 + writes) {
      expect(await found('answer 7')).toContain('rollback answer 7');
      await add('user_prompt', `unrelated prompt ${writes++}`);
      expect(writes).toBeLessThan(10);
    }
    expect(new Set(indexed()).size).toBe(230 + writes);
    expect(indexed().some((content) => content.includes('tool output'))).toBe(false);
    store.getDatabase().exec('DELETE FROM events_fts');
    expect(await found('answer 7')).toContain('rollback answer 7');
  });

  it('puts off filling the index while another process is writing', async () => {
    await add('agent_response', 'rollback answer');
    removeIndex();
    await store.close();
    store = await open();
    const other = new Database(path.join(dir, 'events.sqlite'));
    const db = store.getDatabase();
    const prepare = db.prepare.bind(db);
    // The other process gets in right after the new event is committed.
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('INSERT INTO events_conversation_fts')) other.exec('BEGIN IMMEDIATE');
      return prepare(sql);
    }) as typeof db.prepare);

    const startedAt = performance.now();
    await add('agent_response', 'second answer');
    expect(performance.now() - startedAt).toBeLessThan(4_000);
    expect(indexed()).toEqual(['second answer']);

    spy.mockRestore();
    other.exec('ROLLBACK');
    other.close();
    await add('agent_response', 'third answer');
    expect(indexed()).toEqual(['rollback answer', 'second answer', 'third answer']);
  });

  it('searches a store it may not write to, with or without the index', async () => {
    await add('agent_response', 'rollback answer');
    removeIndex();
    await store.close();
    store = await open({ readonly: true });

    expect(await found('rollback')).toEqual(['rollback answer']);
  });

  it('is rebuilt together with the full index', async () => {
    await add('agent_response', 'rollback answer');
    await add('tool_observation', 'rollback tool output');
    // Indexes that read from events are emptied with 'delete-all': a DELETE would remove rows they never held.
    store.getDatabase().exec(`
      INSERT INTO events_fts(events_fts) VALUES ('delete-all');
      INSERT INTO events_conversation_fts(events_conversation_fts) VALUES ('delete-all');
    `);

    await store.rebuildFtsIndex();

    expect(indexed()).toEqual(['rollback answer']);
    expect((await found('rollback', 10, { includeToolObservations: true })).sort()).toEqual(['rollback answer', 'rollback tool output']);
  });

  it('leaves out one session before ranking, so its own text cannot crowd out the others', async () => {
    const answer = await add('agent_response', 'rollback answer', 'earlier-session');
    await store.getDatabase().prepare(`UPDATE memory_levels SET level = 'L1' WHERE event_id = ?`).run(answer);
    for (let i = 0; i < 5; i++) await add('agent_response', `rollback rollback ${i}`, 'current-session');
    store.getDatabase().exec(`
      UPDATE memory_levels SET level = 'L1';
      INSERT INTO memory_helpfulness (id, event_id, session_id, cited_at) SELECT id, id, 'reader-session', '2026-01-02T00:00:00.000Z' FROM events;
    `);

    expect(await found('rollback', 3)).not.toContain('rollback answer');
    expect(await found('rollback', 3, { excludeSessionId: 'current-session' })).toEqual(['rollback answer']);
    expect((await store.searchGraduatedEvidence('rollback', 3, { excludeSessionId: 'current-session' })).map((row) => row.event.content))
      .toEqual(['rollback answer']);
  });
});
