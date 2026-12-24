import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const SESSION = 'codex-thread';
let home = '';
let project = '';

beforeEach(() => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), 'cml-codex-follow-up-'));
  project = join(home, 'repo');
  mkdirSync(project);
  vi.stubEnv('HOME', home);
  vi.stubEnv('CLAUDE_MEMORY_RECALL_OWNER', 'host-worker');
  vi.stubEnv('CLAUDE_MEMORY_RETRIEVAL_MODE', 'keyword');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  vi.spyOn(process.stdin, 'setEncoding').mockReturnValue(process.stdin);
});

afterEach(async () => {
  const { reportHookDelivery } = await import('../../src/adapters/claude/hooks/hook-output.js');
  await reportHookDelivery({ status: 'failed' });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

async function memoryService() {
  const { getLightweightMemoryServiceForProject } = await import('../../src/services/memory-service.js');
  return getLightweightMemoryServiceForProject(project);
}

/** One completed turn as the host hands it over after Codex answered. */
async function importTurn(turnId: string, prompt: string, answer: string, at = new Date()) {
  const { importCodexCompletedTurns } = await import('../../src/services/codex-host-ingest.js');
  const { hashProjectPath } = await import('../../src/core/registry/project-path.js');
  await importCodexCompletedTurns(
    { projectPath: project, transcriptPath: join(home, 'rollout.jsonl'), sessionId: SESSION, throughTurnId: turnId },
    {
      readTranscript: async () => ({ sessionId: SESSION, cwd: project, turns: [{
        turnId, cwd: project, userMessages: [prompt], assistantResponse: answer,
        startedAt: at.toISOString(), completedAt: at.toISOString()
      }] }),
      hashProjectPath, writeStatus: () => undefined, createService: async () => {
        const { MemoryService, DISABLED_SHARED_STORE_CONFIG } = await import('../../src/services/memory-service.js');
        const { getProjectStoragePath } = await import('../../src/core/registry/project-path.js');
        return new MemoryService({ storagePath: getProjectStoragePath(project), projectPath: project,
          projectHash: hashProjectPath(project), lightweightMode: true, analyticsEnabled: false,
          sharedStoreConfig: DISABLED_SHARED_STORE_CONFIG });
      }
    }
  );
}

async function promptHook(prompt: string): Promise<string> {
  const runtime = await import('../../src/adapters/claude/hooks/hook-runtime.js');
  vi.spyOn(runtime, 'readStdin').mockResolvedValue(JSON.stringify({ session_id: SESSION, prompt, cwd: project }));
  const { main } = await import('../../src/adapters/claude/hooks/user-prompt-submit.js');
  // The host's 3 s start with the hook's own process.
  const startedAt = performance.now();
  vi.spyOn(process, 'uptime').mockImplementation(() => (performance.now() - startedAt) / 1000);
  const output = await main({ persistPrompt: false, maintenance: false, deliveryClient: 'codex-host', allowDaemonStart: false });
  return JSON.parse(output).hookSpecificOutput.additionalContext ?? '';
}

/** Longer than the short follow-ups that are not searched for. */
const NEXT_STEP = '다음 단계 진행해줘. 끝나면 무엇이 어떻게 달라졌는지 표로 정리해서 알려줘';
const EARLIER_ANSWER = 'release-cli rollback 순서: 이전 태그를 다시 푸시하고 레지스트리 캐시를 비웁니다.';

async function storeEarlierSession() {
  const service = await memoryService();
  await service.startSession('past-session', project);
  await service.storeAgentResponse('past-session', EARLIER_ANSWER, { turnId: 'past-turn' });
}

/**
 * A Codex session has no Stop hook, so nothing leaves the last-answer snippet
 * the Claude hooks use to understand "do the next step". Its answers reach the
 * store with the host's completed-turn import; the prompt hook reads them there.
 */
describe('Codex follow-up recall', () => {
  it('searches a follow-up with what the previous answer was about', async () => {
    await storeEarlierSession();
    expect(await promptHook('결제 모듈 상태를 점검해줘')).not.toContain(EARLIER_ANSWER);
    await importTurn('turn-1', '결제 모듈 상태를 점검해줘', '결제 모듈은 정상입니다. 다음 단계는 release-cli rollback 순서 확인입니다.');

    expect(await promptHook(NEXT_STEP)).toContain(EARLIER_ANSWER);
  });

  it('still uses the previous answer when the hook of that turn was killed before it could count it', async () => {
    await storeEarlierSession();
    await importTurn('turn-1', '결제 모듈 상태를 점검해줘', '결제 모듈은 정상입니다. 다음 단계는 release-cli rollback 순서 확인입니다.');

    expect(await promptHook(NEXT_STEP)).toContain(EARLIER_ANSWER);
  });

  it('ignores an answer older than two hours, as the Claude hook does', async () => {
    await storeEarlierSession();
    await promptHook('결제 모듈 상태를 점검해줘');
    await importTurn('turn-1', '결제 모듈 상태를 점검해줘', '결제 모듈은 정상입니다. 다음 단계는 release-cli rollback 순서 확인입니다.',
      new Date(Date.now() - 3 * 60 * 60 * 1000));

    expect(await promptHook(NEXT_STEP)).not.toContain(EARLIER_ANSWER);
  });

  it('ignores an answer from before the previous prompt, whose own answer is not imported yet', async () => {
    // Without a host, turns are imported when the session ends, so a resumed session runs ahead of the store.
    await storeEarlierSession();
    await promptHook('결제 모듈 상태를 점검해줘');
    await importTurn('turn-1', '결제 모듈 상태를 점검해줘', '결제 모듈은 정상입니다. 다음 단계는 release-cli rollback 순서 확인입니다.');
    await promptHook('로그인 화면 문구를 바꿔줘');

    expect(await promptHook(NEXT_STEP)).not.toContain(EARLIER_ANSWER);
  });

  it('does not inject the raw output of an earlier tool call', async () => {
    const service = await memoryService();
    await service.startSession('past-session', project);
    await service.storeToolObservation('past-session', {
      toolName: 'Bash', toolInput: { command: 'release-cli rollback 순서' },
      toolOutput: 'release-cli rollback 순서: step 1 retag, step 2 purge', durationMs: 5, success: true
    });
    await importTurn('turn-1', '결제 모듈 상태를 점검해줘', '결제 모듈은 정상입니다. 다음 단계는 release-cli rollback 순서 확인입니다.');

    expect(await promptHook(NEXT_STEP)).toBe('');
  });
});

describe('Codex recall under the time limit of its host', () => {
  it.each([['', 0], [' in a store with perspective observations', 1]])('answers while another process holds the write lock%s', async (_store, observations) => {
    await storeEarlierSession();
    const { getProjectStoragePath } = await import('../../src/core/registry/project-path.js');
    const writer = new Database(join(getProjectStoragePath(project), 'events.sqlite'));
    if (observations) writer.exec(`INSERT INTO perspective_observations
      (observation_id, observer_actor_id, observed_actor_id, level, content, confidence, created_by, content_hash, source_hash, created_at, updated_at)
      VALUES ('o1', 'agent', 'user', 'explicit', 'prefers short answers', 1, 'test', 'c', 's', '2026-01-01', '2026-01-01')`);
    // Each hook is a process of its own, so it opens the store anew.
    vi.resetModules();
    await import('../../src/adapters/claude/hooks/user-prompt-submit.js');
    writer.exec('BEGIN IMMEDIATE');
    const startedAt = performance.now();
    try {
      expect(await promptHook('release-cli rollback 순서 알려줘')).toContain(EARLIER_ANSWER);
    } finally {
      writer.exec('ROLLBACK');
      writer.close();
    }
    expect(performance.now() - startedAt).toBeLessThan(3_000);
  });
});
