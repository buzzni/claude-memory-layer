/**
 * Session Start Hook
 * Called when a new Claude Code session starts
 */

import { randomUUID } from 'crypto';
import { isAbsolute } from 'path';
import {
  createMemoryService,
  DISABLED_SHARED_STORE_CONFIG,
  getLightweightMemoryServiceForProject,
  getProjectStoragePath,
  hashProjectPath
} from '../../../services/memory-service.js';
import { registerSession } from '../../../core/registry/session-registry.js';
import { ensureDaemonRunning, scheduleSessionSummary } from './semantic-daemon-client.js';
import { isLlmSummaryEnabled } from '../../llm/session-summary-llm.js';
import { spawnToolObservationVectorAutoHealIfNeeded } from './tool-observation-vector-auto-heal-client.js';
import {
  resolveCanonicalMemoryActorId,
  type CanonicalMemoryInjection
} from '../../../core/operations/canonical-memory-injection-service.js';
import { readAdherenceState, recordCompaction } from './adherence-state.js';
import { readStdin } from './hook-runtime.js';
import { reportRecallDiagnostic } from './recall-diagnostics.js';
import {
  formatClaudeContextHookOutput,
  isHookEvaluationMode,
  registerHookDeliveryReporter
} from './hook-output.js';
import { isPromptOnlySessionSummary } from './prompt-injection-policy.js';
import { formatCompactionCheckpointContext, readCompactionCheckpoint } from './compaction-checkpoint.js';
import { claudeNotesContext } from './claude-notes.js';
import { singleLineRecallText } from '../../../core/recall-sanitizer.js';
import { isContentFreeAnswer, withoutCitationLine } from '../../../core/retrieval-quality.js';
import { countMemoryOrigins, eventOrigin, isAutoInjectionExcludableOrigin, lessonOrigin, memoryOriginLabel } from '../../../core/memory-origin.js';
import { excludesUntrustedFromAutoInjection, loadMemoryOperationsConfig } from '../../../services/operations-config-loader.js';
import type {
  CoreMemoryBlock,
  EventType,
  MemoryEvent,
  SessionStartInput,
  SessionStartOutput
} from '../../../core/types.js';
import { SESSION_START_RUNBOOK_INDEX_LABEL, type SessionStartLessonUsage } from '../../../core/lesson-follow-through.js';

const CORE_MEMORY_BLOCK_LABELS: Record<CoreMemoryBlock['blockKey'], string> = {
  project: 'Project',
  user: 'User'
};

/**
 * Event types worth injecting at session start.
 *
 * Unlike the prompt lane there is no query here, so candidates cannot be
 * scored — the only lever is which event types are worth injecting at all.
 * Measured over 222 session-start injections in August 2026:
 *
 *   tool_observation  118 injections, content_overlap_score 0.000
 *   agent_response     77 injections, content_overlap_score 0.123
 *   user_prompt        14 injections, content_overlap_score 0.000
 *   session_summary    13 injections, content_overlap_score 0.063
 *
 * tool_observation and user_prompt never grounded a single response, so they
 * are excluded. The remaining two are NOT ranked against each other by type —
 * see SESSION_START_MAX_SUMMARIES for why.
 */
const SESSION_START_TIERS: EventType[] = ['session_summary', 'agent_response'];

/**
 * How many of the injected memories may be session summaries.
 *
 * This used to be unbounded, with event type as the *primary* sort key and
 * session_summary ranked above agent_response — on the theory that summaries
 * are durable outcomes while a response is a snapshot of one turn. A store
 * always has more than three summaries inside the scan window, so in practice
 * that meant agent_response was never injected at all.
 *
 * Measured across six active stores, that ranking cut session-start grounding
 * by an order of magnitude:
 *
 *   before (recency-led, mostly agent_response)  150 scored, overlap 0.0810, 12.0% grounded
 *   after  (type-led, entirely session_summary)   87 scored, overlap 0.0084,  1.1% grounded
 *
 * The reason shows up immediately in the injected text. An agent_response
 * carries the concrete tokens the next prompt reuses — file paths, PR numbers,
 * branch names, HEAD SHAs — and scored 0.53-0.94. A summary is abstract prose
 * ("- 결정: ... / - 제약: ...") that shares almost no literal token with what
 * the user types next, and scored 0.
 *
 * Summaries still earn one slot: they are the only thing that survives a
 * session boundary intact. They just cannot crowd out the grounded type.
 */
const SESSION_START_MAX_SUMMARIES = 1;

/** Per-type excerpt budgets. Summaries carry decisions, so they get more room. */
const SESSION_START_EXCERPT_BUDGET: Partial<Record<EventType, number>> = {
  session_summary: 900,
  agent_response: 400
};

const DEFAULT_EXCERPT_BUDGET = 400;

/** How many memories the recap injects. */
const SESSION_START_MAX_MEMORIES = 3;

/**
 * How many injectable-type events to scan for those memories. Counted after
 * the type filter, so this reaches weeks of history rather than hours.
 */
const SESSION_START_SCAN_WINDOW = 60;

/**
 * Collapses a memory to a comparison key so the same outcome is not injected
 * twice. Summaries get regenerated (Stop hook, then the crash backfill) and
 * land as distinct events with byte-identical text, which showed up in
 * production as the same bullet repeated back-to-back in one recap.
 */
function dedupeKeyFor(event: MemoryEvent): string {
  return event.content.trim().replace(/\s+/g, ' ').slice(0, 200);
}

/**
 * Picks what to inject at session start.
 *
 * This lane used to take the 3 most recent events of any type. Because
 * tool_observation is ~84% of everything stored, recency alone meant the
 * recap was mostly raw `{"toolName":...}` JSON truncated mid-token — 118
 * such injections grounded exactly nothing.
 *
 * Selection is recency-first within the injectable types, with summaries
 * capped (see SESSION_START_MAX_SUMMARIES) rather than ranked above responses.
 */
export function selectSessionStartMemories(events: MemoryEvent[], limit: number): MemoryEvent[] {
  const usable = events.filter((event) => (
    SESSION_START_TIERS.includes(event.eventType)
    // The rule-based generator emits a table of contents ("Session with N
    // prompts. Topics discussed: ...") rather than an outcome. The prompt lane
    // already excludes it; this lane must too or it takes the summary slot away
    // from a real one.
    && !(event.eventType === 'session_summary' && isPromptOnlySessionSummary(event.content))
    && !(event.eventType === 'agent_response' && isContentFreeAnswer(event.content))
    && event.content.trim().length > 0
  ));

  const byRecency = usable
    .map((event, index) => ({ event, index }))
    .sort((a, b) => (
      (b.event.timestamp.getTime() - a.event.timestamp.getTime())
      || (a.index - b.index)
    ));

  const selected: MemoryEvent[] = [];
  const seen = new Set<string>();
  let summaries = 0;

  for (const { event } of byRecency) {
    if (selected.length >= limit) break;
    if (event.eventType === 'session_summary') {
      if (summaries >= SESSION_START_MAX_SUMMARIES) continue;
      summaries += 1;
    }
    const key = dedupeKeyFor(event);
    if (seen.has(key)) {
      if (event.eventType === 'session_summary') summaries -= 1;
      continue;
    }
    seen.add(key);
    selected.push(event);
  }

  return selected;
}

/**
 * Renders one memory as a single-line bullet.
 *
 * The old 150-character hard cut split JSON and sentences mid-token, leaving
 * the model a fragment it could not act on. Budgets are per type and the cut
 * backs off to the last sentence/clause boundary when there is one nearby.
 */
export function sessionStartExcerpt(event: MemoryEvent): string {
  const collapsed = withoutCitationLine(event.content).trim().replace(/\s*\n+\s*/g, ' / ');
  const budget = SESSION_START_EXCERPT_BUDGET[event.eventType] ?? DEFAULT_EXCERPT_BUDGET;
  if (collapsed.length <= budget) return collapsed;

  const head = collapsed.slice(0, budget);
  const boundary = Math.max(head.lastIndexOf('. '), head.lastIndexOf(' / '), head.lastIndexOf('다 '));
  const cut = boundary >= budget * 0.6 ? head.slice(0, boundary + 1) : head;
  return `${cut.trimEnd()}...`;
}

/**
 * Renders core memory blocks unconditionally (no query, no scoring) — the
 * Letta-style "always in context" section. Empty/missing blocks are skipped
 * silently so an unused block never pads out the context with nothing.
 */
export function formatCoreMemoryBlockContext(
  blocks: Array<CoreMemoryBlock | CanonicalMemoryInjection<CoreMemoryBlock>>
): string {
  const injected = blocks.map((item): CanonicalMemoryInjection<CoreMemoryBlock> => (
    'value' in item
      ? item
      : { value: item, injectionMode: 'direct', priority: 0 }
  ));
  const nonEmpty = injected.filter(({ value }) => value.content.trim().length > 0);
  if (nonEmpty.length === 0) return '';

  let context = '## Core Memory\n\n';
  for (const { value: block, injectionMode } of nonEmpty) {
    const content = injectionMode === 'direct'
      ? block.content.trim()
      : injectionMode === 'summary'
        ? compactCoreMemorySummary(block.content)
        : `[reference: use mem-core-block-get for ${block.blockKey} block]`;
    context += `**${CORE_MEMORY_BLOCK_LABELS[block.blockKey]}**: ${content}\n\n`;
  }
  return context.trimEnd() + '\n';
}

function compactCoreMemorySummary(content: string): string {
  const normalized = content.trim().replace(/\s+/g, ' ');
  return normalized.length <= 320 ? normalized : `${normalized.slice(0, 317)}...`;
}

/**
 * specs/lesson-recall-hooks R1 — curated lesson index for the session prompt.
 *
 * Mirrors hermes' MEMORY.md snapshot (whole bounded file at session start, no
 * retrieval) crossed with its skills index (name + one-liner always, body on
 * demand). Only name and trigger go in; the body is fetched with mem-lesson-get.
 * Items follow rankSessionStartLessons and fill until the character budget
 * would be exceeded.
 */
const SESSION_START_LESSON_BUDGET_DEFAULT = 2400;
const SESSION_START_LESSON_TRIGGER_CHARS = 90;
/** Runbook triggers carry the request wordings that route to them; 90 chars cut those off. */
const SESSION_START_RUNBOOK_TRIGGER_CHARS = 200;
/** Listings older than this no longer push a lesson down the index. */
const SESSION_START_LESSON_USAGE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * specs/host-lesson-matching-2026-10-18 P1 — which lessons the index lists.
 * When the host owns per-turn lessons, the index keeps only consolidated
 * runbooks (a short list of task kinds, Hermes-style); the host still
 * delivers single lessons per turn. The Codex path has no runbook index yet.
 */
export function sessionStartLessonIndexScope(env: NodeJS.ProcessEnv, deliveryClient: string): 'all' | 'runbooks' | 'none' {
  // 'all' narrows to 'runbooks' at the call site once the project has runbooks.
  if (env.CLAUDE_MEMORY_LESSON_OWNER !== 'host') return 'all';
  return deliveryClient.startsWith('codex') ? 'none' : 'runbooks';
}

export function sessionStartLessonBudget(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CLAUDE_MEMORY_SESSION_START_LESSON_BUDGET;
  if (raw === undefined || raw === '') return SESSION_START_LESSON_BUDGET_DEFAULT;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : SESSION_START_LESSON_BUDGET_DEFAULT;
}

function clipLessonTrigger(trigger: string, limit: number): string {
  const normalized = trigger.replace(/\s+/g, ' ').trim();
  return normalized.length <= limit
    ? normalized
    : `${normalized.slice(0, limit - 1)}…`;
}

/**
 * Order for the session-start index. Repository order (confidence DESC) pinned
 * the same few lessons on every session, because reviewed lessons are saved at
 * confidence 0.5. Instead: lessons whose body was opened lead; the rest go by
 * how often they were already listed without effect, so the index rotates
 * through the catalog; newer lessons first within the same count.
 */
export function rankSessionStartLessons<T extends { lessonId: string; confidence: number; updatedAt: Date }>(
  lessons: readonly T[],
  usage: ReadonlyMap<string, SessionStartLessonUsage>
): T[] {
  const engaged = (lesson: T) => usage.get(lesson.lessonId)?.engaged ?? 0;
  const idle = (lesson: T) => Math.max(0, (usage.get(lesson.lessonId)?.exposures ?? 0) - engaged(lesson));
  return [...lessons].sort((left, right) =>
    engaged(right) - engaged(left)
    || (engaged(left) > 0 ? 0 : idle(left) - idle(right))
    || right.updatedAt.getTime() - left.updatedAt.getTime()
    || right.confidence - left.confidence
    || left.lessonId.localeCompare(right.lessonId));
}

/** `[low-trust: imported] ` ahead of an imported lesson's name in the index; '' otherwise. */
export function lessonIndexLabel(lesson: { sourceClass?: string }): string {
  const label = memoryOriginLabel(lessonOrigin(lesson));
  return label ? `[${label}] ` : '';
}

export function formatLessonIndexContext(
  lessons: ReadonlyArray<{ name: string; trigger: string; sourceClass?: string }>,
  options: { budgetChars: number; totalCount: number; variant?: 'lessons' | 'runbooks' }
): string {
  const runbooks = options.variant === 'runbooks';
  // The runbook wording follows hermes' skills index: open on a partial match, err on opening.
  const header = runbooks
    ? '## Project Runbooks\n\n'
      + 'Runbooks for the recurring kinds of task in this project — the trigger says when each applies. '
      + 'Before you start a task that matches one, even partly, open it with `mem-lesson-get` (name) and follow it; '
      + 'when unsure, open it.\n\n'
    : '## Project Lessons\n\n'
      + 'Curated lessons from earlier sessions in this project — the trigger says when each applies. '
      + 'When one matches the task at hand, open it with `mem-lesson-get` (name) before acting; '
      + '`mem-lesson-list` shows everything.\n\n';
  const footer = (shown: number) => runbooks
    ? `\n(${shown} of ${options.totalCount} runbooks shown.)\n`
    : `\n(${shown} of ${options.totalCount} lessons shown; the rest are reachable with \`mem-lesson-list\`.)\n`;
  const triggerChars = runbooks ? SESSION_START_RUNBOOK_TRIGGER_CHARS : SESSION_START_LESSON_TRIGGER_CHARS;
  const items: string[] = [];
  for (const lesson of lessons) {
    const line = `- ${lessonIndexLabel(lesson)}${singleLineRecallText(lesson.name)} — ${clipLessonTrigger(lesson.trigger, triggerChars)}\n`;
    const candidate = header + items.join('') + line + footer(items.length + 1);
    if (candidate.length > options.budgetChars) break;
    items.push(line);
  }
  if (items.length === 0) return '';
  return header + items.join('') + footer(items.length);
}

export interface SessionStartMainOptions {
  /** Host recall must not launch detached maintenance during a foreground turn. */
  maintenance?: boolean;
  /**
   * Client label for this hook's telemetry. Codex reuses this hook body, so an
   * explicit label keeps per-client coverage attributable (specs R2).
   */
  deliveryClient?: string;
}

export function registerSessionBestEffort(
  sessionId: string,
  projectPath: string,
  register: typeof registerSession = registerSession
): boolean {
  try {
    register(sessionId, projectPath);
    return true;
  } catch (error) {
    // The explicit cwd remains authoritative for this hook. Registry failure
    // may reduce routing quality for later cwd-less hooks, but must not suppress
    // project-scoped session startup or context delivery now.
    reportRecallDiagnostic({ event: 'SessionStart', stage: 'registry', outcome: 'error', error });
    return false;
  }
}

export async function main(options: SessionStartMainOptions = {}): Promise<string> {
  // Read input from stdin. Guard the parse so a malformed/empty body still emits
  // a valid envelope instead of throwing past the hook into an unhandled rejection.
  let input: SessionStartInput;
  try {
    input = JSON.parse(await readStdin());
    if (!input || typeof input.cwd !== 'string' || !isAbsolute(input.cwd)
      || typeof input.session_id !== 'string' || !input.session_id.trim()) {
      throw new Error('invalid hook input');
    }
  } catch {
    reportRecallDiagnostic({ event: 'SessionStart', stage: 'input', outcome: 'error', error: { code: 'invalid_input' } });
    return formatClaudeContextHookOutput('SessionStart', '');
  }

  // Register session with project path for other hooks to find
  registerSessionBestEffort(input.session_id, input.cwd);

  const afterCompaction = input.source === 'compact';
  const { lastCompactedAt } = readAdherenceState(input.session_id);
  if (afterCompaction && !isHookEvaluationMode()) recordCompaction(input.session_id);

  // Start semantic daemon in the background (non-blocking) so VectorWorker
  // can process any pending embedding_outbox items immediately.
  if (options.maintenance !== false) ensureDaemonRunning().catch(() => {
    // Ignore - daemon will start on first prompt if needed
  });

  // Self-heal stores that embedded tool_observation vectors before the
  // ingest-side fix existed. Cheap no-op once healed; the real cleanup (if
  // needed) runs detached so a large backlog can't block this hook.
  if (options.maintenance !== false) spawnToolObservationVectorAutoHealIfNeeded(input.cwd).catch(() => {
    // Best-effort; next session's cheap check will retry.
  });

  // Use lightweight service to avoid starting background workers in hook process
  // SessionStart already carries the authoritative cwd. Resolve from it
  // directly so a missing/stale auxiliary registry can never route this hook
  // into another project's store.
  const deliveryClient = options.deliveryClient ?? 'claude-hook';
  // A session may emit SessionStart more than once (resume/compact). Keep all
  // three lanes for one invocation related without collapsing a later start
  // onto the earlier invocation's trace.
  const requestPrefix = `${deliveryClient}:session-start:${input.session_id}:${randomUUID()}`;
  let memoryService: ReturnType<typeof getLightweightMemoryServiceForProject> | undefined;
  let stage: 'service' | 'retrieval' = 'service';

  try {
    memoryService = getLightweightMemoryServiceForProject(input.cwd);
    // Start session in memory service
    if (!isHookEvaluationMode()) {
      await memoryService.startSession(input.session_id, input.cwd);
    }
    stage = 'retrieval';

    // Backfill session summaries for recent sessions that ended without Stop hook
    // (crash, force-close, etc.), including summaries due for a refresh. Run in
    // background - non-blocking.
    //
    // Routed through the same daemon-scheduled LLM path Stop uses, not the
    // local rule-based generator: this backfill previously called
    // generateSessionSummary directly, which kept reintroducing the
    // table-of-contents summary shape the LLM path exists to replace, on
    // every session that needed a backfill.
    if (!isHookEvaluationMode() && options.maintenance !== false) {
      if (isLlmSummaryEnabled()) {
        memoryService.getSessionsDueForLlmSummary(input.session_id, 5)
          .then((sessionIds) => Promise.all(
            sessionIds.map((sessionId) => scheduleSessionSummary(sessionId).catch(() => {}))
          ))
          .catch(() => {});
      } else {
        memoryService.backfillMissingSummaries(input.session_id, 5).catch(() => {});
      }
    }

    // Traces whose context this hook formatted. Delivery is confirmed only
    // once the envelope is actually written to stdout (specs R3).
    const deliveredTraceIds: string[] = [];

    // After a compaction, where the session stood when it started (saved by
    // the PreCompact hook) goes first. Supplementary like the lanes below.
    const compactionCheckpoint = afterCompaction
      && process.env.CLAUDE_MEMORY_EVAL_DISABLE_SESSION_CONTEXT !== 'true'
      ? await readCompactionCheckpoint(input.cwd, input.session_id, lastCompactedAt ? new Date(lastCompactedAt) : undefined)
        .catch(() => null)
      : null;

    // Core memory blocks remain a no-query/no-scoring lane and come before
    // incidental recent events. Once asset enforcement is enabled, the
    // service filters this lane through the active actor binding.
    let context = '';
    if (process.env.CLAUDE_MEMORY_EVAL_DISABLE_SESSION_CONTEXT !== 'true') {
      try {
        const coreBlocks = await memoryService.getCoreMemoryBlockInjections(
          resolveCanonicalMemoryActorId(input.actor_id)
        );
        context = formatCoreMemoryBlockContext(coreBlocks);
        const deliveredCoreBlockIds = coreBlocks
          .filter((item) => ('value' in item ? item.value : item).content.trim().length > 0)
          .map((item) => `core:${('value' in item ? item.value : item).blockKey}`);
        if (!isHookEvaluationMode() && deliveredCoreBlockIds.length > 0) {
          const coreTraceId = randomUUID();
          await memoryService.recordQueryTrace({
            traceId: coreTraceId,
            sessionId: input.session_id,
            queryText: '[session-start] core memory',
            strategy: 'core-memory',
            candidateEventIds: deliveredCoreBlockIds,
            selectedEventIds: deliveredCoreBlockIds,
            // Core blocks are not events; typing them keeps them out of
            // event-joined metrics as unresolved ids (specs R1).
            items: deliveredCoreBlockIds.map((id, index) => ({
              kind: 'core' as const,
              id,
              rank: index,
              selected: true
            })),
            confidence: 'core',
            presentationMode: 'core',
            triggerType: 'session_start',
            deliveryClient,
            requestId: `${requestPrefix}:core`,
            runtimeVersion: process.env.CLAUDE_MEMORY_LAYER_VERSION,
            outcomeDiagnostics: {
              outcomeReason: 'selected',
              laneCandidateCounts: {},
              filteredCounts: {},
              topScore: null,
              threshold: 0,
              freshnessState: 'unknown'
            }
          });
          deliveredTraceIds.push(coreTraceId);
        }
      } catch {
        // Core memory injection is supplementary; never fail session start over it.
      }
    }

    // specs/lesson-recall-hooks R1 — lesson index. Bounded like the core lane,
    // never query-scored; the per-turn lane handles relevance for what is cut here.
    let lessonScope = sessionStartLessonIndexScope(process.env, deliveryClient);
    const lessonBudget = lessonScope === 'none' ? 0 : sessionStartLessonBudget();
    if (lessonBudget > 0 && process.env.CLAUDE_MEMORY_EVAL_DISABLE_SESSION_CONTEXT !== 'true') {
      try {
        let injections = await memoryService.listProjectLessonInjections(
          resolveCanonicalMemoryActorId(input.actor_id),
          500
        );
        const runbookIds = new Set(await memoryService.listProjectRunbookIds());
        // Once a project has consolidated runbooks, the index is the runbook
        // index on every path (P1): the full lesson list only measured 0 opens.
        if (lessonScope === 'all' && runbookIds.size > 0) lessonScope = 'runbooks';
        if (lessonScope === 'runbooks') {
          injections = injections.filter((item) => runbookIds.has(item.value.lessonId));
        }
        const indexLabel = lessonScope === 'runbooks' ? SESSION_START_RUNBOOK_INDEX_LABEL : '[session-start] lesson index';
        // Order only: a usage read that fails must not cost the index itself.
        let usage = new Map<string, SessionStartLessonUsage>();
        try {
          usage = await memoryService.getSessionStartLessonUsage(new Date(Date.now() - SESSION_START_LESSON_USAGE_WINDOW_MS));
        } catch {
          // Recency order.
        }
        const lessons = rankSessionStartLessons(injections.map((item) => item.value), usage);
        const lessonContext = formatLessonIndexContext(lessons, { budgetChars: lessonBudget, totalCount: lessons.length, variant: lessonScope === 'runbooks' ? 'runbooks' : 'lessons' });
        if (lessonContext) {
          if (context) context += '\n';
          context += lessonContext;
          // Recorded so lesson usage becomes measurable: before this, lesson
          // injection left no row in retrieval_traces/memory_helpfulness.
          const shownIds = lessons
            .filter((lesson) => lessonContext.includes(`- ${lessonIndexLabel(lesson)}${lesson.name.trim()} — `))
            .map((lesson) => lesson.lessonId);
          if (!isHookEvaluationMode() && shownIds.length > 0) {
            const lessonTraceId = randomUUID();
            await memoryService.recordQueryTrace({
              traceId: lessonTraceId,
              sessionId: input.session_id,
              queryText: indexLabel,
              strategy: 'session-start-lessons',
              candidateEventIds: lessons.map((lesson) => lesson.lessonId),
              selectedEventIds: shownIds,
              // Lessons are lessons, not events: this is exactly the mix that
              // made 465 selections look like dangling event ids (specs R1).
              items: lessons.map((lesson, index) => ({
                kind: 'lesson' as const,
                id: lesson.lessonId,
                rank: index,
                selected: shownIds.includes(lesson.lessonId)
              })),
              confidence: 'session-start',
              presentationMode: 'reference',
              triggerType: 'session_start',
              deliveryClient,
              requestId: `${requestPrefix}:lessons`,
              runtimeVersion: process.env.CLAUDE_MEMORY_LAYER_VERSION,
              outcomeDiagnostics: {
                outcomeReason: shownIds.length > 0 ? 'selected' : 'unknown',
                laneCandidateCounts: {},
                filteredCounts: {},
                topScore: null,
                threshold: 0,
                freshnessState: 'unknown',
                // From the lesson table's source class: derived, or imported.
                injectedByOrigin: countMemoryOrigins(lessons.filter((lesson) => shownIds.includes(lesson.lessonId)).map(lessonOrigin))
              }
            }).catch(() => undefined);
            deliveredTraceIds.push(lessonTraceId);
            for (const lesson of lessons) {
              if (!shownIds.includes(lesson.lessonId)) continue;
              await memoryService.recordRetrieval(
                lesson.lessonId,
                input.session_id,
                0.5,
                indexLabel,
                {
                  traceId: lessonTraceId,
                  source: 'session_start',
                  memoryKind: 'lesson',
                  deliveryStatus: 'formatted',
                  deliveryEvidence: 'context_formatted',
                  presentationMode: 'reference',
                  triggerType: 'session_start',
                  deliveryClient,
                  injectedContent: `${lesson.name} — ${lesson.trigger}`
                }
              ).catch(() => undefined);
            }
          }
        }
      } catch {
        // Lesson index is supplementary; never fail session start over it.
      }
    }

    // Claude Code loads its own notes; Codex is shown their index when operations.json says so.
    // No trace is recorded for them: they are shown, never stored.
    if (deliveryClient.startsWith('codex')
      && process.env.CLAUDE_MEMORY_EVAL_DISABLE_SESSION_CONTEXT !== 'true'
      && loadMemoryOperationsConfig()?.claudeNotesForCodex.enabled === true) {
      const notesContext = claudeNotesContext(input.cwd);
      if (notesContext) context += (context ? '\n' : '') + notesContext;
    }

    // Get recent context for this project (now automatically scoped).
    //
    // The scan is type-filtered and much wider than the 3 memories that get
    // injected. Injectable types are a small minority of a real store —
    // tool_observation alone is ~84% of events and session_summary about 2% —
    // so an unfiltered window either misses summaries entirely or has to load
    // thousands of large tool payloads to reach them.
    //
    // After a compaction the transcript is only a summary. What this
    // conversation said is what it lost, and other conversations add nothing
    // to that, so only its own events come back.
    const scannedEvents = process.env.CLAUDE_MEMORY_EVAL_DISABLE_SESSION_CONTEXT === 'true'
      ? []
      : await memoryService.getRecentEvents(SESSION_START_SCAN_WINDOW, {
        eventTypes: SESSION_START_TIERS,
        ...(afterCompaction ? { sessionId: input.session_id } : {})
      });
    // A resumed session reloads its own transcript, so its events are already
    // in context, as are those the checkpoint quotes and the answers written
    // after it: a compaction keeps the messages since it started.
    // CLAUDE_MEMORY_INJECT_SAME_SESSION=true keeps the first on resume.
    const checkpointEventIds = new Set(compactionCheckpoint?.sourceEventIds ?? []);
    // Stop stores the answers of a turn when it ends, so their own time counts.
    const writtenAt = (event: MemoryEvent) => new Date((event.metadata?.originalTimestamp as string | undefined) ?? event.timestamp);
    const keptByCompaction = (event: MemoryEvent) => compactionCheckpoint !== null
      && event.eventType === 'agent_response' && writtenAt(event) > compactionCheckpoint.createdAt;
    // The type tiers already leave tool rows out; the operations.json
    // sourceTrust filter holds the same line if the tiers ever widen.
    const excludeUntrusted = excludesUntrustedFromAutoInjection();
    const recentEvents = (input.source === 'resume' && process.env.CLAUDE_MEMORY_INJECT_SAME_SESSION !== 'true'
      ? scannedEvents.filter((event) => event.sessionId !== input.session_id)
      : scannedEvents
    ).filter((event) => !checkpointEventIds.has(event.id)
      && !keptByCompaction(event)
      && !(excludeUntrusted && isAutoInjectionExcludableOrigin(eventOrigin(event))));

    const injectedEvents = selectSessionStartMemories(recentEvents, SESSION_START_MAX_MEMORIES);

    if (injectedEvents.length > 0) {
      if (context) context += '\n';
      context += afterCompaction
        ? `## Earlier in This Conversation\n\nFrom this conversation, before it was compacted:\n\n`
        : `## Previous Session Context\n\nYou have worked on this project before. Here are some relevant memories:\n\n`;
      for (const event of injectedEvents) {
        const date = event.timestamp.toISOString().split('T')[0];
        const originLabel = memoryOriginLabel(eventOrigin(event));
        context += `- **${date}**${originLabel ? ` [${originLabel}]` : ''}: ${sessionStartExcerpt(event)}\n`;
      }

      // Session-start injections used to be invisible to usefulness metrics.
      // Track them like prompt-time retrievals so helpfulness evaluation and
      // the evidence history cover this injection path too. One shared batch
      // id groups the injected memories into a single history entry.
      const batchTraceId = randomUUID();
      if (!isHookEvaluationMode()) {
        try {
          await memoryService.recordQueryTrace({
            traceId: batchTraceId,
            sessionId: input.session_id,
            queryText: '[session-start] recent project context',
            strategy: 'session-start-hook',
            candidateEventIds: injectedEvents.map((event) => event.id),
            selectedEventIds: injectedEvents.map((event) => event.id),
            items: injectedEvents.map((event, index) => ({
              kind: 'event' as const,
              id: event.id,
              rank: index,
              selected: true
            })),
            confidence: 'session-start',
            presentationMode: 'evidence',
            triggerType: 'session_start',
            deliveryClient,
            requestId: `${requestPrefix}:recent`,
            runtimeVersion: process.env.CLAUDE_MEMORY_LAYER_VERSION,
            outcomeDiagnostics: {
              outcomeReason: 'selected',
              laneCandidateCounts: {},
              filteredCounts: {},
              topScore: null,
              threshold: 0,
              freshnessState: 'unknown',
              injectedByOrigin: countMemoryOrigins(injectedEvents.map(eventOrigin))
            }
          });
          deliveredTraceIds.push(batchTraceId);
        } catch { /* non-critical telemetry */ }
      }
      for (const event of isHookEvaluationMode() ? [] : injectedEvents) {
        try {
          await memoryService.recordRetrieval(
            event.id,
            input.session_id,
            0.5,
            '[session-start] recent project context',
            {
              traceId: batchTraceId,
              source: 'session_start',
              memoryKind: 'event',
              deliveryStatus: 'formatted',
              deliveryEvidence: 'context_formatted',
              presentationMode: 'evidence',
              triggerType: 'session_start',
              deliveryClient,
              // Grounding is measured against the exact text injected above,
              // not the full event.
              injectedContent: sessionStartExcerpt(event)
            }
          );
        } catch { /* non-critical telemetry */ }
      }
    }

    if (!isHookEvaluationMode() && context && deliveredTraceIds.length > 0) {
      const traceIds = [...deliveredTraceIds];
      const projectPath = input.cwd;
      registerHookDeliveryReporter(async (outcome) => {
        // This runs after the envelope is written, by which point the `finally`
        // below has already closed the hook's service, so open a short-lived
        // one for the delivery record.
        // The registry caches the service that `finally` just closed. A fresh
        // uncached writer is required; a cached closed SQLite connection cannot
        // persist evidence that stdout completed.
        const deliveryService = createMemoryService({
          storagePath: getProjectStoragePath(projectPath),
          projectPath,
          projectHash: hashProjectPath(projectPath),
          lightweightMode: true,
          analyticsEnabled: false,
          sharedStoreConfig: DISABLED_SHARED_STORE_CONFIG
        });
        try {
          for (const traceId of traceIds) {
            await deliveryService.recordDeliveryOutcome({
              traceId,
              status: outcome.status,
              evidence: outcome.status === 'emitted' ? 'hook_stdout' : 'write_error'
            }).catch(() => undefined);
          }
        } finally {
          await deliveryService.close().catch(() => undefined);
        }
      });
    }

    if (compactionCheckpoint) {
      const checkpointContext = formatCompactionCheckpointContext(compactionCheckpoint);
      context = context ? `${checkpointContext}\n${context}` : checkpointContext;
    }

    const output: SessionStartOutput = JSON.parse(formatClaudeContextHookOutput('SessionStart', context));
    reportRecallDiagnostic({ event: 'SessionStart', stage: 'complete', outcome: context ? 'selected' : 'empty', contextChars: context.length });
    return JSON.stringify(output);
  } catch (error) {
    reportRecallDiagnostic({ event: 'SessionStart', stage, outcome: 'error', error });
    return formatClaudeContextHookOutput('SessionStart', '');
  } finally {
    try {
      await memoryService?.close();
    } catch {
      // Best-effort cleanup
    }
  }
}
