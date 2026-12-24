import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SESSION = 'current-session';
let home = '';
let project = '';

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cml-shown-passages-'));
  project = join(home, 'repo');
  mkdirSync(project);
  vi.stubEnv('HOME', home);
  vi.stubEnv('CLAUDE_MEMORY_EVAL_MODE', '');
  vi.stubEnv('CLAUDE_MEMORY_RETRIEVAL_MODE', 'keyword');
  vi.stubEnv('CLAUDE_MEMORY_SUMMARY_MODE', 'off');
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  vi.spyOn(process.stdin, 'setEncoding').mockReturnValue(process.stdin);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

/** Each hook is a process of its own, so nothing but the files on disk carries over. */
async function memoryService() {
  vi.resetModules();
  const { getLightweightMemoryServiceForProject } = await import('../../src/services/memory-service.js');
  return getLightweightMemoryServiceForProject(project);
}

async function rememberAnswer(answer: string) {
  const service = await memoryService();
  await service.startSession('past-session', project);
  await service.storeAgentResponse('past-session', answer, { turnId: 'past-turn' });
}

async function giveHookInput(input: Record<string, string>): Promise<void> {
  vi.resetModules();
  const runtime = await import('../../src/adapters/claude/hooks/hook-runtime.js');
  vi.spyOn(runtime, 'readStdin').mockResolvedValue(JSON.stringify({ session_id: SESSION, cwd: project, ...input }));
}

async function runHook(hook: 'user-prompt-submit' | 'session-start', input: Record<string, string>): Promise<string> {
  await giveHookInput(input);
  const { main } = hook === 'session-start'
    ? await import('../../src/adapters/claude/hooks/session-start.js')
    : await import('../../src/adapters/claude/hooks/user-prompt-submit.js');
  return JSON.parse(await main({ maintenance: false })).hookSpecificOutput.additionalContext ?? '';
}

const ask = (prompt: string) => runHook('user-prompt-submit', { prompt });

async function answer(text: string): Promise<void> {
  const transcript = join(home, 'transcript.jsonl');
  const message = { role: 'assistant', content: [{ type: 'text', text }] };
  writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message })}\n`);
  await giveHookInput({ transcript_path: transcript });
  const { main } = await import('../../src/adapters/claude/hooks/stop.js');
  await main();
}

async function startCompaction(): Promise<void> {
  await giveHookInput({ trigger: 'auto' });
  const { main } = await import('../../src/adapters/claude/hooks/pre-compact.js');
  await main();
}

const finishCompaction = () => runHook('session-start', { source: 'compact' });

const ROLLBACK = 'release-cli rollback 순서: 이전 태그를 다시 푸시하고 레지스트리 캐시를 비웁니다.';
const ASK_ROLLBACK = 'release-cli rollback 순서가 어떻게 되는지 태그와 레지스트리 캐시까지 문서에 추가해줘';
const MIGRATION = 'schema-tool migration 규칙: 열을 추가할 때는 기본값을 비워 두고 배포가 끝난 다음 채웁니다.';
const ASK_MIGRATION = 'schema-tool migration 규칙에서 열을 추가할 때 기본값을 어떻게 하는지 문서에 추가해줘';

/** What the daemon does in the background after a prompt. */
async function graduate(): Promise<string[]> {
  vi.resetModules();
  const { getProjectStoragePath } = await import('../../src/core/registry/project-path.js');
  const { SQLiteEventStore } = await import('../../src/core/sqlite-event-store.js');
  const { GraduationPipeline } = await import('../../src/core/graduation.js');
  const { GraduationWorker } = await import('../../src/core/graduation-worker.js');
  const store = new SQLiteEventStore(join(getProjectStoragePath(project), 'events.sqlite'));
  try {
    await new GraduationWorker(store, new GraduationPipeline(store)).forceRun();
    return (await store.getEventsByLevel('L1')).map((event) => event.content);
  } finally {
    await store.close();
  }
}

describe('memories a conversation was already shown', () => {
  it('are not attached again to a later request', async () => {
    await rememberAnswer(ROLLBACK);
    expect(await ask(ASK_ROLLBACK)).toContain(ROLLBACK);

    expect(await ask(`${ASK_ROLLBACK}. 표도 넣어줘`)).toBe('');

    const traces = await (await memoryService()).getRecentRetrievalTraces(5);
    expect(traces.map((trace) => trace.outcomeDiagnostics)).toContainEqual(
      expect.objectContaining({ outcomeReason: 'already_shown', filteredCounts: expect.objectContaining({ already_shown: 1, quality: 0 }) })
    );
  });

  it('are attached when the request finds another passage of them', async () => {
    const filler = '결과를 하나씩 확인하면서 진행했습니다. '.repeat(20);
    await rememberAnswer(`release-cli rollback 순서는 이전 태그를 다시 푸시하는 것입니다. ${filler}오류 코드 E1234는 레지스트리 캐시를 비우면 풀립니다.`);
    expect(await ask(ASK_ROLLBACK)).toContain('이전 태그를 다시 푸시하는 것');

    expect(await ask('release-cli rollback 하다가 E1234가 나왔는데 레지스트리 캐시 처리를 수정해줘')).toContain('E1234는 레지스트리 캐시를 비우면');
  });

  it('are attached again once a compaction took them out of the context', async () => {
    await rememberAnswer(ROLLBACK);
    await ask(ASK_ROLLBACK);
    await finishCompaction();

    expect(await ask(ASK_ROLLBACK)).toContain(ROLLBACK);
  });

  it('stay shown when the same conversation is resumed', async () => {
    await rememberAnswer(ROLLBACK);
    await ask(ASK_ROLLBACK);
    await runHook('session-start', { source: 'resume' });

    expect(await ask(ASK_ROLLBACK)).toBe('');
  });
});

describe('the number of a recalled memory', () => {
  it('goes on from the earlier lists of the conversation, also after a compaction', async () => {
    await rememberAnswer(ROLLBACK);
    await rememberAnswer(MIGRATION);
    expect(await ask(ASK_ROLLBACK)).toContain(`- [1] [agent_response] ${ROLLBACK}`);
    expect(await ask(ASK_MIGRATION)).toContain(`- [2] [agent_response] ${MIGRATION}`);

    await finishCompaction();

    expect(await ask(ASK_MIGRATION)).toContain(`- [3] [agent_response] ${MIGRATION}`);
  });

  it('raises the level of the memory whose number an answer gives, not of the others it was shown', async () => {
    await rememberAnswer(ROLLBACK);
    await rememberAnswer(MIGRATION);
    await ask(ASK_ROLLBACK);
    await ask(ASK_MIGRATION);
    expect(await graduate()).toEqual([]);

    await answer('문서에 순서를 적었습니다.\n\n📎 기억: [1] rollback 순서');

    expect(await graduate()).toEqual([ROLLBACK]);
  });

  it('counts in an answer so long that it is stored without its last line', async () => {
    await rememberAnswer(ROLLBACK);
    await ask(ASK_ROLLBACK);

    await answer(`${'확인한 내용을 하나씩 적었습니다. '.repeat(400)}\n\n📎 기억: [1] rollback 순서`);

    expect(await graduate()).toEqual([ROLLBACK]);
  });
});

describe('the checkpoint of a compaction', () => {
  it('comes back even when the conversation went on for hours before the compaction finished', async () => {
    await ask(ASK_ROLLBACK);
    await startCompaction();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5 * 60 * 60_000 });

    expect(await finishCompaction()).toContain(`  - ${ASK_ROLLBACK}`);
  });

  it('does not come back after the next compaction, which saved none of its own', async () => {
    await ask(ASK_ROLLBACK);
    await startCompaction();
    expect(await finishCompaction()).toContain('## Before Compaction');
    await ask(ASK_MIGRATION);

    expect(await finishCompaction()).not.toContain('## Before Compaction');
  });
});
