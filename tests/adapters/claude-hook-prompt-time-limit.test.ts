import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { asStored } from '../helpers/stored-origin.js';

/**
 * The prompt waits for the UserPromptSubmit hook, and after its searches the
 * hook used to write its records one after another, however long the searches
 * had taken. Over ten days on one machine, 30% of the 919 prompts that got
 * memories waited 5 s or more for it and 2.5% waited 20 s or more. Once the
 * limit has passed the hook now answers with the memories it found and leaves
 * the records.
 */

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
  storeUserPrompt: vi.fn().mockResolvedValue({ success: true, eventId: 'prompt-event', isDuplicate: false }),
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
const SESSION = 'session-time-limit';
const prompt = '배포 승인 절차를 자세히 설명해줘. Please explain the deployment approval workflow in detail.';
const answer = { id: 'ev-1', eventType: 'agent_response', content: 'The deployment approval workflow in detail. It needs two reviewers.', sessionId: 'past', timestamp: new Date() };
let now = 0;

/** Run the hook with a semantic search that returns `elapsedMs` after the start: with one memory, or with `daemonError`. */
async function runPromptHook(elapsedMs: number, text: string = prompt, daemonError?: Error): Promise<string> {
  now = 0;
  service.getEvent.mockResolvedValueOnce(asStored(answer));
  daemon.retrieve.mockImplementation(async () => {
    now = elapsedMs;
    if (daemonError) throw daemonError;
    return [{ id: answer.id, type: answer.eventType, content: answer.content, score: 0.9, sessionId: answer.sessionId }];
  });
  const stdin = JSON.stringify({ session_id: SESSION, prompt: text, cwd: '/repo/앱' });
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
  const root = mkdtempSync(path.join(tmpdir(), 'cml-hook-time-limit-'));
  roots.push(root);
  vi.stubEnv('HOME', root);
  vi.stubEnv('CLAUDE_MEMORY_EVAL_MODE', '');
  vi.stubEnv('CLAUDE_MEMORY_RETRIEVAL_MODE', 'hybrid');
  for (const fn of Object.values(service)) fn.mockClear();
  service.incrementMemoryAccess.mockReset().mockResolvedValue(undefined);
  daemon.retrieve.mockReset();
  daemon.graduate.mockReset().mockResolvedValue(undefined);
  vi.spyOn(performance, 'now').mockImplementation(() => now);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('UserPromptSubmit records while there is time', () => {
  it('writes every record of the memory it injects', async () => {
    const output = await runPromptHook(2_999);

    expect(output).toContain('needs two reviewers');
    expect(service.incrementMemoryAccess).toHaveBeenCalledTimes(1);
    expect(service.recordRetrieval.mock.calls.map((call) => call[0])).toEqual(['ev-1']);
    expect(service.recordQueryTrace).toHaveBeenCalledTimes(1);
    expect(daemon.graduate).toHaveBeenCalledTimes(1);
    expect(service.storeUserPrompt).toHaveBeenCalledWith(SESSION, prompt, expect.any(Object));
    expect(await pendingPrompt()).toBeNull();
  });

  it('does not wait for a daemon that is not running to schedule the graduation pass', async () => {
    await runPromptHook(100);

    expect(daemon.graduate).toHaveBeenCalledWith(SESSION, 500, { waitForDaemonStart: false });
  });

  it('waits for the daemon to take the graduation pass only as long as the limit leaves', async () => {
    await runPromptHook(2_800);

    expect(daemon.graduate).toHaveBeenCalledWith(SESSION, 200, { waitForDaemonStart: false });
  });

  it.each([
    ['is still loading', Object.assign(new Error('semantic daemon timeout (2000ms)'), { code: 'ETIMEDOUT' })],
    ['is not running', Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' })]
  ])('does not ask a daemon that %s for the graduation pass, having just waited for it', async (_state, error) => {
    await runPromptHook(2_100, prompt, error);

    expect(daemon.graduate).not.toHaveBeenCalled();
    expect(service.storeUserPrompt).toHaveBeenCalledWith(SESSION, prompt, expect.any(Object));
  });
});

describe('UserPromptSubmit once the time is up', () => {
  it('answers with the memory it found', async () => {
    const output = await runPromptHook(3_000);

    expect(output).toContain('needs two reviewers');
  });

  it('leaves the count, the per-memory record, the graduation pass and the first-turn backfill', async () => {
    await runPromptHook(3_000);

    expect(service.incrementMemoryAccess).not.toHaveBeenCalled();
    expect(service.recordRetrieval).not.toHaveBeenCalled();
    expect(daemon.graduate).not.toHaveBeenCalled();
    expect(service.evaluatePendingSessions).not.toHaveBeenCalled();
  });

  it('still writes the trace, the one record that shows the prompt ran out of time', async () => {
    await runPromptHook(3_000);

    expect(service.recordQueryTrace).toHaveBeenCalledTimes(1);
    expect(service.recordQueryTrace.mock.calls[0][0].outcomeDiagnostics.laneFailures).toEqual({ summary: 'timeout', keyword: 'timeout' });
  });

  it('records no delivery for a memory whose record it left', async () => {
    const { reportHookDelivery } = await import('../../src/adapters/claude/hooks/hook-output.js');

    await runPromptHook(3_000);
    await reportHookDelivery({ status: 'emitted' });

    expect(service.recordDeliveryOutcome).not.toHaveBeenCalled();
  });

  it('stops between records when the time runs out there', async () => {
    service.incrementMemoryAccess.mockImplementation(async () => {
      now = 3_000;
    });

    await runPromptHook(100);

    expect(service.incrementMemoryAccess).toHaveBeenCalledTimes(1);
    expect(service.recordRetrieval).not.toHaveBeenCalled();
    expect(service.storeUserPrompt).not.toHaveBeenCalled();
  });

  it('keeps the prompt on disk instead of storing it', async () => {
    await runPromptHook(3_000);

    expect(service.storeUserPrompt).not.toHaveBeenCalled();
    expect(await pendingPrompt()).toMatchObject({ content: prompt, metadata: { turnId: expect.any(String) } });
  });

  it('has the next hook of the session store the prompt it kept', async () => {
    await runPromptHook(3_000);
    const left = (await pendingPrompt())!;

    await runPromptHook(100, '그 다음 단계는 누가 승인하는지 알려줘. Who approves the next step of the workflow?');

    expect(service.storeUserPrompt.mock.calls.map((call) => [call[1], call[2].originalTimestamp])).toEqual([
      [prompt, left.createdAt],
      ['그 다음 단계는 누가 승인하는지 알려줘. Who approves the next step of the workflow?', undefined]
    ]);
    expect(await pendingPrompt()).toBeNull();
  });
});
