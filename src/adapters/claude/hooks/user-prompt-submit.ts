/**
 * User Prompt Submit Hook
 * Called when user submits a prompt - retrieves relevant memories.
 *
 * Retrieval mode (CLAUDE_MEMORY_RETRIEVAL_MODE):
 *   - keyword (default-fast): SQLite FTS5 only, no ML model (~10ms)
 *   - semantic: vector search via long-running semantic daemon (~15-20ms warm)
 *   - hybrid: semantic first, keyword fallback (default)
 *
 * The semantic daemon keeps the embedding model in memory across hook invocations,
 * avoiding per-request model initialization (~730ms cold start).
 *
 * Turn Grouping: Generates a turn_id and persists it to a state file
 * so PostToolUse and Stop hooks can associate their events with this turn.
 */

import { randomUUID } from 'crypto';
import * as path from 'path';
import { getLightweightMemoryServiceForProject } from '../../../services/memory-service.js';
import { writeTurnState, lastAssistantSnippet, oldestUsableAnswerTime, readLastAssistantSnippet, writePendingPrompt, clearPendingPrompt } from '../../../core/turn-state.js';
import { readAdherenceState, writeAdherenceState, type AdherenceState } from './adherence-state.js';
import { recoverPendingPrompt } from './pending-prompt-recovery.js';
import { isStoreBusyError } from '../../../core/store-busy.js';
import { retrieveSemanticMemories, scheduleSemanticGraduation, type SemanticMemory } from './semantic-daemon-client.js';
import { readStdin, readNumberEnv } from './hook-runtime.js';
import { HOST_SEARCH_START_LIMIT_MS, hostSemanticBudget, reportHostCheckpoint, reportRecallDiagnostic, semanticWaitBudget } from './recall-diagnostics.js';
import {
  formatClaudeContextHookOutput,
  isHookEvaluationMode,
  registerHookDeliveryReporter
} from './hook-output.js';
import type { MemoryKind } from '../../../core/memory-ref.js';
import { memoryContentHash } from '../../../core/retrieval-trace-ledger.js';
import type {
  RetrievalLaneFailure,
  HostTimings,
  RetrievalOutcomeDiagnostics,
  RetrievalOutcomeReason
} from '../../../core/retrieval-telemetry.js';
import { resolveCanonicalMemoryActorId } from '../../../core/operations/canonical-memory-injection-service.js';
import {
  asksForToolOutput,
  filterHookInjectableMemories,
  getHookInjectionPolicy,
  identifierAnchors,
  scoreGraduatedEvidence,
  scoreLessonEvidence,
  selectHookEpisodeSeeds,
  summarizeHookInjectionConfidence,
  type HookMemoryCandidate,
  reserveLessonSlot
} from './prompt-injection-policy.js';
import { normalizeUserPrompt, promptClassifierMetadata, redactPromptForStorage } from '../../../core/prompt-normalizer.js';
import { sanitizeRetrievalQuery } from '../../../core/retrieval-query-sanitizer.js';
import { indentContinuationLines } from '../../../core/recall-sanitizer.js';
import { withoutCitationLine } from '../../../core/retrieval-quality.js';
import {
  eventOrigin,
  lowerTrustOrigin,
  countMemoryOrigins,
  isAutoInjectionExcludableOrigin,
  memoryOriginLabel,
  normalizeMemoryOrigin,
  type MemoryOrigin
} from '../../../core/memory-origin.js';
import { excludesUntrustedFromAutoInjection } from '../../../services/operations-config-loader.js';
import type { MemoryEvent, UserPromptSubmitInput, UserPromptSubmitOutput } from '../../../core/types.js';

// Configuration. All numeric env vars go through readNumberEnv so an invalid
// value (e.g. a typo) falls back to the default instead of producing NaN, which
// would silently make every threshold comparison false and return no memories.
const MAX_MEMORIES = readNumberEnv('CLAUDE_MEMORY_MAX_COUNT', 5, { integer: true, min: 0 });
const MAX_CANDIDATES = Math.max(MAX_MEMORIES, MAX_MEMORIES * 3);
const MAX_EPISODE_SEED_CANDIDATES = Math.max(MAX_CANDIDATES, MAX_MEMORIES * 10);
/**
 * specs/lesson-recall-hooks R2 — score every stored lesson, not the newest few.
 * Lessons are a few hundred rows scored lexically in-process, so the full
 * table costs milliseconds; capping at MAX_CANDIDATES (15) left 90% of this
 * project's 151 lessons unscored and silently aged every lesson out within
 * days. 500 is the repository's own list ceiling.
 */
const LESSON_SCAN_LIMIT = 500;
/** Host-only launch marker; never persisted or inferred from model input. */
export function shouldNativeInjectLessons(owner = process.env.CLAUDE_MEMORY_LESSON_OWNER): boolean {
  return owner !== 'host';
}
// Tuned default for noise/recall balance on shopping_assistant-like corpus
const BASE_MIN_SCORE = readNumberEnv('CLAUDE_MEMORY_MIN_SCORE', 0.4, { min: 0, max: 1 });
const FALLBACK_MIN_SCORE = readNumberEnv('CLAUDE_MEMORY_FALLBACK_MIN_SCORE', 0.3, { min: 0, max: 1 });
const ENABLE_SEARCH = process.env.CLAUDE_MEMORY_SEARCH !== 'false';
const RETRIEVAL_MODE = (process.env.CLAUDE_MEMORY_RETRIEVAL_MODE || 'hybrid') as 'keyword' | 'semantic' | 'hybrid';
const SEMANTIC_TIMEOUT_MS = readNumberEnv('CLAUDE_MEMORY_SEMANTIC_TIMEOUT_MS', 2000, { integer: true, min: 0 });
/**
 * The prompt waits for this hook, so the hook starts nothing later than this:
 * no search, and none of the records it writes about what it injected. It then
 * answers with what it has. The store's own searches take about a tenth of the
 * second the default leaves after the longest semantic wait.
 */
const PROMPT_BUDGET_MS = readNumberEnv('CLAUDE_MEMORY_PROMPT_BUDGET_MS', SEMANTIC_TIMEOUT_MS + 1_000, { integer: true, min: 1 });
/** The semantic wait ends this long before the limit, so the store's own searches still start. */
const STORE_SEARCH_RESERVE_MS = 500;
/** How long the hook waits for the daemon to acknowledge a graduation pass. */
const GRADUATION_ACK_TIMEOUT_MS = 500;
const ADHERENCE_INTERVAL_TURNS = readNumberEnv('CLAUDE_MEMORY_ADHERENCE_INTERVAL_TURNS', 3, { integer: true, min: 1 });

function isExcludedEvaluationSession(sessionId: string | undefined): boolean {
  if (!isHookEvaluationMode() || !sessionId) return false;
  const prefixes = (process.env.CLAUDE_MEMORY_EVAL_EXCLUDE_SESSION_PREFIXES ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return prefixes.some((prefix) => sessionId.startsWith(prefix));
}

/**
 * An event written earlier in the prompt's own session is still in the agent's
 * context, so injecting it again repeats what the agent already knows and takes
 * a slot from a memory of another session. CLAUDE_MEMORY_INJECT_SAME_SESSION=true
 * restores the old behavior; read per call so replay arms can toggle it.
 */
function isCurrentSessionEvent(eventSessionId: string | undefined, currentSessionId: string | undefined): boolean {
  const excluded = sessionExcludedFromInjection(currentSessionId);
  return excluded !== undefined && eventSessionId === excluded;
}

function sessionExcludedFromInjection(currentSessionId: string | undefined): string | undefined {
  return currentSessionId && process.env.CLAUDE_MEMORY_INJECT_SAME_SESSION !== 'true' ? currentSessionId : undefined;
}

/**
 * The semantic lane is best-effort, but a lane that did not answer is not a
 * lane that found nothing, and only the difference shows that it is down.
 */
function classifySemanticLaneFailure(error: unknown): RetrievalLaneFailure {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === 'ETIMEDOUT') return 'timeout';
  if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EPIPE' || code === 'ECONNRESET') return 'unavailable';
  return 'error';
}

export type { AdherenceState };
export type AdherenceDecision = { run: boolean; reason: string };

/**
 * Redact a prompt before it is persisted.
 *
 * Retrieval itself keeps using the raw prompt: redaction is only about what
 * gets written down, and searching on the redacted form would lose recall for
 * questions that merely mention a credential-shaped word.
 */
export function redactForStorage(text: string): string {
  return redactPromptForStorage(text);
}

/**
 * Determine if a prompt is worth storing as a memory.
 * Filters slash commands, very short inputs, and trivial patterns.
 */
function shouldStorePrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (trimmed.startsWith('/')) return false;
  if (trimmed.length < 15) return false;
  if (!/[a-zA-Z가-힣]{2,}/.test(trimmed)) return false;
  return true;
}

export function shouldPersistSubmittedPrompt(
  prompt: string,
  options: UserPromptSubmitMainOptions = {},
  evaluationMode = isHookEvaluationMode()
): boolean {
  return options.persistPrompt !== false && !evaluationMode && shouldStorePrompt(prompt);
}


function getDynamicMinScore(prompt: string): number {
  const len = prompt.trim().length;
  if (len <= 20) return Math.min(0.55, BASE_MIN_SCORE + 0.1);   // short query → stricter
  if (len >= 80) return Math.max(0.3, BASE_MIN_SCORE - 0.05);    // long query → slightly looser
  return BASE_MIN_SCORE;
}

export function selectEvidencePreview(content: string, query: string, maxChars: number = 300): string {
  if (content.length <= maxChars) return content;
  const terms = (query.match(/[A-Za-z0-9_./:-]+|[가-힣]{2,}/g) ?? [])
    .filter((term) => term.length >= 2)
    .sort((a, b) => evidenceAnchorPriority(b) - evidenceAnchorPriority(a));
  const lowered = content.toLowerCase();
  const anchor = terms
    .map((term) => lowered.indexOf(term.toLowerCase()))
    .find((index) => index >= 0);
  if (anchor === undefined) return content.slice(0, maxChars) + '...';
  const start = Math.max(0, Math.min(anchor - 80, content.length - maxChars));
  const end = Math.min(content.length, start + maxChars);
  return `${start > 0 ? '...' : ''}${content.slice(start, end)}${end < content.length ? '...' : ''}`;
}

function evidenceAnchorPriority(term: string): number {
  if (/\d/.test(term)) return 4;
  if (/[_./:-]/.test(term)) return 3;
  if (/^[A-Z][A-Z0-9_-]+$/.test(term)) return 2;
  return Math.min(1, term.length / 20);
}

export function memoryEvidencePreview(memory: { type: string; content: string }, query: string, maxChars?: number): string {
  const content = memory.type === 'agent_response' ? withoutCitationLine(memory.content) : memory.content;
  const preview = selectEvidencePreview(content, query, maxChars);
  return memory.type === 'lesson' && preview !== content
    ? `[Partial lesson; retrieve the full body with mem-lesson-get before applying] ${preview}`
    : preview;
}

/**
 * The class every lane sets from the stored row (src/core/memory-origin.ts).
 * A candidate without one was never checked against its row, so it is not
 * trusted from its `type` alone. Rendering, filtering and telemetry all read
 * this one value.
 */
export function hookCandidateOrigin(candidate: { origin?: MemoryOrigin }): MemoryOrigin {
  return candidate.origin ?? 'unknown';
}

export function formatMemoryContext(
  items: Array<{ type: string; content: string; id?: string; memoryLevel?: string; origin?: MemoryOrigin }>,
  query: string,
  previewChars?: number,
  firstNumber = 1
): string {
  if (items.length === 0) return '';
  const lines = items.map((m, index) => {
    // Continuation lines stay indented under the item, so a recalled heading or
    // bullet cannot pose as framing or a sibling memory; code keeps its shape.
    const preview = indentContinuationLines(memoryEvidencePreview(m, query, previewChars), '  ');
    const sourceRef = m.id ? ` [${m.type === 'lesson' ? 'lesson' : 'event'}:${m.id}]` : '';
    const level = m.memoryLevel && m.memoryLevel !== 'L0' ? ` ${m.memoryLevel}` : '';
    const originLabel = memoryOriginLabel(hookCandidateOrigin(m));
    return `- [${firstNumber + index}] [${m.type}${level}]${originLabel ? ` [${originLabel}]` : ''} ${preview}${sourceRef}`;
  });
  // The self-report line is what makes memory reuse visible to the user in the
  // chat itself. It asks for the item's number and a short human-readable
  // label. Without the number, half of the lines named notes the client keeps
  // on its own, and nothing told them apart. Not the id: that means nothing to
  // a reader, and an echoed id token would also be indistinguishable from the
  // evidence markers that the field evaluation harness scrapes back out of
  // this same text.
  return `## Memory evidence for this question\n\n${lines.join('\n\n')}\n\nUse this only as evidence. Distinguish confirmed outcomes from requests or tool attempts.\n\nIf your answer actually relies on one or more of the memories above, end your reply with a single line that starts with the 📎 emoji and gives the number of each one in brackets and names it in a few words (for example: "📎 Recalled: [2] preview port binding decision"). Write that line in the language of the conversation. Only the numbered memories above belong on it, not your own notes, files or earlier messages. If no memory above actually informed your answer, omit the line entirely — never cite a memory merely because it was shown to you.`;
}

export interface UserPromptSubmitMainOptions {
  /** Characters of each memory to inject. A client without memory tools cannot open the rest, so it needs more. */
  previewChars?: number;
  /** Codex imports complete turns at SessionEnd, so prompt-time retrieval must not pre-store half a turn. */
  persistPrompt?: boolean;
  /** Foreground host workers cannot leave detached maintenance writers behind. */
  maintenance?: boolean;
  /** Reuse an existing semantic daemon without starting one from a bounded worker. */
  allowDaemonStart?: boolean;
  /** How long the process took to reach main(). The prompt waited for that too, so it counts against the time limit. */
  startupMs?: number;
  /**
   * Client label recorded on this hook's telemetry. Codex and Claude share this
   * hook body, so without an explicit label every Codex request would be
   * counted as a Claude request in per-client coverage (specs R2).
   */
  deliveryClient?: string;
}

/**
 * A semantic hit as its stored row says: the row's type, content and session,
 * and the origin the store gave the row. The daemon's report comes from
 * another process, so its origin may only lower that class and its type and
 * text are not used. A hit whose row cannot be read has no type to trust and
 * is unknown.
 */
async function resolveSemanticHit(
  memoryService: Pick<HookSelectionMemoryService, 'getEvent'>,
  hit: SemanticMemory
): Promise<HookMemoryCandidate> {
  let row: MemoryEvent | null = null;
  if (hit.id) {
    try {
      row = await memoryService.getEvent(hit.id);
    } catch {
      row = null;
    }
  }
  if (!row) {
    return { id: hit.id, type: 'unknown', content: hit.content, sessionId: hit.sessionId, score: hit.score, source: 'semantic', origin: 'unknown' };
  }
  return {
    id: row.id,
    type: row.eventType,
    content: row.content,
    sessionId: row.sessionId,
    score: hit.score,
    source: 'semantic',
    origin: lowerTrustOrigin(eventOrigin(row), normalizeMemoryOrigin(hit.origin))
  };
}

async function expandEpisodeEvidence(
  memoryService: Pick<HookSelectionMemoryService, 'expandDisclosure' | 'getEventsByTurn'>,
  seeds: HookMemoryCandidate[]
): Promise<HookMemoryCandidate[]> {
  const expanded: HookMemoryCandidate[] = [];
  const seen = new Set(seeds.map((seed) => seed.id).filter(Boolean));
  const maxPerSeed = 4;
  for (const seed of seeds) {
    if (!seed.id || (seed.type !== 'user_prompt' && seed.type !== 'tool_observation')) continue;
    let expandedForSeed = 0;
    try {
      const episode = await memoryService.expandDisclosure(`event:${seed.id}`, { windowSize: 4 });
      const targetTurnId = typeof episode?.target.metadata?.turnId === 'string'
        ? episode.target.metadata.turnId
        : undefined;
      // A turn id can be shared by two sessions, so the turn is only read
      // within the target event's own session.
      const targetSessionId = episode?.target.sessionId;
      if (seed.episodeSeedAligned && targetTurnId && targetSessionId) {
        const turnEvents = await memoryService.getEventsByTurn(targetTurnId, { sessionId: targetSessionId });
        for (const event of turnEvents) {
          if (seen.has(event.id) || (event.eventType !== 'agent_response' && event.eventType !== 'session_summary')) continue;
          seen.add(event.id);
          expanded.push({
            id: event.id,
            type: event.eventType,
            content: event.content,
            score: Math.max(0, (seed.score ?? 0) - 0.02),
            source: 'episode',
            origin: eventOrigin(event),
            episodeLinked: true,
            episodeSeedAligned: true,
            episodeSeedStrongAligned: seed.episodeSeedStrongAligned === true
          });
          expandedForSeed += 1;
          if (expandedForSeed >= maxPerSeed) break;
        }
        continue;
      }
      const facts = [...(episode?.summaries ?? []), ...(episode?.surroundingFacts ?? [])];
      for (const fact of facts) {
        // eventType and eventId are the row's own columns and `origin` the
        // store's class for it: the envelope writes them after (or outside) the
        // stored metadata, which cannot replace them.
        const eventType = typeof fact.metadata?.eventType === 'string' ? fact.metadata.eventType : '';
        const eventId = typeof fact.metadata?.eventId === 'string' ? fact.metadata.eventId : undefined;
        const factTurnId = typeof fact.metadata?.turnId === 'string' ? fact.metadata.turnId : undefined;
        if (!eventId || seen.has(eventId) || (eventType !== 'agent_response' && eventType !== 'session_summary')) continue;
        if (seed.episodeSeedAligned && targetTurnId && factTurnId !== targetTurnId) continue;
        seen.add(eventId);
        expanded.push({
          id: eventId,
          type: eventType,
          content: fact.snippet,
          score: Math.max(0, (seed.score ?? 0) - 0.02),
          source: 'episode',
          origin: eventOrigin(fact),
          episodeLinked: Boolean(targetTurnId && factTurnId && targetTurnId === factTurnId),
          episodeSeedAligned: seed.episodeSeedAligned === true,
          episodeSeedStrongAligned: seed.episodeSeedStrongAligned === true
        });
        expandedForSeed += 1;
        if (expandedForSeed >= maxPerSeed) break;
      }
    } catch { /* episode expansion is best-effort */ }
  }
  return expanded;
}

function hasWriteIntent(prompt: string): boolean {
  return /(fix|refactor|implement|change|modify|edit|update|rewrite|patch|create|add|remove|delete|버그|수정|리팩터|구현|추가|삭제|개선)/i.test(prompt);
}

function hasContinuationIntent(prompt: string): boolean {
  const normalized = prompt.trim().toLowerCase();
  return /\b(continue|resume|next\s+(step|task|phase|item)|pick\s+up|follow[-\s]?up|carry\s+on)\b/i.test(normalized) ||
    /(이어서|이어\s*서|계속|아까|지난번|방금|그거|다음\s*(단계|개발|작업|거|것)(\s*(진행|해줘|하자|가자|시작))?|다음\s*(진행|해줘|하자|가자|시작))/i.test(prompt);
}

function hasDecisionRecallIntent(prompt: string): boolean {
  return /(what\s+did\s+we\s+decide|why\s+did\s+we|previous\s+decision|decision\s+we\s+made|remember\s+when|recall\s+the|전에\s*결정|결정한\s*(것|거|내용|옵션)|왜\s+.*했|기억|맥락|컨텍스트)/i.test(prompt);
}

function hasProjectCodeSignal(prompt: string): boolean {
  return /((^|[\s`'"(])([\w.-]+\/)+[\w.-]+\.(ts|tsx|js|jsx|mjs|cjs|py|md|json|ya?ml|toml|sql|go|rs|java|kt|swift|css|html)\b|\b(src|tests?|packages?|apps?|scripts?)\/|\/Users\/|\b(PR|pull\s+request|issue|branch|commit|merge|rebase)\b\s*#?\d*|#\d+|\b(Traceback|AssertionError|TypeError|ReferenceError|SyntaxError|stack\s+trace|pytest|vitest|npm\s+test|build\s+failed|test\s+failed|failing\s+test)\b|스택\s*트레이스|테스트\s*(실패|에러|깨짐)|빌드\s*(실패|에러)|브랜치|파일명?)/i.test(prompt);
}

function tokenize(text: string): string[] {
  const stopwords = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'what', 'when', 'where', 'how', 'why', '그리고', '그리고요', '이거', '그거', '해주세요', '해줘', '좀', '에서', '으로', '하는', '해']);
  return text
    .toLowerCase()
    .replace(/[^a-z0-9가-힣\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !stopwords.has(w));
}

function isTopicShift(currentPrompt: string, lastPrompt: string): boolean {
  if (!lastPrompt || lastPrompt.length < 10) return false;
  const a = new Set(tokenize(currentPrompt));
  const b = new Set(tokenize(lastPrompt));
  if (a.size === 0 || b.size === 0) return false;

  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection++;
  }
  const union = a.size + b.size - intersection;
  const similarity = union > 0 ? intersection / union : 0;
  return similarity < 0.2;
}

const SHORT_FOLLOW_UP_MAX_CHARS = 40;

/** A PR number, file, version or code name: something a memory can be looked up by. */
function namesSomething(prompt: string): boolean {
  // "ahead." or "2." only ends a sentence or a list number, but "src/" is a folder.
  const withoutTrailingMarks = prompt.replace(/[.:-]+(?![\w/])/g, '');
  // "T24" or "R10" is a step of the plan this conversation follows; other
  // plans in the project number their steps the same way.
  const anchors = identifierAnchors(withoutTrailingMarks).filter((anchor) => !/^[A-Za-z]{1,2}\d{1,3}$/.test(anchor));
  return /#\d|\bPR\s?\d/i.test(prompt) || /[a-z][A-Z]/.test(prompt) || anchors.length > 0;
}

function pointsToEarlierWork(prompt: string): boolean {
  return hasDecisionRecallIntent(prompt) ||
    /(지난번|저번|이전|예전|전에|어제|그때|\b(last\s+(time|week|month)|previous(ly)?|earlier|yesterday|before)\b)/i.test(prompt);
}

/** "어디", "몇 번", "which": the answer may be something an earlier conversation found out. */
function asksForFact(prompt: string): boolean {
  return /(왜(?!곡|냐)|어디|몇|뭐|뭔|무엇|무슨|어떻게|어떤|어느|언제|누가|누구|얼마|\b(why|where|how|what|which|when|who)\b)/i.test(prompt);
}

/**
 * A short message after the first ("응 진행해줘", "머지했어") is about what this
 * conversation just did, which the agent already has. Over two weeks, answers
 * cited a memory for 2% of these and for 14% of first messages, so they are
 * searched only when they name something, point to earlier work or ask for a
 * fact.
 */
export function isShortFollowUp(turnCount: number, prompt: string): boolean {
  return turnCount > 1
    && prompt.trim().length <= SHORT_FOLLOW_UP_MAX_CHARS
    && !namesSomething(prompt)
    && !pointsToEarlierWork(prompt)
    && !asksForFact(prompt);
}

export function shouldRunAdherenceCheck(turnCount: number, prompt: string, state: AdherenceState): AdherenceDecision {
  if (isShortFollowUp(turnCount, prompt)) return { run: false, reason: 'short-follow-up' };
  if (hasWriteIntent(prompt)) return { run: true, reason: 'write-intent' };
  if (hasContinuationIntent(prompt)) return { run: true, reason: 'continuation-intent' };
  if (hasDecisionRecallIntent(prompt)) return { run: true, reason: 'decision-recall' };
  if (hasProjectCodeSignal(prompt)) return { run: true, reason: 'code-signal' };
  if (turnCount === 1) return { run: true, reason: 'first-turn' };
  if (isTopicShift(prompt, state.lastPrompt)) return { run: true, reason: 'topic-shift' };
  if (turnCount - state.lastCheckedTurn >= ADHERENCE_INTERVAL_TURNS) return { run: true, reason: 'interval' };
  return { run: false, reason: 'skip' };
}

/**
 * Saycode sets the depth in a conversation another agent opened and writes the
 * prompts for. Those prompts carry what that agent knew: from 12-10 to 12-28,
 * 6 of the 136 that were given memory had an answer that used it.
 */
export function isDelegatedAgentTurn(env: NodeJS.ProcessEnv): boolean {
  const depth = Number(env.SAYCODE_AGENT_DEPTH);
  return Number.isInteger(depth) && depth > 0;
}

function isSlashCommandPrompt(prompt: string): boolean {
  return /^\/[a-z][\w:-]*(?:\s|$)/i.test(prompt);
}

export function shouldRunMemorySearch(prompt: string, adherenceDecision: AdherenceDecision): boolean {
  if (!adherenceDecision.run) return false;
  const trimmed = prompt.trim();
  if (isSlashCommandPrompt(trimmed)) return false;

  const strongIntentReasons = new Set([
    'write-intent',
    'continuation-intent',
    'decision-recall',
    'code-signal'
  ]);
  return trimmed.length > 10 || strongIntentReasons.has(adherenceDecision.reason);
}

const MAX_RETRIEVAL_CONTEXT_CHARS = 500;

export interface RetrievalQueryInput {
  prompt: string;
  currentTurn: number;
  previousUserPrompt?: string | null;
  lastAssistantSnippet?: string | null;
  adherenceDecision: AdherenceDecision;
}

function compactRetrievalContext(text: string | null | undefined): string {
  const compacted = (text || '').replace(/\s+/g, ' ').trim();
  if (compacted.length <= MAX_RETRIEVAL_CONTEXT_CHARS) return compacted;
  return `${compacted.slice(0, MAX_RETRIEVAL_CONTEXT_CHARS)}…`;
}

function shouldEnrichRetrievalQuery(input: RetrievalQueryInput): boolean {
  // The turn count misses turns whose hook was killed; an answer in this session proves there was one.
  if (input.currentTurn <= 1 && !input.lastAssistantSnippet) return false;
  if (!input.adherenceDecision.run) return false;
  if (input.adherenceDecision.reason === 'topic-shift' || input.adherenceDecision.reason === 'first-turn') {
    return false;
  }

  const hasPriorContext = Boolean(compactRetrievalContext(input.previousUserPrompt)) ||
    Boolean(compactRetrievalContext(input.lastAssistantSnippet));
  if (!hasPriorContext) return false;

  const reason = input.adherenceDecision.reason;
  if (reason === 'continuation-intent' || reason === 'decision-recall') return true;
  if (reason === 'write-intent' && input.prompt.trim().length <= 40) return true;
  return false;
}

const querySanitizerEnabled = () => process.env.CLAUDE_MEMORY_RETRIEVAL_QUERY_SANITIZER_EXPERIMENT === 'true';

function currentRetrievalPrompt(prompt: string): string {
  const trimmed = prompt.trim();
  return querySanitizerEnabled() ? sanitizeRetrievalQuery(trimmed).query : trimmed;
}

export function buildRetrievalQuery(input: RetrievalQueryInput): string {
  const currentPrompt = currentRetrievalPrompt(input.prompt);
  if (!shouldEnrichRetrievalQuery(input)) return currentPrompt;

  const previousUser = compactRetrievalContext(input.previousUserPrompt);
  const previousAssistant = compactRetrievalContext(input.lastAssistantSnippet);
  const parts: string[] = [];
  if (previousUser) parts.push(`Previous user: ${previousUser}`);
  if (previousAssistant) parts.push(`Previous assistant: ${previousAssistant}`);
  parts.push(`Current user: ${currentPrompt}`);
  return parts.join('\n\n');
}

/**
 * The previous answer of a client that imports complete turns: it has no Stop
 * hook to leave the snippet file. A host imports each turn when it completes,
 * but without one that happens at the end of the session, so an answer from
 * before the previous prompt is not the answer to it.
 */
async function readImportedAnswerSnippet(
  memoryService: Pick<ReturnType<typeof getLightweightMemoryServiceForProject>, 'getRecentEvents'>,
  state: AdherenceState
): Promise<string | null> {
  const previousPromptAt = state.turnCount > 0 ? new Date(state.updatedAt) : new Date(0);
  const oldest = oldestUsableAnswerTime();
  const [answer] = await memoryService.getRecentEvents(1, {
    sessionId: state.sessionId,
    eventTypes: ['agent_response'],
    since: previousPromptAt > oldest ? previousPromptAt : oldest
  });
  if (!answer) return null;
  // The row's own timestamp is when the turn was imported.
  const importedFrom = answer.metadata?.originalTimestamp;
  const answeredAt = typeof importedFrom === 'string' ? new Date(importedFrom) : answer.timestamp;
  return answeredAt < previousPromptAt ? null : lastAssistantSnippet(answer.content, answeredAt);
}

function logAdherenceDecision(turn: number, run: boolean, reason: string): void {
  if (!process.env.CLAUDE_MEMORY_DEBUG) return;
  const mode = run ? 'enforced' : 'skipped';
  console.error(`[adherence] turn=${turn} mode=${mode} reason=${reason}`);
}

// A query the sanitizer shortened is still the current prompt alone, not a
// follow-up rewrite.
export function getRetrievalQueryRewriteKind(prompt: string, retrievalQuery: string): 'none' | 'follow-up-context' {
  return retrievalQuery === currentRetrievalPrompt(prompt) ? 'none' : 'follow-up-context';
}

/**
 * Typed reference for an injected candidate (specs R1).
 *
 * The lesson lane puts `memory_lessons.lesson_id` values in the same list as
 * event ids. Without the kind, every downstream join treated them as events:
 * lessons vanished from event-joined metrics and their access-count updates
 * matched no row.
 */
export function hookMemoryRefKind(candidate: { source?: string; type?: string }): MemoryKind {
  return candidate.source === 'lesson' || candidate.type === 'lesson' ? 'lesson' : 'event';
}

/** Lanes that did not answer, by their name in the diagnostics (`summary` is the graduated lane). */
export type HookLaneFailures = Partial<Record<'vector' | 'keyword' | 'summary', RetrievalLaneFailure>>;

export interface HookRetrievalLaneCounts {
  semantic: number;
  laneFailures?: HookLaneFailures;
  keyword: number;
  graduated: number;
  lesson: number;
  thresholdFiltered: number;
  /** Removed by the operations.json sourceTrust filter; also counted in qualityFiltered. */
  sourceTrustFiltered?: number;
  /** Origin class of each injected memory, counted into the diagnostics. */
  injectedOrigins?: MemoryOrigin[];
  qualityFiltered: number;
  /** Selected, but still in the conversation from an earlier prompt. */
  alreadyShown?: number;
  selected: number;
  minScore: number;
  topScore: number | null;
  projectHasEvents: boolean | null;
}

/**
 * Classify why a prompt-time retrieval selected nothing (specs R2).
 *
 * An empty selection is not a runtime failure. `runtime_error` is reserved for
 * a caught exception, so the 154 empty traces in the 2026-09-06 sample would
 * now be recorded as the distinct reasons below instead of a false failure
 * rate.
 */
export function classifyHookOutcomeReason(counts: HookRetrievalLaneCounts): RetrievalOutcomeReason {
  if (counts.selected > 0) return 'selected';
  if (counts.alreadyShown) return 'already_shown';
  const candidates = counts.semantic + counts.keyword + counts.graduated + counts.lesson;
  if (counts.projectHasEvents === false) return 'no_project_events';
  if (candidates === 0) {
    if (counts.laneFailures?.keyword || counts.laneFailures?.summary) return 'search_timeout';
    if (counts.thresholdFiltered > 0) return 'below_score_threshold';
    return 'no_keyword_candidates';
  }
  if (counts.qualityFiltered > 0) return 'quality_filtered';
  return 'below_score_threshold';
}

export function buildHookOutcomeDiagnostics(counts: HookRetrievalLaneCounts): RetrievalOutcomeDiagnostics {
  return {
    outcomeReason: classifyHookOutcomeReason(counts),
    laneCandidateCounts: {
      vector: counts.semantic,
      keyword: counts.keyword,
      summary: counts.graduated
    },
    ...(counts.laneFailures && Object.keys(counts.laneFailures).length > 0 ? { laneFailures: counts.laneFailures } : {}),
    filteredCounts: {
      threshold: counts.thresholdFiltered,
      quality: counts.qualityFiltered,
      ...(counts.sourceTrustFiltered ? { source_trust: counts.sourceTrustFiltered } : {}),
      ...(counts.alreadyShown ? { already_shown: counts.alreadyShown } : {})
    },
    topScore: counts.topScore,
    threshold: counts.minScore,
    freshnessState: 'unknown',
    ...(counts.injectedOrigins ? { injectedByOrigin: countMemoryOrigins(counts.injectedOrigins) } : {})
  };
}

export type HookSelectionMemoryService = Pick<
  ReturnType<typeof getLightweightMemoryServiceForProject>,
  'searchGraduatedEvidence' | 'listProjectLessonInjections' | 'keywordSearch' | 'expandDisclosure' | 'getEventsByTurn' | 'getEvent'
>;

export interface HookSelectionDeps {
  memoryService: HookSelectionMemoryService;
  /** Semantic lane; main() routes it through the daemon, the replay through an in-process retriever. */
  retrieveSemantic: (request: {
    prompt: string;
    topK: number;
    minScore: number;
    /** The prompt's own session, when its events are not injected back into it. */
    excludeSessionId?: string;
  }) => Promise<SemanticMemory[]>;
  /** Whether it is too late to start another search. The replay has no limit. */
  outOfTime?: () => boolean;
}

export interface HookSelectionInput {
  prompt: string;
  retrievalQuery: string;
  actorId?: string;
  /** The prompt's own session; its events are not injected back into it. */
  sessionId?: string;
  /** operations.json sourceTrust: keep tool and unknown-origin memories out of the injection. */
  excludeUntrustedOrigins?: boolean;
}

export interface HookSelection {
  minScore: number;
  mergedMemories: HookMemoryCandidate[];
  /** Lane candidates plus episode evidence, after the source-trust filter: what ranking chose from. */
  injectionPool: HookMemoryCandidate[];
  injectableMemories: HookMemoryCandidate[];
  semanticCandidateCount: number;
  /** Lanes that did not answer or were not started in time; their count is 0 for that reason. */
  laneFailures: HookLaneFailures;
  keywordCandidateCount: number;
  graduatedCandidateCount: number;
  lessonCandidateCount: number;
  thresholdFilteredCount: number;
  /** Candidates the source-trust filter removed before ranking; 0 while it is off. */
  sourceTrustFilteredCount: number;
}

/**
 * Lane collection, merge, episode expansion, and injection selection for one
 * prompt. main() and the hook-path grounding replay share it, so the replay
 * measures exactly what the hook injects (#119).
 */
export async function selectHookInjection(
  deps: HookSelectionDeps,
  input: HookSelectionInput
): Promise<HookSelection> {
  const { prompt, retrievalQuery } = input;
  const minScore = getDynamicMinScore(prompt);
  let mergedMemories: HookMemoryCandidate[] = [];
  const episodeSeedCandidates: HookMemoryCandidate[] = [];
  // Lane counters feed the honest outcome reason for an empty selection
  // instead of the old runtime_error default (specs R2).
  let semanticCandidateCount = 0;
  const laneFailures: HookLaneFailures = {};
  const inTimeFor = (lane: keyof HookLaneFailures): boolean => {
    if (!deps.outOfTime?.()) return true;
    laneFailures[lane] = 'timeout';
    return false;
  };
  let keywordCandidateCount = 0;
  let graduatedCandidateCount = 0;
  let lessonCandidateCount = 0;
  let thresholdFilteredCount = 0;

  // Left out by the searches themselves: scores are relative to the best match,
  // and nothing matches a follow-up better than the session it continues.
  const excludeSessionId = sessionExcludedFromInjection(input.sessionId);
  const canUseSemantic = RETRIEVAL_MODE === 'semantic' || RETRIEVAL_MODE === 'hybrid';
  if (canUseSemantic) {
    try {
      const semanticMemories = await deps.retrieveSemantic({
        prompt: retrievalQuery,
        topK: MAX_MEMORIES,
        minScore,
        ...(excludeSessionId ? { excludeSessionId } : {})
      });
      mergedMemories = (await Promise.all(semanticMemories.map((hit) => resolveSemanticHit(deps.memoryService, hit))))
        .filter((memory) => !isExcludedEvaluationSession(memory.sessionId)
        && !isCurrentSessionEvent(memory.sessionId, input.sessionId));
      semanticCandidateCount = mergedMemories.length;
    } catch (error) {
      // Semantic retrieval is best-effort; fallback below handles the rest
      laneFailures.vector = classifySemanticLaneFailure(error);
    }
  }

  // Promotion is useful only if it changes recall. Add a bounded L1+
  // answer lane, but score by lexical/entity coverage before applying the
  // small level/access prior. Prompts and tool output never enter this lane.
  const graduated = (inTimeFor('summary') ? await deps.memoryService.searchGraduatedEvidence(
    retrievalQuery,
    Math.max(50, MAX_CANDIDATES * 4),
    { excludeSessionId }
  ) : []).filter((result) => !isCurrentSessionEvent(result.event.sessionId, input.sessionId));
  const graduatedRanks = graduated.map((result) => result.rank);
  const bestGraduatedRank = graduatedRanks.length > 0 ? Math.min(...graduatedRanks) : 0;
  const worstGraduatedRank = graduatedRanks.length > 0 ? Math.max(...graduatedRanks) : 0;
  const graduatedRankRange = worstGraduatedRank - bestGraduatedRank || 1;
  const existingGraduatedById = new Map(
    mergedMemories
      .map((memory, index) => [memory.id, index] as const)
      .filter((entry): entry is [string, number] => Boolean(entry[0]))
  );
  const scoredGraduated = graduated
    .map((result) => {
      const candidate: HookMemoryCandidate = {
        type: result.event.eventType,
        content: result.event.content,
        id: result.event.id,
        sessionId: result.event.sessionId,
        source: 'graduated',
        origin: eventOrigin(result.event),
        memoryLevel: result.level,
        accessCount: result.accessCount,
        retrievalRankScore: (worstGraduatedRank - result.rank) / graduatedRankRange
      };
      return { candidate, score: scoreGraduatedEvidence(retrievalQuery, candidate) };
    })
    .filter((item): item is { candidate: HookMemoryCandidate; score: number } => item.score !== null)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CANDIDATES);
  graduatedCandidateCount = scoredGraduated.length;
  for (const { candidate, score } of scoredGraduated) {
    const existingIndex = candidate.id ? existingGraduatedById.get(candidate.id) : undefined;
    if (existingIndex !== undefined) {
      // A raw vector score and a graduated lexical score are not on the
      // same calibration scale. Once an event is L1+, use the stricter
      // graduated score so a broad semantic hit cannot hide exact evidence.
      mergedMemories[existingIndex] = { ...mergedMemories[existingIndex], ...candidate, score };
      continue;
    }
    if (mergedMemories.length >= MAX_CANDIDATES) continue;
    mergedMemories.push({ ...candidate, score });
    if (candidate.id) existingGraduatedById.set(candidate.id, mergedMemories.length - 1);
  }

  // Curated lesson lane. Lessons are not events, so no other lane can ever
  // surface them; without this the lesson feature is write-only.
  if (shouldNativeInjectLessons()) { try {
    const lessons = await deps.memoryService.listProjectLessonInjections(
      resolveCanonicalMemoryActorId(input.actorId),
      LESSON_SCAN_LIMIT
    );
    for (const { value: lesson, injectionMode } of lessons) {
      const injectedLesson = lessonForInjection(lesson, injectionMode);
      const candidate = scoreLessonEvidence(retrievalQuery, {
        lessonId: String(injectedLesson.lessonId ?? ''),
        name: String(injectedLesson.name ?? ''),
        trigger: injectedLesson.trigger ? String(injectedLesson.trigger) : undefined,
        steps: Array.isArray(injectedLesson.steps) ? injectedLesson.steps.map(String) : [],
        failureModes: Array.isArray(injectedLesson.failureModes) ? injectedLesson.failureModes.map(String) : [],
        scope: injectedLesson.scope,
        validation: injectedLesson.validation,
        reconsiderWhen: injectedLesson.reconsiderWhen,
        validVersions: injectedLesson.validVersions,
        confidence: Number(injectedLesson.confidence ?? 0),
        sourceClass: lesson.sourceClass
      });
      if (candidate) {
        mergedMemories.push(candidate);
        lessonCandidateCount += 1;
      }
    }
  } catch { /* lesson lane is supplementary */ } }

  const shouldUseKeywordFallback =
    RETRIEVAL_MODE === 'keyword' ||
    RETRIEVAL_MODE === 'hybrid' ||
    mergedMemories.length === 0;

  if (shouldUseKeywordFallback && inTimeFor('keyword')) {
    let usedFallbackFloor = false;
    const allKeywordResults = (await deps.memoryService.keywordSearch(retrievalQuery, {
      topK: MAX_EPISODE_SEED_CANDIDATES,
      includeToolObservations: asksForToolOutput(prompt),
      excludeSessionId
    })).filter((result) => !isCurrentSessionEvent(result.event.sessionId, input.sessionId));
    keywordCandidateCount = allKeywordResults.length;
    let results = allKeywordResults.filter((result) => result.score >= minScore);
    thresholdFilteredCount = allKeywordResults.length - results.length;

    // recall rescue: if nothing found at tuned threshold, retry with fallback floor
    if (results.length === 0 && FALLBACK_MIN_SCORE < minScore) {
      usedFallbackFloor = true;
      results = allKeywordResults.filter((result) => result.score >= FALLBACK_MIN_SCORE);
      thresholdFilteredCount = allKeywordResults.length - results.length;
    }

    for (const result of allKeywordResults) {
      episodeSeedCandidates.push({
        type: result.event.eventType,
        content: result.event.content,
        id: result.event.id,
        sessionId: result.event.sessionId,
        score: result.score,
        source: 'keyword',
        origin: eventOrigin(result.event),
        fallback: result.score < minScore
      });
    }

    const existingById = new Map(
      mergedMemories
        .map((memory, index) => [memory.id, index] as const)
        .filter((entry): entry is [string, number] => Boolean(entry[0]))
    );
    for (const r of results) {
      const keywordCandidate: HookMemoryCandidate = {
        type: r.event.eventType,
        content: r.event.content,
        id: r.event.id,
        sessionId: r.event.sessionId,
        score: r.score,
        source: 'keyword',
        origin: eventOrigin(r.event),
        fallback: usedFallbackFloor
      };
      const existingIndex = existingById.get(r.event.id);
      if (existingIndex !== undefined) {
        const existing = mergedMemories[existingIndex];
        // Semantic and FTS scores have different calibration. An exact
        // keyword prompt must not keep a weaker semantic score merely
        // because it entered the merged list first; that suppresses the
        // same-turn episode bridge for otherwise exact recall queries.
        if ((existing?.score ?? 0) < r.score) {
          mergedMemories[existingIndex] = {
            ...existing,
            score: r.score,
            source: 'keyword',
            origin: keywordCandidate.origin,
            fallback: usedFallbackFloor
          };
        }
        continue;
      }
      mergedMemories.push(keywordCandidate);
      existingById.set(r.event.id, mergedMemories.length - 1);
      // Keep a bounded second lane instead of letting semantic/graduated
      // candidates fill the entire pool before exact FTS prompts arrive.
      if (mergedMemories.length >= MAX_CANDIDATES * 2) break;
    }
  }

  const injectionPolicy = getHookInjectionPolicy();
  const episodeSeedPool = Array.from(new Map(
    [...mergedMemories, ...episodeSeedCandidates]
      .filter((candidate): candidate is HookMemoryCandidate & { id: string } => Boolean(candidate.id))
      .map((candidate) => [candidate.id, candidate])
  ).values());
  const episodeSeeds = selectHookEpisodeSeeds(episodeSeedPool, injectionPolicy, retrievalQuery);
  const episodeEvidence = await expandEpisodeEvidence(deps.memoryService, episodeSeeds);
  // Applied before ranking so trusted memories take the freed slots. Tool rows
  // still seed episodes above: they find the turn, its answer is injected.
  const injectionPool = [...mergedMemories, ...episodeEvidence];
  const trustedPool = input.excludeUntrustedOrigins
    ? injectionPool.filter((candidate) => !isAutoInjectionExcludableOrigin(hookCandidateOrigin(candidate)))
    : injectionPool;
  const injectableMemories = reserveLessonSlot(
    filterHookInjectableMemories(
      trustedPool,
      injectionPolicy,
      retrievalQuery
    ),
    mergedMemories,
    injectionPolicy
  );

  return {
    minScore,
    mergedMemories,
    injectionPool: trustedPool,
    injectableMemories,
    semanticCandidateCount,
    laneFailures,
    keywordCandidateCount,
    graduatedCandidateCount,
    lessonCandidateCount,
    thresholdFilteredCount,
    sourceTrustFilteredCount: injectionPool.length - trustedPool.length
  };
}

export async function main(options: UserPromptSubmitMainOptions = {}): Promise<string> {
  const startedAt = performance.now();
  const hostTimings: HostTimings | undefined = options.deliveryClient === 'codex-host' ? {} : undefined;
  /** How long the prompt has waited for this hook. A host has its own clock and ends the hook itself. */
  const waitedMs = (): number => performance.now() - startedAt + (options.startupMs ?? 0);
  const outOfTime = (): boolean => !hostTimings && waitedMs() >= PROMPT_BUDGET_MS;
  // A store another process is writing to refuses each write after a wait:
  // 0.1 s for a record of what was injected, 5 s for the prompt. The first
  // refusal ends this hook's writes, as the time limit does.
  let storeRefused = false;
  const noteRefusal = (error: unknown): void => { if (isStoreBusyError(error)) storeRefused = true; };
  const mayWrite = (): boolean => !storeRefused && !outOfTime();
  let stage: 'input' | 'service' | 'retrieval' = 'input';
  try {
    // Read input from stdin (parse inside try so malformed JSON still emits a safe envelope)
    const input: UserPromptSubmitInput = JSON.parse(await readStdin());
    if (!input || typeof input.cwd !== 'string' || !path.isAbsolute(input.cwd)
      || typeof input.session_id !== 'string' || !input.session_id.trim()
      || typeof input.prompt !== 'string') {
      throw Object.assign(new Error('invalid hook input'), { code: 'invalid_input' });
    }

    // Retrieval, query rewriting, adherence, and persistence all use the same
    // request text: host scaffolding (lesson-proposal wrapper and its staging
    // token, title directive, injected lesson list) is removed once, here,
    // before the privacy filter runs at each storage boundary.
    const normalizedPrompt = normalizeUserPrompt(input.prompt);
    const prompt = normalizedPrompt.requestText;

    // Generate a new turn_id for this user prompt
    // This groups the prompt with subsequent tool calls and the final agent response
    const turnId = randomUUID();

    // Persist turn state so PostToolUse and Stop hooks can read it. Automated
    // notifications still open a new turn, so their tool calls and response are
    // not attributed to the previous real request.
    if (options.persistPrompt !== false && !isHookEvaluationMode()) {
      writeTurnState(input.session_id, turnId, normalizedPrompt.kind);
    }

    // A task-notification or a scaffold-only message is not a user request:
    // no retrieval, no stored prompt, and the adherence turn count and last
    // prompt stay those of the last real request.
    if (normalizedPrompt.kind !== 'user') {
      reportRecallDiagnostic({ event: 'UserPromptSubmit', stage: 'complete', outcome: 'skipped', contextChars: 0 });
      return formatClaudeContextHookOutput('UserPromptSubmit', '');
    }

    // Use lightweight service (SQLite only, no embedder/vector - FAST!)
    // Native hooks always carry cwd. An absent auxiliary session registration
    // must never silently move recall to the global store or another project.
    stage = 'service';
    if (hostTimings) reportHostCheckpoint(hostTimings, 'service');
    const memoryService = getLightweightMemoryServiceForProject(input.cwd);
    // An earlier prompt whose hook was killed mid-retrieval and whose turn
    // never reached Stop (interrupted) is stored now, before it is overwritten.
    if (options.persistPrompt !== false && !isHookEvaluationMode()) {
      await recoverPendingPrompt(memoryService, input.session_id);
    }
    stage = 'retrieval';

    let context = '';

    const adherenceState = readAdherenceState(input.session_id);
    const currentTurn = adherenceState.turnCount + 1;
    // A host serves many conversations, so only a hook's own environment says who wrote the prompt.
    const adherenceDecision: AdherenceDecision = !hostTimings && isDelegatedAgentTurn(process.env)
      ? { run: false, reason: 'delegated-agent' }
      : shouldRunAdherenceCheck(currentTurn, prompt, adherenceState);
    logAdherenceDecision(currentTurn, adherenceDecision.run, adherenceDecision.reason);

    const persistPrompt = shouldPersistSubmittedPrompt(prompt, options);
    const storedPrompt = redactForStorage(prompt);
    const promptMetadata = {
      turnId,
      adherence: {
        checked: adherenceDecision.run,
        reason: adherenceDecision.reason,
        turn: currentTurn
      },
      ...promptClassifierMetadata(normalizedPrompt)
    };
    // The host kills a hook that overruns its timeout, and retrieval is where
    // it would be. Leave the prompt where the session's next hook finds it.
    if (persistPrompt) writePendingPrompt(input.session_id, storedPrompt, promptMetadata);

    // Search strategy: turn-1 always enforce adherence check,
    // then adaptively enforce on write-intent/continuation/decision/code/topic-shift/interval,
    // except for a short follow-up
    // Recall is best-effort: a failure here injects nothing, but the prompt
    // below is still stored.
    let retrievalFailed = false;
    let { shownPassages = [], lastShownNumber = 0 } = adherenceState;
    if (ENABLE_SEARCH && shouldRunMemorySearch(prompt, adherenceDecision)) { try {
      // On turn 2+, enrich ambiguous follow-up retrieval with the previous user prompt
      // and assistant response so a prompt like "지난번 그거 고쳐줘" resolves correctly.
      const lastSnippet = options.persistPrompt === false
        ? await readImportedAnswerSnippet(memoryService, adherenceState)
        : readLastAssistantSnippet(input.session_id);
      const retrievalQuery = buildRetrievalQuery({
        prompt: prompt,
        currentTurn,
        previousUserPrompt: adherenceState.lastPrompt,
        lastAssistantSnippet: lastSnippet,
        adherenceDecision
      });
      const queryRewriteKind = getRetrievalQueryRewriteKind(prompt, retrievalQuery);

      const {
        minScore,
        mergedMemories,
        injectableMemories: selectedMemories,
        semanticCandidateCount,
        laneFailures,
        keywordCandidateCount,
        graduatedCandidateCount,
        lessonCandidateCount,
        thresholdFilteredCount,
        sourceTrustFilteredCount
      } = await selectHookInjection(
        {
          memoryService,
          retrieveSemantic: async (request) => {
            const timeout = hostTimings
              ? hostSemanticBudget(SEMANTIC_TIMEOUT_MS, process.uptime() * 1000)
              : semanticWaitBudget(SEMANTIC_TIMEOUT_MS, waitedMs(), PROMPT_BUDGET_MS - STORE_SEARCH_RESERVE_MS);
            if (timeout === 0) {
              if (hostTimings) reportHostCheckpoint(hostTimings, 'budget_exhausted');
              throw Object.assign(new Error('no time left for semantic search'), { code: 'ETIMEDOUT' });
            }
            if (hostTimings) reportHostCheckpoint(hostTimings, 'semantic');
            try {
              const hits = await retrieveSemanticMemories(
                { sessionId: input.session_id, projectPath: input.cwd, ...request },
                timeout,
                { allowDaemonStart: options.allowDaemonStart, waitForDaemonStart: false }
              );
              if (hostTimings) reportHostCheckpoint(hostTimings, 'semantic_complete');
              return hits;
            } catch (error) {
              if (hostTimings) reportHostCheckpoint(hostTimings, classifySemanticLaneFailure(error) === 'timeout' ? 'semantic_timeout' : 'semantic_error');
              throw error;
            }
          },
          // The host's clock starts with the process.
          outOfTime: () => hostTimings ? process.uptime() * 1000 >= HOST_SEARCH_START_LIMIT_MS : outOfTime()
        },
        {
          prompt,
          retrievalQuery,
          actorId: input.actor_id,
          sessionId: input.session_id,
          excludeUntrustedOrigins: excludesUntrustedFromAutoInjection()
        }
      );

      if (hostTimings) reportHostCheckpoint(hostTimings, 'selection_complete');
      // A passage shown earlier is still in the conversation. Another passage of the same memory is new to it.
      const passageKey = (memory: HookMemoryCandidate): string =>
        memoryContentHash(memoryEvidencePreview(memory, retrievalQuery, options.previewChars)) ?? '';
      const injectableMemories = selectedMemories.filter((memory) => !shownPassages.includes(passageKey(memory)));
      // One trace id shared by the query trace and every helpfulness row it
      // produced, so the dashboard can show question -> memories -> evidence.
      const retrievalTraceId = randomUUID();
      // Request identity for this hook invocation. Any other trace written for
      // the same request collapses onto this row instead of double-counting
      // the client's request volume (specs R2).
      const deliveryClient = options.deliveryClient ?? 'claude-hook';
      const retrievalRequestId = `${deliveryClient}:${input.session_id}:${turnId}`;

      if (injectableMemories.length > 0) {
        // An answer may name a memory from any earlier list, so a number is not used twice in a conversation.
        const firstNumber = lastShownNumber + 1;
        lastShownNumber += injectableMemories.length;
        // Before the records below, which can fail on a store another process has locked.
        context = formatMemoryContext(injectableMemories, retrievalQuery, options.previewChars, firstNumber);
        shownPassages = [...shownPassages, ...injectableMemories.map(passageKey)];

        // Increment access count only for high-confidence memories injected into
        // the prompt, and only for the ones that are actually events: a lesson
        // id never matched a row in events, so those access writes were lost.
        const injectedRefs = injectableMemories
          .filter((m): m is HookMemoryCandidate & { id: string } => Boolean(m.id))
          .map((m) => ({ kind: hookMemoryRefKind(m), id: m.id }));
        // Each record below is a statement that can wait on a store another
        // process has locked, and the prompt waits with it. Past the limit,
        // or once the store has refused one, they are left: the memories are
        // already formatted above.
        if (!isHookEvaluationMode() && injectedRefs.length > 0 && mayWrite()) {
          try {
            await memoryService.incrementMemoryAccess(injectedRefs);
          } catch (error) { noteRefusal(error); }
        }

        // Record each injected retrieval for helpfulness tracking.
        for (const [index, m] of isHookEvaluationMode() ? [] : injectableMemories.entries()) {
          if (!mayWrite()) break;
          if (!m.id) continue;
          try {
            await memoryService.recordRetrieval(
              m.id,
              input.session_id,
              m.score ?? minScore,
              redactForStorage(prompt),
              {
                traceId: retrievalTraceId,
                source: 'user_prompt',
                memoryKind: hookMemoryRefKind(m),
                // Formatted, not delivered. The delivery reporter below raises
                // this to emitted only after stdout actually accepts the write.
                deliveryStatus: 'formatted',
                deliveryEvidence: 'context_formatted',
                presentationMode: 'evidence',
                triggerType: 'user_prompt',
                deliveryClient,
                requestId: retrievalRequestId,
                injectedContent: memoryEvidencePreview(m, retrievalQuery, options.previewChars),
                shownNumber: firstNumber + index
              }
            );
          } catch (error) { noteRefusal(error); }
        }
      }

      // Record query-level trace for dashboard stats (retrieval_traces table)
      const allCandidateIds = mergedMemories.map((m) => m.id).filter((v): v is string => Boolean(v));
      const selectedIds = injectableMemories.map((m) => m.id).filter((v): v is string => Boolean(v));
      const selectedKeys = new Set(injectableMemories
        .filter((m) => Boolean(m.id))
        .map((m) => `${hookMemoryRefKind(m)}:${m.id}`));
      // Typed items keep the event/lesson split that the flat id arrays lose.
      // Only a hash of the delivered excerpt is stored — never the excerpt —
      // so telemetry cannot resurrect the text of a deleted memory (specs R1).
      const traceItems = [...mergedMemories, ...injectableMemories]
        .filter((m): m is HookMemoryCandidate & { id: string } => Boolean(m.id))
        .map((m, index) => {
          const selected = selectedKeys.has(`${hookMemoryRefKind(m)}:${m.id}`);
          return {
            kind: hookMemoryRefKind(m),
            id: m.id,
            rank: index,
            score: m.score ?? null,
            selected,
            contentHash: selected
              ? memoryContentHash(selectEvidencePreview(m.content, retrievalQuery, options.previewChars))
              : null
          };
        });
      if (!isHookEvaluationMode()) {
        // Only consulted when nothing was selected, so the common path pays
        // nothing for distinguishing "empty project" from "nothing matched".
        let projectHasEvents: boolean | null = null;
        if (injectableMemories.length === 0 && !outOfTime()) {
          try {
            projectHasEvents = (await memoryService.getRecentEvents(1)).length > 0;
          } catch {
            projectHasEvents = null;
          }
        }
        const outcomeDiagnostics = buildHookOutcomeDiagnostics({
          semantic: semanticCandidateCount,
          laneFailures,
          keyword: keywordCandidateCount,
          graduated: graduatedCandidateCount,
          lesson: lessonCandidateCount,
          thresholdFiltered: thresholdFilteredCount,
          sourceTrustFiltered: sourceTrustFilteredCount,
          injectedOrigins: injectableMemories.map(hookCandidateOrigin),
          qualityFiltered: Math.max(0, mergedMemories.length - selectedMemories.length),
          alreadyShown: selectedMemories.length - injectableMemories.length,
          selected: injectableMemories.length,
          minScore,
          topScore: mergedMemories.reduce<number | null>(
            (top, memory) => (typeof memory.score === 'number' && (top === null || memory.score > top) ? memory.score : top),
            null
          ),
          projectHasEvents
        });
        // Written past the time limit too: it is the one record of a prompt
        // that ran out of time.
        if (!storeRefused) try {
          await memoryService.recordQueryTrace({
            traceId: retrievalTraceId,
            sessionId: input.session_id,
            queryText: redactForStorage(retrievalQuery),
            rawQueryText: redactForStorage(prompt),
            queryRewriteKind,
            strategy: RETRIEVAL_MODE,
            candidateEventIds: allCandidateIds,
            selectedEventIds: selectedIds,
            items: traceItems,
            confidence: summarizeHookInjectionConfidence(injectableMemories),
            presentationMode: 'evidence',
            triggerType: 'user_prompt',
            deliveryClient,
            requestId: retrievalRequestId,
            runtimeVersion: process.env.CLAUDE_MEMORY_LAYER_VERSION,
            outcomeDiagnostics: hostTimings ? { ...outcomeDiagnostics, hostElapsedMs: hostTimings } : outcomeDiagnostics
          });
        } catch (error) { noteRefusal(error); }

        // Delivery is proven by the stdout write, not by selection (specs R3).
        // Its record is written after that write and before the process ends,
        // so past the limit it is left with the per-memory records it updates.
        if (injectableMemories.length > 0 && mayWrite()) {
          registerHookDeliveryReporter(async (outcome) => {
            try {
              await memoryService.recordDeliveryOutcome({
                traceId: retrievalTraceId,
                status: outcome.status,
                evidence: outcome.status === 'emitted' ? 'hook_stdout' : 'write_error'
              });
            } catch { /* delivery telemetry is best-effort */ }
          });
        }

        // Raises the levels of the memories earlier answers used. The daemon
        // only acknowledges the schedule here; the bounded pass runs later and
        // never delays this hook with worker work.
        // A daemon that did not answer the search (not running, or still
        // loading its model) is not asked again by the hook that just waited
        // for it. The session's next prompt schedules the pass.
        if (options.maintenance !== false && !laneFailures.vector && !outOfTime()) {
          const ackTimeout = hostTimings
            ? GRADUATION_ACK_TIMEOUT_MS
            : Math.min(GRADUATION_ACK_TIMEOUT_MS, Math.ceil(PROMPT_BUDGET_MS - waitedMs()));
          try {
            await scheduleSemanticGraduation(input.session_id, ackTimeout, { waitForDaemonStart: false });
          } catch { /* non-critical */ }
        }
      }
    } catch (error) {
      retrievalFailed = true;
      reportRecallDiagnostic({ event: 'UserPromptSubmit', stage, outcome: 'error', error });
    } }

    // Persist after retrieval so the current prompt cannot be retrieved as an
    // exact keyword match and injected back into the same turn. Past the limit,
    // or when the store has refused a record or does not take the prompt, the
    // copy on disk stays for the session's next hook to store.
    if (persistPrompt && mayWrite()) {
      const stored = await memoryService.storeUserPrompt(input.session_id, storedPrompt, promptMetadata);
      if (stored.success) clearPendingPrompt(input.session_id);
      else storeRefused = true;
    }

    // On first turn of a new session, backfill helpfulness for sessions
    // that ended without Stop hook (crash, force-close, etc.). Each of them
    // waits up to 5 s for a store another process is writing to, so this
    // starts after the search and only when the store has refused nothing.
    if (!isHookEvaluationMode() && options.maintenance !== false && currentTurn === 1 && mayWrite()) {
      memoryService.evaluatePendingSessions(input.session_id).catch(() => {});
    }

    if (!isHookEvaluationMode()) {
      writeAdherenceState({
        ...adherenceState,
        turnCount: currentTurn,
        lastCheckedTurn: adherenceDecision.run ? currentTurn : adherenceState.lastCheckedTurn,
        // Also redacted: this file feeds the next turn's retrieval-query
        // enrichment, so an unfiltered prompt here would resurface a secret.
        lastPrompt: redactForStorage(prompt),
        lastReason: adherenceDecision.reason,
        updatedAt: new Date().toISOString(),
        shownPassages,
        lastShownNumber
      });
    }

    const output: UserPromptSubmitOutput = JSON.parse(formatClaudeContextHookOutput('UserPromptSubmit', context));
    if (hostTimings) reportHostCheckpoint(hostTimings, 'output');
    if (!retrievalFailed) {
      reportRecallDiagnostic({ event: 'UserPromptSubmit', stage: 'complete', outcome: context ? 'selected' : 'empty', contextChars: context.length });
    }
    return JSON.stringify(output);
  } catch (error) {
    reportRecallDiagnostic({ event: 'UserPromptSubmit', stage, outcome: 'error', error: stage === 'input' ? { code: 'invalid_input' } : error });
    return formatClaudeContextHookOutput('UserPromptSubmit', '');
  }
}

export function lessonForInjection(
  lesson: { lessonId: string; revision?: number; name: string; trigger: string; steps: string[]; failureModes: string[]; confidence: number; scope?: string; validation?: string[]; reconsiderWhen?: string; validVersions?: string[] },
  injectionMode: 'direct' | 'summary' | 'reference'
) {
  if (injectionMode === 'direct') return lesson;
  if (injectionMode === 'summary') {
    return { ...lesson, steps: [...lesson.steps.slice(0, 2), `[partial lesson; retrieve full body with mem-lesson-get lessonId=${lesson.lessonId} revision=${lesson.revision ?? 1}]`], failureModes: lesson.failureModes };
  }
  return {
    ...lesson,
    name: `[lesson:${lesson.lessonId}] ${lesson.name}`,
    trigger: '',
    scope: undefined, validation: [], reconsiderWhen: undefined, validVersions: [],
    steps: [`[reference only; retrieve with mem-lesson-get lessonId=${lesson.lessonId} revision=${lesson.revision ?? 1}]`],
    failureModes: []
  };
}
