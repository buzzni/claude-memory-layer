import { readLessonHostStatus } from '../../src/services/host-store.js';
import { hashProjectPath } from '../../src/core/registry/project-path.js';
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as hostContract from '../../src/services/lesson-host-service.js';
import { fitLessonBodies, lessonBlockBytes } from '../../src/services/lesson-host-delivery.js';
import { createLessonHostService, hashLessonCandidatePayload } from '../../src/services/lesson-host-service.js';
import { applyRunbookConsolidation } from '../../src/services/lesson-consolidation-service.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import { LessonRepository } from '../../src/core/operations/lesson-repository.js';
import { MemoryQueryService } from '../../src/core/engine/memory-query-service.js';
import { MemoryAssetPermissionService } from '../../src/core/operations/memory-asset-permission-service.js';
import { CANONICAL_MEMORY_PERMISSION_MODE_ENV } from '../../src/core/operations/canonical-memory-access-service.js';

const tempDirs: string[] = [];

function fixture(now?: () => number, projectPath?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cml-host-lessons-'));
  tempDirs.push(dir);
  const store = new SQLiteEventStore(join(dir, 'events.sqlite'));
  const bindings = new Map([
    ['reader', { projectHash: 'project-a', actorId: 'actor-a', userId: 'user-a', machineId: 'machine-a', sessionId: 'session-a', generation: 3, capabilities: ['lesson.read'] as const }],
    ['reviewer', { projectHash: 'project-a', actorId: 'actor-a', userId: 'user-a', machineId: 'machine-a', sessionId: 'session-a', generation: 3, capabilities: ['lesson.read', 'lesson.review', 'lesson.manage'] as const, normalEndSessionIds: ['session-a'] }],
    ['other-project', { projectHash: 'project-b', actorId: 'actor-b', userId: 'user-b', machineId: 'machine-b', sessionId: 'session-b', generation: 3, capabilities: ['lesson.read'] as const }]
  ]);
  const service = createLessonHostService({
    db: store.getDatabase(),
    projectPath,
    verifyBinding: async (binding: unknown) => {
      const verified = bindings.get(String(binding));
      if (!verified) throw new Error('untrusted host binding');
      return verified;
    }, eventStore: store,
    now
  });
  return { dir, store, service, bindings, cleanup: async () => store.close() };
}

async function seedSource(store: SQLiteEventStore, projectHash = 'project-a'): Promise<string> {
  const id = randomUUID();
  await store.importEvents([{
    id,
    eventType: 'tool_observation',
    sessionId: 'session-source',
    timestamp: new Date('2026-09-20T00:00:00.000Z'),
    content: 'focused test passed with verified result',
    canonicalKey: `event:${id}`,
    dedupeKey: `dedupe:${id}`,
    metadata: { scope: { project: { hash: projectHash } } }
  }]);
  return id;
}

function candidate(sourceEventId: string) {
  return {
    name: 'Verify focused changes',
    trigger: 'When changing a focused service',
    steps: ['Run focused tests', 'Run typecheck'],
    confidence: 0.9,
    sourceSessionIds: ['session-source'],
    sourceEventIds: [sourceEventId],
    failureModes: ['Do not skip verification'],
    skillCandidate: false,
    scope: 'this project focused service changes',
    validation: ['focused test passed'],
    reconsiderWhen: 'the test command or service boundary changes'
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('authenticated lesson host service', () => {
  it('delivers five intact checks within the desktop budget without shortening the approved lesson', async () => {
    const projectPath = '/' + 'p'.repeat(42);
    const { store, service, cleanup } = fixture(undefined, projectPath);
    await store.initialize();
    try {
      // Match the UTF-8 field lengths of the observed 2,274-byte block, without live content.
      const field = (bytes: number) => '검'.repeat(Math.floor(bytes / 3)) + 'x'.repeat(bytes % 3);
      const lesson = await new LessonRepository(store.getDatabase()).upsert({
        projectHash: 'project-a', name: 'verifyNativeRuntime ' + 'a'.repeat(24),
        trigger: field(121), scope: field(88), steps: [119, 183, 167, 159, 131].map(field),
        failureModes: [108, 115, 151].map(field), validation: [92, 105, 128].map(field),
        reconsiderWhen: field(123), sourceEventIds: [await seedSource(store)]
      });
      const turn = { version: 1, binding: 'reader', turnId: 'desktop-checks' };
      const request = { ...turn, requestId: 'select-checks', query: 'Explain verifyNativeRuntime' };
      const selected = await service.recall(request);
      const original = { ...lesson, injectionMode: 'direct' as const };
      expect(lessonBlockBytes([original], projectPath)).toBe(2274);
      expect(lessonBlockBytes(selected.lessons, projectPath)).toBe(1488);
      expect(selected).toMatchObject({ outcome: 'selected', lessonIds: [lesson.lessonId], lessons: [{
        lessonId: lesson.lessonId, revision: lesson.revision, injectionMode: 'direct',
        scope: lesson.scope, steps: lesson.steps, truncated: true, detailReference: 'mem-lesson-get'
      }] });
      expect(await service.recall(request)).toEqual(selected);
      expect(await service.ackDelivery({
        ...turn, requestId: 'deliver-checks', traceId: selected.traceId, lessonIds: selected.lessonIds,
        lessonRevisions: [{ lessonId: lesson.lessonId, revision: lesson.revision }]
      })).toMatchObject({ outcome: 'delivered' });
      expect(store.getDatabase().prepare("SELECT count(*) AS n FROM lesson_host_traces WHERE phase='read'").get()).toEqual({ n: 0 });
      const full = await service.get({ version: 1, binding: 'reader', requestId: 'get-checks', lessonId: lesson.lessonId });
      expect(full).toMatchObject({ outcome: 'found', lesson: {
        trigger: lesson.trigger, steps: lesson.steps, failureModes: lesson.failureModes,
        validation: lesson.validation, reconsiderWhen: lesson.reconsiderWhen
      } });
    } finally { await cleanup(); }
  });

  it('negotiates the larger frame and ties detail reads to the original turn, selection and revision', async () => {
    const { store, bindings, cleanup } = fixture();
    await store.initialize();
    try {
      const db = store.getDatabase();
      const service = createLessonHostService({
        db, lessonBlockMaxBytes: 3072, verifyBinding: key => bindings.get(String(key))!
      });
      const lesson = await new LessonRepository(db).upsert({
        projectHash: 'project-a', name: 'runtimeParityCheck', trigger: 'runtimeParityCheck',
        steps: Array(5).fill('검'.repeat(96)), validation: ['run smoke checks'],
        failureModes: ['runtime mismatch'], sourceEventIds: [await seedSource(store)]
      });
      const turn = { version: 1, binding: 'reader', turnId: 'turn-v2' };
      const result = await service.recall({ ...turn, requestId: 'select-v2', query: 'runtimeParityCheck' });
      const retry = { ...turn, requestId: 'select-v2', query: 'runtimeParityCheck', lookupFormat: 'turn' };
      expect(await service.recall(retry)).toEqual(result);
      await expect(service.recall({ ...retry, query: 'other' })).rejects.toThrow(/requestId payload conflict/);
      expect(result.lessons[0]).toMatchObject({ steps: lesson.steps, validation: lesson.validation });
      expect(result.lessons[0]).not.toHaveProperty('truncated');
      const ack = { ...turn, requestId: 'ack-v2', traceId: result.traceId, lessonIds: result.lessonIds,
        lessonRevisions: [{ lessonId: lesson.lessonId, revision: lesson.revision }], renderedBodies: true };
      expect(await service.ackDelivery(ack)).toMatchObject({ outcome: 'delivered', renderedStepCounts: [5] });
      const audit = await service.listTraces({ version: 1, requestId: 'audit-v2', binding: 'reviewer' });
      expect(audit.traces).toContainEqual(expect.objectContaining({ phase: 'delivered', renderedStepCounts: [5] }));
      const selection = { traceId: result.traceId, turnId: turn.turnId, revision: lesson.revision };
      const get = { version: 1, binding: 'reader', requestId: 'detail-v2', lessonId: lesson.lessonId };
      for (const change of [{ turnId: 'other' }, { traceId: 'missing' }, { revision: lesson.revision + 1 }]) {
        expect(await service.get({ ...get, selection: { ...selection, ...change } })).toEqual({ outcome: 'not_found' });
      }
      expect(db.prepare("SELECT count(*) AS n FROM lesson_host_traces WHERE phase='read'").get()).toEqual({ n: 0 });
      expect(await service.get({ ...get, selection })).toMatchObject({ outcome: 'found', lesson: { steps: lesson.steps } });
      const history = await service.listLessons({ version: 1, binding: 'reviewer', requestId: 'history' });
      expect(history.lessons[0].recentActivity).toMatchObject([
        { phase: 'read', revision: lesson.revision }, { phase: 'delivered', renderedSteps: 5 }, { phase: 'selected' }
      ]);
      expect(JSON.stringify(history.lessons[0].recentActivity)).not.toContain(turn.turnId);
      expect(db.prepare("SELECT turn_id FROM lesson_host_traces WHERE phase='read'").all()).toEqual([{ turn_id: turn.turnId }]);
    } finally { await cleanup(); }
  });

  it('counts UTF-8 and escaped path bytes, never cuts a step or skips a prerequisite', () => {
    const body = {
      lessonId: randomUUID(), revision: 12, name: '앱 배포', injectionMode: 'direct' as const,
      trigger: '배포 전', scope: '서명된 앱', validVersions: ['2.5', '3.0'],
      steps: ['먼저 확인', '🧩'.repeat(100), '후속 검사'], validation: ['x'.repeat(1200)]
    };
    const path = '/프로젝트/"테스트"';
    const [preview] = fitLessonBodies([body], path);
    expect(preview.steps).toEqual(body.steps);
    const exact = path + 'a'.repeat(1500 - lessonBlockBytes([preview], path));
    expect(lessonBlockBytes(fitLessonBodies([body], exact), exact)).toBe(1500);
    const longer = exact + '가'.repeat(20);
    const reduced = fitLessonBodies([body], longer);
    expect(reduced[0]).toMatchObject({ steps: [body.steps[0]], scope: body.scope, validVersions: body.validVersions, truncated: true });
    expect(lessonBlockBytes(reduced, longer)).toBeLessThanOrEqual(1500);
    expect(body.steps).toHaveLength(3);
  });

  it('shares one budget across allowed bodies and retains reference-only access and rank', () => {
    const direct = {
      lessonId: randomUUID(), revision: 1, name: 'first', trigger: 'signed application',
      injectionMode: 'direct' as const, steps: ['a'.repeat(110), 'b'.repeat(210)], validation: ['x'.repeat(1200)]
    };
    const summary = { ...direct, lessonId: randomUUID(), name: 'second', injectionMode: 'summary' as const };
    const reference = { lessonId: randomUUID(), revision: 3, name: 'third', injectionMode: 'reference' as const };
    const bodies = [direct, summary, reference];
    const fitted = fitLessonBodies(bodies, '/app');
    expect(fitted.map(entry => entry.lessonId)).toEqual(bodies.map(entry => entry.lessonId));
    expect(fitted[0].steps?.[0]).toBe(direct.steps[0]);
    expect(fitted[1]).toMatchObject({ injectionMode: 'summary', steps: [summary.steps[0]], truncated: true });
    expect(fitted[2]).toEqual(reference);
    expect(lessonBlockBytes(fitted, '/app')).toBeLessThanOrEqual(1500);
    expect(fitLessonBodies(bodies, '/app/' + '가'.repeat(600))).toEqual(bodies);
  });

  it('keeps complete blocks through 1500 bytes and defers unbreakable steps to the host preview', () => {
    const body = { lessonId: randomUUID(), name: 'tiny', revision: 1, injectionMode: 'direct' as const, steps: ['run'] };
    const exact = { ...body, steps: ['run' + 'x'.repeat(1500 - lessonBlockBytes([body]))] };
    expect(lessonBlockBytes([exact])).toBe(1500);
    expect(fitLessonBodies([exact])).toEqual([exact]);
    const tooLong = { ...exact, steps: [exact.steps[0] + 'x', 'never show this step alone'] };
    expect(fitLessonBodies([tooLong])).toEqual([tooLong]);
  });

  it('matches deployment variants while rejecting platform-only mentions and opt-outs', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const recall = (requestId: string, query: string) =>
        service.recall({ version: 1, binding: 'reader', turnId: 'mac', requestId, query });
      expect(await recall('empty', '배포 전 확인')).toMatchObject({ noMatchReason: 'no_eligible_lessons' });
      await new LessonRepository(store.getDatabase()).upsert({
        projectHash: 'project-a', name: 'macos-native-module-compatibility-validation',
        trigger: 'macOS 앱에 포함된 런타임이 네이티브 모듈을 사용하거나 앱을 다시 배포할 때',
        steps: ['내장 Node로 임시 DB를 검증한다'], confidence: 0.9, sourceEventIds: [await seedSource(store)]
      });
      const query = 'macOS 데스크톱 앱 배포 전에 Node.js와 SQLite 호환성을 어떻게 검증해야 해?';
      expect(await recall('alias', query)).toMatchObject({ outcome: 'selected' });
      expect(await recall('korean', '맥 앱을 배포할 때 Node.js와 SQLite 연동 검증 방법')).toMatchObject({ outcome: 'selected' });
      expect(await recall('icon', 'macOS 앱 아이콘 변경해줘')).toMatchObject({ noMatchReason: 'insufficient_match' });
      expect(await recall('optout', query + ' 교훈을 사용하지 마세요.')).toMatchObject({ noMatchReason: 'prohibited' });
      expect(await recall('skip-search', query + ' 교훈 검색 금지.')).toMatchObject({ noMatchReason: 'prohibited' });
      expect(await recall('skip-memory', query + ' 메모리는 조회하지 말고 답해줘.')).toMatchObject({ noMatchReason: 'prohibited' });
      expect(await recall('bare', '앱 배포')).toMatchObject({ noMatchReason: 'insufficient_match' });
      const { traces } = await service.listTraces({ version: 1, requestId: 'audit', binding: 'reviewer' });
      expect(traces).toContainEqual(expect.objectContaining({ requestId: 'icon', noMatchReason: 'insufficient_match' }));
      expect(JSON.stringify(traces)).not.toContain('아이콘');
    } finally { await cleanup(); }
  });

  it('limits history per lesson, keeps older timestamps and distinguishes zero from unknown counts', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const repo = new LessonRepository(store.getDatabase());
      const source = await seedSource(store);
      const lessons = await Promise.all([1, 2].map(n => repo.upsert({
        projectHash: 'project-a', name: 'verifyRuntimeCheck ' + n, trigger: 'verifyRuntimeCheck',
        steps: Array(n).fill('Check runtime'), sourceEventIds: [source]
      })));
      const turn = { version: 1, binding: 'reader', turnId: 'two-items' };
      const recall = (requestId: string) => service.recall({ ...turn, requestId, query: 'verifyRuntimeCheck' });
      const selection = await recall('pair');
      expect(selection.lessonIds).toHaveLength(2);
      const ack = { ...turn, traceId: selection.traceId, lessonIds: selection.lessonIds,
        lessonRevisions: selection.lessons.map(({ lessonId, revision }) => ({ lessonId, revision })) };
      const list = async () => (await service.listLessons({ version: 1, requestId: 'list', binding: 'reviewer' })).lessons;
      await service.ackDelivery({ ...ack, requestId: 'show', renderedBodies: true });
      for (const item of await list()) expect(item.recentActivity[0].renderedSteps).toBe(item.steps.length);
      await service.ackDelivery({ ...ack, requestId: 'legacy' });
      await service.ackDelivery({ ...ack, requestId: 'preview', renderedBodies: false });
      for (const item of await list()) {
        expect(item.recentActivity[0].renderedSteps).toBe(0);
        expect(item.recentActivity[1]).not.toHaveProperty('renderedSteps');
      }
      await service.get({ version: 1, requestId: 'one', binding: 'reader', lessonId: lessons[0].lessonId });
      for (let n = 0; n < 6; n++) await recall('more-' + n);
      for (const item of await list()) {
        expect(item.recentActivity).toHaveLength(5);
        expect(item.recentActivity.every(event => event.phase === 'selected')).toBe(true);
        expect(item.lastDeliveredAt).toBeTruthy();
        expect(Boolean(item.lastReadAt)).toBe(item.lessonId === lessons[0].lessonId);
      }
    } finally { await cleanup(); }
  });

  it('budgets a scoped lookup independently of the project path and keeps whole steps', () => {
    const bodies = [{ lessonId: 'd', revision: 2, name: 'check', injectionMode: 'direct' as const,
      steps: Array(10).fill('검'.repeat(120)) }, { lessonId: 's', revision: 3, name: 'restricted', injectionMode: 'summary' as const }];
    const path = '/project/' + 'x'.repeat(2800);
    const scoped = fitLessonBodies(bodies, path, 3072, 'turn');
    expect(lessonBlockBytes(scoped, path, 'turn')).toBe(lessonBlockBytes(scoped, '/', 'turn'));
    expect(lessonBlockBytes(scoped, path, 'turn')).toBeLessThanOrEqual(3072);
    expect(scoped[0].steps).toEqual(bodies[0].steps?.slice(0, 6));
    expect(scoped[1]).toEqual(bodies[1]);
    expect(fitLessonBodies(bodies, path, undefined, 'turn')).toEqual(fitLessonBodies(bodies, path));
  });

  it('ranks the user request inside work mode and keeps the original request identity', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const lesson = await new LessonRepository(store.getDatabase()).upsert({
        projectHash: 'project-a', name: 'macos-native-module-compatibility-validation',
        trigger: 'macOS 앱에 포함된 런타임이 네이티브 모듈을 사용하거나 앱을 다시 배포할 때',
        steps: ['Node와 SQLite 연동을 확인한다'], confidence: 0.9, sourceEventIds: [await seedSource(store)]
      });
      const role = [
        '<role-context role="developer">',
        '당신은 현재 "작업 모드"에서 구현, 수정, 검증을 수행하는 개발 어시스턴트입니다.',
        '', '규칙:', '- 추가 기획이 반드시 필요한 차단 조건이 아니라면 기획 질문을 반복하지 않습니다.',
        '</role-context>'
      ].join('\n');
      const question = 'macOS 앱 배포 전 Node와 SQLite 연동 안정성은 어떻게 검증해야 할까? 코드 변경이나 별도 검색 없이 검토만 해줘. 자동으로 제공된 프로젝트 교훈이 있으면 그 이름을 알려줘.';
      const recall = (requestId: string, query: string) =>
        service.recall({ version: 1, binding: 'reader', turnId: 'work-mode', requestId, query });
      const wrapped = role + '\n\n' + question;
      const expected = { outcome: 'selected', lessonIds: [lesson.lessonId] };
      expect(await recall('plain', question)).toMatchObject(expected);
      const selected = await recall('wrapped', wrapped);
      expect(selected).toMatchObject(expected);
      expect(await recall('wrapped', wrapped)).toEqual(selected);
      await expect(recall('wrapped', question)).rejects.toThrow(/requestId payload conflict/);

      const excluded = [
        role, '<task-notification>macOS 앱 배포</task-notification>',
        wrapped + ' 교훈을 사용하지 마세요.', wrapped + ' Do not use lessons.',
        role + '\n\n오늘의 날씨를 알려줘.', '    ' + wrapped,
        role.replace('</role-context>', '') + '\n\n' + question,
      ];
      for (const [index, query] of excluded.entries()) {
        expect(await recall('excluded-' + index, query)).toMatchObject({ outcome: 'no_match', lessonIds: [], lessons: [] });
      }
      const traces = store.getDatabase()
        .prepare<[], { phase: string; outcome: string; query_text: string | null }>(
          'SELECT phase, outcome, query_text FROM lesson_host_traces'
        ).all();
      expect(traces).toHaveLength(2 + excluded.length);
      expect(traces.filter(trace => trace.outcome === 'no_match')).toHaveLength(excluded.length);
      expect(traces.every(trace => trace.phase === 'selected' && trace.query_text === null)).toBe(true);
    } finally { await cleanup(); }
  });

  it.each([
    ['도구 호출/파일 수정은 하지 마세요.', 'applyHttpCachePolicy를 적용하지 마세요.'],
    ['Do not call tools or edit files.', 'Do not apply applyHttpCachePolicy.'],
  ])('recalls and acknowledges a lesson with an execution-only constraint while preserving explicit opt-out: %s', async (constraint, optOut) => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const sourceEventId = await seedSource(store);
      const lesson = await new LessonRepository(store.getDatabase()).upsert({ projectHash: 'project-a', name: 'applyHttpCachePolicy response rules', trigger: 'When applyHttpCachePolicy configures browser caching', steps: ['Explain the cache policy before changing it'], confidence: 0.9, sourceEventIds: [sourceEventId] });
      const selected = await service.recall({ version: 1, requestId: 'constraint-select', binding: 'reader', turnId: 'constraint-turn', query: `Explain applyHttpCachePolicy. ${constraint}` });
      expect(selected).toMatchObject({ outcome: 'selected', lessonIds: [lesson.lessonId] });
      expect(await service.ackDelivery({ version: 1, requestId: 'constraint-deliver', binding: 'reader', turnId: 'constraint-turn', traceId: selected.traceId, lessonIds: [lesson.lessonId], lessonRevisions: [{ lessonId: lesson.lessonId, revision: lesson.revision }] })).toMatchObject({ outcome: 'delivered' });
      expect(await service.recall({ version: 1, requestId: 'constraint-opt-out', binding: 'reader', turnId: 'opt-out-turn', query: `${optOut} ${constraint}` })).toMatchObject({ outcome: 'no_match', lessonIds: [] });
      const traces = store.getDatabase().prepare('SELECT phase, query_text, lesson_ids_json FROM lesson_host_traces').all() as Array<{ phase: string; query_text: string | null; lesson_ids_json: string }>;
      expect(traces.map(trace => trace.phase)).toEqual(['selected', 'delivered', 'selected']);
      expect(JSON.parse(traces[2].lesson_ids_json)).toEqual([]);
      expect(traces.every(trace => trace.query_text === null)).toBe(true);
    } finally { await cleanup(); }
  });

  it('does not replay an obsolete lesson body after its revision changes', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const repo = new LessonRepository(store.getDatabase());
      const input = { projectHash: 'project-a', name: 'Revision safe runbook', trigger: 'When checking revisions', steps: ['Old procedure'], confidence: 1, actor: 'test', sourceClass: 'curated', sourceEventIds: ['fixture-evidence'] };
      const lesson = await repo.upsert(input);
      const request = { version: 1, requestId: 'get-retry-revision', binding: 'reader', lessonId: lesson.lessonId };
      expect(await service.get(request)).toMatchObject({ outcome: 'found', lesson: { steps: ['Old procedure'] } });
      await repo.upsert({ ...input, steps: ['Corrected procedure'] });
      expect(await service.get(request)).toEqual({ outcome: 'not_found' });
      expect(await service.get({ ...request, requestId: 'get-current-revision' })).toMatchObject({ outcome: 'found', lesson: { steps: ['Corrected procedure'] } });
    } finally { await cleanup(); }
  });

  it('appends verified normal-end evidence through canonical ingestion and returns its persisted event id', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    const result = await service.appendNormalEndEvidence({ version: 1, requestId: 'normal-end-1', binding: 'reviewer', generation: 3, evidenceKey: 'turn-end-1', sessionId: 'session-a', content: 'Provider accepted the bounded turn summary.' });
    const events = store.getDatabase().prepare('SELECT id, content FROM events WHERE session_id=?').all('session-a') as Array<{ id: string; content: string }>;
    await cleanup();
    expect(result).toMatchObject({ outcome: 'persisted', evidenceKey: 'turn-end-1' });
    expect(events.some((event) => event.id === result.eventId && event.content.includes('bounded turn'))).toBe(true);
  });
  it('masks in normal-end evidence what a second pass of the filter masks (#311)', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    // Masking the token gives the credential URL glued to it the word boundary its rule needs.
    const content = `Connected with ghp_${'a1'.repeat(18)}postgres://admin:pw-orchid@db.internal/app as planned.`;
    const result = await service.appendNormalEndEvidence({ version: 1, requestId: 'normal-end-settle', binding: 'reviewer', generation: 3, evidenceKey: 'turn-end-settle', sessionId: 'session-a', content });
    const events = store.getDatabase().prepare('SELECT id, content FROM events WHERE session_id=?').all('session-a') as Array<{ id: string; content: string }>;
    await cleanup();
    expect(result).toMatchObject({ outcome: 'persisted', redacted: true });
    expect(events.find((event) => event.id === result.eventId)?.content).toBe('Connected with [REDACTED] as planned.');
  });
  it('rejects forged request identity and unsupported contract versions', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();

    await expect(service.recall({ version: 1, requestId: 'r1', binding: 'reader', turnId: 'turn-1', query: 'focused changes', actorId: 'forged' } as never)).rejects.toThrow(/unrecognized/i);
    await expect(service.recall({ version: 2, requestId: 'r2', binding: 'reader', turnId: 'turn-1', query: 'focused changes' })).resolves.toEqual({ outcome: 'unsupported_version' });
    await cleanup();
  });

  it('persists an idempotent candidate queue, rejects unsafe payloads, and makes no candidate for no-lesson', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    const sourceEventId = await seedSource(store);
    const payload = candidate(sourceEventId);
    const payloadHash = hashLessonCandidatePayload(payload);

    const first = await service.enqueueCandidate({ version: 1, requestId: 'enqueue-1', binding: 'reviewer', evidenceKey: 'evidence-1', payloadHash, generation: 3, candidate: payload });
    const replay = await service.enqueueCandidate({ version: 1, requestId: 'enqueue-1', binding: 'reviewer', evidenceKey: 'evidence-1', payloadHash, generation: 3, candidate: payload });
    const procedural = await service.enqueueCandidate({ version: 1, requestId: 'enqueue-token-budget', binding: 'reviewer', evidenceKey: 'evidence-token-budget', generation: 3, candidate: { ...candidate(sourceEventId), name: 'Preserve token budgets', trigger: 'When a token budget is tight', steps: ['Measure the token budget before summarizing'] } });
    await expect(service.enqueueCandidate({ version: 1, requestId: 'enqueue-secret', binding: 'reviewer', evidenceKey: 'evidence-secret', generation: 3, candidate: { ...candidate(sourceEventId), steps: ['use token=secret-value'] } })).rejects.toThrow(/private|credential|forbidden/i);
    const listed = await service.listCandidates({ version: 1, requestId: 'list-1', binding: 'reviewer' });
    await cleanup();

    expect(first).toMatchObject({ outcome: 'pending', revision: 1, evidenceKey: 'evidence-1' });
    expect(replay).toEqual(first);
    expect(procedural).toMatchObject({ outcome: 'pending' });
    expect(listed).toMatchObject({ outcome: 'ok', candidates: expect.arrayContaining([expect.objectContaining({ candidateId: first.candidateId })]), nextOffset: null });
  });

  it('keeps imported lessons out of host recall, which has no field for their low-trust label', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    const repository = new LessonRepository(store.getDatabase());
    const lesson = { name: 'Verify focused changes', trigger: 'When changing a focused service', steps: ['Run focused tests', 'Run typecheck'], failureModes: [], confidence: 0.9, skillCandidate: false, validation: [], validVersions: [] };
    const imported = repository.insertImported({ ...lesson, projectHash: 'project-a', actor: 'tester', file: 'x.json' });
    const recalled = await service.recall({ version: 1, requestId: 'recall-imported', binding: 'reader', turnId: 'turn-imported', query: 'focused service changes' });
    const direct = await service.get({ version: 1, requestId: 'get-imported', binding: 'reader', lessonId: imported.lessonId });
    await cleanup();

    expect(recalled).toMatchObject({ outcome: 'no_match', lessonIds: [] });
    // An explicit lookup still reads it.
    expect(direct).toMatchObject({ outcome: 'found', lesson: { lessonId: imported.lessonId } });
  });

  it('atomically approves exact reviewed payloads, fences stale generations, and excludes disabled legacy lessons from recall', async () => {
    const { store, service, bindings, cleanup } = fixture();
    await store.initialize();
    const sourceEventId = await seedSource(store);
    const payload = candidate(sourceEventId);
    const payloadHash = hashLessonCandidatePayload(payload);
    const queued = await service.enqueueCandidate({ version: 1, requestId: 'enqueue-2', binding: 'reviewer', evidenceKey: 'evidence-2', payloadHash, generation: 3, candidate: payload });
    const reviewed = await service.markReviewed({ version: 1, requestId: 'review-2', binding: 'reviewer', candidateId: queued.candidateId, expectedRevision: queued.revision, payloadHash, generation: 3 });

    await expect(service.approveCandidate({ version: 1, requestId: 'approve-stale', binding: 'reviewer', candidateId: queued.candidateId, expectedRevision: reviewed.revision, payloadHash, generation: 2 })).rejects.toThrow(/generation/i);
    const accepted = await service.approveCandidate({ version: 1, requestId: 'approve-2', binding: 'reviewer', candidateId: queued.candidateId, expectedRevision: reviewed.revision, payloadHash, generation: 3 });
    const direct = await service.get({ version: 1, requestId: 'get-direct', binding: 'reviewer', lessonId: accepted.lessonId });
    const beforeDisable = await service.recall({ version: 1, requestId: 'recall-1', binding: 'reader', turnId: 'turn-1', query: 'focused service changes' });
    await service.setRecallEnabled({ version: 1, requestId: 'disable-1', binding: 'reviewer', lessonId: accepted.lessonId, expectedRevision: accepted.lessonRevision, enabled: false, generation: 3 });
    const afterDisable = await service.recall({ version: 1, requestId: 'recall-2', binding: 'reader', turnId: 'turn-2', query: 'focused service changes' });
    bindings.set('reader', { projectHash: 'project-b', actorId: 'actor-b', userId: 'user-b', machineId: 'machine-b', sessionId: 'session-b', generation: 3, capabilities: ['lesson.read'] as const });
    const foreign = await service.get({ version: 1, requestId: 'get-foreign', binding: 'reader', lessonId: accepted.lessonId });
    const raw = new LessonRepository(store.getDatabase()).get(accepted.lessonId);
    await cleanup();

    expect(accepted).toMatchObject({ outcome: 'accepted', lessonRevision: 1 });
    expect(direct).toMatchObject({ outcome: 'found', lesson: { scope: payload.scope, validation: payload.validation, reconsiderWhen: payload.reconsiderWhen, sourceEventIds: payload.sourceEventIds } });
    expect(beforeDisable).toMatchObject({ outcome: 'selected' });
    expect(beforeDisable.lessonIds).toEqual([accepted.lessonId]);
    expect(afterDisable).toMatchObject({ outcome: 'no_match', lessonIds: [] });
    expect(foreign).toEqual({ outcome: 'not_found' });
    expect(raw?.recallEnabled).toBe(false);
  });

  it('allows a reviewed candidate from an earlier worker generation to be approved by a current UI binding', async () => {
    const { store, service, bindings, cleanup } = fixture();
    await store.initialize();
    const sourceEventId = await seedSource(store);
    const payload = candidate(sourceEventId);
    const payloadHash = hashLessonCandidatePayload(payload);
    const queued = await service.enqueueCandidate({ version: 1, requestId: 'generation-enqueue', binding: 'reviewer', evidenceKey: 'generation-evidence', payloadHash, generation: 3, candidate: payload });
    const reviewed = await service.markReviewed({ version: 1, requestId: 'generation-review', binding: 'reviewer', candidateId: queued.candidateId, expectedRevision: queued.revision, payloadHash, generation: 3 });
    bindings.set('reviewer', { projectHash: 'project-a', actorId: 'actor-a', userId: 'user-a', machineId: 'machine-a', sessionId: 'session-a', generation: 4, capabilities: ['lesson.read', 'lesson.review', 'lesson.manage'] as const });
    const accepted = await service.approveCandidate({ version: 1, requestId: 'generation-approve', binding: 'reviewer', candidateId: queued.candidateId, expectedRevision: reviewed.revision, payloadHash, generation: 4 });
    await cleanup();

    expect(accepted).toMatchObject({ outcome: 'accepted' });
  });

  it('returns a typed timeout with no selected trace when its internal recall deadline expires', async () => {
    let clock = 0;
    const { store, service, cleanup } = fixture(() => (clock++ === 0 ? 0 : 901));
    await store.initialize();
    const sourceEventId = await seedSource(store);
    await new LessonRepository(store.getDatabase()).upsert({ projectHash: 'project-a', name: 'Deadline', trigger: 'When deadline matters', steps: ['Stop safely'], confidence: 0.9, sourceEventIds: [sourceEventId] });
    const result = await service.recall({ version: 1, requestId: 'deadline-recall', binding: 'reader', turnId: 'deadline-turn', query: 'deadline matters' });
    const traces = store.getDatabase().prepare('SELECT * FROM lesson_host_traces').all();
    await cleanup();

    expect(result).toEqual({ outcome: 'timeout', lessonIds: [], lessons: [] });
    expect(traces).toHaveLength(0);
  });

  it('separates selected, delivered, and read trace acknowledgements without storing raw query text', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    const sourceEventId = await seedSource(store);
    const lesson = await new LessonRepository(store.getDatabase()).upsert({ projectHash: 'project-a', name: 'Focused verification', trigger: 'When focused test changes', steps: ['Run focused tests'], confidence: 0.9, sourceEventIds: [sourceEventId] });
    const selected = await service.recall({ version: 1, requestId: 'select-1', binding: 'reader', turnId: 'turn-a', query: 'focused test changes' });
    const delivered = await service.ackDelivery({ version: 1, requestId: 'deliver-1', binding: 'reader', turnId: 'turn-a', traceId: selected.traceId, lessonIds: [lesson.lessonId], lessonRevisions: [{ lessonId: lesson.lessonId, revision: lesson.revision }] });
    const read = await service.recordRead({ version: 1, requestId: 'read-1', binding: 'reader', lessonId: lesson.lessonId });
    const listed = await service.listTraces({ version: 1, requestId: 'trace-list-1', binding: 'reviewer' });
    const traces = store.getDatabase().prepare('SELECT phase, query_text, lesson_ids_json FROM lesson_host_traces ORDER BY created_at ASC').all() as Array<Record<string, unknown>>;
    await cleanup();

    expect(selected).toMatchObject({ outcome: 'selected' });
    expect(delivered).toMatchObject({ outcome: 'delivered' });
    expect(read).toMatchObject({ outcome: 'read' });
    expect(listed).toMatchObject({ outcome: 'ok', traces: expect.arrayContaining([expect.objectContaining({ phase: 'selected', lessonRevisions: [{ lessonId: lesson.lessonId, revision: lesson.revision }] })]) });
    expect(traces.map((trace) => trace.phase)).toEqual(['selected', 'delivered', 'read']);
    expect(traces.every((trace) => trace.query_text === null)).toBe(true);
  });

  it('rejects delivery acknowledgement when a selected lesson revision changed before provider acceptance', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    const sourceEventId = await seedSource(store);
    const repository = new LessonRepository(store.getDatabase());
    const lesson = await repository.upsert({ projectHash: 'project-a', name: 'Revision fence', trigger: 'When delivery must be fenced', steps: ['Read revision'], confidence: 0.9, sourceEventIds: [sourceEventId] });
    const selected = await service.recall({ version: 1, requestId: 'select-stale', binding: 'reader', turnId: 'turn-stale', query: 'delivery fenced revision' });
    await repository.upsert({ lessonId: lesson.lessonId, projectHash: 'project-a', name: lesson.name, trigger: lesson.trigger, steps: ['Read latest revision'], confidence: lesson.confidence, sourceEventIds: [sourceEventId] });
    const acknowledged = await service.ackDelivery({ version: 1, requestId: 'ack-stale', binding: 'reader', turnId: 'turn-stale', traceId: selected.traceId, lessonIds: [lesson.lessonId], lessonRevisions: [{ lessonId: lesson.lessonId, revision: lesson.revision }] });
    await cleanup();

    expect(acknowledged).toEqual({ outcome: 'invalid_ack' });
  });

  it('replays a successful ack after a revision change but fences a new ack, other scopes, and generations', async () => {
    const { store, service, bindings, cleanup } = fixture();
    await store.initialize();
    const sourceEventId = await seedSource(store);
    const repository = new LessonRepository(store.getDatabase());
    const lesson = await repository.upsert({ projectHash: 'project-a', name: 'Replay fence', trigger: 'When an ack is retried', steps: ['Retry ack'], confidence: 0.9, sourceEventIds: [sourceEventId] });
    const selected = await service.recall({ version: 1, requestId: 'select-replay', binding: 'reader', turnId: 'turn-replay', query: 'ack retried replay' });
    const ack = (requestId: string, binding = 'reader') => service.ackDelivery({ version: 1, requestId, binding, turnId: 'turn-replay', traceId: selected.traceId, lessonIds: [lesson.lessonId], lessonRevisions: [{ lessonId: lesson.lessonId, revision: lesson.revision }] });
    const first = await ack('ack-replay');
    await repository.upsert({ lessonId: lesson.lessonId, projectHash: 'project-a', name: lesson.name, trigger: lesson.trigger, steps: ['Retry ack after edit'], confidence: lesson.confidence, sourceEventIds: [sourceEventId] });
    const replayed = await ack('ack-replay');
    const fresh = await ack('ack-after-edit');
    const otherScope = await ack('ack-replay', 'other-project');
    bindings.set('reader-next-generation', { ...bindings.get('reader')!, generation: 4 });
    const nextGeneration = await ack('ack-replay', 'reader-next-generation');
    const deliveredRows = store.getDatabase().prepare(`SELECT COUNT(*) AS count FROM lesson_host_traces WHERE phase = 'delivered'`).get() as { count: number };
    const listed = await service.listTraces({ version: 1, requestId: 'trace-list-replay', binding: 'reviewer' });
    await cleanup();

    expect(first).toEqual({ outcome: 'delivered', traceId: selected.traceId });
    expect(replayed).toEqual(first);
    expect(fresh).toEqual({ outcome: 'invalid_ack' });
    expect(otherScope).toEqual({ outcome: 'invalid_ack' });
    expect(nextGeneration).toEqual({ outcome: 'invalid_ack' });
    expect(deliveredRows.count).toBe(1);
    if (listed.outcome !== 'ok') throw new Error('listTraces failed');
    const delivered = listed.traces.filter((trace) => trace.phase === 'delivered');
    expect(delivered).toEqual([expect.objectContaining({ selectionTraceId: selected.traceId })]);
    expect(listed.traces.find((trace) => trace.phase === 'selected')).not.toHaveProperty('selectionTraceId');
  });

  it('drops a selection withdrawn while the final binding check is pending', async () => {
    const { store, bindings, cleanup } = fixture(); await store.initialize();
    try {
      const sourceEventId = await seedSource(store);
      const repository = new LessonRepository(store.getDatabase());
      const lesson = await repository.upsert({ projectHash: 'project-a', name: 'Final policy fence', trigger: 'When final policy fencing is needed', steps: ['Check policy'], confidence: 1, sourceEventIds: [sourceEventId] });
      let calls = 0;
      const service = createLessonHostService({ db: store.getDatabase(), verifyBinding: async () => {
        if (++calls === 2) repository.setRecallEnabled({ lessonId: lesson.lessonId, projectHash: 'project-a', expectedRevision: lesson.revision, enabled: false });
        return bindings.get('reader')!;
      } });
      expect(await service.recall({ version: 1, requestId: 'final-policy', binding: 'reader', turnId: 'final-policy', query: 'final policy fencing' })).toMatchObject({ outcome: 'no_match', lessons: [] });
      expect(store.getDatabase().prepare('SELECT COUNT(*) AS count FROM lesson_host_traces').get()).toMatchObject({ count: 0 });
    } finally { await cleanup(); }
  });

  it('does not replay a direct body after policy becomes reference-only', async () => {
    vi.stubEnv(CANONICAL_MEMORY_PERMISSION_MODE_ENV, 'registered');
    const { store, service, cleanup } = fixture(); await store.initialize();
    try {
      const sourceEventId = await seedSource(store);
      const lesson = await new LessonRepository(store.getDatabase()).upsert({ projectHash: 'project-a', name: 'Reference fence', trigger: 'When reference fencing is needed', steps: ['Protected procedure'], confidence: 1, sourceEventIds: [sourceEventId] });
      const permissions = new MemoryAssetPermissionService(store.getDatabase());
      const binding = { projectHash: 'project-a', requesterActorId: 'actor-a', assetId: `lesson:${lesson.lessonId}`, actorId: 'actor-a' };
      await permissions.create({ projectHash: 'project-a', requesterActorId: 'actor-a', assetId: binding.assetId, assetType: 'lesson', title: lesson.name, sourceRefs: [binding.assetId] });
      await permissions.bind({ ...binding, injectionMode: 'direct' });
      const request = { version: 1, requestId: 'reference-fence', binding: 'reader', turnId: 'reference-turn', query: 'reference fencing' };
      expect(await service.recall(request)).toMatchObject({ outcome: 'selected' });
      const row = store.getDatabase().prepare('SELECT fingerprint FROM lesson_host_idempotency WHERE request_id=?').get(request.requestId) as { fingerprint: string };
      expect(row.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(row.fingerprint).not.toContain(request.query);
      await permissions.bind({ ...binding, injectionMode: 'reference' });
      expect(await service.recall(request)).toMatchObject({ outcome: 'no_match', lessons: [] });
      const preview = await service.recall({ ...request, requestId: 'reference-preview' });
      expect(preview.lessons[0]).toMatchObject({ injectionMode: 'reference' });
      await permissions.bind({ ...binding, injectionMode: 'direct' });
      const lookup = await service.get({
        version: 1, binding: 'reader', requestId: 'read-old-preview', lessonId: lesson.lessonId,
        selection: { traceId: preview.traceId, turnId: request.turnId, revision: lesson.revision }
      });
      expect(lookup).toEqual({ outcome: 'not_found' });
    } finally { await cleanup(); }
  });

  it('does not replay the old body after an enabled lesson is edited', async () => {
    const { store, service, cleanup } = fixture(); await store.initialize();
    try {
      const sourceEventId = await seedSource(store);
      const repository = new LessonRepository(store.getDatabase());
      const payload = { projectHash: 'project-a', name: 'Revision fence', trigger: 'When revision fencing is needed', steps: ['Old procedure'], confidence: 1, sourceEventIds: [sourceEventId] };
      await repository.upsert(payload);
      const request = { version: 1, requestId: 'revision-fence', binding: 'reader', turnId: 'revision-turn', query: 'revision fencing' };
      expect(await service.recall(request)).toMatchObject({ outcome: 'selected' });
      await repository.upsert({ ...payload, steps: ['Replacement procedure'] });
      expect(await service.recall(request)).toMatchObject({ outcome: 'no_match', lessons: [] });
    } finally { await cleanup(); }
  });

  it('fails closed instead of replaying a recalled body after its lesson is withdrawn', async () => {
    const { store, service, cleanup } = fixture(); await store.initialize();
    const sourceEventId = await seedSource(store); const repository = new LessonRepository(store.getDatabase());
    const lesson = await repository.upsert({ projectHash: 'project-a', name: 'Replay fence', trigger: 'When replay needs fencing', steps: ['Check current policy'], confidence: 1, sourceEventIds: [sourceEventId] });
    const first = await service.recall({ version: 1, requestId: 'replay-fence', binding: 'reader', turnId: 'turn-fence', query: 'replay needs fencing' });
    await repository.setRecallEnabled({ lessonId: lesson.lessonId, projectHash: 'project-a', expectedRevision: lesson.revision, enabled: false });
    const replay = await service.recall({ version: 1, requestId: 'replay-fence', binding: 'reader', turnId: 'turn-fence', query: 'replay needs fencing' });
    await cleanup();
    expect(first).toMatchObject({ outcome: 'selected' });
    expect(replay).toEqual({ outcome: 'no_match', lessonIds: [], lessons: [] });
  });

  it('rejects a request id reused for a different host operation', async () => {
    const { store, service, cleanup } = fixture(); await store.initialize();
    const sourceEventId = await seedSource(store); const lesson = await new LessonRepository(store.getDatabase()).upsert({ projectHash: 'project-a', name: 'Intent fence', trigger: 'When request intent changes', steps: ['Reject collision'], confidence: 1, sourceEventIds: [sourceEventId] });
    await service.get({ version: 1, requestId: 'intent-collision', binding: 'reader', lessonId: lesson.lessonId });
    await expect(service.recordRead({ version: 1, requestId: 'intent-collision', binding: 'reader', lessonId: lesson.lessonId })).rejects.toThrow(/requestId payload conflict/);
    await cleanup();
  });

  it('returns read-only duplicate lesson suggestions in the persistent candidate snapshot', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    const sourceEventId = await seedSource(store);
    const existing = await new LessonRepository(store.getDatabase()).upsert({ projectHash: 'project-a', name: 'Verify focused changes', trigger: 'When changing a focused service', steps: ['Keep existing body'], confidence: 0.9, sourceEventIds: [sourceEventId] });
    const payload = candidate(sourceEventId);
    const queued = await service.enqueueCandidate({ version: 1, requestId: 'duplicate-enqueue', binding: 'reviewer', evidenceKey: 'duplicate-evidence', payloadHash: hashLessonCandidatePayload(payload), generation: 3, candidate: payload });
    const snapshot = await service.reviewStatus({ version: 1, requestId: 'duplicate-status', binding: 'reviewer', candidateId: queued.candidateId });
    await cleanup();

    expect(queued.duplicateLessonIds).toEqual([existing.lessonId]);
    expect(snapshot).toMatchObject({ outcome: 'found', candidate: { duplicateLessonIds: [existing.lessonId] } });
  });

  it('rejects source-session mismatches and expires stale candidates before review writes', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    const sourceEventId = await seedSource(store);
    const payload = candidate(sourceEventId);
    await expect(service.enqueueCandidate({ version: 1, requestId: 'session-mismatch', binding: 'reviewer', evidenceKey: 'session-mismatch', generation: 3, candidate: { ...payload, sourceSessionIds: ['forged-session'] } })).rejects.toThrow(/source session/i);
    const queued = await service.enqueueCandidate({ version: 1, requestId: 'expired-enqueue', binding: 'reviewer', evidenceKey: 'expired-evidence', generation: 3, expiresAt: '2026-01-01T00:00:00.000Z', candidate: payload });
    await expect(service.markReviewed({ version: 1, requestId: 'expired-review', binding: 'reviewer', candidateId: queued.candidateId, expectedRevision: queued.revision, payloadHash: queued.payloadHash, generation: 3 })).rejects.toThrow(/expired/i);
    const status = await service.reviewStatus({ version: 1, requestId: 'expired-status', binding: 'reviewer', candidateId: queued.candidateId });
    await cleanup();

    expect(status).toMatchObject({ outcome: 'found', candidate: { status: 'expired' } });
  });

  it('applies host exclusion to the native hook query after reopening the store', async () => {
    const { dir, store, service, cleanup } = fixture();
    await store.initialize();
    const sourceEventId = await seedSource(store);
    const lesson = await new LessonRepository(store.getDatabase()).upsert({
      projectHash: 'project-a', name: 'Restart exclusion', trigger: 'When restart exclusion is needed',
      steps: ['Preserve the exclusion'], confidence: 1, sourceEventIds: [sourceEventId],
    });
    const query = new MemoryQueryService(() => store.initialize(), store);
    expect((await query.listProjectLessonInjections('project-a', undefined)).map((item) => item.value.lessonId)).toEqual([lesson.lessonId]);
    await service.setRecallEnabled({ version: 1, requestId: 'native-exclude', binding: 'reviewer', lessonId: lesson.lessonId, expectedRevision: lesson.revision, enabled: false, generation: 3 });
    expect(await query.listProjectLessonInjections('project-a', undefined)).toEqual([]);
    await cleanup();

    const reopened = new SQLiteEventStore(join(dir, 'events.sqlite'));
    try {
      await reopened.initialize();
      const native = new MemoryQueryService(() => reopened.initialize(), reopened);
      expect(await native.listProjectLessonInjections('project-a', undefined)).toEqual([]);
      expect(new LessonRepository(reopened.getDatabase()).get(lesson.lessonId)).toMatchObject({ recallEnabled: false });
    } finally { await reopened.close(); }
  });

  it('fences registered asset withdrawal in both host and native lanes', async () => {
    vi.stubEnv(CANONICAL_MEMORY_PERMISSION_MODE_ENV, 'registered');
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const sourceEventId = await seedSource(store);
      const lesson = await new LessonRepository(store.getDatabase()).upsert({
        projectHash: 'project-a', name: 'Withdrawal fence', trigger: 'When withdrawal fencing is needed',
        steps: ['Read current permission'], confidence: 1, sourceEventIds: [sourceEventId],
      });
      const permissions = new MemoryAssetPermissionService(store.getDatabase());
      const asset = { projectHash: 'project-a', requesterActorId: 'actor-a', assetId: `lesson:${lesson.lessonId}` };
      await permissions.create({ ...asset, assetType: 'lesson', title: lesson.name, sourceRefs: [asset.assetId] });
      await permissions.bind({ ...asset, actorId: 'actor-a', injectionMode: 'direct' });
      const native = new MemoryQueryService(() => store.initialize(), store);
      expect(await native.listProjectLessonInjections('project-a', 'actor-a')).toHaveLength(1);
      expect(await native.listProjectLessonInjections('project-a', 'actor-b')).toEqual([]);
      expect(await native.listProjectLessonInjections('project-b', 'actor-a')).toEqual([]);
      const request = { version: 1, requestId: 'withdrawal-native', binding: 'reader', turnId: 'withdrawal-turn', query: 'withdrawal fencing' };
      expect(await service.recall(request)).toMatchObject({ outcome: 'selected' });
      await permissions.update({ ...asset, status: 'archived' });
      expect(await native.listProjectLessonInjections('project-a', 'actor-a')).toEqual([]);
      expect(await service.recall(request)).toMatchObject({ outcome: 'no_match', lessons: [] });
    } finally { await cleanup(); }
  });

  it('leaves a version-conditional lesson out of automatic injection but offers it to the session-start index', async () => {
    const { store, cleanup } = fixture();
    await store.initialize();
    const sourceEventId = await seedSource(store);
    const repository = new LessonRepository(store.getDatabase());
    const add = (name: string, validVersions: string[], recallEnabled = true) => repository.upsert({
      projectHash: 'project-a', name, trigger: `When ${name}`, steps: ['Verify'], confidence: 1, sourceEventIds: [sourceEventId], validVersions, recallEnabled
    });
    await add('any-version', []);
    await add('one-version', ['iOS 27.2']);
    await add('switched-off', ['iOS 27.2'], false);
    const query = new MemoryQueryService(() => store.initialize(), store);
    const names = async (options?: { versionConditional: boolean }) =>
      (await query.listProjectLessonInjections('project-a', undefined, 500, options)).map((item) => item.value.name).sort();
    const listed = [await names(), await names({ versionConditional: true })];
    await cleanup();

    expect(listed).toEqual([['any-version'], ['any-version', 'one-version']]);
  });

  it('keeps the 501st eligible lesson in the shared native injection scan', async () => {
    const { store, cleanup } = fixture();
    await store.initialize();
    const sourceEventId = await seedSource(store);
    const repository = new LessonRepository(store.getDatabase());
    for (let index = 0; index <= 500; index += 1) {
      await repository.upsert({ projectHash: 'project-a', name: `Lesson ${index}`, trigger: `When case ${index}`, steps: [`Verify case ${index}`], confidence: index === 500 ? 0 : 1, sourceEventIds: [sourceEventId] });
    }
    const query = new MemoryQueryService(() => store.initialize(), store);
    const injections = await query.listProjectLessonInjections('project-a', undefined, 500);
    await cleanup();

    expect(injections).toHaveLength(501);
    expect(injections.some((item) => item.value.name === 'Lesson 500')).toBe(true);
  });
});

it('advertises native lesson ownership support on the stable host entry', () => {
  expect((hostContract as Record<string, unknown>).LESSON_HOST_CAPABILITIES).toEqual({ version: 1, nativeLessonOwnerMarker: true, sessionStartRunbookIndex: true, lessonUpdates: true, lessonDeliveryV2: true, lessonLookupFormat: true });
});

// specs/host-lesson-matching-2026-10-18 P0: a reviewed proposal may update an
// existing lesson instead of adding a near-duplicate. The update is a revision
// compare-and-swap on the lesson the proposal names.
describe('lesson update proposals', () => {
  async function approved(service: ReturnType<typeof fixture>['service'], payload: ReturnType<typeof candidate> & { updatesLesson?: { lessonId: string; revision: number } }, key: string) {
    const payloadHash = hashLessonCandidatePayload(payload);
    const queued = await service.enqueueCandidate({ version: 1, requestId: `${key}-enqueue`, binding: 'reviewer', evidenceKey: `${key}-evidence`, payloadHash, generation: 3, candidate: payload });
    const reviewed = await service.markReviewed({ version: 1, requestId: `${key}-review`, binding: 'reviewer', candidateId: queued.candidateId, expectedRevision: queued.revision, payloadHash, generation: 3 });
    const confirm = (payload as { updatesLesson?: { lessonId: string; revision: number } }).updatesLesson;
    return { queued, reviewed, payloadHash, approve: (overrides: Record<string, unknown> = {}) => service.approveCandidate({ version: 1, requestId: `${key}-approve`, binding: 'reviewer', candidateId: queued.candidateId, expectedRevision: reviewed.revision, payloadHash, generation: 3, ...(confirm ? { confirmUpdatesLesson: confirm } : {}), ...overrides }) };
  }

  it('advertises lesson updates as a host capability', () => {
    expect(hostContract.LESSON_HOST_CAPABILITIES).toMatchObject({ lessonUpdates: true });
  });

  it('updates the named lesson in place, bumping its revision and keeping provenance', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const firstSource = await seedSource(store);
      const original = await (await approved(service, candidate(firstSource), 'original')).approve();
      const secondSource = await seedSource(store);
      const revised = {
        ...candidate(secondSource),
        name: 'Verify focused service changes',
        steps: ['Run focused tests', 'Run typecheck', 'Re-run the affected suite after rebasing'],
        updatesLesson: { lessonId: original.lessonId, revision: original.lessonRevision }
      };
      const update = await approved(service, revised, 'update');
      expect(update.queued.duplicateLessonIds).not.toContain(original.lessonId);
      const accepted = await update.approve();
      const lesson = new LessonRepository(store.getDatabase()).get(original.lessonId)!;
      const lessons = store.getDatabase().prepare('SELECT COUNT(*) AS n FROM memory_lessons').get() as { n: number };
      const audit = store.getDatabase().prepare(`SELECT before_json FROM memory_governance_audit WHERE target_id = ? ORDER BY rowid DESC LIMIT 1`).get(original.lessonId) as { before_json: string | null };

      expect(accepted).toMatchObject({ outcome: 'accepted', lessonId: original.lessonId, lessonRevision: 2 });
      expect(lessons.n).toBe(1);
      expect(lesson).toMatchObject({ name: revised.name, steps: revised.steps, revision: 2, recallEnabled: true });
      expect(lesson.sourceEventIds).toEqual([firstSource, secondSource]);
      expect(JSON.parse(audit.before_json!)).toMatchObject({ revision: 1, name: 'Verify focused changes', scope: 'this project focused service changes', validation: ['focused test passed'], reconsiderWhen: 'the test command or service boundary changes', failureModes: ['Do not skip verification'] });
    } finally { await cleanup(); }
  });

  it('rejects an update proposal whose revision is already stale when it is queued', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const original = await (await approved(service, candidate(await seedSource(store)), 'stale-original')).approve();
      const payload = { ...candidate(await seedSource(store)), updatesLesson: { lessonId: original.lessonId, revision: original.lessonRevision + 1 } };
      await expect(service.enqueueCandidate({ version: 1, requestId: 'stale-enqueue', binding: 'reviewer', evidenceKey: 'stale-evidence', payloadHash: hashLessonCandidatePayload(payload), generation: 3, candidate: payload }))
        .rejects.toMatchObject({ code: 'lesson_revision_conflict' });
    } finally { await cleanup(); }
  });

  it('refuses approval when the lesson changed after the update was queued, leaving the candidate reviewable', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const original = await (await approved(service, candidate(await seedSource(store)), 'race-original')).approve();
      const update = await approved(service, { ...candidate(await seedSource(store)), updatesLesson: { lessonId: original.lessonId, revision: original.lessonRevision } }, 'race-update');
      await service.setRecallEnabled({ version: 1, requestId: 'race-disable', binding: 'reviewer', lessonId: original.lessonId, expectedRevision: original.lessonRevision, enabled: false, generation: 3 });
      await expect(update.approve()).rejects.toMatchObject({ code: 'lesson_revision_conflict' });
      const status = store.getDatabase().prepare('SELECT status FROM lesson_review_candidates WHERE candidate_id = ?').get(update.queued.candidateId) as { status: string };
      expect(status.status).toBe('reviewed');
      expect(new LessonRepository(store.getDatabase()).get(original.lessonId)).toMatchObject({ revision: 2, recallEnabled: false });
    } finally { await cleanup(); }
  });

  it('rejects an update that targets a lesson outside the binding project', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const foreign = await new LessonRepository(store.getDatabase()).upsert({ projectHash: 'project-b', name: 'Foreign lesson', trigger: 'elsewhere', steps: ['step'], confidence: 0.9, sourceEventIds: [await seedSource(store, 'project-b')] });
      const payload = { ...candidate(await seedSource(store)), updatesLesson: { lessonId: foreign.lessonId, revision: foreign.revision } };
      await expect(service.enqueueCandidate({ version: 1, requestId: 'foreign-enqueue', binding: 'reviewer', evidenceKey: 'foreign-evidence', payloadHash: hashLessonCandidatePayload(payload), generation: 3, candidate: payload }))
        .rejects.toMatchObject({ code: 'lesson_not_found' });
    } finally { await cleanup(); }
  });

  it('refuses an update that would rename a lesson onto another lesson name', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const first = await (await approved(service, candidate(await seedSource(store)), 'rename-first')).approve();
      const second = await (await approved(service, { ...candidate(await seedSource(store)), name: 'Second lesson' }, 'rename-second')).approve();
      const collide = await approved(service, { ...candidate(await seedSource(store)), name: 'Verify focused changes', updatesLesson: { lessonId: second.lessonId, revision: second.lessonRevision } }, 'rename-collide');
      await expect(collide.approve()).rejects.toMatchObject({ code: 'merge_required' });
      expect(new LessonRepository(store.getDatabase()).get(first.lessonId)).toMatchObject({ revision: 1 });
    } finally { await cleanup(); }
  });

  it('requires the approval to confirm the lesson an update replaces', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const original = await (await approved(service, candidate(await seedSource(store)), 'confirm-original')).approve();
      const update = await approved(service, { ...candidate(await seedSource(store)), updatesLesson: { lessonId: original.lessonId, revision: original.lessonRevision } }, 'confirm-update');
      await expect(update.approve({ confirmUpdatesLesson: undefined, requestId: 'confirm-missing' })).rejects.toMatchObject({ code: 'update_confirmation_required' });
      await expect(update.approve({ confirmUpdatesLesson: { lessonId: original.lessonId, revision: 9 }, requestId: 'confirm-wrong' })).rejects.toMatchObject({ code: 'update_confirmation_required' });
      expect(await update.approve()).toMatchObject({ outcome: 'accepted', lessonId: original.lessonId, lessonRevision: 2 });
    } finally { await cleanup(); }
  });

  it('replays a queued update after its target moved, and replays an approval after success', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const original = await (await approved(service, candidate(await seedSource(store)), 'replay-original')).approve();
      const payload = { ...candidate(await seedSource(store)), updatesLesson: { lessonId: original.lessonId, revision: original.lessonRevision } };
      const update = await approved(service, payload, 'replay-update');
      const accepted = await update.approve();
      const enqueueAgain = await service.enqueueCandidate({ version: 1, requestId: 'replay-update-enqueue', binding: 'reviewer', evidenceKey: 'replay-update-evidence', payloadHash: update.payloadHash, generation: 3, candidate: payload });
      expect(enqueueAgain).toMatchObject({ candidateId: update.queued.candidateId });
      // The same evidence under a new request id (a retried worker) finds the stored candidate too.
      const retried = await service.enqueueCandidate({ version: 1, requestId: 'replay-update-enqueue-retry', binding: 'reviewer', evidenceKey: 'replay-update-evidence', payloadHash: update.payloadHash, generation: 3, candidate: payload });
      expect(retried).toMatchObject({ candidateId: update.queued.candidateId });
      expect(await update.approve()).toEqual(accepted);
    } finally { await cleanup(); }
  });

  it('lets only one of two updates queued against the same revision win', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const original = await (await approved(service, candidate(await seedSource(store)), 'race2-original')).approve();
      const target = { lessonId: original.lessonId, revision: original.lessonRevision };
      const first = await approved(service, { ...candidate(await seedSource(store)), steps: ['first'], updatesLesson: target }, 'race2-first');
      const second = await approved(service, { ...candidate(await seedSource(store)), steps: ['second'], updatesLesson: target }, 'race2-second');
      expect(await first.approve()).toMatchObject({ lessonRevision: 2 });
      await expect(second.approve()).rejects.toMatchObject({ code: 'lesson_revision_conflict' });
      expect(new LessonRepository(store.getDatabase()).get(original.lessonId)).toMatchObject({ steps: ['first'], revision: 2 });
    } finally { await cleanup(); }
  });

  it('keeps a disabled lesson disabled when it is updated', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const original = await (await approved(service, candidate(await seedSource(store)), 'disabled-original')).approve();
      await service.setRecallEnabled({ version: 1, requestId: 'disabled-off', binding: 'reviewer', lessonId: original.lessonId, expectedRevision: original.lessonRevision, enabled: false, generation: 3 });
      const update = await approved(service, { ...candidate(await seedSource(store)), updatesLesson: { lessonId: original.lessonId, revision: 2 } }, 'disabled-update');
      expect(await update.approve()).toMatchObject({ lessonRevision: 3 });
      expect(new LessonRepository(store.getDatabase()).get(original.lessonId)).toMatchObject({ recallEnabled: false, revision: 3 });
    } finally { await cleanup(); }
  });

  it('enforces lesson read on enqueue and lesson write on approval when permissions are registered', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const original = await (await approved(service, candidate(await seedSource(store)), 'acl-original')).approve();
      vi.stubEnv(CANONICAL_MEMORY_PERMISSION_MODE_ENV, 'registered');
      const permissions = new MemoryAssetPermissionService(store.getDatabase());
      const asset = { projectHash: 'project-a', assetId: `lesson:${original.lessonId}` };
      await permissions.create({ ...asset, requesterActorId: 'owner-z', assetType: 'lesson', title: 'owned elsewhere', sourceRefs: [asset.assetId] });
      const target = { lessonId: original.lessonId, revision: original.lessonRevision };
      const hidden = { ...candidate(await seedSource(store)), updatesLesson: target };
      await expect(service.enqueueCandidate({ version: 1, requestId: 'acl-hidden', binding: 'reviewer', evidenceKey: 'acl-hidden-evidence', payloadHash: hashLessonCandidatePayload(hidden), generation: 3, candidate: hidden }))
        .rejects.toMatchObject({ code: 'lesson_not_found' });

      await permissions.setGrant({ ...asset, requesterActorId: 'owner-z', actorId: 'actor-a', permissions: ['read'] });
      const readOnly = await approved(service, { ...candidate(await seedSource(store)), updatesLesson: target }, 'acl-read');
      await expect(readOnly.approve()).rejects.toMatchObject({ code: 'permission_denied' });
      expect(new LessonRepository(store.getDatabase()).get(original.lessonId)).toMatchObject({ revision: 1 });

      await permissions.setGrant({ ...asset, requesterActorId: 'owner-z', actorId: 'actor-a', permissions: ['read', 'write'] });
      expect(await readOnly.approve({ requestId: 'acl-read-approve-2' })).toMatchObject({ outcome: 'accepted', lessonRevision: 2 });
    } finally { await cleanup(); }
  });

  it('shows the reviewer the current lesson an update candidate replaces', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const original = await (await approved(service, candidate(await seedSource(store)), 'show-original')).approve();
      const update = await approved(service, { ...candidate(await seedSource(store)), name: 'Renamed lesson', updatesLesson: { lessonId: original.lessonId, revision: original.lessonRevision } }, 'show-update');
      const listed = await service.listCandidates({ version: 1, requestId: 'show-list', binding: 'reviewer' });
      const row = listed.candidates.find((entry: { candidateId: string }) => entry.candidateId === update.queued.candidateId);
      expect(row.updateTarget).toMatchObject({ available: true, lessonId: original.lessonId, currentRevision: 1, name: 'Verify focused changes', steps: ['Run focused tests', 'Run typecheck'], scope: 'this project focused service changes' });
      const status = await service.reviewStatus({ version: 1, requestId: 'show-status', binding: 'reviewer', candidateId: update.queued.candidateId });
      expect(status.candidate.updateTarget).toMatchObject({ available: true, currentRevision: 1 });

      await service.setRecallEnabled({ version: 1, requestId: 'show-move', binding: 'reviewer', lessonId: original.lessonId, expectedRevision: 1, enabled: false, generation: 3 });
      const moved = await service.reviewStatus({ version: 1, requestId: 'show-status-2', binding: 'reviewer', candidateId: update.queued.candidateId });
      expect(moved.candidate.updateTarget).toMatchObject({ available: true, currentRevision: 2 });
      const plain = listed.candidates.find((entry: { candidateId: string; updateTarget?: unknown }) => entry.candidateId !== update.queued.candidateId);
      expect(plain).not.toHaveProperty('updateTarget');
    } finally { await cleanup(); }
  });

  it('treats a lesson a runbook absorbed as no update target: unavailable to review, refused to queue', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const original = await (await approved(service, candidate(await seedSource(store)), 'absorbed-original')).approve();
      const queuedBefore = await approved(service, { ...candidate(await seedSource(store)), updatesLesson: { lessonId: original.lessonId, revision: original.lessonRevision } }, 'absorbed-update');
      applyRunbookConsolidation(store.getDatabase(), 'project-a', { runbooks: [{
        lessonId: 'rb-1', name: 'focused-change-runbook', trigger: 'when changing a focused service', steps: ['run focused tests'],
        validation: ['focused test passed'], scope: 'this project', reconsiderWhen: 'the test command changes',
        absorbs: [{ lessonId: original.lessonId, revision: original.lessonRevision }]
      }] }, 'cml-cli');
      const status = await service.reviewStatus({ version: 1, requestId: 'absorbed-status', binding: 'reviewer', candidateId: queuedBefore.queued.candidateId });
      expect(status.candidate.updateTarget).toEqual({ available: false, lessonId: original.lessonId });
      const payload = { ...candidate(await seedSource(store)), updatesLesson: { lessonId: original.lessonId, revision: original.lessonRevision + 1 } };
      await expect(service.enqueueCandidate({ version: 1, requestId: 'absorbed-enqueue', binding: 'reviewer', evidenceKey: 'absorbed-evidence', payloadHash: hashLessonCandidatePayload(payload), generation: 3, candidate: payload }))
        .rejects.toMatchObject({ code: 'lesson_not_found' });
    } finally { await cleanup(); }
  });

  it('reports an unreadable update target as unavailable without its content', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      const original = await (await approved(service, candidate(await seedSource(store)), 'hide-original')).approve();
      const update = await approved(service, { ...candidate(await seedSource(store)), updatesLesson: { lessonId: original.lessonId, revision: original.lessonRevision } }, 'hide-update');
      vi.stubEnv(CANONICAL_MEMORY_PERMISSION_MODE_ENV, 'registered');
      const permissions = new MemoryAssetPermissionService(store.getDatabase());
      await permissions.create({ projectHash: 'project-a', requesterActorId: 'owner-z', assetId: `lesson:${original.lessonId}`, assetType: 'lesson', title: 'owned elsewhere', sourceRefs: [`lesson:${original.lessonId}`] });
      const status = await service.reviewStatus({ version: 1, requestId: 'hide-status', binding: 'reviewer', candidateId: update.queued.candidateId });
      expect(status.candidate.updateTarget).toEqual({ available: false, lessonId: original.lessonId });
    } finally { await cleanup(); }
  });

  it('still requires an explicit update for a new proposal that reuses an existing name', async () => {
    const { store, service, cleanup } = fixture();
    await store.initialize();
    try {
      await (await approved(service, candidate(await seedSource(store)), 'same-first')).approve();
      const again = await approved(service, candidate(await seedSource(store)), 'same-again');
      await expect(again.approve()).rejects.toMatchObject({ code: 'merge_required' });
    } finally { await cleanup(); }
  });
});

it('closes a locked lesson store and opens a fresh handle without touching live storage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cml-lesson-retry-'));
  const init = vi.spyOn(SQLiteEventStore.prototype, 'initialize')
    .mockRejectedValueOnce(Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' }));
  const close = vi.spyOn(SQLiteEventStore.prototype, 'close');
  try {
    const opened = await hostContract.openLessonHostService({
      projectPath: root, isolatedStorageRoot: root, verifyBinding: () => { throw new Error('unused'); }
    });
    await opened.close();
    expect(init).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
    expect(close.mock.instances[0]).not.toBe(close.mock.instances[1]);
  } finally {
    init.mockRestore();
    close.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it('separates the most recent lesson open from a probe and records only safe error categories', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cml-open-status-'));
  const storage = join(root, hashProjectPath(root));
  const file = join(storage, 'lesson-host-status.json');
  const options = { projectPath: root, isolatedStorageRoot: root, verifyBinding: () => { throw new Error('unused'); } };
  const init = vi.spyOn(SQLiteEventStore.prototype, 'initialize')
    .mockRejectedValueOnce(Object.assign(new Error('private path'), { code: 'SQLITE_NOTADB' }));
  try {
    expect(readLessonHostStatus(storage)).toBeNull();
    await expect(hostContract.openLessonHostService(options)).rejects.toThrow();
    expect(readLessonHostStatus(storage)).toMatchObject({ status: 'failed', reason: 'store_corrupt' });
    expect(readFileSync(file, 'utf8')).not.toContain('private');
    const opened = await hostContract.openLessonHostService(options);
    await opened.close();
    expect(readLessonHostStatus(storage)).toMatchObject({ status: 'opened' });
    writeFileSync(file, JSON.stringify({ status: 'failed', updatedAt: new Date().toISOString(), reason: 'private path' }));
    expect(readLessonHostStatus(storage)).toBeNull();
  } finally {
    init.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});
