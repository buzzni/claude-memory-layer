import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { UserPromptSubmitMainOptions } from '../../src/adapters/claude/hooks/user-prompt-submit.js';
import { asStored } from '../helpers/stored-origin.js';

/**
 * What the UserPromptSubmit hook asks of the semantic daemon, and what it
 * records when the daemon does not answer. A timeout, a daemon that is not
 * running and a search that found nothing all used to be stored as
 * `vector: 0`, so a dead lane looked the same as an empty one.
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
const daemon = vi.hoisted(() => ({ retrieve: vi.fn() }));

vi.mock('../../src/services/memory-service.js', () => ({
  getLightweightMemoryService: () => service,
  getLightweightMemoryServiceForProject: () => service
}));
vi.mock('../../src/adapters/claude/hooks/semantic-daemon-client.js', () => ({
  retrieveSemanticMemories: daemon.retrieve,
  scheduleSemanticGraduation: vi.fn().mockResolvedValue(undefined)
}));

const roots: string[] = [];

async function runPromptHook(options: UserPromptSubmitMainOptions = {}): Promise<string> {
  const stdin = JSON.stringify({
    session_id: 'session-lane', prompt: 'Please explain the deployment approval workflow in detail.', cwd: '/repo/app'
  });
  const { main } = await import('../../src/adapters/claude/hooks/user-prompt-submit.js');
  const hookRuntime = await import('../../src/adapters/claude/hooks/hook-runtime.js');
  vi.spyOn(hookRuntime, 'readStdin').mockResolvedValue(stdin);
  return main({ persistPrompt: false, ...options });
}

const diagnostics = () => service.recordQueryTrace.mock.calls[0][0].outcomeDiagnostics;
const withCode = (code: string) => Object.assign(new Error(code), { code });

beforeEach(() => {
  const root = mkdtempSync(path.join(tmpdir(), 'cml-hook-lane-'));
  roots.push(root);
  vi.stubEnv('HOME', root);
  vi.stubEnv('CLAUDE_MEMORY_EVAL_MODE', '');
  vi.stubEnv('CLAUDE_MEMORY_RETRIEVAL_MODE', 'hybrid');
  for (const fn of Object.values(service)) fn.mockClear();
  daemon.retrieve.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('UserPromptSubmit semantic lane', () => {
  it('asks the daemon for memories outside the prompt session', async () => {
    await runPromptHook();

    expect(daemon.retrieve.mock.calls[0][0]).toMatchObject({
      sessionId: 'session-lane',
      projectPath: '/repo/app',
      excludeSessionId: 'session-lane'
    });
  });

  it('records no lane failure when the daemon answered with nothing', async () => {
    await runPromptHook();

    expect(diagnostics().laneFailures).toBeUndefined();
  });

  it.each([
    ['timeout', withCode('ETIMEDOUT')],
    ['unavailable', withCode('ECONNREFUSED')],
    ['unavailable', withCode('ENOENT')],
    ['error', new Error('Embedding model cache is busy')]
  ])('records a %s when the daemon does not answer', async (failure, error) => {
    daemon.retrieve.mockRejectedValue(error);

    await runPromptHook();

    expect(diagnostics().laneFailures).toEqual({ vector: failure });
    expect(diagnostics().laneCandidateCounts.vector).toBe(0);
  });
});

/**
 * A prompt waits for its hook, and a host that ends the hook after 3 s drops
 * whatever it had found. A running search cannot be interrupted, so the limit
 * is on starting one. For Claude the limit is one second past the semantic
 * wait (3 s): the other searches take about a tenth of that.
 */
describe('UserPromptSubmit search time limit', () => {
  const host = { deliveryClient: 'codex-host', maintenance: false, allowDaemonStart: false } as const;

  /** Run the hook with a semantic lane that finds one memory and returns `elapsedMs` after the start. */
  async function runWithSlowDaemon(elapsedMs: number, options: UserPromptSubmitMainOptions): Promise<string> {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(process, 'uptime').mockImplementation(() => now / 1000);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const answer = { id: 'ev-1', eventType: 'agent_response', content: 'The deployment approval workflow in detail. It needs two reviewers.', sessionId: 'past', timestamp: new Date() };
    service.getEvent.mockResolvedValueOnce(asStored(answer));
    daemon.retrieve.mockImplementation(async () => {
      now = elapsedMs;
      return [{ id: answer.id, type: answer.eventType, content: answer.content, score: 0.9, sessionId: answer.sessionId }];
    });
    return runPromptHook(options);
  }

  it.each([['Claude', 2_999, {}], ['the Codex host', 1_999, host]])('runs every search for %s while there is time', async (_client, elapsedMs, options) => {
    await runWithSlowDaemon(elapsedMs, options);

    expect(service.searchGraduatedEvidence).toHaveBeenCalledTimes(1);
    expect(service.keywordSearch).toHaveBeenCalledTimes(1);
    expect(diagnostics().laneFailures).toBeUndefined();
  });

  it.each([['Claude', 3_000, {}], ['the Codex host', 2_000, host]])('answers %s with what it has once the time is up', async (_client, elapsedMs, options) => {
    const output = await runWithSlowDaemon(elapsedMs, options);

    expect(output).toContain('needs two reviewers');
    expect(service.searchGraduatedEvidence).not.toHaveBeenCalled();
    expect(service.keywordSearch).not.toHaveBeenCalled();
    expect(diagnostics().laneFailures).toEqual({ summary: 'timeout', keyword: 'timeout' });
  });

  it('records a semantic search the Codex host left no time for', async () => {
    vi.spyOn(process, 'uptime').mockReturnValue(1.75);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    await runPromptHook(host);

    expect(daemon.retrieve).not.toHaveBeenCalled();
    expect(service.keywordSearch).toHaveBeenCalledTimes(1);
    expect(diagnostics().laneFailures).toEqual({ vector: 'timeout' });
  });

  it('still runs the other searches after a semantic wait that was configured longer', async () => {
    vi.stubEnv('CLAUDE_MEMORY_SEMANTIC_TIMEOUT_MS', '8000');

    await runWithSlowDaemon(8_000, {});

    expect(service.searchGraduatedEvidence).toHaveBeenCalledTimes(1);
    expect(service.keywordSearch).toHaveBeenCalledTimes(1);
  });

  it('answers by the limit that was configured', async () => {
    vi.stubEnv('CLAUDE_MEMORY_PROMPT_BUDGET_MS', '1500');

    await runWithSlowDaemon(1_500, {});

    expect(service.keywordSearch).not.toHaveBeenCalled();
  });

  it('counts the time the hook process took to start, which the prompt also waited for', async () => {
    await runWithSlowDaemon(2_000, { startupMs: 1_000 });

    expect(service.keywordSearch).not.toHaveBeenCalled();
  });

  it('gives the semantic search the time left before the other searches have to start', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);

    await runPromptHook({ startupMs: 1_200 });

    // 3 s limit, less the half second kept for the store's own searches.
    expect(daemon.retrieve.mock.calls[0][1]).toBe(1_300);
  });

  it('skips a semantic search the limit leaves no time for and still searches the store', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(0);

    await runPromptHook({ startupMs: 2_500 });

    expect(daemon.retrieve).not.toHaveBeenCalled();
    expect(service.keywordSearch).toHaveBeenCalledTimes(1);
    expect(diagnostics().laneFailures).toEqual({ vector: 'timeout' });
  });

  it('does not wait for a daemon that is not running, which answers nothing in time anyway', async () => {
    await runPromptHook();

    expect(daemon.retrieve.mock.calls[0][2]).toMatchObject({ waitForDaemonStart: false });
  });
});
