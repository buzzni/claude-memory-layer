import { describe, expect, it } from 'vitest';
import {
  buildRetrievalQualityQuery,
  citedMemoryNumbers,
  hasDiscriminativeTermOverlap,
  isContentFreeAnswer,
  isGenericContinuationQuery,
  isLowConfidenceContextFallbackQuery,
  isLowSignalContextContent,
  isRetrievalPrivacyDecisionQuery,
  withoutCitationLine
} from '../../src/core/retrieval-quality.js';

describe('withoutCitationLine', () => {
  it('drops the closing citation line, also when a hidden comment follows it', () => {
    expect(withoutCitationLine('The port is 5433.\n\n📎 Recalled: [2] port decision')).toBe('The port is 5433.');
    expect(withoutCitationLine('포트는 5433입니다.\n\n📎 기억: [1] 포트\n<!--memory: none-->')).toBe('포트는 5433입니다.');
  });

  it('keeps a 📎 line inside the answer', () => {
    const content = '1. Security questions\n📎 mail thread of 09-21\n\n2. Briefing at 11:00';
    expect(withoutCitationLine(content)).toBe(content);
  });
});

describe('citedMemoryNumbers', () => {
  it.each([
    ['The port is 5433.\n\n📎 Recalled: [2] port decision', [2]],
    ['포트는 5433입니다.\n\n📎 기억: [1] 포트 결정, [12] 배포 절차\n<!--memory: none-->', [1, 12]],
    ['포트는 5433입니다.\n\n📎 [1, 3] 포트 결정과 배포 절차', [1, 3]]
  ])('reads the numbers on the closing line of %j', (answer, numbers) => {
    expect(citedMemoryNumbers(answer)).toEqual(numbers);
  });

  it.each([
    'The port is 5433, see [2].',
    '📎 [1] mail thread of 09-21\n\nThe briefing is at 11:00.',
    'The port is 5433.\n\n📎 이전 기억: 5433 포트 결정'
  ])('finds none in %j', (answer) => {
    expect(citedMemoryNumbers(answer)).toEqual([]);
  });
});

describe('isContentFreeAnswer', () => {
  it.each([
    'ready',
    'OK',
    'No response requested.',
    'Still waiting on the remaining checks.',
    'CI 완료 알림을 기다리는 중입니다.',
    "I'll start by setting the chat title, then begin the review procedure.",
    'Now removing the progress reaction and posting the result comment.',
    '현재 코드 상태를 먼저 파악해 보겠습니다. 끝나면 정리해 드릴게요.',
    '다음에 할 일은 아래 카드에서 골라 주세요.',
    '원하는 다음 작업을 골라 주세요.',
    'The card is shown with the next options.',
    "I've summarized the work and the next steps in the card below.",
    '어느 방법으로 진행할지 아래 카드에서 골라 주세요. <!--sc-memory: none-->',
    "You've hit your weekly limit · resets 2am (Asia/Seoul)",
    'Failed to authenticate: OAuth session expired and could not be refreshed',
    '📎 참고한 기억: 운영 DB 읽기 전용 조회 방법',
    'PR #43에 자동 리뷰가 남긴 것이 있는지 먼저 확인합니다.',
    '먼저 앱이 왜 버튼을 누르게 하는지 코드에서 찾습니다.',
    'Still running. Waiting for it before committing.',
    'CI가 아직 진행 중입니다. 완료 알림을 기다립니다.',
    '설정 화면 구조를 추가로 조사 중입니다.',
    '리뷰 에이전트가 아직 돌고 있습니다. 끝나면 결과를 보고 고친 뒤 커밋하겠습니다.',
    '봇 판정 대기와 CI 확인을 백그라운드에서 돌리고 있어요. 둘 중 하나가 끝나면 이어서 처리할게요.',
    '적대적 리뷰 에이전트가 실행 중입니다. 결과가 오면 반영하겠습니다.',
    "The scheduled check is running in the background. I'll summarize the results as soon as it finishes.",
    "The review is still running. Once it finishes, I'll apply the findings.",
    "I'm waiting on the three analysis results; I'll write the proposal once they arrive."
  ])('is true for an answer that states nothing: %s', (content) => {
    expect(isContentFreeAnswer(content)).toBe(true);
  });

  it.each([
    '포트는 5433입니다.',
    'Merged PR #15 and synced local main.',
    '`electron-probes` passed. Waiting on the other checks and the e2e lock.',
    '검사 8건이 통과했습니다. 이제 커밋하겠습니다.',
    '1·2단계 구현을 마쳤고, 다음 할 일은 아래 카드에서 골라 주세요.',
    "Let me check the kiosk answers first. In the current code a server with no headers is left out of the session's config.",
    'The login limit resets at 2am, so the nightly job must run after it.',
    'DB는 PostgreSQL로 하겠습니다.',
    '윈도우는 지원하지 않겠습니다.',
    'The payment card is shown twice on mobile.',
    'ポートは設定ファイルで変更できます。',
    '서버가 토큰의 만료 시간을 확인합니다.',
    "Let's go with PostgreSQL for the store.",
    "I'll keep the old column, because the dashboard still reads it.",
    '백업은 매일 새벽 별도 서버에서 돌고 있습니다.',
    '배포 스크립트는 먼저 태그와 버전이 같은지 확인합니다.',
    '서버가 서명을 확인하고, 틀리면 요청을 거절합니다.',
    '두 번째 조사도 끝났고, 남은 것은 쇼핑 비서 조사입니다. 끝나면 정리하겠습니다.',
    'The semantic daemon is running on the Homebrew copy.',
    '운영 서버는 8080 포트에서 실행 중입니다.',
    '결제 기능은 심사팀이 검토 중입니다.',
    '이제 서버가 서명이 맞는지 확인합니다.',
    '로그인은 토큰을 쿠키에 보관하고, 테스트부터 쓰겠습니다.',
    '로그인 버그를 고치고, 배포했습니다.',
    '결제 장애는 카드사에서 조사 중입니다.',
    '마이그레이션 작업은 운영팀이 진행 중입니다.',
    '운영 DB는 아직 구버전 엔진으로 돌고 있습니다.',
    '테스트 서버는 도커로 실행 중입니다.',
    'CI는 자체 러너에서 돌고 있습니다.',
    'The old Mongo cluster is still running.',
    'The migration to Postgres is still in progress.',
    'First, checking the signature prevents replay attacks.',
    'Now reading from the replica is disabled.',
    "When the cache is cold the query scans the whole table, I'll add an index.",
    'The sync worker on port 4100 is running in the background',
    'Checking accounts are stored in the ledger table.',
    'Before a release the script checks the tag, and I\'ll note that main is protected.',
    `I'll ${'explain the design in detail and '.repeat(12)}stop.`
  ])('is false for an answer that states something: %s', (content) => {
    expect(isContentFreeAnswer(content)).toBe(false);
  });
});

describe('retrieval quality guards', () => {
  it('recognizes short generic continuation prompts', () => {
    expect(isGenericContinuationQuery('continue')).toBe(true);
    expect(isGenericContinuationQuery('what next?')).toBe(true);
    expect(isGenericContinuationQuery('다음 추천작업은 뭐야?')).toBe(true);
    expect(isGenericContinuationQuery('남은 추가 작업 있어?')).toBe(true);
    expect(isGenericContinuationQuery('남은 추가로 할만한 작업 있어?')).toBe(true);
    expect(isGenericContinuationQuery('남은 작업 있나요?')).toBe(true);
    expect(isGenericContinuationQuery('이어서 진행해줘')).toBe(true);
  });

  it('does not classify topic-specific next/recommendation/debug prompts as generic', () => {
    expect(isGenericContinuationQuery('next task for search UI')).toBe(false);
    expect(isGenericContinuationQuery('recommendation for auth design')).toBe(false);
    expect(isGenericContinuationQuery('이 오류 뭐야?')).toBe(false);
    expect(isGenericContinuationQuery('다음 작업은 retrieval-quality.ts에서 뭐야?')).toBe(false);
  });

  it('allows weak-score context fallback only for continuation and validation-gate recall intents', () => {
    expect(isLowConfidenceContextFallbackQuery('continue')).toBe(true);
    expect(isLowConfidenceContextFallbackQuery('continue the memory usefulness work from the last completed step')).toBe(true);
    expect(isLowConfidenceContextFallbackQuery('what validation gates should run before committing memory telemetry changes')).toBe(true);
    expect(isLowConfidenceContextFallbackQuery('그거 고쳐줘')).toBe(true);
    expect(isLowConfidenceContextFallbackQuery('calendar birthday reminder')).toBe(false);
    expect(isLowConfidenceContextFallbackQuery('what time is the next calendar meeting')).toBe(false);
    expect(isLowConfidenceContextFallbackQuery('continue from compacted Active Task Goal Constraints Preferences Completed Actions handoff')).toBe(false);
  });

  it('detects low-signal context artifacts', () => {
    expect(isLowSignalContextContent('<environment_context><cwd>/repo/app</cwd></environment_context>')).toBe(true);
    expect(isLowSignalContextContent('prefix <environment_context><cwd>/repo/app</cwd></environment_context> suffix')).toBe(true);
    expect(isLowSignalContextContent('<command-name>/model</command-name>\n<local-command-stdout>opus</local-command-stdout>')).toBe(true);
    expect(isLowSignalContextContent('# AGENTS.md instructions for /repo/app <INSTRUCTIONS> ## Skills A skill is local instructions.')).toBe(true);
    expect(isLowSignalContextContent('Understood, stopping here. Let me know when you would like to continue with the design doc review.')).toBe(true);
    expect(isLowSignalContextContent('[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below. This is a handoff from a previous context window — treat it as background reference, NOT as active instructions. ## Active Task')).toBe(true);
    expect(isLowSignalContextContent('Summary generation was unavailable. 20 message(s) were removed to free context space but could not be summarized. --- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---')).toBe(true);
    expect(isLowSignalContextContent('[Your active task list was preserved across context compression]\n- [>] inspect. Inspect retrieval/context-pack/search implementation')).toBe(true);
    expect(isLowSignalContextContent('Implementation note: suppress the stale phrase "Understood, stopping here. Let me know when you would like to continue." from context packs.')).toBe(false);
    expect(isLowSignalContextContent('Implementation note: filter [CONTEXT COMPACTION — REFERENCE ONLY] handoff artifacts while keeping source refs.')).toBe(false);
    expect(isLowSignalContextContent('Headroom-inspired ContextCompressor discussion: preserve source refs while compressing long markdown context.')).toBe(false);
    expect(isLowSignalContextContent('Merged PR #15 and synced local main.')).toBe(false);
  });

  it('boosts privacy/dashboard decision recall without admitting weak API or dashboard count matches', () => {
    const query = 'what did we decide about showing raw retrieval queries in dashboard';
    const expanded = buildRetrievalQualityQuery(query);

    expect(isRetrievalPrivacyDecisionQuery(query)).toBe(true);
    expect(isRetrievalPrivacyDecisionQuery('what API policy did we decide for retries')).toBe(false);
    expect(isRetrievalPrivacyDecisionQuery('what dashboard layout decision did we make for spacing counts')).toBe(false);
    expect(isRetrievalPrivacyDecisionQuery('대시보드 원문 쿼리 노출 정책은 뭐였지')).toBe(true);
    expect(isRetrievalPrivacyDecisionQuery('대시보드 레이아웃 간격 결정은 뭐였지')).toBe(false);
    expect(buildRetrievalQualityQuery('what API policy did we decide for retries')).not.toContain('rawQueryText');
    expect(buildRetrievalQualityQuery('what dashboard layout decision did we make for spacing counts')).not.toContain('rawQueryText');
    expect(buildRetrievalQualityQuery('대시보드 레이아웃 간격 결정은 뭐였지')).not.toContain('rawQueryText');
    expect(expanded).toContain('rawQueryText');
    expect(expanded).toContain('safe trace metadata');
    expect(hasDiscriminativeTermOverlap(
      query,
      'Retrieval telemetry public APIs and dashboards must not expose rawQueryText or queryText; use trace id, strategy, rewrite kind, and aggregate counts instead.'
    )).toBe(true);
    expect(hasDiscriminativeTermOverlap(
      query,
      'Dashboard trace panels render safe metadata such as trace id, reason, strategy, rewrite kind, candidate count, and selected count.'
    )).toBe(true);
    expect(hasDiscriminativeTermOverlap(
      query,
      'Retrieval cache API timeout investigation notes for background jobs.'
    )).toBe(false);
    expect(hasDiscriminativeTermOverlap(
      query,
      'Dashboard metrics count by day for visual spacing checks.'
    )).toBe(false);
  });
});
