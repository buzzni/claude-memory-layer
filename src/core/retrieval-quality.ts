/**
 * Retrieval quality guards.
 *
 * These are deliberately small deterministic heuristics used to avoid injecting
 * obviously irrelevant memories. They are not a second source of truth; they
 * only filter candidate retrieval results before context assembly.
 */

import { isHarnessBoilerplate } from './harness-boilerplate.js';

const LOW_SIGNAL_CONTEXT_PATTERNS = [
  /<environment_context\b[\s\S]*<\/environment_context>/i,
  /<turn_aborted>/i,
  /^#\s*AGENTS\.md\s+instructions\b[\s\S]*<INSTRUCTIONS>/i,
  /^\s*(?:understood[,\s.]*)?(?:stopping|stopped|pausing|paused)\s+here\b[\s\S]{0,180}\blet\s+me\s+know\s+when\s+you(?:'d|\s+would)?\s+like\s+to\s+continue\b/i,
  /^\s*\[?CONTEXT\s+COMPACTION\s*[—-]\s*REFERENCE\s+ONLY\]?\b[\s\S]{0,600}\b(?:earlier\s+turns\s+were\s+compacted|handoff\s+from\s+a\s+previous\s+context\s+window|active\s+task)\b/i,
  /^\s*Summary\s+generation\s+was\s+unavailable\.\s*\d+\s+message\(s\)\s+were\s+removed\s+to\s+free\s+context\s+space\b/i,
  /^\s*---\s*END\s+OF\s+CONTEXT\s+SUMMARY\b/i,
  /^\s*\[Your\s+active\s+task\s+list\s+was\s+preserved\s+across\s+context\s+compression\]/i,
  /^➜\s+\S+\s+git:\([^)]*\)\s+/i,
  /^\$\s+\S+/i
];

const CONTINUATION_QUERY_PATTERNS = [
  /^\s*(?:continue|resume|next|what(?:'s| is)? next|next\s+(?:step|task|action)|recommended\s+(?:next\s+)?(?:step|task|action)|what should (?:we|i) do next)\??\s*$/i,
  /^\s*(?:응\s*)?(?:이어서(?:\s*진행(?:해줘)?)?|계속(?:\s*해줘)?|다음\s*(?:단계|작업|추천\s*작업|추천|할\s*일)?(?:은|는)?(?:\s*(?:뭐야|진행(?:해줘)?))?\??|남은\s*(?:추가(?:로)?\s*)?(?:(?:할\s*만한\s*)?(?:작업|일)|할\s*일)?(?:은|는)?\s*(?:있어|있나|있나요|뭐야)\??|추천\s*작업(?:은|는)?(?:\s*뭐야)?\??|진행해줘)\s*$/i
];

const SHORT_REPAIR_FOLLOW_UP_PATTERNS = [
  /^\s*(?:fix\s+(?:it|that)|repair\s+(?:it|that)|resolve\s+(?:it|that)|that\s+bug|same\s+issue)\s*$/i,
  /^\s*(?:그거|그것|이거|이것)?\s*(?:고쳐줘|수정해줘|해결해줘|처리해줘)\s*$/i
];

const CURRENT_STATE_QUERY_PATTERNS = [
  /\bcurrent\b.*\b(?:state|status|deployment|blocker|pr|pull request)\b/i,
  /\b(?:still|as current|current)\b.*\b(?:unresolved|open|pending|not completed)\b/i,
  /\b(?:old|obsolete|stale|resolved|already resolved)\b.*\b(?:current|still|unresolved|open|status)\b/i,
  /(?:현재|아직|이전|오래된|해결된).*(?:상태|미해결|열린|블로커|PR|풀리퀘스트)/i
];

const STALE_CONTENT_PATTERNS = [
  /\b(?:obsolete|superseded|outdated)\b/i,
  /\bstale\s+(?:operational\s+)?state\b/i,
  /\bstale\s+after\b/i,
  /\bno\s+longer\s+(?:valid|current|applies?)\b/i,
  /\bearlier\s+(?:pull request|pr)\b[\s\S]{0,160}\b(?:open|not completed|had not completed)\b/i,
  /\bshould\s+not\s+be\s+injected\s+as\s+current\s+context\b/i,
  /(?:오래된|더 이상 유효하지|현재 상태가 아님)/i
];

const CONTINUATION_EXPANSION = 'current next step plan roadmap status validation replay rerank memory usefulness continuation';
const REPAIR_FOLLOW_UP_EXPANSION = 'review blocker fix pattern dashboard error state metrics bucket validation sanitize rerun unresolved';
const RETRIEVAL_PRIVACY_DECISION_EXPANSION = 'retrieval telemetry privacy public api dashboard dashboards rawQueryText queryText raw query text expose safe trace metadata trace id reason strategy rewrite kind aggregate count counts candidate selected public panel';

const DECISION_RECALL_TERMS = new Set([
  'decide',
  'decided',
  'decision',
  'agreed',
  'policy',
  'constraint'
]);

const RETRIEVAL_PRIVACY_SURFACE_TERMS = new Set([
  'retrieval',
  'dashboard',
  'telemetry',
  'trace'
]);

const DECISION_TOPIC_WEAK_TERMS = new Set([
  'api',
  'dashboard',
  'retrieval',
  'trace',
  'telemetry',
  'query',
  'raw',
  'count',
  'counts'
]);

const GENERIC_TECHNICAL_TERMS = new Set([
  'api',
  'cli',
  'ui',
  'json',
  'jsonl',
  'html',
  'http',
  'https',
  'url',
  'uri',
  'id',
  'ids',
  'uuid',
  'db',
  'sql'
]);

const LOW_INFORMATION_QUERY_TERMS = new Set([
  'the',
  'and',
  'or',
  'for',
  'from',
  'with',
  'without',
  'about',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'how',
  'did',
  'does',
  'do',
  'we',
  'i',
  'in',
  'to',
  'of',
  'on',
  'as',
  'be',
  'was',
  'were',
  'decide',
  'decided',
  'decision',
  'agreed',
  'policy',
  'constraint',
  'showing',
  'can',
  'you',
  'me',
  'show',
  'tell',
  'please',
  'should',
  'would',
  'could',
  'this',
  'that',
  'these',
  'those',
  'use',
  'using',
  'treat',
  'continue',
  'resume',
  'next',
  'step',
  'task',
  'action',
  'current',
  'state',
  'status',
  'old',
  'already',
  'still',
  'near',
  'today',
  '응',
  '그거',
  '그것',
  '이거',
  '이것',
  '다음',
  '단계',
  '진행',
  '진행해줘',
  '계속',
  '이어서',
  '고쳐줘',
  '수정해줘',
  '해결해줘'
]);

export function isCommandArtifactQuery(query: string): boolean {
  return isHarnessBoilerplate(query);
}

export function isCommandArtifactContent(content: string): boolean {
  return isHarnessBoilerplate(content);
}

export function isLowSignalContextContent(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (isCommandArtifactContent(trimmed)) return true;
  if (LOW_SIGNAL_CONTEXT_PATTERNS.some((pattern) => pattern.test(trimmed))) return true;
  return false;
}

/** A longer answer is taken to state something: these are one or two sentences. */
const CONTENT_FREE_ANSWER_MAX_CHARS = 300;

/** What the client prints in place of an answer. */
const SERVICE_NOTICE = /^(?:you've hit your\b.{0,40}\blimit\b|failed to authenticate: oauth\b|not logged in\b|your account is on hold\b|no response requested\b)/i;

/** Statements about what comes next, not about what is so. Matched without the final punctuation. */
/**
 * Work the assistant started and waits for. Only with such a subject: "is still
 * running" and "진행 중입니다" also state facts about servers and other teams.
 */
const OWN_RUN_EN = /\b(?:agents?|builds?|checks?|ci|evals?|jobs?|preflight|reviews?|reviewers?|suite|tests?|wait(?:er|s)?|watch(?:er|es)?)\b(?:\s+\([^)]*\))?\s+(?:is|are)\s+(?:both\s+)?(?:still (?:in progress|running)|(?:still )?running in the background)$/i;
const OWN_RUN_KO = /(?:CI|검사|검토|리뷰|리뷰어|빌드|에이전트|점검|조사|체크|테스트|평가)(?:[가이은는도]\s(?:(?:아직|계속|뒤에서|백그라운드에서)\s)*|\s)(?:(?:대기|검토|빌드|실행|조사|진행) 중(?:입니다|이에요)|(?<=(?:아직|계속|뒤에서|백그라운드에서)\s)돌고 있(?:습니다|어요))$/u;

const ANNOUNCEMENTS = [
  /^(?:now\s+|next,?\s+|first,?\s+|then\s+)?(?:i'll|i\s+will|i'm\s+going\s+to|let\s+me|let's)\b/i,
  /^now\s+(?:cleanup\b|[a-z]+ing\s+the\b)/i,
  /^(?:still\s+)?waiting\b/i,
  /^i'm\s+(?:also\s+|now\s+)?(?:checking|confirming|looking|reading|waiting)\b/i,
  /^now\s+waiting\b/i,
  /^(?:(?:first|now),?\s+)?checking\s+(?:how|if|what|where|whether|which|why)\b/i,
  /^(?:after|as soon as|once|when|while)\b[^,]*\b(?:arrives?|back|completes?|done|finish(?:es)?|ready|reports?|runs?),\s+i'll\b/i,
  /^before\s+[a-z]+ing\b[^,]*,\s+i'll\b/i,
  /^still running$/i,
  OWN_RUN_EN,
  /(?:(?<!모르)겠습니다|게요|기다립니다|기다리는 중(?:입니다|이에요)|기다리고 있(?:습니다|어요))$/u,
  // The present tense also states what a program does ("서버가 서명을 확인합니다"),
  // so it needs a word of order, and a question or no subject of its own.
  /^(?:먼저|우선|이어서|다음으로)\s.*지(?:를|도)?\s(?:\S+\s){0,2}(?:확인합니다|봅니다|읽습니다|조사합니다|찾습니다)$/u,
  /^(?:먼저|우선|이어서|다음으로)\s(?!.*[가-힣](?:[는이가]|(?<!남|같)은)\s).*(?:확인|정리|조사|진행)합니다$/u,
  /^(?!.*[가-힣][은는]\s).*지 먼저 확인합니다$/u,
  /^(?!.*[가-힣][은는이가]\s).*[을를]\s(?:\S+\s)?조사 중(?:입니다|이에요)$/u,
  /^(?!.*[가-힣][은는이가]\s).*(?:뒤에서|백그라운드에서)\s돌리고 있(?:습니다|어요)$/u,
  OWN_RUN_KO,
  /(?:골라|선택해|카드에서\s.*(?:정해|확인해))\s*(?:주세요|주시면)/u,
  /\bin the card (?:below|above)\b|\bcard is shown (?:under this reply|with the next)\b/i
];

/** A choice is worth recalling even when it is phrased as the next step. */
const DECISION = /\b(?:use|keep|go with|stick with|because)\b|로\s*(?:하|가|쓰|정하|진행하)겠|로\s*(?:할|갈|쓸|정할|진행할)게|않(?:겠|을게)/iu;

/** The last line, when it names the memories an answer used. A 📎 line inside the answer is its own content, such as a link. */
const CITATION_LINE = /(?:^|\n)[ \t]*📎([^\n]*)(?:\s*<!--[^\n]*-->)*\s*$/u;

/**
 * Drops the citation line. It belongs to that answer: read again as evidence,
 * it points at the sources of another question.
 */
export function withoutCitationLine(content: string): string {
  return content.replace(CITATION_LINE, '').trimEnd();
}

/** The numbers on the citation line, written as [2] or [1, 3]. */
export function citedMemoryNumbers(content: string): number[] {
  const line = content.match(CITATION_LINE)?.[1] ?? '';
  return [...line.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)].flatMap(([, numbers]) => numbers.split(',').map(Number));
}

/**
 * An answer that states nothing: a status word, an announcement of the next
 * step, a pointer to a card, or a service notice. One statement of fact, or a
 * number, keeps it.
 */
export function isContentFreeAnswer(content: string): boolean {
  if (content.length > CONTENT_FREE_ANSWER_MAX_CHARS) return false;
  const text = withoutCitationLine(content.replace(/<!--[\s\S]*?-->/g, '').replace(/’/g, "'")).trim();
  if (SERVICE_NOTICE.test(text)) return true;
  const rest = text
    .split(/\n+|(?<=[.!?])\s+|(?<=고),\s+/u)
    .map((statement) => statement.replace(/[\s.!?:…]+$/u, ''))
    .filter((statement) => DECISION.test(statement) || !ANNOUNCEMENTS.some((pattern) => pattern.test(statement)))
    .join(' ');
  if (/\d/.test(rest)) return false;
  return (rest.match(/\p{L}/gu) ?? []).length <= 6;
}

export function isGenericContinuationQuery(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return false;
  if (!CONTINUATION_QUERY_PATTERNS.some((pattern) => pattern.test(trimmed))) return false;
  if (extractTechnicalQueryTerms(trimmed).length > 0) return false;

  const tokens = trimmed.match(/[A-Za-z0-9가-힣#._/-]+/g) ?? [];
  if (tokens.length > 10) return false;

  return !/[A-Za-z0-9_-]+\.[A-Za-z0-9]+/.test(trimmed) &&
    !/(?:^|\s)(?:feat|fix|chore|refactor|docs)\/[A-Za-z0-9._-]+/.test(trimmed) &&
    !/[A-Za-z]:?[\\/]|\/Users\/|\.\/|\.\.\//.test(trimmed);
}

export function isShortRepairFollowUpQuery(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return false;
  if (extractTechnicalQueryTerms(trimmed).length > 0) return false;
  const tokens = trimmed.match(/[A-Za-z0-9가-힣#._/-]+/g) ?? [];
  if (tokens.length > 8) return false;
  return SHORT_REPAIR_FOLLOW_UP_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function isLowConfidenceContextFallbackQuery(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return false;
  if (isGenericContinuationQuery(trimmed) || isShortRepairFollowUpQuery(trimmed)) return true;

  const terms = new Set(tokenizeQualityText(trimmed));
  if ((terms.has('compacted') || terms.has('compaction')) && terms.has('handoff')) return false;
  const hasContinuationRecall = /^(?:continue|resume)\b/i.test(trimmed) &&
    (terms.has('work') || terms.has('step') || terms.has('task') || terms.has('last') || terms.has('completed'));
  const hasValidationGateRecall = terms.has('validation') &&
    (terms.has('gate') || terms.has('check')) &&
    (terms.has('run') || terms.has('before') || terms.has('commit') || terms.has('committing') || terms.has('change'));

  return hasContinuationRecall || hasValidationGateRecall;
}

export function isCurrentStateQuery(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return false;
  return CURRENT_STATE_QUERY_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function isStaleOrSupersededContent(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return false;
  return STALE_CONTENT_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function buildRetrievalQualityQuery(query: string): string {
  const trimmed = query.trim();
  if (!trimmed) return query;
  if (isRetrievalPrivacyDecisionQuery(trimmed)) {
    return `${trimmed} ${RETRIEVAL_PRIVACY_DECISION_EXPANSION}`;
  }
  if (isGenericContinuationQuery(trimmed)) {
    return `${trimmed} ${CONTINUATION_EXPANSION}`;
  }
  if (isShortRepairFollowUpQuery(trimmed)) {
    return `${trimmed} ${REPAIR_FOLLOW_UP_EXPANSION}`;
  }
  return query;
}

export function isRetrievalPrivacyDecisionQuery(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) return false;

  const terms = new Set(tokenizeQualityText(trimmed));
  const hasDecisionSignal = hasAnyTerm(terms, DECISION_RECALL_TERMS) || /(?:결정|정책|원칙)/i.test(trimmed);
  if (!hasDecisionSignal) return false;

  const hasRawQuerySignal = terms.has('raw') && terms.has('query');
  const hasPrivacySignal = terms.has('privacy') || terms.has('expose') || terms.has('redacted');
  const hasRetrievalSurface = hasAnyTerm(terms, RETRIEVAL_PRIVACY_SURFACE_TERMS) ||
    (terms.has('api') && terms.has('query'));
  const hasQuerySurface = terms.has('query') && (
    terms.has('dashboard') ||
    terms.has('trace') ||
    terms.has('telemetry') ||
    terms.has('api')
  );
  const hasKoreanRetrievalSurface = /(?:검색|리트리벌|retrieval|대시보드|트레이스|텔레메트리|telemetry)/i.test(trimmed);
  const hasKoreanPrivacySurface = /(?:원문|쿼리|프라이버시|개인정보|노출|트레이스|메타데이터)/i.test(trimmed);

  return (hasRetrievalSurface || (hasKoreanRetrievalSurface && hasKoreanPrivacySurface)) &&
    (hasRawQuerySignal || hasPrivacySignal || hasQuerySurface || hasKoreanPrivacySurface);
}

export function extractTechnicalQueryTerms(query: string): string[] {
  const matches = query.match(/[A-Za-z][A-Za-z0-9_.:-]{2,}/g) ?? [];
  const terms = matches.filter((term) => {
    const lower = term.toLowerCase();
    if (GENERIC_TECHNICAL_TERMS.has(lower)) return false;
    return /[._:-]/.test(term) || /[a-z][A-Z]/.test(term) || /[A-Z]{2,}/.test(term) || /\d/.test(term);
  });

  return Array.from(new Set(terms.map((term) => term.toLowerCase())));
}

export function expandKeywordQuery(query: string, aliases: readonly string[][]): string {
  const terms = new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu));
  return [query, ...new Set(aliases.flat().filter((term) => !terms.has(term)))].join(' ');
}

export function keywordConcepts(terms: string[], aliases: readonly string[][]): string[][] {
  return [...new Set(terms.map((term) => aliases.find((group) => group.includes(term)) ?? term))]
    .map((concept) => typeof concept === 'string' ? [concept] : concept);
}

export function hasTechnicalTermOverlap(query: string, content: string, aliases: readonly string[][] = []): boolean {
  const terms = extractTechnicalQueryTerms(query);
  if (terms.length === 0) return true;

  const normalizedContent = content.toLowerCase();
  return keywordConcepts(terms, aliases).some((group) => group.some((term) => normalizedContent.includes(term)));
}

export function hasDiscriminativeTermOverlap(query: string, content: string, aliases: readonly string[][] = []): boolean {
  const queryTerms = extractDiscriminativeQueryTerms(query);
  const contentTerms = new Set(tokenizeQualityText(content));
  if (isRetrievalPrivacyDecisionQuery(query) && hasRetrievalPrivacyDecisionContent(contentTerms)) {
    return true;
  }
  if (shouldRequireDecisionTopicOverlap(query)) {
    const topicTerms = queryTerms.filter((term) => !DECISION_TOPIC_WEAK_TERMS.has(term));
    if (topicTerms.length > 0) {
      return keywordConcepts(topicTerms, aliases).some((group) => group.some((term) => contentTerms.has(term)));
    }
  }
  const concepts = keywordConcepts(queryTerms, aliases);
  return concepts.length < 3 || concepts.filter((group) => group.some((term) => contentTerms.has(term))).length >= 2;
}

export function shouldApplyTechnicalGuard(query: string): boolean {
  return extractTechnicalQueryTerms(query).length > 0;
}

function hasAnyTerm(terms: Set<string>, expectedTerms: Set<string>): boolean {
  let found = false;
  expectedTerms.forEach((term) => {
    if (terms.has(term)) found = true;
  });
  return found;
}

function shouldRequireDecisionTopicOverlap(query: string): boolean {
  if (isRetrievalPrivacyDecisionQuery(query)) return false;
  const trimmed = query.trim();
  if (!trimmed) return false;
  const terms = new Set(tokenizeQualityText(trimmed));
  return hasAnyTerm(terms, DECISION_RECALL_TERMS) || /(?:결정|정책|원칙)/i.test(trimmed);
}

function extractDiscriminativeQueryTerms(query: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const token of tokenizeQualityText(query)) {
    if (LOW_INFORMATION_QUERY_TERMS.has(token)) continue;
    if (GENERIC_TECHNICAL_TERMS.has(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    terms.push(token);
  }
  return terms;
}

function hasRetrievalPrivacyDecisionContent(contentTerms: Set<string>): boolean {
  const hasDashboardTraceMetadata = contentTerms.has('dashboard') &&
    (contentTerms.has('trace') || contentTerms.has('metadata')) &&
    (
      contentTerms.has('safe') ||
      contentTerms.has('strategy') ||
      contentTerms.has('rewrite') ||
      contentTerms.has('candidate') ||
      contentTerms.has('selected') ||
      contentTerms.has('count') ||
      contentTerms.has('reason')
    );
  const hasRawQueryPrivacyPolicy = contentTerms.has('retrieval') &&
    (
      contentTerms.has('privacy') ||
      contentTerms.has('expose') ||
      (
        contentTerms.has('raw') &&
        contentTerms.has('query') &&
        (
          contentTerms.has('dashboard') ||
          contentTerms.has('telemetry') ||
          contentTerms.has('api') ||
          contentTerms.has('public')
        )
      )
    );
  return hasDashboardTraceMetadata || hasRawQueryPrivacyPolicy;
}

function tokenizeQualityText(text: string): string[] {
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^A-Za-z0-9가-힣\s_.:-]/g, ' ')
    .split(/\s+/)
    .flatMap((token) => token.split(/(?=[._:-])|(?<=[._:-])/g))
    .map((token) => normalizeQualityToken(token.replace(/^[._:-]+|[._:-]+$/g, '')))
    .filter((token) => token.length >= 2);
}

function normalizeQualityToken(token: string): string {
  if (token === 'apis') return 'api';
  if (token === 'ids') return 'id';
  if (LOW_INFORMATION_QUERY_TERMS.has(token) || GENERIC_TECHNICAL_TERMS.has(token)) return token;
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (
    token.length > 3 &&
    token.endsWith('s') &&
    !token.endsWith('ss') &&
    !token.endsWith('us') &&
    !token.endsWith('is')
  ) {
    return token.slice(0, -1);
  }
  return token;
}
