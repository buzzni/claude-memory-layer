import { describe, expect, it } from 'vitest';

import { MemoryQueryService } from '../../src/core/engine/memory-query-service.js';
import type { MemoryEvent } from '../../src/core/types.js';
import {
  filterHookInjectableMemories,
  getHookInjectionPolicy,
  planHookInjection,
  reserveLessonSlot,
  selectHookInjectionInOrder,
  scoreGraduatedEvidence,
  scoreLessonEvidence,
  selectHookEpisodeSeeds,
  summarizeHookInjectionConfidence,
  type HookMemoryCandidate
} from '../../src/adapters/claude/hooks/prompt-injection-policy.js';

function event(id: string, content = 'low confidence keyword result'): MemoryEvent {
  return {
    id,
    eventType: 'user_prompt',
    sessionId: 'session-1',
    timestamp: new Date('2026-05-02T00:00:00.000Z'),
    content,
    canonicalKey: `test/${id}`,
    dedupeKey: `session-1:${id}`,
    metadata: {}
  };
}

describe('Claude hook prompt injection policy', () => {
  it('filters low-confidence hook candidates before prompt injection', () => {
    const candidates: HookMemoryCandidate[] = [
      { id: 'low-semantic', type: 'agent_response', content: 'maybe related', score: 0.58, source: 'semantic' },
      { id: 'low-keyword', type: 'user_prompt', content: 'weak keyword rescue', score: 0.49, source: 'keyword' },
      { id: 'high-keyword', type: 'user_prompt', content: 'exact high-confidence keyword', score: 0.84, source: 'keyword' },
      { id: 'high-semantic', type: 'session_summary', content: 'high semantic match', score: 0.76, source: 'semantic' }
    ];

    expect(filterHookInjectableMemories(candidates, getHookInjectionPolicy())).toEqual([
      candidates[2],
      candidates[3]
    ]);
    expect(summarizeHookInjectionConfidence(candidates)).toBe('high');
    expect(summarizeHookInjectionConfidence([])).toBe('none');
  });

  it('gives the slot of an answer that states nothing to the next one that does', () => {
    const query = 'Studio 오류 카드에서 예약 확인';
    const candidates: HookMemoryCandidate[] = [
      { id: 'card', type: 'agent_response', content: 'Studio 오류 문구와 예약은 아래 카드에서 확인해 주세요.', score: 0.95, source: 'semantic' },
      { id: 'answer', type: 'agent_response', content: 'Studio 오류는 예약 카드의 만료 시간이 원인이었습니다.', score: 0.80, source: 'semantic' }
    ];

    expect(filterHookInjectableMemories(candidates, getHookInjectionPolicy({}), query).map(({ id }) => id)).toEqual(['answer']);
  });

  it('splits the hook selection into an eligible order and a budget without changing it', () => {
    const query = 'sqlite fts query latency tail';
    const policy = getHookInjectionPolicy({});
    const cases: Array<{ query: string; candidates: HookMemoryCandidate[] }> = [
      {
        query,
        candidates: [
          { id: 'top', type: 'agent_response', content: 'sqlite fts query latency tail fixed by capping terms', score: 0.9, source: 'semantic' },
          { id: 'close', type: 'agent_response', content: 'sqlite fts query latency tail measured per store', score: 0.89, source: 'keyword' },
          { id: 'weak', type: 'agent_response', content: 'sqlite fts query latency', score: 0.3, source: 'semantic' },
          { id: 'prompt', type: 'user_prompt', content: 'sqlite fts query latency tail again', score: 0.95, source: 'keyword' },
          { id: 'later', type: 'agent_response', content: 'sqlite fts query latency tail in the daemon', score: 0.75, source: 'semantic' }
        ]
      },
      {
        // Review counterexample: on a continuation query the cliff keeps the two prompts and the gate
        // lets them through because no answer is among them. Gating the whole pool first would leave
        // only the answer.
        query: 'continue the sqlite fts latency work',
        candidates: [
          { id: 'p1', type: 'user_prompt', content: 'continue the sqlite fts latency work on the hook', score: 1.0, source: 'semantic' },
          { id: 'p2', type: 'user_prompt', content: 'continue sqlite fts latency work for the daemon', score: 0.99, source: 'semantic' },
          { id: 'a1', type: 'agent_response', content: 'sqlite fts latency work: capped the query terms', score: 0.66, source: 'semantic' }
        ]
      }
    ];

    for (const { query: q, candidates } of cases) {
      const plan = planHookInjection(candidates, policy, q);
      expect(selectHookInjectionInOrder(plan.eligible, plan.budget, q)).toEqual(filterHookInjectableMemories(candidates, policy, q));
    }
    const [first, continuation] = cases.map(({ query: q, candidates }) => planHookInjection(candidates, policy, q));
    // The pool keeps the prompt and 'later' past the cliff, and leaves out the below-threshold row.
    expect(first.eligible.map((c) => c.id)).toEqual(['top', 'close', 'prompt', 'later']);
    expect(first.budget).toBe(2);
    expect(filterHookInjectableMemories(cases[1].candidates, policy, cases[1].query).map((c) => c.id)).toEqual(['p1', 'p2']);
    expect(continuation.budget).toBe(2);
  });

  it('limits injected hook memories by highest confidence rather than first passing candidate', () => {
    const candidates: HookMemoryCandidate[] = [
      { id: 'medium-first', type: 'session_summary', content: 'passes but weaker', score: 0.67, source: 'semantic' },
      { id: 'best-later', type: 'user_prompt', content: 'best exact keyword', score: 0.93, source: 'keyword' },
      { id: 'second-best-later', type: 'agent_response', content: 'strong semantic match', score: 0.88, source: 'semantic' }
    ];

    expect(filterHookInjectableMemories(candidates, { ...getHookInjectionPolicy(), maxMemories: 2 }))
      .toEqual([candidates[1], candidates[2]]);
  });

  it('uses bounded hook policy thresholds so unsafe env overrides cannot inject weak memories', () => {
    const policy = getHookInjectionPolicy({
      CLAUDE_MEMORY_HOOK_INJECTION_MIN_SCORE: '-1',
      CLAUDE_MEMORY_HOOK_SEMANTIC_MIN_SCORE: '2',
      CLAUDE_MEMORY_HOOK_KEYWORD_MIN_SCORE: 'not-a-number',
      CLAUDE_MEMORY_HOOK_FALLBACK_KEYWORD_MIN_SCORE: '-0.2',
      CLAUDE_MEMORY_HOOK_MAX_INJECTED: '2'
    } as NodeJS.ProcessEnv);

    expect(policy).toEqual({
      minScore: 0.65,
      semanticMinScore: 0.65,
      keywordMinScore: 0.7,
      fallbackKeywordMinScore: 0.8,
      scoreCliffGap: 0.08,
      maxMemories: 2
    });

    expect(filterHookInjectableMemories([
      { id: 'weak-unknown', type: 'user_prompt', content: 'weak unknown source', score: 0.1, source: 'unknown' },
      { id: 'fallback-too-weak', type: 'user_prompt', content: 'weak fallback', score: 0.79, source: 'keyword', fallback: true }
    ], policy)).toEqual([]);
  });

  it('abstains from a high-score candidate with no meaningful query overlap', () => {
    const candidates: HookMemoryCandidate[] = [
      { id: 'project-memory', type: 'agent_response', content: 'graduation worker and project health pipeline', score: 0.96, source: 'semantic' }
    ];

    expect(filterHookInjectableMemories(
      candidates,
      getHookInjectionPolicy(),
      '이번 주말 저녁 식사 메뉴와 장보기 목록을 추천해줘'
    )).toEqual([]);
  });

  it('abstains when a candidate shares only a generic request verb', () => {
    const candidates: HookMemoryCandidate[] = [
      { id: 'recsys', type: 'user_prompt', content: 'PROMPT_ADD_TO_BASKET 와 PROMPT_PURCHASE의 차이가 뭐야? 자세한 원리와 의도를 알려줘', score: 0.99, source: 'semantic' }
    ];

    expect(filterHookInjectableMemories(
      candidates,
      getHookInjectionPolicy(),
      '칠레 아타카마 사막에서 별을 관측하기 좋은 계절과 카메라 설정을 알려줘'
    )).toEqual([]);
  });

  it('abstains when a short unrelated query shares a domain word and question boilerplate', () => {
    const candidates: HookMemoryCandidate[] = [{
      id: 'runner-wait',
      type: 'agent_response',
      content: 'recsys CI runner가 무한 대기 중입니다. 지금 어떻게 할까요? ubuntu-latest로 돌리면 복구됩니다.',
      score: 0.99,
      source: 'semantic'
    }];

    expect(filterHookInjectableMemories(
      candidates,
      getHookInjectionPolicy(),
      '화성의 대기 조성은 어떻게 돼?'
    )).toEqual([]);
  });

  it('keeps only the high-score plateau before a score cliff for aligned memories', () => {
    const candidates: HookMemoryCandidate[] = [
      { id: 'best', type: 'agent_response', content: 'graduation pipeline health check', score: 0.96, source: 'semantic' },
      { id: 'second', type: 'agent_response', content: 'graduation worker health report', score: 0.91, source: 'semantic' },
      { id: 'tail', type: 'agent_response', content: 'graduation old health notes', score: 0.70, source: 'semantic' }
    ];

    expect(filterHookInjectableMemories(candidates, getHookInjectionPolicy(), 'graduation health 상태를 확인해줘'))
      .toEqual([candidates[0], candidates[1]]);
  });

  it('prefers answer evidence and drops a higher-scored prompt-only reminder', () => {
    const candidates: HookMemoryCandidate[] = [
      { id: 'request', type: 'user_prompt', content: 'PR 167 코드 리뷰 해줘', score: 0.94, source: 'semantic' },
      { id: 'answer', type: 'agent_response', content: 'PR 167 코드 리뷰 결과 null 처리 위험이 확인됐다', score: 0.84, source: 'semantic' }
    ];

    expect(filterHookInjectableMemories(candidates, getHookInjectionPolicy(), 'PR 167 코드 리뷰 결과를 알려줘'))
      .toEqual([candidates[1]]);
  });

  it('abstains from prompt-only evidence for an answer-seeking query', () => {
    const request: HookMemoryCandidate = {
      id: 'request-only', type: 'user_prompt', content: 'PR 167 코드 리뷰 해줘', score: 0.99, source: 'semantic'
    };
    expect(filterHookInjectableMemories([request], getHookInjectionPolicy(), 'PR 167 코드 리뷰 결과를 알려줘'))
      .toEqual([]);
  });

  it('accepts linked episode outcomes with multiple strong topic terms', () => {
    const outcome: HookMemoryCandidate = {
      id: 'episode-answer',
      type: 'agent_response',
      content: '두 단계의 배포 문제가 겹쳤고 현재 커밋은 빌드되지 않았다',
      score: 0.82,
      source: 'episode',
      episodeLinked: true
    };
    expect(filterHookInjectableMemories([outcome], getHookInjectionPolicy(), '배포 커밋이 빌드되지 않은 이유가 뭐였어'))
      .toEqual([outcome]);
  });

  it('selects an exact prompt seed independently from a higher answer candidate', () => {
    const prompt: HookMemoryCandidate = {
      id: 'prompt-seed', type: 'user_prompt',
      content: 'service-x deploy image-tag-17 failure root cause',
      score: 0.88, source: 'keyword'
    };
    const broadAnswer: HookMemoryCandidate = {
      id: 'broad-answer', type: 'agent_response',
      content: 'service-x deploy general failure guide',
      score: 0.98, source: 'semantic'
    };
    expect(selectHookEpisodeSeeds(
      [broadAnswer, prompt], getHookInjectionPolicy(),
      'service-x deploy image-tag-17 failure root cause 결과를 알려줘'
    )).toEqual([{ ...prompt, episodeSeedAligned: true, episodeSeedStrongAligned: true }]);
  });

  it('keeps the bounded top five aligned prompt seeds for ambiguous noisy recall', () => {
    const prompts: HookMemoryCandidate[] = Array.from({ length: 6 }, (_, index) => ({
      id: `prompt-${index}`,
      type: 'user_prompt',
      content: `service-x image-tag-17 rollout historical prompt ${index}`,
      score: 0.90 - index * 0.01,
      source: 'keyword'
    }));

    expect(selectHookEpisodeSeeds(
      prompts,
      { ...getHookInjectionPolicy(), maxMemories: 5 },
      'service-x image-tag-17 rollout 결과'
    )).toHaveLength(5);
  });

  it('allows a lower seed-only score only when every identifier anchor matches', () => {
    const aligned: HookMemoryCandidate = {
      id: 'aligned-low-seed',
      type: 'user_prompt',
      content: 'service-x image-tag-17 rollout failure analysis',
      score: 0,
      source: 'keyword'
    };
    const counterfactual: HookMemoryCandidate = {
      id: 'wrong-anchor-low-seed',
      type: 'user_prompt',
      content: 'service-x image-tag-18 rollout failure analysis',
      score: 0.52,
      source: 'keyword'
    };

    expect(selectHookEpisodeSeeds(
      [counterfactual, aligned],
      getHookInjectionPolicy(),
      'service-x image-tag-17 rollout failure 결과'
    )).toEqual([expect.objectContaining({
      id: 'aligned-low-seed',
      score: 0.67,
      episodeSeedAligned: true,
      episodeSeedStrongAligned: true
    })]);
  });

  it('lets a fully anchored episode answer outrank a high-scored direct lexical distractor', () => {
    const linked: HookMemoryCandidate = {
      id: 'strong-linked',
      type: 'agent_response',
      content: '최종 조치가 완료됐다',
      score: 0.65,
      source: 'episode',
      episodeLinked: true,
      episodeSeedAligned: true,
      episodeSeedStrongAligned: true
    };
    const distractor: HookMemoryCandidate = {
      id: 'lexical-distractor',
      type: 'agent_response',
      content: 'service-x image-tag-17 rollout failure 일반 참고 문서',
      score: 1,
      source: 'keyword'
    };

    expect(filterHookInjectableMemories(
      [distractor, linked],
      getHookInjectionPolicy(),
      'service-x image-tag-17 rollout failure 결과'
    )[0]?.id).toBe('strong-linked');
  });

  it('allows a response reached through a strongly aligned exact prompt seed', () => {
    const linked: HookMemoryCandidate = {
      id: 'linked-answer', type: 'agent_response',
      content: '상태를 확인한 후 이전 설정으로 돌려 복구했다',
      score: 0.86, source: 'episode', episodeLinked: true, episodeSeedAligned: true
    };
    expect(filterHookInjectableMemories(
      [linked], getHookInjectionPolicy(), 'service-x image-tag-17 rollout failure'
    )).toEqual([linked]);
  });

  it('ranks strongly linked episode evidence above a broad graduated answer', () => {
    const linked: HookMemoryCandidate = {
      id: 'linked', type: 'agent_response', content: '배포 상태를 되돌려 복구했다',
      score: 0.86, source: 'episode', episodeLinked: true, episodeSeedAligned: true
    };
    const broad: HookMemoryCandidate = {
      id: 'broad', type: 'agent_response', content: 'service-x image-tag-17 배포 일반 가이드',
      score: 0.94, source: 'graduated', memoryLevel: 'L2'
    };
    expect(filterHookInjectableMemories(
      [broad, linked], getHookInjectionPolicy(), 'service-x image-tag-17 배포 문제'
    )).toEqual([linked]);
  });

  it('does not treat short numbers plus planning boilerplate as strong alignment', () => {
    const candidate: HookMemoryCandidate = {
      id: 'model-training', type: 'agent_response',
      content: '모델 훈련 계획은 12 epoch로 설정했다', score: 0.99, source: 'semantic'
    };
    expect(filterHookInjectableMemories(
      [candidate], getHookInjectionPolicy(), '마라톤 첫 완주를 위한 12주 훈련 계획을 만들어줘'
    )).toEqual([]);
  });

  it('requires a query identifier anchor even for same-turn episode evidence', () => {
    const wrongEpisode: HookMemoryCandidate = {
      id: 'wrong-episode', type: 'agent_response', content: '다른 코드 리뷰 결론을 정리했다',
      score: 0.95, source: 'episode', episodeLinked: true
    };
    expect(filterHookInjectableMemories([wrongEpisode], getHookInjectionPolicy(), 'PR 167 코드 리뷰 결론'))
      .toEqual([]);
  });

  it('drops tool attempts when an answer exists unless the query asks for tool evidence', () => {
    const answer: HookMemoryCandidate = {
      id: 'answer', type: 'agent_response', content: 'Argo CD 배포 pod 원인은 sync 미반영이었다', score: 0.86, source: 'semantic'
    };
    const tool: HookMemoryCandidate = {
      id: 'tool', type: 'tool_observation', content: 'Argo CD 배포 pod 상태를 출력했다', score: 0.89, source: 'semantic'
    };
    const tail: HookMemoryCandidate = {
      id: 'tail', type: 'tool_observation', content: 'Argo CD 배포 pod 이전 로그', score: 0.68, source: 'semantic'
    };
    expect(filterHookInjectableMemories([answer, tool, tail], getHookInjectionPolicy(), 'Argo CD 배포 pod 원인을 알려줘'))
      .toEqual([answer]);
    expect(filterHookInjectableMemories([answer, tool, tail], getHookInjectionPolicy(), 'Argo CD 배포 pod kubectl 출력을 알려줘'))
      .toEqual([answer, tool]);
  });

  it('abstains instead of falling back to tool attempts when no answer evidence survives', () => {
    const tool: HookMemoryCandidate = {
      id: 'tool', type: 'tool_observation', content: 'Argo CD 배포 pod 상태를 출력했다', score: 0.92, source: 'semantic'
    };
    const tail: HookMemoryCandidate = {
      id: 'tail', type: 'tool_observation', content: 'Argo CD 배포 pod 이전 상태', score: 0.88, source: 'semantic'
    };
    expect(filterHookInjectableMemories([tool, tail], getHookInjectionPolicy(), 'Argo CD 배포 pod 원인을 알려줘'))
      .toEqual([]);
  });

  it('requires a query identifier anchor before attaching tool evidence to an answer', () => {
    const answer: HookMemoryCandidate = {
      id: 'answer', type: 'agent_response',
      content: 'benimaru v1 pod 재기동 원인은 stderr 의 timestamp 불일치였다', score: 0.86, source: 'semantic'
    };
    const unrelatedTool: HookMemoryCandidate = {
      id: 'tool', type: 'tool_observation',
      content: 'benimaru v2 pod stderr 를 출력했다', score: 0.9, source: 'semantic'
    };
    expect(filterHookInjectableMemories([answer, unrelatedTool], getHookInjectionPolicy(), 'benimaru v1 pod stderr 원인'))
      .toEqual([answer]);
  });

  it('uses promoted answer evidence as a bounded prior rather than promoting raw requests', () => {
    const query = 'aiaas ssgshop benimaru v1 pod CrashLoopBackOff 직접 원인';
    const exact: HookMemoryCandidate = {
      id: 'exact', type: 'agent_response',
      content: 'aiaas ssgshop benimaru v1 pod의 CrashLoopBackOff 직접 원인은 API와 GPU timestamp 불일치였다',
      source: 'graduated', memoryLevel: 'L2', accessCount: 4
    };
    const wrongEntity: HookMemoryCandidate = {
      id: 'wrong', type: 'agent_response',
      content: 'aiaas wshop benimaru v3 pod의 CrashLoopBackOff 원인은 inference/apps/benimaru/v1 코드와 오래된 GPU 모델이었다',
      source: 'graduated', memoryLevel: 'L2', accessCount: 20
    };
    const promotedPrompt: HookMemoryCandidate = {
      id: 'prompt', type: 'user_prompt', content: query,
      source: 'graduated', memoryLevel: 'L4', accessCount: 100
    };

    const exactScore = scoreGraduatedEvidence(query, exact);
    const wrongScore = scoreGraduatedEvidence(query, wrongEntity);
    expect(exactScore).not.toBeNull();
    expect(wrongScore).not.toBeNull();
    expect(exactScore!).toBeGreaterThan(wrongScore!);
    expect(scoreGraduatedEvidence(query, promotedPrompt)).not.toBeNull();
    promotedPrompt.score = scoreGraduatedEvidence(query, promotedPrompt)!;
    expect(filterHookInjectableMemories([promotedPrompt], getHookInjectionPolicy(), query)).toEqual([]);

    exact.score = exactScore!;
    wrongEntity.score = wrongScore!;
    expect(filterHookInjectableMemories([wrongEntity, exact], getHookInjectionPolicy(), query)).toEqual([exact]);
  });

  it('rejects prompt-only generated summaries from the graduated answer lane', () => {
    expect(scoreGraduatedEvidence('PR 167 코드 리뷰 핵심 위험', {
      id: 'summary', type: 'session_summary', source: 'graduated', memoryLevel: 'L2', accessCount: 5,
      content: 'Session with 1 user prompts and 0 responses. Topics discussed: PR 167 코드 리뷰 해줘'
    })).toBeNull();
  });

  it('rejects prompt-only generated summaries from the semantic/keyword lanes too', () => {
    const tocSummary: HookMemoryCandidate = {
      id: 'toc-en', type: 'session_summary', source: 'semantic', score: 0.95,
      content: 'Session with 1 user prompts and 0 responses.\nTopics discussed:\n- PR 167 코드 리뷰 해줘'
    };
    const tocSummaryKo: HookMemoryCandidate = {
      id: 'toc-ko', type: 'session_summary', source: 'keyword', score: 0.95,
      content: '[2026-07-28] 1턴 세션. 주요 작업: PR 167 코드 리뷰 해줘. 사용 툴: Bash, Edit'
    };
    const answer: HookMemoryCandidate = {
      id: 'answer', type: 'agent_response', source: 'semantic', score: 0.7,
      content: 'PR 167 코드 리뷰 핵심 위험은 인증 우회 가능성이었다'
    };
    expect(filterHookInjectableMemories([tocSummary, answer], getHookInjectionPolicy(), 'PR 167 코드 리뷰 핵심 위험'))
      .toEqual([answer]);
    expect(filterHookInjectableMemories([tocSummaryKo, answer], getHookInjectionPolicy(), 'PR 167 코드 리뷰 핵심 위험'))
      .toEqual([answer]);
  });

  it('uses a tighter score cliff for calibrated graduated evidence', () => {
    const exact: HookMemoryCandidate = {
      id: 'exact-promoted', type: 'agent_response', content: 'TRIGGER_SEARCH query 필드 변경 결과',
      score: 0.94, source: 'graduated', memoryLevel: 'L2'
    };
    const broad: HookMemoryCandidate = {
      id: 'broad-promoted', type: 'agent_response', content: 'TRIGGER_SEARCH query 모델 변경 분석 결과',
      score: 0.91, source: 'graduated', memoryLevel: 'L2'
    };
    expect(filterHookInjectableMemories(
      [broad, exact], getHookInjectionPolicy(), 'TRIGGER_SEARCH query 필드 변경 결과'
    )).toEqual([exact]);
  });

  it('does not double-count level after graduated score calibration', () => {
    const exactL1: HookMemoryCandidate = {
      id: 'exact-l1', type: 'agent_response',
      content: '95b2c36 develop tag caused No changes',
      score: 0.93, source: 'graduated', memoryLevel: 'L1'
    };
    const broadL2: HookMemoryCandidate = {
      id: 'broad-l2', type: 'agent_response',
      content: '95b2c36 develop tag release overview',
      score: 0.91, source: 'graduated', memoryLevel: 'L2'
    };

    expect(filterHookInjectableMemories(
      [broadL2, exactL1], getHookInjectionPolicy(), '95b2c36 develop tag No changes'
    )).toEqual([exactL1]);
  });

  it('keeps regular CLI/query search behavior independent from hook injection policy', async () => {
    const memory = event('regular-low');
    const service = new MemoryQueryService(
      async () => {},
      {
        keywordSearch: async () => [{ event: memory, rank: -0.5 }],
        getSessionEvents: async () => [memory],
        getRecentEvents: async () => [memory]
      }
    );

    const regularResults = await service.keywordSearch('weak keyword rescue', { topK: 1, minScore: 0.2 });
    expect(regularResults).toEqual([{ event: memory, score: 1 }]);

    const hookCandidates: HookMemoryCandidate[] = regularResults.map((result) => ({
      id: result.event.id,
      type: result.event.eventType,
      content: result.event.content,
      score: 0.5,
      source: 'keyword'
    }));
    expect(filterHookInjectableMemories(hookCandidates, getHookInjectionPolicy())).toEqual([]);
  });
});

describe('curated lesson injection lane', () => {
  const lesson = {
    lessonId: 'lesson-1',
    name: 'preview 포트 충돌 복구 절차',
    trigger: 'preview 서버가 EADDRINUSE 로 죽을 때',
    steps: ['남은 preview 프로세스를 정리한다', '포트 바인딩을 확인한다'],
    failureModes: ['프로세스를 죽이지 않고 재시도하면 같은 오류가 반복된다'],
    confidence: 0.9
  };

  it('surfaces a lesson that covers the query', () => {
    const candidate = scoreLessonEvidence('preview 서버 EADDRINUSE 포트 충돌 복구', lesson);
    expect(candidate).not.toBeNull();
    expect(candidate?.type).toBe('lesson');
    expect(candidate?.source).toBe('lesson');
    expect(candidate?.content).toContain('preview 포트 충돌 복구 절차');
    expect(candidate?.content).toContain('남은 preview 프로세스를 정리한다');
  });

  it('preserves applicability metadata in native lesson evidence', () => {
    const input = { ...lesson, steps: Array.from({ length: 9 }, (_, i) => `Step ${i}`), failureModes: ['one', 'two', 'three', 'four', 'Critical fifth condition'], scope: 'Development only', validation: ['Verify ownership'], reconsiderWhen: 'Owner changes', validVersions: ['v3'] };
    const content = scoreLessonEvidence('preview 서버 EADDRINUSE 포트 충돌 복구', input)?.content;
    for (const value of ['Development only', 'Verify ownership', 'Owner changes', 'v3', 'Critical fifth condition', 'Partial lesson']) expect(content).toContain(value);
  });

  it('abstains when the lesson does not cover the query', () => {
    expect(scoreLessonEvidence('데스크탑 앱 자동 업데이트 서명 오류', lesson)).toBeNull();
  });

  it('treats a lesson as answer evidence so it is not dropped by the gate', () => {
    const query = 'preview 서버 EADDRINUSE 포트 충돌 복구';
    const candidate = scoreLessonEvidence(query, lesson)!;
    expect(filterHookInjectableMemories([candidate], getHookInjectionPolicy(), query))
      .toEqual([candidate]);
  });

  it('ranks a curated lesson above a same-scored transcript answer', () => {
    const query = 'preview 서버 EADDRINUSE 포트 충돌 복구';
    const lessonCandidate = scoreLessonEvidence(query, lesson)!;
    const answer: HookMemoryCandidate = {
      id: 'answer', type: 'agent_response', source: 'semantic',
      score: lessonCandidate.score,
      content: 'preview 서버 EADDRINUSE 포트 충돌은 남은 프로세스 때문이었다'
    };
    const result = filterHookInjectableMemories([answer, lessonCandidate], getHookInjectionPolicy(), query);
    expect(result[0].type).toBe('lesson');
  });
});

// specs/lesson-recall-hooks R3 — 이벤트가 슬롯을 다 차지해도 질의를 덮는 교훈 1건은 살아남아야 한다.
// 실측: 4,767 프롬프트 중 교훈이 후보에 든 196건 전부에서 다른 것이 선택되고 교훈은 5건만 살았다.
describe('reserveLessonSlot', () => {
  const policy = { ...getHookInjectionPolicy(), minScore: 0.65, maxMemories: 3 };
  const ev = (id: string, score: number): HookMemoryCandidate =>
    ({ id, type: 'agent_response', source: 'semantic', score, content: `answer ${id}` });
  const lesson = (id: string, score: number): HookMemoryCandidate =>
    ({ id, type: 'lesson', source: 'lesson', score, content: `lesson ${id}` });

  it('appends the best qualifying lesson when none survived and there is room', () => {
    const selected = [ev('a', 0.9)];
    const out = reserveLessonSlot(selected, [ev('a', 0.9), lesson('l1', 0.7), lesson('l2', 0.8)], policy);
    expect(out.map((c) => c.id)).toEqual(['a', 'l2']);
  });

  it('does not reserve a lesson below the injection minimum', () => {
    const selected = [ev('a', 0.9)];
    expect(reserveLessonSlot(selected, [ev('a', 0.9), lesson('l1', 0.6)], policy)).toEqual(selected);
  });

  it('leaves the selection alone when a lesson already survived ranking', () => {
    const selected = [lesson('l1', 0.9), ev('a', 0.8)];
    expect(reserveLessonSlot(selected, [...selected, lesson('l2', 0.95)], policy)).toEqual(selected);
  });

  it('drops the weakest event instead of exceeding maxMemories when the selection is full', () => {
    const selected = [ev('a', 0.9), ev('b', 0.85), ev('c', 0.7)];
    const out = reserveLessonSlot(selected, [...selected, lesson('l1', 0.75)], policy);
    expect(out).toHaveLength(3);
    expect(out.map((c) => c.id)).toEqual(['a', 'b', 'l1']);
  });

  it('reserves at most one lesson even when several qualify', () => {
    const out = reserveLessonSlot([], [lesson('l1', 0.7), lesson('l2', 0.9)], policy);
    expect(out.map((c) => c.id)).toEqual(['l2']);
  });
});
