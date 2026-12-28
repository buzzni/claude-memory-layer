import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { asStored } from '../helpers/stored-origin.js';

/**
 * Saycode sets SAYCODE_AGENT_DEPTH in a conversation another agent opened and
 * writes the prompts for. From 12-10 to 12-28, 136 of 195 such prompts were
 * given memory and 6 answers used it; after 2.5.32 they were all 43 of the
 * prompt searches that ran out of time, during a burst of them on a loaded
 * machine. Their prompts carry what the agent that wrote them knew.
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
const SESSION = 'session-delegated';
const prompt = '배포 승인 절차를 자세히 설명해줘. Please explain the deployment approval workflow in detail.';
const answer = { id: 'ev-1', eventType: 'agent_response', content: 'The deployment approval workflow in detail. It needs two reviewers.', sessionId: 'past', timestamp: new Date() };

async function runPromptHook(options: { deliveryClient?: 'codex-host' } = {}): Promise<string> {
  service.getEvent.mockResolvedValue(asStored(answer));
  daemon.retrieve.mockResolvedValue([{ id: answer.id, type: answer.eventType, content: answer.content, score: 0.9, sessionId: answer.sessionId }]);
  const stdin = JSON.stringify({ session_id: SESSION, prompt, cwd: '/repo/app' });
  const { main } = await import('../../src/adapters/claude/hooks/user-prompt-submit.js');
  const hookRuntime = await import('../../src/adapters/claude/hooks/hook-runtime.js');
  vi.spyOn(hookRuntime, 'readStdin').mockResolvedValue(stdin);
  return main(options.deliveryClient ? { deliveryClient: options.deliveryClient, persistPrompt: false, maintenance: false, allowDaemonStart: false } : {});
}

beforeEach(() => {
  const root = mkdtempSync(path.join(tmpdir(), 'cml-hook-delegated-'));
  roots.push(root);
  vi.stubEnv('HOME', root);
  vi.stubEnv('CLAUDE_MEMORY_EVAL_MODE', '');
  vi.stubEnv('CLAUDE_MEMORY_RETRIEVAL_MODE', 'hybrid');
  for (const fn of Object.values(service)) fn.mockClear();
  daemon.retrieve.mockReset();
  daemon.graduate.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('UserPromptSubmit in a conversation another agent opened', () => {
  it('does not search memory, and still stores the prompt with the reason', async () => {
    vi.stubEnv('SAYCODE_AGENT_DEPTH', '1');

    const output = await runPromptHook();

    expect(output).not.toContain('needs two reviewers');
    expect(daemon.retrieve).not.toHaveBeenCalled();
    expect(service.keywordSearch).not.toHaveBeenCalled();
    expect(service.storeUserPrompt).toHaveBeenCalledWith(SESSION, prompt, expect.objectContaining({
      adherence: expect.objectContaining({ checked: false, reason: 'delegated-agent' })
    }));
  });

  it.each(['0', ''])('searches memory when the depth is "%s", a conversation a person opened', async (depth) => {
    vi.stubEnv('SAYCODE_AGENT_DEPTH', depth);

    const output = await runPromptHook();

    expect(output).toContain('needs two reviewers');
  });

  it('searches memory for a host, whose environment belongs to no one conversation', async () => {
    vi.stubEnv('SAYCODE_AGENT_DEPTH', '1');

    const output = await runPromptHook({ deliveryClient: 'codex-host' });

    expect(output).toContain('needs two reviewers');
  });
});
