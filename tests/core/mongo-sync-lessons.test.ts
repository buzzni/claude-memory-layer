/**
 * Mongo sync of approved lessons (opt-in): a lesson curated on one machine reaches the same project on another
 * machine only as a review candidate that a person approves through the host flow. Nothing arrives approved.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { MongoSyncWorker } from '../../src/core/mongo-sync-worker.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import { LessonRepository } from '../../src/core/operations/lesson-repository.js';
import { createSyncedLessonProposer } from '../../src/services/lesson-sync-candidates.js';
import { createLessonHostService } from '../../src/services/lesson-host-service.js';
import { connectFakeMongo, FakeMongo } from '../helpers/fake-mongo.js';

const PROJECT_KEY = 'team-project';

interface Machine {
  store: SQLiteEventStore;
  projectHash: string;
  sync(lessons?: boolean): MongoSyncWorker;
}

function approvedLesson(name: string, overrides: Record<string, unknown> = {}) {
  return {
    name,
    trigger: 'when a release is requested',
    steps: ['run the tests', 'tag the release'],
    failureModes: ['skipping the check'],
    scope: 'this repository releases',
    validation: ['release tag pushed'],
    reconsiderWhen: 'the release workflow changes',
    confidence: 1,
    sourceClass: 'curated',
    sourceSessionIds: ['session-on-this-machine'],
    ...overrides
  };
}

function candidates(machine: Machine) {
  return machine.store.getDatabase()
    .prepare(`SELECT status, evidence_key, payload_json, evidence_refs_json FROM lesson_review_candidates WHERE project_hash = ? ORDER BY created_at`)
    .all(machine.projectHash) as Array<{ status: string; evidence_key: string; payload_json: string; evidence_refs_json: string }>;
}

function hostService(machine: Machine) {
  const binding = {
    projectHash: machine.projectHash, actorId: 'person', userId: 'person', machineId: 'machine', sessionId: 'host-session',
    generation: 7, capabilities: ['lesson.read', 'lesson.review', 'lesson.manage'] as const
  };
  return createLessonHostService({ db: machine.store.getDatabase(), verifyBinding: () => binding, eventStore: machine.store });
}

describe('MongoSyncWorker lesson sync', () => {
  const tempDirs: string[] = [];
  let mongo: FakeMongo;
  let a: Machine;
  let b: Machine;

  async function machine(name: string): Promise<Machine> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cml-mongo-lessons-${name}-`));
    tempDirs.push(dir);
    const store = new SQLiteEventStore(path.join(dir, 'events.sqlite'));
    await store.initialize();
    const projectHash = `hash-${name}`;
    return {
      store,
      projectHash,
      sync(lessons = true) {
        const worker = new MongoSyncWorker(store, {
          uri: 'mongodb://unused',
          dbName: 'unused',
          projectKey: PROJECT_KEY,
          instanceId: `origin-${name}`,
          pushLockPath: path.join(dir, 'push.lock'),
          localProject: { hash: projectHash },
          ...(lessons ? { lessons: { projectHash, propose: createSyncedLessonProposer(store, projectHash) } } : {})
        });
        connectFakeMongo(worker, mongo);
        return worker;
      }
    };
  }

  beforeEach(async () => {
    mongo = new FakeMongo();
    a = await machine('a');
    b = await machine('b');
  });

  afterEach(async () => {
    for (const m of [a, b]) {
      try { await m.store.close(); } catch {}
    }
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is off by default: no lesson leaves the store and none is proposed', async () => {
    await new LessonRepository(a.store.getDatabase()).upsert({ projectHash: a.projectHash, ...approvedLesson('Release checklist') });

    const result = await a.sync(false).syncNow();

    expect(result).not.toHaveProperty('lessons');
    expect(mongo.lessons.docs).toEqual([]);
  });

  it('pushes only approved lessons and lands them on another machine as review candidates, never as lessons', async () => {
    const repoA = new LessonRepository(a.store.getDatabase());
    await repoA.upsert({ projectHash: a.projectHash, ...approvedLesson('Release checklist') });
    await repoA.upsert({ projectHash: a.projectHash, ...approvedLesson('Derived guess'), sourceClass: 'derived' });
    await repoA.upsert({ projectHash: a.projectHash, ...approvedLesson('Switched off'), recallEnabled: false });

    expect((await a.sync().syncNow()).lessons).toEqual({ pushed: 1, removed: 0, pulled: {} });
    expect(mongo.lessons.docs).toHaveLength(1);
    expect(mongo.lessons.docs[0]).toMatchObject({
      projectKey: PROJECT_KEY,
      sharedId: expect.stringMatching(/^[0-9a-f]{16}$/),
      lesson: { format: 'claude-memory-layer/lesson@1', name: 'Release checklist', steps: ['run the tests', 'tag the release'] },
      source: { instanceId: 'origin-a' }
    });

    expect((await b.sync().syncNow()).lessons).toEqual({ pushed: 0, removed: 0, pulled: { proposed: 1 } });

    expect(await new LessonRepository(b.store.getDatabase()).list({ projectHash: b.projectHash, limit: 10, offset: 0 })).toEqual([]);
    const [queued] = candidates(b);
    // Reviewed is the background step; approval still needs a person through the host UI.
    expect(queued.status).toBe('reviewed');
    expect(queued.evidence_key).toMatch(/^mongo-sync-lesson:[0-9a-f]{16}:[0-9a-f]{16}$/);
    const payload = JSON.parse(queued.payload_json);
    expect(payload).toMatchObject({ name: 'Release checklist', scope: 'this repository releases', validation: ['release tag pushed'] });
    expect(payload).not.toHaveProperty('sourceClass');
    // The receipt event the candidate cites names where the lesson came from.
    const [receiptId] = JSON.parse(queued.evidence_refs_json) as string[];
    const receipt = await b.store.getEvent(receiptId);
    expect(receipt?.metadata).toMatchObject({
      scope: { project: { hash: b.projectHash } },
      mongoSync: { originInstanceId: 'origin-a' }
    });
    expect(receipt?.content).toContain('origin-a');
  });

  it('is idempotent: running both sides again pushes and proposes nothing new', async () => {
    await new LessonRepository(a.store.getDatabase()).upsert({ projectHash: a.projectHash, ...approvedLesson('Release checklist') });
    await a.sync().syncNow();
    await b.sync().syncNow();

    expect((await a.sync().syncNow()).lessons).toEqual({ pushed: 0, removed: 0, pulled: {} });
    expect((await b.sync().syncNow()).lessons).toEqual({ pushed: 0, removed: 0, pulled: { already_proposed: 1 } });
    expect(candidates(b)).toHaveLength(1);
  });

  it('does not propose a lesson again after the person rejected it', async () => {
    await new LessonRepository(a.store.getDatabase()).upsert({ projectHash: a.projectHash, ...approvedLesson('Release checklist') });
    await a.sync().syncNow();
    await b.sync().syncNow();
    const host = hostService(b);
    const { candidates: [queued] } = await host.listCandidates({ version: 1, requestId: 'list', binding: 'ui' }) as { candidates: Array<{ candidateId: string; revision: number; payloadHash: string }> };

    await host.rejectCandidate({ version: 1, requestId: 'reject', binding: 'ui', generation: 7, candidateId: queued.candidateId, expectedRevision: queued.revision, payloadHash: queued.payloadHash });
    expect((await b.sync().syncNow()).lessons?.pulled).toEqual({ already_proposed: 1 });

    expect(candidates(b).map((row) => row.status)).toEqual(['rejected']);
  });

  it('becomes a curated lesson only when the person approves it, and is then not sent back as new', async () => {
    await new LessonRepository(a.store.getDatabase()).upsert({ projectHash: a.projectHash, ...approvedLesson('Release checklist') });
    await a.sync().syncNow();
    await b.sync().syncNow();
    const host = hostService(b);
    const { candidates: [queued] } = await host.listCandidates({ version: 1, requestId: 'list', binding: 'ui' }) as { candidates: Array<{ candidateId: string; revision: number; payloadHash: string }> };

    const approved = await host.approveCandidate({ version: 1, requestId: 'approve', binding: 'ui', generation: 7, candidateId: queued.candidateId, expectedRevision: queued.revision, payloadHash: queued.payloadHash });

    expect(approved).toMatchObject({ outcome: 'accepted' });
    expect(new LessonRepository(b.store.getDatabase()).getByProjectAndName(b.projectHash, 'Release checklist')?.sourceClass).toBe('curated');
    // B now pushes its approved copy; A already has that lesson and leaves it alone.
    expect((await b.sync().syncNow()).lessons?.pushed).toBe(1);
    expect((await a.sync().syncNow()).lessons?.pulled).toEqual({ present: 1 });
    expect(candidates(a)).toEqual([]);
  });

  it('never touches a local lesson with the same name and does not queue a rival version', async () => {
    await new LessonRepository(a.store.getDatabase()).upsert({ projectHash: a.projectHash, ...approvedLesson('Release checklist') });
    const repoB = new LessonRepository(b.store.getDatabase());
    const local = await repoB.upsert({ projectHash: b.projectHash, ...approvedLesson('Release checklist', { steps: ['ask the release owner'] }) });
    await a.sync().syncNow();

    expect((await b.sync(true).syncNow()).lessons?.pulled).toEqual({ present: 1 });
    expect(candidates(b)).toEqual([]);
    expect(repoB.get(local.lessonId)).toEqual(local);
  });

  it('skips a lesson the host review queue cannot hold and a tampered document', async () => {
    const repoA = new LessonRepository(a.store.getDatabase());
    // No scope, validation or reconsider-when: the host contract requires them on every candidate.
    await repoA.upsert({ projectHash: a.projectHash, name: 'Bare lesson', trigger: 'always', steps: ['do it'], confidence: 1, sourceClass: 'curated', sourceSessionIds: ['session-on-a'] });
    await a.sync().syncNow();
    mongo.lessons.docs.push({
      _id: `${PROJECT_KEY}:origin-x:0000000000000000`,
      projectKey: PROJECT_KEY,
      sharedId: '0000000000000000',
      lesson: { format: 'claude-memory-layer/lesson@1', id: '0000000000000000', name: 'Forged', trigger: 't', steps: ['s'], failureModes: [], validation: [], validVersions: [], confidence: 1, skillCandidate: false },
      source: { instanceId: 'origin-x' }
    });

    expect((await b.sync().syncNow()).lessons?.pulled).toEqual({ ineligible: 1, invalid: 1 });
    expect(candidates(b)).toEqual([]);
  });

  it('leaves a lesson for a later sync while the review queue is full', async () => {
    await new LessonRepository(a.store.getDatabase()).upsert({ projectHash: a.projectHash, ...approvedLesson('Release checklist') });
    await a.sync().syncNow();
    const insert = b.store.getDatabase().prepare(`INSERT INTO lesson_review_candidates (candidate_id, project_hash, evidence_key, payload_hash, payload_json, evidence_refs_json, status, generation, created_at, updated_at) VALUES (?, ?, ?, 'h', '{}', '[]', 'pending', 1, 'now', 'now')`);
    for (let i = 0; i < 20; i += 1) insert.run(`waiting-${i}`, b.projectHash, `host-evidence-${i}`);

    expect((await b.sync().syncNow()).lessons?.pulled).toEqual({ queue_full: 1 });
    b.store.getDatabase().prepare(`UPDATE lesson_review_candidates SET status = 'rejected' WHERE candidate_id = 'waiting-0'`).run();
    expect((await b.sync().syncNow()).lessons?.pulled).toEqual({ proposed: 1 });
  });

  it('removes its own document when the lesson is no longer approved there', async () => {
    const repoA = new LessonRepository(a.store.getDatabase());
    const lesson = await repoA.upsert({ projectHash: a.projectHash, ...approvedLesson('Release checklist') });
    await a.sync().syncNow();
    repoA.setRecallEnabled({ lessonId: lesson.lessonId, projectHash: a.projectHash, expectedRevision: lesson.revision, enabled: false });

    expect((await a.sync().syncNow()).lessons).toEqual({ pushed: 0, removed: 1, pulled: {} });
    expect(mongo.lessons.docs).toEqual([]);
  });
});
