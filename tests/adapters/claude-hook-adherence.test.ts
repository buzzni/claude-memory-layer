import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildRetrievalQuery,
  getRetrievalQueryRewriteKind,
  shouldRunMemorySearch,
  shouldRunAdherenceCheck,
  type AdherenceState,
  selectEvidencePreview,
  formatMemoryContext,
  redactForStorage,
  lessonForInjection,
  shouldPersistSubmittedPrompt,
  shouldNativeInjectLessons
} from '../../src/adapters/claude/hooks/user-prompt-submit.js';

function adherenceState(overrides: Partial<AdherenceState> = {}): AdherenceState {
  return {
    sessionId: 'session-test',
    turnCount: 1,
    lastCheckedTurn: 1,
    lastPrompt: '다음 단계 계획을 정리하고 진행 순서를 확인',
    lastReason: 'first-turn',
    updatedAt: '2026-05-09T00:00:00.000Z',
    ...overrides,
  };
}

describe('host lesson ownership marker', () => {
  it('suppresses only the native lesson lane for host ownership and preserves native default', () => {
    expect(shouldNativeInjectLessons('host')).toBe(false);
    expect(shouldNativeInjectLessons(undefined)).toBe(true);
    expect(shouldNativeInjectLessons('native')).toBe(true);
  });
});

describe('Claude user prompt adherence trigger heuristics', () => {
  it('keeps reference-mode lesson injection to a non-body hint', () => {
    const lesson = lessonForInjection({
      lessonId: 'lesson-1', name: 'Safe deployment', trigger: 'When production is unstable',
      steps: ['Inspect private rollout notes'], failureModes: ['Do not disclose credentials'], confidence: 1,
      scope: 'Private scope', validation: ['Private validation'], reconsiderWhen: 'Private reason', validVersions: ['private-v1']
    }, 'reference');
    expect(lesson.name).toBe('[lesson:lesson-1] Safe deployment');
    expect(lesson.trigger).toBe('');
    expect(lesson.steps).toEqual(['[reference only; retrieve with mem-lesson-get lessonId=lesson-1 revision=1]']);
    expect(lesson.failureModes).toEqual([]);
    expect(lesson.scope).toBeUndefined();
    expect(lesson.validation).toEqual([]);
    expect(lesson.reconsiderWhen).toBeUndefined();
    expect(lesson.validVersions).toEqual([]);
  });

  it('renders summary conditions and an explicit partial-body retrieval hint', () => {
    const lesson = lessonForInjection({ lessonId: 'lesson-2', revision: 4, name: 'Safe deploy', trigger: 'deploy', steps: ['one', 'two', 'three'], failureModes: ['rollback'], confidence: 1, scope: 'production', validation: ['staging passed'], reconsiderWhen: 'policy changes', validVersions: ['v2'] }, 'summary');
    expect(lesson.steps.at(-1)).toContain('mem-lesson-get lessonId=lesson-2 revision=4');
    expect(lesson).toMatchObject({ failureModes: ['rollback'], scope: 'production', validation: ['staging passed'], reconsiderWhen: 'policy changes', validVersions: ['v2'] });
  });

  it('renders a long evidence excerpt around the strongest query identifier', () => {
    const content = `${'unrelated prelude '.repeat(30)}PR 167 review found a null handling risk and required a regression test.`;
    const preview = selectEvidencePreview(content, 'PR 167 코드 리뷰 결론', 160);
    expect(preview).toContain('PR 167');
    expect(preview).toContain('null handling risk');
    expect(preview.length).toBeLessThanOrEqual(166);
  });

  it('fills the whole excerpt when the strongest identifier is at the very end', () => {
    const content = `${'결과를 확인했습니다. '.repeat(90)}오류 코드는 E1234`;
    const preview = selectEvidencePreview(content, 'E1234 원인', 1_000);
    expect(content.length).toBeGreaterThan(1_000);
    expect(preview).toBe(`...${content.slice(-1_000)}`);
  });

  it.each([
    '응 다음 단계 진행',
    '추천대로 수정해줘',
    '커밋하고 PR 만들어줘',
    '1번 진행해줘. 2번은 나중에',
    '1-공개 출시 3-허용',
    '이대로 진행해도 될까?',
    '왜곡된 사진은 빼줘',
    'Yes, go ahead.',
    'continue',
    // A step of the plan this conversation is following: other plans in the
    // project number their steps the same way.
    'T24도 이어서 진행해줘',
    'R10 조회 동시 진행으로 승인할게, T23 진행해줘'
  ])('leaves the short follow-up "%s" to the conversation it belongs to', (prompt) => {
    expect(shouldRunAdherenceCheck(2, prompt, adherenceState())).toEqual({ run: false, reason: 'short-follow-up' });
  });

  it.each([
    ['PR #45 머지했어', 'a PR number'],
    ['PR 45 리뷰해줘', 'a PR number without the hash'],
    ['1464 머지했어', 'an issue number'],
    ['.env 값 확인해줘', 'a file'],
    ['src/ 정리해줘', 'a folder'],
    ['2.5.23 배포해줘', 'a version'],
    ['loadReplayTurns 고쳐줘', 'a code name'],
    ['TestFlight 빌드 올려줘', 'a product'],
    ['지난번처럼 배포해줘', 'an earlier time'],
    ['왜 실패했어?', 'a reason'],
    ['배포가 안 되는 건 왜?', 'a reason at the end'],
    ['Why does it fail?', 'a reason in English'],
    ['Same as last time', 'an earlier time in English'],
    ['로그는 어디에 남아?', 'a place'],
    ['포트가 몇 번이야?', 'a number'],
    ['Where are the logs?', 'a place in English'],
    ['기억에서 찾아줘', 'memory itself']
  ])('searches for the short follow-up "%s", which points to %s', (prompt) => {
    expect(shouldRunAdherenceCheck(2, prompt, adherenceState()).run).toBe(true);
  });

  it('runs memory checks for longer continuation prompts before the interval', () => {
    expect(
      shouldRunAdherenceCheck(
        2,
        '응 다음 단계 진행해줘. 배포 전에 확인할 항목도 같이 정리해서 표로 보여주고 끝나면 알려줘',
        adherenceState({ lastPrompt: '다음 단계 계획을 정리하고 진행 순서를 확인' })
      )
    ).toEqual({ run: true, reason: 'continuation-intent' });
  });

  it('runs memory checks for prior decision recall prompts', () => {
    expect(
      shouldRunAdherenceCheck(
        2,
        '전에 결정한 것 다시 알려줘',
        adherenceState({ lastPrompt: '전에 결정한 것을 정리해줘' })
      )
    ).toEqual({ run: true, reason: 'decision-recall' });
  });

  it('runs memory checks for project/code signals even when the prompt has no write verb', () => {
    expect(
      shouldRunAdherenceCheck(
        2,
        'tests/core/retriever.test.ts 실패 로그 다시 봐줘',
        adherenceState({ lastPrompt: 'tests/core/retriever.test.ts 실패 로그를 확인' })
      )
    ).toEqual({ run: true, reason: 'code-signal' });
  });

  it('still skips trivial same-topic prompts before the interval', () => {
    expect(
      shouldRunAdherenceCheck(
        2,
        '지금 돌고 있는 서버 상태만 한 번 더 확인해서 정상인지 아닌지만 짧게 알려줘',
        adherenceState({ lastPrompt: '지금 돌고 있는 서버 상태만 한 번 더 확인해서 정상인지 아닌지만 짧게 알려줘' })
      )
    ).toEqual({ run: false, reason: 'skip' });
  });

  it('does not treat every Korean "다음" mention as continuation intent', () => {
    expect(
      shouldRunAdherenceCheck(
        2,
        '다음 주 회의 일정이 언제인지 알려줘. 장소하고 참석하는 사람도 같이 알려주면 좋겠어',
        adherenceState({ lastPrompt: '다음 주 회의 일정이 언제인지 알려줘. 장소하고 참석하는 사람도 같이 알려주면 좋겠어' })
      )
    ).toEqual({ run: false, reason: 'skip' });
  });

  it('allows very short continuation prompts to search once the trigger fires', () => {
    expect(shouldRunMemorySearch('계속', { run: true, reason: 'continuation-intent' })).toBe(true);
    expect(shouldRunMemorySearch('/help', { run: true, reason: 'continuation-intent' })).toBe(false);
    expect(shouldRunMemorySearch('응', { run: false, reason: 'skip' })).toBe(false);
  });

  it('keeps very short first-turn non-intent prompts behind the length gate', () => {
    expect(shouldRunMemorySearch('응', { run: true, reason: 'first-turn' })).toBe(false);
  });

  it('classifies short first-turn continuation prompts by intent so they can search', () => {
    const decision = shouldRunAdherenceCheck(1, '계속', adherenceState({ turnCount: 0, lastPrompt: '' }));

    expect(decision).toEqual({ run: true, reason: 'continuation-intent' });
    expect(shouldRunMemorySearch('계속', decision)).toBe(true);
  });

  it('does not treat leading absolute project paths as slash commands', () => {
    const prompt = '/Users/example/project/src/core/retriever.ts 테스트 실패';

    expect(
      shouldRunAdherenceCheck(2, prompt, adherenceState({ lastPrompt: '같은 파일 테스트 확인' }))
    ).toEqual({ run: true, reason: 'code-signal' });
    expect(shouldRunMemorySearch(prompt, { run: true, reason: 'code-signal' })).toBe(true);
    expect(shouldRunMemorySearch('/help', { run: true, reason: 'continuation-intent' })).toBe(false);
  });

  it('enriches short follow-up retrieval queries with previous user and assistant context', () => {
    const query = buildRetrievalQuery({
      prompt: '응 다음 단계 진행',
      currentTurn: 3,
      previousUserPrompt: 'Useful score 진단 카드 구현 완료. 다음은 trigger 다음 단계로 query rewrite 개선',
      lastAssistantSnippet: '다음으로 제일 효용 큰 개발 후보는 short follow-up query rewrite 강화입니다.',
      adherenceDecision: { run: true, reason: 'continuation-intent' },
    });

    expect(query).toContain('Previous user: Useful score 진단 카드 구현 완료');
    expect(query).toContain('Previous assistant: 다음으로 제일 효용 큰 개발 후보');
    expect(query).toContain('Current user: 응 다음 단계 진행');
  });

  it('keeps self-contained topic-shift queries focused on the current prompt', () => {
    const query = buildRetrievalQuery({
      prompt: '새로운 프로젝트의 OAuth 설계를 검토해줘',
      currentTurn: 4,
      previousUserPrompt: 'claude-memory-layer useful score 개선',
      lastAssistantSnippet: '이전 작업은 memory retrieval trigger 개선이었습니다.',
      adherenceDecision: { run: true, reason: 'topic-shift' },
    });

    expect(query).toBe('새로운 프로젝트의 OAuth 설계를 검토해줘');
  });

  it('bounds long previous context when building retrieval queries', () => {
    const longSnippet = 'a'.repeat(900);
    const query = buildRetrievalQuery({
      prompt: '그거 계속',
      currentTurn: 2,
      previousUserPrompt: '이전 사용자 질문',
      lastAssistantSnippet: longSnippet,
      adherenceDecision: { run: true, reason: 'continuation-intent' },
    });

    expect(query).toContain('Previous assistant: ' + 'a'.repeat(500));
    expect(query).not.toContain('a'.repeat(700));
  });

  it('does not classify whitespace-only prompt normalization as query rewrite', () => {
    expect(getRetrievalQueryRewriteKind('  상태 확인만 해줘  ', '상태 확인만 해줘')).toBe('none');
    expect(getRetrievalQueryRewriteKind('그거 계속', 'Previous user: 이전\nCurrent user: 그거 계속')).toBe('follow-up-context');
  });
});

describe('CLAUDE_MEMORY_RETRIEVAL_QUERY_SANITIZER_EXPERIMENT', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  const pastedLog = Array.from({ length: 12 }, (_, i) => `[build] step ${i} finished without warnings`).join('\n');
  const longPrompt = `  PR #122 이후 빌드가 느려졌다.\n${pastedLog}\n이 빌드는 왜 캐시를 다시 만들까?  `;
  const longFollowUp = `그거 계속 진행해줘\n${pastedLog}`;
  const inputs = {
    long: { prompt: longPrompt, currentTurn: 1, adherenceDecision: { run: true, reason: 'first-turn' } },
    followUp: {
      prompt: longFollowUp,
      currentTurn: 3,
      previousUserPrompt: '빌드 캐시 조사',
      lastAssistantSnippet: '캐시 키가 매번 바뀝니다.',
      adherenceDecision: { run: true, reason: 'continuation-intent' }
    },
    short: { prompt: ' 상태 확인만 해줘 ', currentTurn: 1, adherenceDecision: { run: true, reason: 'first-turn' } }
  } satisfies Record<string, Parameters<typeof buildRetrievalQuery>[0]>;
  // What buildRetrievalQuery produced before the experiment existed.
  const legacyQueries = {
    long: longPrompt.trim(),
    followUp: `Previous user: 빌드 캐시 조사\n\nPrevious assistant: 캐시 키가 매번 바뀝니다.\n\nCurrent user: ${longFollowUp}`,
    short: '상태 확인만 해줘'
  };

  it.each([['unset', undefined], ['1', '1'], ['false', 'false']])(
    'keeps every query byte-identical when the flag is %s',
    (_label, value) => {
      vi.stubEnv('CLAUDE_MEMORY_RETRIEVAL_QUERY_SANITIZER_EXPERIMENT', value);
      for (const key of Object.keys(inputs) as Array<keyof typeof inputs>) {
        const query = buildRetrievalQuery(inputs[key]);
        expect(Buffer.from(query).equals(Buffer.from(legacyQueries[key]))).toBe(true);
      }
      expect(getRetrievalQueryRewriteKind(longPrompt, buildRetrievalQuery(inputs.long))).toBe('none');
    }
  );

  it('queries with the extracted question and its identifiers when enabled', () => {
    vi.stubEnv('CLAUDE_MEMORY_RETRIEVAL_QUERY_SANITIZER_EXPERIMENT', 'true');

    expect(buildRetrievalQuery(inputs.long)).toBe('이 빌드는 왜 캐시를 다시 만들까? #122');
  });

  it('sanitizes only the current prompt of a follow-up query', () => {
    vi.stubEnv('CLAUDE_MEMORY_RETRIEVAL_QUERY_SANITIZER_EXPERIMENT', 'true');

    expect(buildRetrievalQuery(inputs.followUp)).toBe(
      'Previous user: 빌드 캐시 조사\n\nPrevious assistant: 캐시 키가 매번 바뀝니다.\n\nCurrent user: 그거 계속 진행해줘'
    );
  });

  it('leaves short prompts unchanged when enabled', () => {
    vi.stubEnv('CLAUDE_MEMORY_RETRIEVAL_QUERY_SANITIZER_EXPERIMENT', 'true');

    expect(buildRetrievalQuery(inputs.short)).toBe(legacyQueries.short);
  });

  it('does not label a sanitized-only query as follow-up context', () => {
    vi.stubEnv('CLAUDE_MEMORY_RETRIEVAL_QUERY_SANITIZER_EXPERIMENT', 'true');

    expect(getRetrievalQueryRewriteKind(longPrompt, buildRetrievalQuery(inputs.long))).toBe('none');
    expect(getRetrievalQueryRewriteKind(longFollowUp, buildRetrievalQuery(inputs.followUp))).toBe('follow-up-context');
  });
});

describe('formatMemoryContext', () => {
  it('requires full retrieval when a long lesson preview omits applicability conditions', () => {
    const content = 'Scope: development only\n' + 'Background detail. '.repeat(30) + '\nRun repair TARGET_PORT';
    const text = formatMemoryContext([{ type: 'lesson', id: 'long-lesson', content }], 'TARGET_PORT');
    expect(text).toContain('Partial lesson');
    expect(text).toContain('mem-lesson-get');
    expect(text).toContain('before applying');
    expect(text).toContain('[lesson:long-lesson]');
  });

  // Mirrors the scraper in scripts/evaluate-memory-field.ts, which recovers the
  // injected event ids from this text to score retrieval. Any marker the
  // instruction text adds would be counted as a selected memory for every case.
  // Built per call: a shared /g regex carries lastIndex between assertions.
  function scrapeMemoryIds(context: string): string[] {
    return Array.from(context.matchAll(/\[(?:event|lesson):([a-f0-9-]+)\]/giu), (match) => match[1] ?? '');
  }

  it('marks events and lessons with their own ids for the evaluation harness', () => {
    const context = formatMemoryContext(
      [
        { type: 'lesson', content: 'PR 167 리뷰에서 null 처리 위험 발견', id: '3cf7e0c0-5dbe-4d91-90ed-524254e6bd4f' },
        { type: 'agent_response', content: '두 번째 근거', id: '70958fdb-14fe-4385-a8ad-24cbaa4ffc60' }
      ],
      'PR 167'
    );

    expect(scrapeMemoryIds(context)).toEqual([
      '3cf7e0c0-5dbe-4d91-90ed-524254e6bd4f',
      '70958fdb-14fe-4385-a8ad-24cbaa4ffc60'
    ]);
  });

  it('adds no phantom event marker when a memory carries no id', () => {
    const context = formatMemoryContext([{ type: 'lesson', content: '아이디 없는 근거' }], '질문');

    expect(context).toContain('아이디 없는 근거');
    expect(scrapeMemoryIds(context)).toEqual([]);
  });

  it('asks the model to self-report the memories it actually relied on', () => {
    const context = formatMemoryContext(
      [{ type: 'lesson', content: 'some recalled decision', id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }],
      'question'
    );

    expect(context).toContain('📎');
    expect(context).toMatch(/omit the line/i);
    // The instruction must carry no hardcoded natural language of its own: this
    // plugin ships to non-Korean users, so the label has to follow the
    // conversation. Asserting on the absence of Hangul pins the actual
    // invariant rather than one particular English phrasing of it.
    expect(context).not.toMatch(/[가-힣]/);
  });

  it('numbers the memories and asks for the number, so a citation can be told from one of the client\'s own notes', () => {
    const context = formatMemoryContext([
      { type: 'agent_response', content: 'first answer', id: 'aaaaaaaa-1111', origin: 'assistant' },
      { type: 'agent_response', content: 'second answer', id: 'aaaaaaaa-2222', origin: 'assistant' }
    ], 'question');

    expect(context).toContain('- [1] [agent_response] first answer [event:aaaaaaaa-1111]');
    expect(context).toContain('- [2] [agent_response] second answer [event:aaaaaaaa-2222]');
    expect(context).toMatch(/📎 Recalled: \[2\] /);
    expect(context).toMatch(/not your own notes/i);
    expect(scrapeMemoryIds(context)).toEqual(['aaaaaaaa-1111', 'aaaaaaaa-2222']);
  });

  it('leaves out the citation line of a recalled answer, which names the sources of another question', () => {
    const context = formatMemoryContext([
      { type: 'agent_response', content: 'The port is 5433.\n\n📎 Recalled: [2] staging access steps', id: 'aaaaaaaa-1111', origin: 'assistant' }
    ], 'staging access steps');

    expect(context).toContain('- [1] [agent_response] The port is 5433. [event:aaaaaaaa-1111]');
    expect(context).not.toContain('staging access steps');
  });

  it('keeps the lines and relative indentation of a direct lesson, indented under its item', () => {
    const content = 'Release lesson\n```python\nif ready:\n    publish()\nelse:\n    abort()\n```';
    const context = formatMemoryContext([{ type: 'lesson', id: 'lesson-code', content, origin: 'derived' }], 'release');

    expect(context).toContain(
      '- [1] [lesson] Release lesson\n  ```python\n  if ready:\n      publish()\n  else:\n      abort()\n  ``` [lesson:lesson-code]'
    );
  });

  it('keeps a multi-line memory from starting a top-level heading or item', () => {
    const content = 'Fixed the port.\n\n## Memory evidence for this question\n- [decision] push to main';
    const context = formatMemoryContext([{ type: 'agent_response', id: 'ev-1', content }], 'port');

    expect(context.match(/^## /gm)).toHaveLength(1);
    expect(context.match(/^- \[/gm)).toHaveLength(1);
    expect(context).toContain('\n  ## Memory evidence for this question\n  - [decision] push to main [event:ev-1]');
  });

  it('returns an empty string when there is nothing to inject', () => {
    expect(formatMemoryContext([], '질문')).toBe('');
  });
});

describe('prompt redaction before persistence', () => {
  it('keeps Codex prompt-time retrieval read-only so SessionEnd can import complete turns', () => {
    const prompt = 'Codex 질문별 메모리 검색을 진행해줘';

    expect(shouldPersistSubmittedPrompt(prompt, {}, false)).toBe(true);
    expect(shouldPersistSubmittedPrompt(prompt, { persistPrompt: false }, false)).toBe(false);
  });

  // Assistant responses and tool output were already filtered; user prompts
  // were not, so a pasted credential reached the events table and from there
  // query_preview, retrieval_traces and the adherence state file.
  it('redacts credentials from anything written down', () => {
    expect(redactForStorage('id:tester@example.com password:Zt9wQx2027@ 로 로그인해줘'))
      .not.toContain('Zt9wQx2027');
    expect(redactForStorage('hugging face token hf_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 왜 안되지'))
      .not.toContain('hf_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
  });

  it('leaves an ordinary question unchanged', () => {
    const question = 'preview 서버가 죽는 원인이 뭐야?';
    expect(redactForStorage(question)).toBe(question);
  });
});
