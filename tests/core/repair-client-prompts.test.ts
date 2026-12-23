import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { repairClientPrompts } from '../../src/core/repair-client-prompts.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import { createSQLiteDatabase } from '../../src/core/sqlite-wrapper.js';

const roots: string[] = [];
const prefix = '<!-- saycode:client-turn-prompt:ab-123:start -->\nPocketBase\n<!-- saycode:client-turn-prompt:ab-123:end -->';
async function seed() {
  const root = mkdtempSync(join(tmpdir(), 'prompt-repair-'));
  roots.push(root);
  const file = join(root, 'events.sqlite');
  const store = new SQLiteEventStore(file);
  await store.initialize();
  await store.close();
  const db = createSQLiteDatabase(file);
  const insert = db.prepare("INSERT INTO events(id,event_type,session_id,content,canonical_key,timestamp,metadata) VALUES (?,?,'s',?,'old','2026-12-01','{}')");
  insert.run('a', 'user_prompt', prefix + '\n\n요청');
  insert.run('b', 'user_prompt', prefix.replace('PocketBase', 'other') + '\n\n요청');
  insert.run('c', 'user_prompt', prefix.replace(':end', ':bad') + '\n\n원문');
  insert.run('d', 'agent_response', prefix);
  db.close();
  return file;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true }); });

describe('client prompt repair', () => {
  it('previews without edits, backs up, keeps turn identities, updates FTS and is repeatable', async () => {
    const file = await seed();
    expect(await repairClientPrompts(file)).toMatchObject({ eligible: 2, skipped: 1, updated: 0 });
    const result = await repairClientPrompts(file, true);
    expect(result.updated).toBe(2);
    if (!('backup' in result)) throw new Error('backup missing');
    const backup = createSQLiteDatabase(result.backup, { readonly: true });
    expect(backup.prepare("SELECT content FROM events WHERE id='a'").pluck().get()).toContain('PocketBase');
    backup.close();
    const db = createSQLiteDatabase(file, { readonly: true });
    expect(db.prepare("SELECT event_id FROM events_fts WHERE events_fts MATCH 'PocketBase' ORDER BY event_id").pluck().all()).toEqual(['c','d']);
    expect(db.prepare("SELECT count(*) FROM events WHERE content='요청'").pluck().get()).toBe(2);
    expect(db.prepare("SELECT count(*) FROM embedding_outbox WHERE content='요청'").pluck().get()).toBe(2);
    expect(db.prepare('SELECT count(*) FROM event_dedup').pluck().get()).toBe(1);
    db.close();
    expect(await repairClientPrompts(file, true)).toMatchObject({ eligible: 0, updated: 0 });
  });
  it('preserves known classifier history and leaves busy and quarantined prompts untouched', async () => {
    const file = await seed();
    const db = createSQLiteDatabase(file);
    try {
      db.prepare("UPDATE events SET metadata=? WHERE id='a'").run(JSON.stringify({
        source: 'codex', promptClassifier: { version: 2, removed: ['lesson_proposal_wrapper', 'unexpected text'] }
      }));
      db.prepare("UPDATE events SET metadata=? WHERE id='b'").run(JSON.stringify({ quarantine: true }));
      db.prepare("INSERT INTO embedding_outbox(id,event_id,content,status,retry_count) VALUES ('job','a',?,'processing',0)").run(prefix);
      expect(await repairClientPrompts(file, true)).toMatchObject({ eligible: 0, skipped: 3, updated: 0 });
      db.exec("UPDATE embedding_outbox SET status='pending' WHERE id='job'");
      expect(await repairClientPrompts(file, true)).toMatchObject({ updated: 1, skipped: 2 });
      expect(JSON.parse(db.prepare("SELECT metadata FROM events WHERE id='a'").pluck().get() as string)).toEqual({
        source: 'codex', promptClassifier: { version: 5, kind: 'user', removed: ['lesson_proposal_wrapper', 'client_turn_prompt'] }
      });
      expect(db.prepare("SELECT content FROM events WHERE id='b'").pluck().get()).toContain(prefix.replace('PocketBase', 'other'));
    } finally { db.close(); }
  });
  it('reports client-only rows without deleting them or creating an empty embedding', async () => {
    const file = await seed();
    const db = createSQLiteDatabase(file);
    try {
      db.prepare("UPDATE events SET content=? WHERE id='a'").run(prefix);
      for (const apply of [false, true]) {
        expect(await repairClientPrompts(file, apply)).toMatchObject({ clientOnly: 1, skipped: 2, eligible: 1 });
      }
      expect(db.prepare("SELECT content FROM events WHERE id='a'").pluck().get()).toBe(prefix);
      expect(db.prepare("SELECT count(*) FROM embedding_outbox WHERE event_id='a'").pluck().get()).toBe(0);
    } finally { db.close(); }
  });

  it('rolls back if the full-text index is not maintained', async () => {
    const file = await seed();
    const db = createSQLiteDatabase(file);
    db.exec('DROP TRIGGER events_fts_update');
    await expect(repairClientPrompts(file, true)).rejects.toThrow(/index verification/);
    expect(db.prepare("SELECT content FROM events WHERE id='a'").pluck().get()).toContain('PocketBase');
    expect(readdirSync(dirname(file)).filter(name => name.startsWith('before-prompt-repair-'))).toEqual([]);
    db.close();
  });
});
