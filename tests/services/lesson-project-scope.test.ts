/**
 * A `.claude-memory-root` marker makes every directory below it share one memory
 * store. Lessons are instructions, so they stay with the project they were
 * approved in: a sibling project under the same marker must not receive them.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Hono } from 'hono';
import { buildPreEditContext } from '../../src/adapters/claude/hooks/pre-edit-memory.js';
import { buildMemoryAuditReport } from '../../src/apps/cli/memory-audit-report.js';
import { mongoLessonSyncOptions } from '../../src/apps/cli/mongo-sync-command.js';
import { statsRouter } from '../../src/apps/server/api/stats.js';
import { CANONICAL_MEMORY_PERMISSION_MODE_ENV } from '../../src/core/operations/canonical-memory-access-service.js';
import { applyLessonMove, planLessonMove } from '../../src/core/operations/lesson-move.js';
import { LessonRepository } from '../../src/core/operations/lesson-repository.js';
import { sharedLessonId } from '../../src/core/operations/lesson-share.js';
import {
  getProjectStoragePath,
  hashLessonProjectPath,
  hashProjectPath,
  MEMORY_ROOT_MARKER
} from '../../src/core/registry/project-path.js';
import { registerSession } from '../../src/core/registry/session-registry.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import { handleToolCall } from '../../src/extensions/mcp/handlers.js';
import { hashLessonCandidatePayload, openLessonHostService } from '../../src/services/lesson-host-service.js';
import { MemoryService } from '../../src/services/memory-service.js';

let root: string;
let workspace: string;
let projectA: string;
let projectB: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cml-lesson-scope-')));
  const home = join(root, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv(CANONICAL_MEMORY_PERMISSION_MODE_ENV, 'legacy');
  workspace = join(root, 'workspace');
  [projectA, projectB] = ['project-a', 'project-b'].map((name) => {
    const dir = join(workspace, name);
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: dir });
    return dir;
  }) as [string, string];
  writeFileSync(join(workspace, MEMORY_ROOT_MARKER), '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function withStore<T>(callback: (store: SQLiteEventStore) => Promise<T>): Promise<T> {
  const store = new SQLiteEventStore(join(getProjectStoragePath(workspace), 'events.sqlite'));
  await store.initialize();
  try {
    return await callback(store);
  } finally {
    await store.close();
  }
}

async function saveLesson(projectHash: string, name: string) {
  return withStore((store) => new LessonRepository(store.getDatabase()).upsert({
    projectHash, name, trigger: `When ${name}`, steps: [`Do ${name}`], sourceSessionIds: ['seed'], sourceClass: 'curated'
  }));
}

async function tool(name: string, args: Record<string, unknown>) {
  const result = await handleToolCall(name, args);
  const text = String(result.content[0]?.text);
  expect(result.isError, text).not.toBe(true);
  return JSON.parse(text);
}

async function withHost<T>(
  projectPath: string,
  callback: (host: Awaited<ReturnType<typeof openLessonHostService>>) => Promise<T>
): Promise<T> {
  let projectHash = '';
  const host = await openLessonHostService({
    projectPath,
    verifyBinding: () => ({
      projectHash, actorId: 'actor', userId: 'user', machineId: 'machine', sessionId: 'session', generation: 1,
      capabilities: ['lesson.read', 'lesson.review', 'lesson.manage'], normalEndSessionIds: ['session']
    })
  });
  projectHash = host.projectHash;
  try {
    return await callback(host);
  } finally {
    await host.close();
  }
}

const turn = { version: 1, binding: 'binding', generation: 1 };

async function approveThroughHost(projectPath: string, name: string) {
  return withHost(projectPath, async ({ service }) => {
    const evidence = await service.appendNormalEndEvidence({
      ...turn, requestId: `evidence-${name}`, evidenceKey: `key-${name}`, sessionId: 'session', content: 'the release check passed'
    }) as { eventId: string };
    const candidate = {
      name, trigger: `When running ${name}`, steps: ['Run the check'], confidence: 0.9,
      sourceSessionIds: ['session'], sourceEventIds: [evidence.eventId], failureModes: [], skillCandidate: false,
      scope: 'releases', validation: ['check passed'], reconsiderWhen: 'the check moves'
    };
    const payloadHash = hashLessonCandidatePayload(candidate);
    const queued = await service.enqueueCandidate({ ...turn, requestId: `queue-${name}`, evidenceKey: `key-${name}`, candidate }) as { candidateId: string; revision: number };
    const reviewed = await service.markReviewed({
      ...turn, requestId: `review-${name}`, candidateId: queued.candidateId, expectedRevision: queued.revision, payloadHash
    }) as { revision: number };
    await service.approveCandidate({
      ...turn, requestId: `approve-${name}`, candidateId: queued.candidateId, expectedRevision: reviewed.revision, payloadHash
    });
    return evidence.eventId;
  });
}

const hostLessonNames = (projectPath: string) => withHost(projectPath, async ({ service }) => {
  const page = await service.listLessons({ version: 1, binding: 'binding', requestId: 'list', limit: 50, offset: 0 }) as { lessons: Array<{ name: string }> };
  return page.lessons.map((lesson) => lesson.name);
});

describe('lessons below a memory-root marker', () => {
  it('keeps a lesson approved in the desktop host out of a sibling project', async () => {
    const eventId = await approveThroughHost(projectA, 'verifyRelease');

    expect(await hostLessonNames(projectA)).toEqual(['verifyRelease']);
    expect(await hostLessonNames(projectB)).toEqual([]);
    const recall = (projectPath: string) => withHost(projectPath, ({ service }) =>
      service.recall({ version: 1, binding: 'binding', turnId: 'turn', requestId: 'recall', query: 'Explain verifyRelease' }) as Promise<{ lessonIds: string[] }>);
    expect((await recall(projectA)).lessonIds).toHaveLength(1);
    expect((await recall(projectB)).lessonIds).toHaveLength(0);

    // The evidence is a memory: it stays in the shared scope the store is searched by.
    await withStore(async (store) => {
      expect((await store.getEvent(eventId))?.metadata).toMatchObject({ scope: { project: { hash: hashProjectPath(workspace) } } });
    });
  });

  it('keeps a lesson out of the hooks of a sibling project', async () => {
    await saveLesson(hashLessonProjectPath(projectA), 'lesson of A');
    const injected = async (projectPath: string) => {
      const service = new MemoryService({
        storagePath: getProjectStoragePath(projectPath), projectHash: hashProjectPath(projectPath), projectPath,
        readOnly: true, lightweightMode: true, analyticsEnabled: false
      });
      try {
        return (await service.listProjectLessonInjections(undefined)).map((item) => item.value.name);
      } finally {
        await service.shutdown();
      }
    };
    expect(await injected(projectA)).toEqual(['lesson of A']);
    expect(await injected(projectB)).toEqual([]);
  });

  it('keeps a lesson out of the pre-edit context and the context pack of a sibling project', async () => {
    const lesson = await saveLesson(hashLessonProjectPath(projectA), 'edit src/app.ts safely');
    for (const [projectPath, expected] of [[projectA, true], [projectB, false]] as const) {
      const preEdit = await buildPreEditContext({ cwd: projectPath, filePath: join(projectPath, 'src', 'app.ts'), sessionId: 'editing' });
      expect(preEdit.includes(lesson.name)).toBe(expected);
      const pack = await handleToolCall('mem-context-pack', { projectPath, query: 'edit src/app.ts safely' });
      // The pack repeats the query, so look for the lesson's step.
      expect(String(pack.content[0]?.text).includes(lesson.steps[0]!)).toBe(expected);
    }
  });

  it('scopes the MCP lesson tools to the project, and still accepts shared-memory events as sources', async () => {
    const eventId = await withStore(async (store) => {
      await store.importEvents([{
        id: '00000000-0000-4000-8000-000000000001', eventType: 'tool_observation', sessionId: 's', timestamp: new Date(),
        content: 'test passed', canonicalKey: 'k', dedupeKey: 'd', metadata: { scope: { project: { hash: hashProjectPath(projectA) } } }
      }]);
      return '00000000-0000-4000-8000-000000000001';
    });
    const save = (projectPath: string) => tool('mem-lesson-save', {
      projectPath, actor: 'me', name: 'shared name', trigger: 'when testing', steps: [`step of ${projectPath.slice(-1)}`], sourceEventIds: [eventId]
    });
    const a = await save(projectA);
    const b = await save(projectB);
    expect(b.lesson.lessonId).not.toBe(a.lesson.lessonId);

    const list = await tool('mem-lesson-list', { projectPath: projectB });
    expect(list.lessons.map((lesson: { lessonId: string }) => lesson.lessonId)).toEqual([b.lesson.lessonId]);
    expect((await tool('mem-lesson-get', { projectPath: projectA, name: 'shared name' })).lesson.steps).toEqual(['step of a']);
    expect((await tool('mem-lesson-get', { projectPath: projectB, lessonId: a.lesson.lessonId })).found).toBe(false);
  });

  it('registers a lesson for permissions from its own project, so an enforced read finds it', async () => {
    const lesson = await saveLesson(hashLessonProjectPath(projectA), 'guarded');
    const sync = await tool('mem-asset-catalog-sync', { projectPath: projectA, requesterActorId: 'owner', apply: true });
    expect(sync.items.map((item: { canonicalId: string }) => item.canonicalId)).toEqual([lesson.lessonId]);
    expect((await tool('mem-asset-catalog-sync', { projectPath: projectB, requesterActorId: 'owner' })).items).toEqual([]);
    vi.stubEnv(CANONICAL_MEMORY_PERMISSION_MODE_ENV, 'strict');
    expect((await tool('mem-lesson-get', { projectPath: projectA, name: 'guarded', requesterActorId: 'owner' })).found).toBe(true);
  });

  it('syncs only the lessons of the project, and queues pulled ones for it', async () => {
    await withStore(async (store) => {
      const options = mongoLessonSyncOptions({ lessons: true }, store, hashLessonProjectPath(projectA), hashProjectPath(projectA))!;
      expect(options.projectHash).toBe(hashLessonProjectPath(projectA));
      const lesson = {
        id: sharedLessonId('pulled'), name: 'pulled', trigger: 'when pulled', steps: ['do'], failureModes: [], confidence: 1,
        skillCandidate: false, scope: 'here', validation: ['ok'], reconsiderWhen: 'later', validVersions: []
      };
      expect(await options.propose([{ lesson: lesson as never, origin: { instanceId: 'other' } }])).toEqual(['proposed']);
      expect(store.getDatabase().prepare('SELECT project_hash FROM lesson_review_candidates').all())
        .toEqual([{ project_hash: hashLessonProjectPath(projectA) }]);
    });
    const [candidate] = await withHost(projectA, async ({ service }) =>
      (await service.listCandidates({ version: 1, binding: 'binding', requestId: 'list', limit: 10, offset: 0 }) as { candidates: Array<{ candidateId: string; revision: number; payloadHash: string }> }).candidates);
    // Approval re-checks that the receipt event is in the shared memory scope.
    await withHost(projectA, ({ service }) => service.approveCandidate({
      ...turn, requestId: 'approve', candidateId: candidate!.candidateId, expectedRevision: candidate!.revision, payloadHash: candidate!.payloadHash
    }));
    expect(await hostLessonNames(projectA)).toEqual(['pulled']);
  });

  it('counts the lessons of every project below the marker in reports on the shared store', async () => {
    registerSession('s-a', projectA);
    await saveLesson(hashLessonProjectPath(projectA), 'lesson of A');
    await saveLesson(hashLessonProjectPath(projectB), 'lesson of B');
    const report = buildMemoryAuditReport({ projectPath: projectA });
    expect(report.stores[0]?.lessonQuality).toMatchObject({ total: 2, otherScopeRows: 0 });
    const dashboard = await new Hono().route('/stats', statsRouter).request(`/stats/operations?project=${hashProjectPath(workspace)}`);
    expect((await dashboard.json()).lessons.total).toBe(2);
    const diagnostics = new MemoryService({ storagePath: getProjectStoragePath(workspace), projectHash: hashProjectPath(workspace), readOnly: true, lightweightMode: true, analyticsEnabled: false });
    expect((await diagnostics.getDerivationLiveness()).sources.curatedLessons).toBe(2);
    await diagnostics.shutdown();
  });
});

describe('moving lessons that the marker directory still holds', () => {
  const move = (projectPath: string, selectors: string[], apply = true) => withStore(async (store) => {
    const scope = { from: hashProjectPath(projectPath), to: hashLessonProjectPath(projectPath) };
    const plan = planLessonMove(store.getDatabase(), scope, selectors);
    if (apply) applyLessonMove(store.getDatabase(), scope, plan, 'tester');
    return plan;
  });
  const names = async (projectPath: string) => (await tool('mem-lesson-list', { projectPath })).lessons.map((lesson: { name: string }) => lesson.name).sort();

  it('moves the named lessons to the project and leaves the rest', async () => {
    const shared = hashProjectPath(workspace);
    const byId = await saveLesson(shared, 'first');
    await saveLesson(shared, 'second');
    await saveLesson(shared, 'third');
    expect(await names(projectA)).toEqual([]);

    expect((await move(projectA, [byId.lessonId, 'second'], false)).entries.map((entry) => entry.action)).toEqual(['move', 'move']);
    expect(await names(projectA)).toEqual([]);

    await move(projectA, [byId.lessonId, 'second']);
    expect(await names(projectA)).toEqual(['first', 'second']);
    expect(await names(projectB)).toEqual([]);
    expect(await names(workspace)).toEqual(['third']);
    await withStore(async (store) => {
      expect(new LessonRepository(store.getDatabase()).get(byId.lessonId)?.revision).toBe(2);
      expect(store.getDatabase().prepare("SELECT COUNT(*) AS n FROM memory_governance_audit WHERE operation = 'lesson_move' AND actor = 'tester'").get()).toEqual({ n: 2 });
    });
  });

  it('never overwrites a lesson of the project and reports a name it cannot find', async () => {
    await saveLesson(hashProjectPath(workspace), 'same');
    await saveLesson(hashLessonProjectPath(projectA), 'same');
    const plan = await move(projectA, ['same', 'absent']);
    expect(plan.entries.map((entry) => entry.action)).toEqual(['conflict', 'not_found']);
    expect(await names(workspace)).toEqual(['same']);
  });

  it('moves a runbook together with the lessons it absorbed, and not one of those alone', async () => {
    const shared = hashProjectPath(workspace);
    const runbook = await saveLesson(shared, 'runbook');
    const absorbed = await saveLesson(shared, 'absorbed');
    await withStore(async (store) => {
      store.getDatabase().prepare('UPDATE memory_lessons SET absorbed_into = ?, recall_enabled = 0 WHERE lesson_id = ?').run(runbook.lessonId, absorbed.lessonId);
    });
    expect((await move(projectA, ['absorbed'])).entries.map((entry) => entry.action)).toEqual(['absorbed']);
    await move(projectA, ['runbook']);
    await withStore(async (store) => {
      expect(new LessonRepository(store.getDatabase()).listAbsorbedInto(hashLessonProjectPath(projectA), runbook.lessonId).map((lesson) => lesson.name)).toEqual(['absorbed']);
    });
  });
});
