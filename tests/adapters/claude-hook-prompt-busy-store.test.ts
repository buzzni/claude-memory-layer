import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { asStored } from '../helpers/stored-origin.js';

/**
 * A store another process is writing to refuses a write after a wait: 0.1 s
 * for a record of what the hook injected, 5 s for the prompt and for each
 * session of the first-turn backfill, which ran before the search. With a
 * store write-locked by another process, a session's first prompt took 11 s
 * and got no memories (32 s with five sessions due for the backfill), and the
 * prompt the store had not taken was removed from disk as if it had been
 * stored.
 */

const stored = { success: true, eventId: 'prompt-event', isDuplicate: false };
const service = {
  evaluatePendingSessions: vi.fn().mockResolvedValue(undefined),
  searchGraduatedEvidence: vi.fn().mockResolvedValue([]),
  listProjectLessonInjections: vi.fn().mockResolvedValue([]),
  keywordSearch: vi.fn().mockResolvedValue([]),
  getEvent: vi.fn().mockResolvedValue(null),
  getRecentEvents: vi.fn().mockResolvedValue([]),
  incrementMemoryAccess: vi.fn().mockResolvedValue(undefined),
  recordRetrieval: vi.fn().mockResolvedValue(undefined),
  recordQueryTrace: vi.fn().mockResolvedValue('trace-id'),
  recordDeliveryOutcome: vi.fn().mockResolvedValue(1),
  storeUserPrompt: vi.fn().mockResolvedValue(stored),
  getSessionHistory: vi.fn().mockResolvedValue([])
};
const daemon = vi.hoisted(() => ({ retrieve: vi.fn(), graduate: vi.fn() }));

vi.mock('../../src/services/memory-service.js', () => ({
  getLightweightMemoryService: () => service,
  getLightweightMemoryServiceForProject: () => service
}));
vi.mock('../../src/adapters/claude/hooks/semantic-daemon-client.js', () => ({
  retrieveSemanticMemories: daemon.retrieve,
  scheduleSemanticGraduation: daemon.graduate
}));

const roots: string[] = [];
const SESSION = 'session-busy-store';
const prompt = '배포 승인 절차를 자세히 설명해줘. Please explain the deployment approval workflow in detail.';
const answer = { id: 'ev-1', eventType: 'agent_response', content: 'The deployment approval workflow in detail. It needs two reviewers.', sessionId: 'past', timestamp: new Date() };
const busy = (): Error => Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });

/** Run the hook for a prompt whose semantic search finds one memory, or none. */
async function runPromptHook(found: 'one memory' | 'nothing' = 'one memory'): Promise<string> {
  service.getEvent.mockResolvedValueOnce(asStored(answer));
  daemon.retrieve.mockResolvedValue(found === 'nothing'
    ? []
    : [{ id: answer.id, type: answer.eventType, content: answer.content, score: 0.9, sessionId: answer.sessionId }]);
  const stdin = JSON.stringify({ session_id: SESSION, prompt, cwd: '/repo/앱' });
  const { main } = await import('../../src/adapters/claude/hooks/user-prompt-submit.js');
  const hookRuntime = await import('../../src/adapters/claude/hooks/hook-runtime.js');
  vi.spyOn(hookRuntime, 'readStdin').mockResolvedValue(stdin);
  return main();
}

async function pendingPrompt() {
  const { readPendingPrompt } = await import('../../src/core/turn-state.js');
  return readPendingPrompt(SESSION);
}

beforeEach(() => {
  const root = mkdtempSync(path.join(tmpdir(), 'cml-hook-busy-store-'));
  roots.push(root);
  vi.stubEnv('HOME', root);
  vi.stubEnv('CLAUDE_MEMORY_EVAL_MODE', '');
  vi.stubEnv('CLAUDE_MEMORY_RETRIEVAL_MODE', 'hybrid');
  for (const fn of Object.values(service)) fn.mockClear();
  service.incrementMemoryAccess.mockReset().mockResolvedValue(undefined);
  service.recordQueryTrace.mockReset().mockResolvedValue('trace-id');
  service.storeUserPrompt.mockReset().mockResolvedValue(stored);
  daemon.retrieve.mockReset();
  daemon.graduate.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('UserPromptSubmit with a store another process is writing to', () => {
  it('leaves the other records and the prompt once the store refuses a record', async () => {
    service.incrementMemoryAccess.mockRejectedValue(busy());

    const output = await runPromptHook();

    expect(output).toContain('needs two reviewers');
    expect(service.recordRetrieval).not.toHaveBeenCalled();
    expect(service.recordQueryTrace).not.toHaveBeenCalled();
    expect(service.storeUserPrompt).not.toHaveBeenCalled();
    expect(await pendingPrompt()).toMatchObject({ content: prompt });
  });

  it('leaves the prompt once the store refuses the trace of a search that found nothing', async () => {
    service.recordQueryTrace.mockRejectedValue(busy());

    await runPromptHook('nothing');

    expect(service.storeUserPrompt).not.toHaveBeenCalled();
    expect(await pendingPrompt()).toMatchObject({ content: prompt });
  });

  it('goes on writing when a record fails for another reason', async () => {
    service.incrementMemoryAccess.mockRejectedValue(new Error('no such column: access_count'));

    await runPromptHook();

    expect(service.recordRetrieval.mock.calls.map((call) => call[0])).toEqual(['ev-1']);
    expect(service.recordQueryTrace).toHaveBeenCalledTimes(1);
    expect(service.storeUserPrompt).toHaveBeenCalledWith(SESSION, prompt, expect.any(Object));
    expect(await pendingPrompt()).toBeNull();
  });

  it('keeps the prompt on disk when the store reports that it did not take it', async () => {
    service.storeUserPrompt.mockResolvedValue({ success: false, error: 'database is locked' });

    await runPromptHook();

    expect(await pendingPrompt()).toMatchObject({ content: prompt });
  });
});

describe('UserPromptSubmit first-turn backfill', () => {
  it('runs after the prompt is stored, not before the search', async () => {
    await runPromptHook();

    expect(service.evaluatePendingSessions).toHaveBeenCalledWith(SESSION);
    expect(service.evaluatePendingSessions.mock.invocationCallOrder[0])
      .toBeGreaterThan(service.storeUserPrompt.mock.invocationCallOrder[0]);
  });

  it.each([
    ['refused a record', () => service.incrementMemoryAccess.mockRejectedValue(busy())],
    ['did not take the prompt', () => service.storeUserPrompt.mockResolvedValue({ success: false, error: 'database is locked' })]
  ])('is left for another session when the store %s', async (_state, arrange) => {
    arrange();

    await runPromptHook();

    expect(service.evaluatePendingSessions).not.toHaveBeenCalled();
  });
});
