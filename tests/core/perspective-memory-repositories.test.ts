import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import { sqliteAll, sqliteGet } from '../../src/core/sqlite-wrapper.js';
import {
  ActorCardRepository,
  ActorRepository,
  PerspectiveObservationRepository,
  SessionActorRepository
} from '../../src/core/operations/index.js';
import { MemoryEvent } from '../../src/core/types.js';
import { PerspectiveConsolidator } from '../../src/core/operations/perspective-consolidator.js';
import { reviewConflict } from '../../src/core/operations/conflict-review.js';

const tempDirs: string[] = [];

async function createFixture(): Promise<{
  store: SQLiteEventStore;
  actors: ActorRepository;
  sessions: SessionActorRepository;
  cards: ActorCardRepository;
  observations: PerspectiveObservationRepository;
  cleanup: () => Promise<void>;
}> {
  const dir = mkdtempSync(join(tmpdir(), 'cml-perspective-memory-'));
  tempDirs.push(dir);
  const store = new SQLiteEventStore(join(dir, 'events.sqlite'));
  await store.initialize();
  const db = store.getDatabase();
  return {
    store,
    actors: new ActorRepository(db),
    sessions: new SessionActorRepository(db),
    cards: new ActorCardRepository(db),
    observations: new PerspectiveObservationRepository(db),
    cleanup: async () => store.close()
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Perspective memory schema tables', () => {
  it('creates actor, session actor, card, and observation tables with lookup indexes', async () => {
    const { store, cleanup } = await createFixture();
    const db = store.getDatabase();

    const actorColumns = sqliteAll<{ name: string }>(db, `PRAGMA table_info(memory_actors)`).map((row) => row.name);
    const sessionColumns = sqliteAll<{ name: string }>(db, `PRAGMA table_info(session_actors)`).map((row) => row.name);
    const cardColumns = sqliteAll<{ name: string }>(db, `PRAGMA table_info(actor_cards)`).map((row) => row.name);
    const observationColumns = sqliteAll<{ name: string }>(db, `PRAGMA table_info(perspective_observations)`).map((row) => row.name);
    const indexes = [
      ...sqliteAll<{ name: string }>(db, `PRAGMA index_list(memory_actors)`).map((row) => row.name),
      ...sqliteAll<{ name: string }>(db, `PRAGMA index_list(session_actors)`).map((row) => row.name),
      ...sqliteAll<{ name: string }>(db, `PRAGMA index_list(actor_cards)`).map((row) => row.name),
      ...sqliteAll<{ name: string }>(db, `PRAGMA index_list(perspective_observations)`).map((row) => row.name)
    ];
    const tableNames = sqliteAll<{ name: string }>(
      db,
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'perspective_observations_fts%' ORDER BY name`
    ).map((row) => row.name);
    const triggerNames = sqliteAll<{ name: string }>(
      db,
      `SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'perspective_observations_fts_%' ORDER BY name`
    ).map((row) => row.name);
    await cleanup();

    expect(actorColumns).toEqual(['actor_id', 'project_hash', 'kind', 'display_name', 'source', 'metadata_json', 'created_at', 'updated_at']);
    expect(sessionColumns).toEqual(['project_hash', 'session_id', 'actor_id', 'role_in_session', 'observe_self', 'observe_others', 'joined_at', 'left_at', 'metadata_json']);
    expect(cardColumns).toEqual(['card_id', 'project_hash', 'observer_actor_id', 'observed_actor_id', 'entries_json', 'source_event_ids_json', 'updated_by', 'created_at', 'updated_at']);
    expect(observationColumns).toEqual(expect.arrayContaining([
      'observation_id', 'project_hash', 'observer_actor_id', 'observed_actor_id', 'session_id',
      'level', 'content', 'confidence', 'source_event_ids_json', 'source_observation_ids_json',
      'created_by', 'metadata_json', 'content_hash', 'source_hash', 'created_at', 'updated_at', 'deleted_at'
    ]));
    expect(indexes).toEqual(expect.arrayContaining([
      'idx_memory_actors_project_kind',
      'idx_session_actors_session',
      'idx_actor_cards_perspective',
      'idx_perspective_observations_perspective_level',
      'idx_perspective_observations_session'
    ]));
    expect(tableNames).toEqual(expect.arrayContaining([
      'perspective_observations_fts',
      'perspective_observations_fts_data',
      'perspective_observations_fts_idx'
    ]));
    expect(tableNames).not.toContain('perspective_observations_fts_content');
    expect(triggerNames).toEqual([
      'perspective_observations_fts_delete',
      'perspective_observations_fts_insert',
      'perspective_observations_fts_update'
    ]);
  });

  it('backfills perspective observation FTS for legacy rows during writable initialization', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cml-perspective-memory-legacy-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'events.sqlite');
    const legacyDb = new Database(dbPath);
    legacyDb.exec(`
      CREATE TABLE perspective_observations (
        observation_id TEXT PRIMARY KEY,
        project_hash TEXT NOT NULL DEFAULT '',
        observer_actor_id TEXT NOT NULL,
        observed_actor_id TEXT NOT NULL,
        session_id TEXT,
        level TEXT NOT NULL,
        content TEXT NOT NULL,
        confidence REAL NOT NULL,
        source_event_ids_json TEXT NOT NULL DEFAULT '[]',
        source_observation_ids_json TEXT NOT NULL DEFAULT '[]',
        created_by TEXT NOT NULL,
        metadata_json TEXT,
        content_hash TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        UNIQUE(project_hash, observer_actor_id, observed_actor_id, level, content_hash, source_hash)
      );
      INSERT INTO perspective_observations (
        observation_id, project_hash, observer_actor_id, observed_actor_id, session_id,
        level, content, confidence, source_event_ids_json, source_observation_ids_json,
        created_by, metadata_json, content_hash, source_hash, created_at, updated_at, deleted_at
      ) VALUES (
        '11111111-1111-4111-8111-111111111111', 'project-1', 'assistant:hermes', 'user:default', 'session-a',
        'explicit', 'Legacy row mentions legacyneedle for FTS migration', 0.4, '["legacy-event"]', '[]',
        'manual', NULL, 'legacy-content-hash', 'legacy-source-hash', '2026-05-24T00:00:00.000Z', '2026-05-24T00:00:00.000Z', NULL
      );
    `);
    legacyDb.close();

    const store = new SQLiteEventStore(dbPath);
    await store.initialize();
    const observations = new PerspectiveObservationRepository(store.getDatabase());
    const matches = await observations.query({ projectHash: 'project-1', query: 'legacyneedle', limit: 5 });
    await store.close();

    expect(matches.map((item) => item.observationId)).toEqual(['11111111-1111-4111-8111-111111111111']);

    // Indexing a row a second time corrupts the index, so later starts must leave it alone.
    const restarted = new SQLiteEventStore(dbPath);
    await restarted.initialize();
    restarted.getDatabase().exec(`INSERT INTO perspective_observations_fts(perspective_observations_fts, rank) VALUES ('integrity-check', 1)`);
    await restarted.close();
  });

  it('does not create perspective schemas while initializing a read-only legacy store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cml-perspective-memory-readonly-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'events.sqlite');
    const legacyDb = new Database(dbPath);
    legacyDb.exec(`CREATE TABLE legacy_only (id TEXT PRIMARY KEY);`);
    legacyDb.close();

    const store = new SQLiteEventStore(dbPath, { readonly: true });
    await store.initialize();
    await store.close();

    const inspectDb = new Database(dbPath, { readonly: true });
    try {
      const tableNames = sqliteAll<{ name: string }>(
        inspectDb,
        `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`
      ).map((row) => row.name);
      expect(tableNames).toEqual(['legacy_only']);
    } finally {
      inspectDb.close();
    }
  });

  it('falls back to table-scan query for read-only legacy perspective stores without FTS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cml-perspective-memory-readonly-fts-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'events.sqlite');
    const legacyDb = new Database(dbPath);
    legacyDb.exec(`
      CREATE TABLE perspective_observations (
        observation_id TEXT PRIMARY KEY,
        project_hash TEXT NOT NULL DEFAULT '',
        observer_actor_id TEXT NOT NULL,
        observed_actor_id TEXT NOT NULL,
        session_id TEXT,
        level TEXT NOT NULL,
        content TEXT NOT NULL,
        confidence REAL NOT NULL,
        source_event_ids_json TEXT NOT NULL DEFAULT '[]',
        source_observation_ids_json TEXT NOT NULL DEFAULT '[]',
        created_by TEXT NOT NULL,
        metadata_json TEXT,
        content_hash TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        UNIQUE(project_hash, observer_actor_id, observed_actor_id, level, content_hash, source_hash)
      );
      INSERT INTO perspective_observations (
        observation_id, project_hash, observer_actor_id, observed_actor_id, session_id,
        level, content, confidence, source_event_ids_json, source_observation_ids_json,
        created_by, metadata_json, content_hash, source_hash, created_at, updated_at, deleted_at
      ) VALUES (
        '22222222-2222-4222-8222-222222222222', 'project-1', 'assistant:hermes', 'user:default', 'session-a',
        'explicit', 'Read-only legacy row mentions readonlyneedle for fallback search', 0.4, '["readonly-event"]', '[]',
        'manual', NULL, 'readonly-content-hash', 'readonly-source-hash', '2026-05-24T00:00:00.000Z', '2026-05-24T00:00:00.000Z', NULL
      );
    `);
    legacyDb.close();

    const store = new SQLiteEventStore(dbPath, { readonly: true });
    await store.initialize();
    const observations = new PerspectiveObservationRepository(store.getDatabase());
    const matches = await observations.query({ projectHash: 'project-1', query: 'readonlyneedle', limit: 5 });
    await store.close();

    const inspectDb = new Database(dbPath, { readonly: true });
    try {
      const tableNames = sqliteAll<{ name: string }>(
        inspectDb,
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'perspective_observations_fts%' ORDER BY name`
      ).map((row) => row.name);
      expect(tableNames).toEqual([]);
    } finally {
      inspectDb.close();
    }
    expect(matches.map((item) => item.observationId)).toEqual(['22222222-2222-4222-8222-222222222222']);
  });
});

describe('Perspective memory repositories', () => {
  it('upserts actors idempotently and resolves deterministic actors from events', async () => {
    const { actors, cleanup } = await createFixture();
    const first = await actors.upsert({
      projectHash: 'project-1',
      kind: 'user',
      displayName: ' 전하 ',
      source: 'discord',
      metadata: { platform: 'discord', token: 'dk' }
    });
    const second = await actors.upsert({
      actorId: first.actorId,
      projectHash: 'project-1',
      kind: 'user',
      displayName: '전하 updated',
      source: 'discord'
    });
    const event: MemoryEvent = {
      id: 'event-1',
      eventType: 'tool_observation',
      sessionId: 'session-a',
      timestamp: new Date('2026-05-23T00:00:00.000Z'),
      content: 'tool output',
      canonicalKey: 'canonical:event-1',
      dedupeKey: 'dedupe:event-1',
      metadata: { toolName: 'Read', source: 'claude' }
    };
    const resolved = await actors.resolveFromEvent(event, { projectHash: 'project-1' });
    const listed = await actors.list({ projectHash: 'project-1' });
    await cleanup();

    expect(second.actorId).toBe(first.actorId);
    expect(second.displayName).toBe('전하 updated');
    expect(JSON.stringify(first.metadata)).not.toContain('dk');
    expect(resolved.kind).toBe('tool');
    expect(resolved.displayName).toBe('Read');
    expect(listed.map((actor) => actor.actorId)).toEqual(expect.arrayContaining([first.actorId, resolved.actorId]));
  });

  it('tracks session actor membership and observation policy per project/session', async () => {
    const { sessions, cleanup } = await createFixture();
    await sessions.upsertMembership({
      projectHash: 'project-1',
      sessionId: 'session-a',
      actorId: 'user:default',
      roleInSession: 'speaker'
    });
    await sessions.upsertMembership({
      projectHash: 'project-1',
      sessionId: 'session-a',
      actorId: 'assistant:hermes',
      roleInSession: 'assistant',
      observeOthers: true
    });
    await sessions.setObservationPolicy({
      projectHash: 'project-1',
      sessionId: 'session-a',
      actorId: 'user:default',
      observeSelf: true,
      observeOthers: false
    });
    const members = await sessions.listBySession({ projectHash: 'project-1', sessionId: 'session-a' });
    await cleanup();

    expect(members).toHaveLength(2);
    expect(members.find((member) => member.actorId === 'user:default')?.observeSelf).toBe(true);
    expect(members.find((member) => member.actorId === 'user:default')?.observeOthers).toBe(false);
    expect(members.find((member) => member.actorId === 'assistant:hermes')?.observeOthers).toBe(true);
  });

  it('upserts actor cards with audit rows and project isolation', async () => {
    const { store, cards, cleanup } = await createFixture();
    const card = await cards.upsert({
      projectHash: 'project-1',
      observerActorId: 'assistant:hermes',
      observedActorId: 'user:default',
      entries: [
        'IDENTITY: founder of Buzzni',
        'INSTRUCTION: prefers autonomous Continue execution'
      ],
      sourceEventIds: ['event-1'],
      updatedBy: 'tester'
    });
    await cards.upsert({
      projectHash: 'project-2',
      observerActorId: 'assistant:hermes',
      observedActorId: 'user:default',
      entries: ['IDENTITY: other project only'],
      sourceEventIds: ['event-2'],
      updatedBy: 'tester'
    });
    const fetched = await cards.get({
      projectHash: 'project-1',
      observerActorId: 'assistant:hermes',
      observedActorId: 'user:default'
    });
    const auditRows = sqliteAll<Record<string, unknown>>(
      store.getDatabase(),
      `SELECT operation, actor, project_hash, target_type, target_id, after_json FROM memory_governance_audit WHERE target_type = 'actor_card'`
    );
    const cardAuditRow = auditRows.find((row) => row.target_id === card.cardId);
    await cleanup();

    expect(fetched?.cardId).toBe(card.cardId);
    expect(fetched?.entries).toEqual(card.entries);
    expect(fetched?.entries.join('\n')).not.toContain('other project');
    expect(auditRows).toHaveLength(2);
    expect(cardAuditRow?.operation).toBe('actor_card_upsert');
    expect(cardAuditRow?.actor).toBe('tester');
    expect(JSON.parse(String(cardAuditRow?.after_json)).entries).toEqual(card.entries);
  });

  it('creates, queries, orders, and soft-deletes perspective observations without cross-project leakage', async () => {
    const { store, observations, cleanup } = await createFixture();
    const explicit = await observations.create({
      projectHash: 'project-1',
      observerActorId: 'assistant:hermes',
      observedActorId: 'user:default',
      sessionId: 'session-a',
      level: 'explicit',
      content: 'User prefers TDD before implementation',
      confidence: 0.8,
      sourceEventIds: ['event-1'],
      createdBy: 'manual',
      actor: 'tester'
    });
    const contradiction = await observations.create({
      projectHash: 'project-1',
      observerActorId: 'assistant:hermes',
      observedActorId: 'user:default',
      sessionId: 'session-a',
      level: 'contradiction',
      content: 'Conflicting preference about auto-commit behavior',
      confidence: 0.9,
      sourceEventIds: ['event-2'],
      sourceObservationIds: [explicit.observationId],
      createdBy: 'manual',
      actor: 'tester'
    });
    await observations.create({
      projectHash: 'project-2',
      observerActorId: 'assistant:hermes',
      observedActorId: 'user:default',
      level: 'explicit',
      content: 'Other project secret should not leak',
      confidence: 1,
      sourceEventIds: ['event-other'],
      createdBy: 'manual',
      actor: 'tester'
    });

    const perspective = await observations.query({
      projectHash: 'project-1',
      observerActorId: 'assistant:hermes',
      observedActorId: 'user:default',
      query: 'preference conflicting',
      limit: 10
    });
    const bySource = await observations.listBySourceEvent({ projectHash: 'project-1', sourceEventId: 'event-1' });
    const deleted = await observations.deleteSoft({
      projectHash: 'project-1',
      observationId: explicit.observationId,
      actor: 'tester'
    });
    const afterDelete = await observations.query({
      projectHash: 'project-1',
      observerActorId: 'assistant:hermes',
      observedActorId: 'user:default',
      includeDeleted: false,
      limit: 10
    });
    const auditDelete = sqliteGet<Record<string, unknown>>(
      store.getDatabase(),
      `SELECT operation, actor, target_type, target_id FROM memory_governance_audit WHERE operation = 'perspective_observation_delete'`
    );
    await cleanup();

    expect(perspective.map((item) => item.observationId)).toEqual([contradiction.observationId, explicit.observationId]);
    expect(perspective.map((item) => item.content).join('\n')).not.toContain('Other project secret');
    expect(bySource.map((item) => item.observationId)).toEqual([explicit.observationId]);
    expect(deleted.deletedAt).toBeDefined();
    expect(afterDelete.map((item) => item.observationId)).toEqual([contradiction.observationId]);
    expect(auditDelete?.actor).toBe('tester');
  });

  it('uses full-text search to find low-confidence relevant observations beyond the confidence prefetch window', async () => {
    const { observations, cleanup } = await createFixture();
    const relevant = await observations.create({
      projectHash: 'project-1',
      observerActorId: 'assistant:hermes',
      observedActorId: 'user:default',
      level: 'explicit',
      content: 'Needleword observation should be found by content search even with low confidence',
      confidence: 0.01,
      sourceEventIds: ['needle-event'],
      createdBy: 'manual',
      actor: 'tester'
    });
    for (let i = 0; i < 30; i += 1) {
      await observations.create({
        projectHash: 'project-1',
        observerActorId: 'assistant:hermes',
        observedActorId: 'user:default',
        level: 'explicit',
        content: `High confidence irrelevant observation ${i}`,
        confidence: 1,
        sourceEventIds: [`irrelevant-event-${i}`],
        createdBy: 'manual',
        actor: 'tester'
      });
    }

    const matches = await observations.query({
      projectHash: 'project-1',
      observerActorId: 'assistant:hermes',
      observedActorId: 'user:default',
      query: 'needleword',
      limit: 5
    });
    await cleanup();

    expect(matches.map((item) => item.observationId)).toEqual([relevant.observationId]);
  });

  it('sanitizes persisted perspective observations and matches literal source ids with LIKE wildcard characters', async () => {
    const { observations, cleanup } = await createFixture();
    const wildcardSourceId = 'event_%_1';
    const saved = await observations.create({
      projectHash: 'project-1',
      observerActorId: 'assistant:hermes',
      observedActorId: 'user:default',
      level: 'explicit',
      content: 'User pasted token=dk and path /Users/example/private',
      confidence: 0.7,
      sourceEventIds: [wildcardSourceId],
      createdBy: 'manual',
      actor: 'tester',
      metadata: {
        token: 'dk',
        nested: { localPath: '/Users/example/private' }
      }
    });
    const bySource = await observations.listBySourceEvent({ projectHash: 'project-1', sourceEventId: wildcardSourceId });
    await cleanup();

    const serialized = JSON.stringify(saved);
    expect(serialized).not.toContain('token=dk');
    expect(serialized).not.toContain('/Users/example/private');
    expect(serialized).toContain('[REDACTED]');
    expect(bySource.map((item) => item.observationId)).toEqual([saved.observationId]);
  });

  it('matches source event ids exactly before applying limits, including JSON-escaped ids', async () => {
    const { observations, cleanup } = await createFixture();
    await observations.create({
      projectHash: 'project-1',
      observerActorId: 'assistant:hermes',
      observedActorId: 'user:default',
      level: 'explicit',
      content: 'Prefix collision source event',
      confidence: 1,
      sourceEventIds: ['event-10'],
      createdBy: 'manual',
      actor: 'tester'
    });
    const exact = await observations.create({
      projectHash: 'project-1',
      observerActorId: 'assistant:hermes',
      observedActorId: 'user:default',
      level: 'explicit',
      content: 'Exact source event',
      confidence: 0.1,
      sourceEventIds: ['event-1'],
      createdBy: 'manual',
      actor: 'tester'
    });
    const escapedSourceId = 'event-"quoted"\\id';
    const escaped = await observations.create({
      projectHash: 'project-1',
      observerActorId: 'assistant:hermes',
      observedActorId: 'user:default',
      level: 'explicit',
      content: 'JSON escaped source event',
      confidence: 0.9,
      sourceEventIds: [escapedSourceId],
      createdBy: 'manual',
      actor: 'tester'
    });

    const exactLimited = await observations.listBySourceEvent({ projectHash: 'project-1', sourceEventId: 'event-1', limit: 1 });
    const escapedMatches = await observations.listBySourceEvent({ projectHash: 'project-1', sourceEventId: escapedSourceId });
    await cleanup();

    expect(exactLimited.map((item) => item.observationId)).toEqual([exact.observationId]);
    expect(escapedMatches.map((item) => item.observationId)).toEqual([escaped.observationId]);
  });
});

describe('Approved perspective recall', () => {
  it.each(['FTS', 'fallback'])('prefers valid approved evidence at a relevance tie before limit 1 in %s', async (path) => {
    const { store, observations, cards, cleanup } = await createFixture();
    const db = store.getDatabase();
    try {
      const scope = { projectHash: 'recall-project', observerActorId: 'observer', observedActorId: 'observed' };
      const input = { ...scope, sessionId: 'session-a', levels: ['explicit'], query: 'needle thread', limit: 1 };
      const options = { preferApproved: true };
      const evidence = await observations.create({ ...scope, content: 'needle approved', confidence: 0.1 });
      const higherConfidence = await Promise.all(Array.from({ length: 6 }, (_, i) =>
        observations.create({ ...scope, content: `needle candidate${i}`, sourceEventIds: [`event-${i}`], confidence: 0.95 - i / 10 })));
      const ordinary = higherConfidence[0].observationId;
      const conflict = await observations.create({
        ...scope, sessionId: 'session-a', content: 'conflicting evidence', level: 'contradiction',
        sourceObservationIds: [evidence.observationId]
      });
      const decide = (decision: 'approved' | 'pending' | 'dismissed', expectedRevision: string) =>
        reviewConflict(db, {
          projectHash: scope.projectHash, conflictId: conflict.observationId, decision, expectedRevision, apply: true,
          sourceId: decision === 'approved' ? evidence.observationId : undefined
        });
      if (path === 'fallback') db.exec(`
        DROP TRIGGER perspective_observations_fts_delete;
        DROP TRIGGER perspective_observations_fts_insert;
        DROP TRIGGER perspective_observations_fts_update;
        DROP TABLE perspective_observations_fts;
      `);

      const top = async (overrides = {}) => (await observations.query({ ...input, ...overrides }, options))[0]?.observationId;
      expect(await top()).toBe(ordinary);
      const approval = decide('approved', 'initial');
      expect(await top()).toBe(evidence.observationId);
      expect(await top({ query: 'need' })).toBe(evidence.observationId);
      expect((await observations.query(input))[0]?.observationId).toBe(ordinary);
      expect(await top({ observerActorId: undefined })).toBe(ordinary);
      expect(await top({ observedActorId: undefined })).toBe(ordinary);
      expect(await top({ includeDeleted: true })).toBe(ordinary);
      expect(await top({ query: undefined })).toBe(ordinary);
      expect(await top({ sessionId: 'session-b' })).toBe(ordinary);
      expect(await top({ query: 'missing' })).toBe(path === 'FTS' ? undefined : ordinary);

      db.prepare('UPDATE perspective_observations SET project_hash = ?, observed_actor_id = ? WHERE observation_id = ?')
        .run('another-project', scope.observedActorId, conflict.observationId);
      expect(await top()).toBe(ordinary);
      db.prepare('UPDATE perspective_observations SET project_hash = ?, observed_actor_id = ? WHERE observation_id = ?')
        .run(scope.projectHash, 'another-actor', conflict.observationId);
      expect(await top()).toBe(ordinary);
      db.prepare('UPDATE perspective_observations SET observed_actor_id = ?, session_id = NULL WHERE observation_id = ?')
        .run(scope.observedActorId, conflict.observationId);
      expect(await top()).toBe(evidence.observationId);

      db.prepare('UPDATE perspective_observations SET session_id = ? WHERE observation_id = ?')
        .run('session-b', evidence.observationId);
      expect(await top()).toBe(ordinary);
      db.prepare('UPDATE perspective_observations SET session_id = NULL WHERE observation_id = ?')
        .run(evidence.observationId);
      db.prepare('UPDATE perspective_observations SET source_observation_ids_json = ? WHERE observation_id = ?')
        .run(JSON.stringify({ id: evidence.observationId }), conflict.observationId);
      expect(await top()).toBe(ordinary);
      db.prepare('UPDATE perspective_observations SET source_observation_ids_json = ? WHERE observation_id = ?')
        .run(JSON.stringify([evidence.observationId]), conflict.observationId);
      for (const id of [conflict.observationId, evidence.observationId]) {
        db.prepare('UPDATE perspective_observations SET deleted_at = ? WHERE observation_id = ?')
          .run('2026-01-01', id);
        expect(await top()).toBe(ordinary);
        db.prepare('UPDATE perspective_observations SET deleted_at = NULL WHERE observation_id = ?').run(id);
        expect(await top()).toBe(evidence.observationId);
      }

      const pending = decide('pending', approval.revision);
      expect(await top()).toBe(ordinary);
      const dismissed = decide('dismissed', pending.revision);
      expect(await top()).toBe(ordinary);
      decide('approved', decide('pending', dismissed.revision).revision);

      const second = await observations.create({
        ...scope, content: 'second conflict', level: 'contradiction', sourceObservationIds: [evidence.observationId]
      });
      reviewConflict(db, { projectHash: scope.projectHash, conflictId: second.observationId, decision: 'approved',
        sourceId: evidence.observationId, expectedRevision: 'initial', apply: true });
      const ranked = await observations.query({ ...input, limit: 10 }, options);
      expect(ranked.filter(row => row.observationId === evidence.observationId)).toHaveLength(1);
      const consolidator = new PerspectiveConsolidator({
        observations, actorCards: cards, config: { enabled: true, enabledProjectHashes: [scope.projectHash],
          enabledKinds: ['deduction'], maxSourceObservations: 1 }
      });
      await consolidator.run(scope);
      const deductions = await observations.query({ ...scope, levels: ['deductive'] });
      expect(deductions.map(row => row.sourceObservationIds)).toEqual([[ordinary]]);

      // Even below the old five-row confidence window, two matches beat one approved match.
      const stronger = higherConfidence[5].observationId;
      db.prepare('UPDATE perspective_observations SET content = ? WHERE observation_id = ?').run('needle thread', stronger);
      expect(await top()).toBe(stronger);
      db.exec('DROP TABLE memory_governance_audit');
      expect(await top({ query: 'needle' })).toBe(ordinary);
    } finally {
      await cleanup();
    }
  });
});
