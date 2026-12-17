import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { STORE_FAILURES, storeFailure } from '../src/services/host-store.ts';

// Resolve only sibling bundles in the package being tested, never the caller's cwd.
const services = new URL(import.meta.url.endsWith('.ts') ? '../dist/services/' : './', import.meta.url);
let stage = 'lesson';

const root = mkdtempSync(join(tmpdir(), 'cml-host-dist-'));
const projectPath = join(root, 'project');
const isolatedStorageRoot = join(root, 'storage');
mkdirSync(projectPath, { recursive: true });

try {
  // Completed-turn ingestion uses the home directory, not isolatedStorageRoot.
  process.env.HOME = process.env.USERPROFILE = root;
  assert.equal(homedir(), root);
  const module = await import(new URL('lesson-host-service.js', services).href);
  const opened = await module.openLessonHostService({
    projectPath,
    isolatedStorageRoot,
    verifyBinding: (binding: unknown) => {
      if (binding !== 'fixture') throw new Error('untrusted fixture binding');
      return {
        projectHash: opened.projectHash,
        actorId: 'fixture-actor', userId: 'fixture-user', machineId: 'fixture-machine', sessionId: 'fixture-session',
        generation: 1, capabilities: ['lesson.read', 'lesson.review', 'lesson.manage'],
        normalEndSessionIds: ['fixture-session']
      };
    }
  });
  const service = opened.service;
  try {
    const base = { version: 1, binding: 'fixture' };
    const list = (requestId: string) => service.listLessons({ ...base, requestId, limit: 100, offset: 0 });
    assert.deepEqual((await list('empty')).lessons, []);
    const write = { ...base, generation: 1 };
    const evidenceKey = 'fixture-evidence';
    const sessionId = 'fixture-session';
    const evidence = await service.appendNormalEndEvidence({
      ...write, requestId: 'append', evidenceKey, sessionId, content: 'Focused tests passed.'
    });
    // Force an oversized rendered block while keeping the approved checks small.
    const steps = ['Run focused tests', 'Verify persisted results'];
    const validation = ['Focused tests passed', '검증'.repeat(110), '확인'.repeat(110)];
    const queued = await service.enqueueCandidate({
      ...write, requestId: 'enqueue', evidenceKey,
      candidate: {
        name: 'Verify focused changes', trigger: 'When changing a service', steps,
        confidence: 0.9, sourceSessionIds: [sessionId], sourceEventIds: [evidence.eventId],
        failureModes: [], skillCandidate: false, scope: 'service changes',
        validation, reconsiderWhen: 'The test command changes'
      }
    });
    assert.equal(queued.outcome, 'pending');
    const item = { ...write, candidateId: queued.candidateId, payloadHash: queued.payloadHash };
    const reviewed = await service.markReviewed({ ...item, requestId: 'review', expectedRevision: queued.revision });
    assert.equal(reviewed.outcome, 'reviewed');
    assert.deepEqual((await list('unapproved')).lessons, []);
    const approved = await service.approveCandidate({ ...item, requestId: 'approve', expectedRevision: reviewed.revision });
    assert.equal(approved.outcome, 'accepted');
    const lesson = (await list('approved')).lessons[0];
    assert.equal(lesson.lessonId, approved.lessonId);
    const turn = { ...base, turnId: 'work-mode-turn' };
    const query = [
      '<role-context role="developer">',
      '당신은 현재 "작업 모드"에서 구현, 수정, 검증을 수행하는 개발 어시스턴트입니다.',
      'Do not repeat planning questions.',
      '</role-context>', '', 'Verify focused changes'
    ].join('\n');
    const recalled = await service.recall({ ...turn, requestId: 'recall', query });
    assert.equal(recalled.outcome, 'selected');
    assert.deepEqual(recalled.lessonIds, [approved.lessonId]);
    assert.equal(recalled.lessons[0].truncated, true);
    assert.deepEqual(recalled.lessons[0].steps, steps);
    const delivered = await service.ackDelivery({
      ...turn, requestId: 'deliver', traceId: recalled.traceId, lessonIds: recalled.lessonIds,
      lessonRevisions: [{ lessonId: lesson.lessonId, revision: lesson.revision }]
    });
    assert.equal(delivered.outcome, 'delivered');
    const read = await service.get({ ...base, requestId: 'read', lessonId: approved.lessonId });
    assert.equal(read.outcome, 'found');
    assert.equal(read.lesson.lessonId, approved.lessonId);
    assert.deepEqual(read.lesson.validation, validation);
  } finally {
    await opened.close();
  }
  stage = 'codex';
  const { importCodexCompletedTurns } = await import(new URL('codex-host-ingest.js', services).href);
  const transcriptPath = join(root, 'fixture.jsonl');
  const input = { projectPath, transcriptPath, sessionId: 'fixture-thread', throughTurnId: 'fixture-turn' };
  writeFileSync(transcriptPath, [
    { type: 'session_meta', payload: { id: input.sessionId, cwd: projectPath } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: input.throughTurnId, started_at: 1735689600 } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Verify the test fixture.' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Fixture verified.' }] } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: input.throughTurnId, completed_at: 1735689601 } }
  ].map(row => JSON.stringify(row)).join('\n'));
  assert.deepEqual(await importCodexCompletedTurns(input), {
    importedPrompts: 1, importedResponses: 1, skippedDuplicates: 0, completedTurns: 1
  });
  assert.deepEqual(await importCodexCompletedTurns(input), {
    importedPrompts: 0, importedResponses: 0, skippedDuplicates: 2, completedTurns: 1
  });
  process.stdout.write('host-check-ok\n');
} catch (error) {
  const reason = storeFailure(error) ?? STORE_FAILURES.find(code => error instanceof Error && error.message === code);
  process.stdout.write(`${stage}:${reason ?? 'check_failed'}\n`);
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
