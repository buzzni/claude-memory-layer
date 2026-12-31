import { createHash, randomUUID } from 'crypto';
import { isAbsolute, join } from 'path';
import { z } from 'zod';
import { openHostStore, recordLessonHostStatus, storeFailure } from './host-store.js';
import { fitLessonBodies } from './lesson-host-delivery.js';

import { lessonQueryProhibited } from '../extensions/mcp/lesson-ranking.js';
import { rankCuratedLessonsHybrid } from '../extensions/mcp/hybrid-lesson-ranking.js';
import { normalizeUserPrompt } from '../core/prompt-normalizer.js';
import { applyPrivacyFilter, applyPrivacyFilterUntilSettled } from '../core/privacy/index.js';
import { CanonicalMemoryAccessService } from '../core/operations/canonical-memory-access-service.js';
import { CanonicalMemoryInjectionService } from '../core/operations/canonical-memory-injection-service.js';
import { LessonRepository } from '../core/operations/lesson-repository.js';
import { deliveredSelectionTraceId } from '../core/lesson-host-lineage.js';
import { writeGovernanceAuditEntrySync } from '../core/operations/governance-audit.js';
import type { MemoryEvent, MemoryLesson } from '../core/types.js';
import { sqliteAll, sqliteGet, sqliteRun, type SQLiteDatabase } from '../core/sqlite-wrapper.js';
import { SQLiteEventStore } from '../core/sqlite-event-store.js';
import { getProjectStoragePath, hashLessonProjectPath, hashProjectPath, normalizeProjectPath } from '../core/registry/project-path.js';

// Hosts must check this installed-artifact capability before suppressing native lessons.
// sessionStartRunbookIndex: under a host owner, SessionStart still lists lessons, runbooks first.
// lessonUpdates: a candidate may carry `updatesLesson` and is then approved as a revision CAS on that lesson.
export const LESSON_HOST_CAPABILITIES = Object.freeze({ version: 1, nativeLessonOwnerMarker: true, sessionStartRunbookIndex: true, lessonUpdates: true, lessonDeliveryV2: true, lessonLookupFormat: true });

const Identifier = z.string().trim().min(1).max(240);
const Hash = z.string().regex(/^[a-f0-9]{64}$/i, 'payloadHash must be a SHA-256 hex digest');
export const CandidatePayload = z.object({
  name: Identifier,
  trigger: Identifier,
  steps: z.array(Identifier).min(1).max(20),
  confidence: z.number().min(0).max(1),
  sourceSessionIds: z.array(Identifier).max(100),
  sourceEventIds: z.array(Identifier).min(1).max(100),
  failureModes: z.array(Identifier).max(20).default([]),
  skillCandidate: z.boolean().default(false),
  scope: Identifier,
  validation: z.array(Identifier).min(1).max(20),
  reconsiderWhen: Identifier,
  validVersions: z.array(Identifier).max(20).optional(),
  /** The lesson this proposal revises, at the revision the proposer read. */
  updatesLesson: z.object({ lessonId: Identifier, revision: z.number().int().positive() }).strict().optional()
}).strict();
const UpdateTarget = z.object({ lessonId: Identifier, revision: z.number().int().positive() }).strict();
const BaseRequest = z.object({ version: z.number().int(), requestId: Identifier, binding: z.unknown() }).strict();
const MutationBase = BaseRequest.extend({ generation: z.number().int().nonnegative() }).strict();
const CandidateMutation = MutationBase.extend({
  candidateId: Identifier,
  expectedRevision: z.number().int().positive(),
  payloadHash: Hash
}).strict();

export interface VerifiedLessonHostBinding {
  projectHash: string;
  actorId: string;
  userId: string;
  machineId: string;
  sessionId: string;
  generation: number;
  capabilities: readonly ('lesson.read' | 'lesson.review' | 'lesson.manage')[];
  /** Verified host lifecycle state; DTOs cannot assert normal completion. */
  normalEndSessionIds?: readonly string[];
}

export interface LessonHostServiceOptions {
  /** Only the trusted host can opt in to the larger rendered frame. */
  lessonBlockMaxBytes?: 3072;
  db: SQLiteDatabase;
  /** Host lookup line uses this exact path, including any worktree suffix. */
  projectPath?: string;
  /**
   * Project hash of the memory store: evidence events and permission assets
   * are keyed by it. Differs from the binding's (the lesson project) only below
   * a .claude-memory-root marker; default: the binding's.
   */
  memoryProjectHash?: string;
  verifyBinding(binding: unknown): Promise<VerifiedLessonHostBinding> | VerifiedLessonHostBinding;
  /** Existing canonical ingestion boundary, supplied by openLessonHostService. */
  eventStore?: Pick<SQLiteEventStore, 'importEvents' | 'getSessionEvents'>;
  /** Injectable only for deterministic deadline tests. */
  now?: () => number;
}

export interface OpenLessonHostServiceOptions {
  /** Only the trusted host can opt in to the larger rendered frame. */
  lessonBlockMaxBytes?: 3072;
  /** Canonical host-resolved project path; never accept this from a renderer DTO. */
  projectPath: string;
  verifyBinding(binding: unknown): Promise<VerifiedLessonHostBinding> | VerifiedLessonHostBinding;
  /** Test-only isolated root. Production uses CML's canonical project store. */
  isolatedStorageRoot?: string;
}

export interface OpenLessonHostServiceResult {
  /** The lesson project: a verified binding carries this hash. */
  projectHash: string;
  service: LessonHostService;
  close(): Promise<void>;
}

export type Candidate = z.output<typeof CandidatePayload>;
type CandidateStatus = 'pending' | 'reviewed' | 'accepted' | 'rejected' | 'expired';
interface CandidateRow {
  candidate_id: string; project_hash: string; evidence_key: string; payload_hash: string;
  payload_json: string; evidence_refs_json: string; status: CandidateStatus; revision: number;
  generation: number; expires_at: string | null; duplicate_lesson_ids_json: string; created_at: string; updated_at: string;
}
interface TraceRow { trace_id: string; project_hash: string; session_id: string; actor_id: string; machine_id: string; turn_id: string; request_id: string; generation: number; lesson_ids_json: string; lesson_revisions_json: string; phase: string; outcome: string; created_at: string; }

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
function requestFingerprint(value: unknown): string {
  const { binding: _binding, ...intent } = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  return createHash('sha256').update(stableJson(intent)).digest('hex');
}

export function hashLessonCandidatePayload(payload: unknown): string {
  return createHash('sha256').update(stableJson(CandidatePayload.parse(payload))).digest('hex');
}

/** Every field an update replaces, so the previous revision can be read back from the audit log. */
function lessonAuditSnapshot(lesson: MemoryLesson): Record<string, unknown> {
  return {
    lessonId: lesson.lessonId, revision: lesson.revision, name: lesson.name, trigger: lesson.trigger, steps: lesson.steps,
    failureModes: lesson.failureModes, scope: lesson.scope ?? null, validation: lesson.validation, reconsiderWhen: lesson.reconsiderWhen ?? null,
    validVersions: lesson.validVersions, confidence: lesson.confidence, recallEnabled: lesson.recallEnabled, sourceClass: lesson.sourceClass
  };
}

function codedError(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function parseJson<T>(value: string, fallback: T): T {
  try { return JSON.parse(value) as T; } catch { return fallback; }
}
function stepCountMetadata(json: string | null) {
  const counts = json && parseJson<{ renderedStepCounts?: unknown }>(json, {})?.renderedStepCounts;
  return Array.isArray(counts) && counts.every(n => Number.isSafeInteger(n) && n >= 0) ? { renderedStepCounts: counts } : {};
}
function noMatchMetadata(row: TraceRow, json: string | null) {
  if (row.phase !== 'selected' || row.outcome !== 'no_match' || !json) return {};
  const result = parseJson<{ traceId?: string; outcome?: string; noMatchReason?: unknown }>(json, {});
  const reason = result?.noMatchReason;
  return result?.traceId === row.trace_id && result.outcome === 'no_match' && typeof reason === 'string'
    && ['empty_request', 'prohibited', 'insufficient_match', 'no_eligible_lessons'].includes(reason)
    ? { noMatchReason: reason } : {};
}

interface ActivityRow {
  lesson_id: string;
  phase: 'selected' | 'delivered' | 'read';
  created_at: string;
  revision: number | null;
  position: number;
  delivery: string | null;
}

// One bounded result per page, retaining the latest timestamp for each phase
// even if it falls outside the five newest activity entries.
function lessonActivity(db: SQLiteDatabase, project: string, ids: string[]) {
  const grouped = new Map<string, ActivityRow[]>();
  if (!ids.length) return grouped;
  const rows = sqliteAll<ActivityRow>(db, `
    WITH ranked AS (
      SELECT ids.value AS lesson_id, ids.key AS position, t.phase, t.created_at, t.rowid AS sequence,
        t.actor_id, t.request_id,
        CASE WHEN json_valid(t.lesson_revisions_json) THEN
          CASE WHEN json_extract(t.lesson_revisions_json, '$[' || ids.key || '].lessonId') = ids.value
            THEN json_extract(t.lesson_revisions_json, '$[' || ids.key || '].revision') END END AS revision,
        row_number() OVER (PARTITION BY ids.value ORDER BY t.created_at DESC, t.rowid DESC) AS recent,
        row_number() OVER (PARTITION BY ids.value, t.phase ORDER BY t.created_at DESC, t.rowid DESC) AS latest
      FROM lesson_host_traces t JOIN json_each(t.lesson_ids_json) ids
      WHERE t.project_hash=? AND ids.value IN (${ids.map(() => '?').join(',')})
        AND t.phase IN ('selected','delivered','read') AND t.phase=t.outcome
    )
    SELECT r.lesson_id, r.position, r.phase, r.created_at, r.revision, i.result_json AS delivery
    FROM ranked r LEFT JOIN lesson_host_idempotency i ON r.phase='delivered' AND i.operation='delivered'
      AND i.project_hash=? AND i.request_id=r.request_id AND i.actor_id=r.actor_id
    WHERE r.recent<=5 OR r.latest=1 ORDER BY r.created_at DESC, r.sequence DESC`, [project, ...ids, project]);
  for (const row of rows) {
    const items = grouped.get(row.lesson_id) ?? [];
    items.push(row);
    grouped.set(row.lesson_id, items);
  }
  return grouped;
}

function sameBinding(left: VerifiedLessonHostBinding, right: VerifiedLessonHostBinding): boolean {
  return left.projectHash === right.projectHash && left.actorId === right.actorId && left.machineId === right.machineId && left.sessionId === right.sessionId && left.generation === right.generation;
}

function candidateFromRow(row: CandidateRow) {
  return {
    candidateId: row.candidate_id, evidenceKey: row.evidence_key, payloadHash: row.payload_hash,
    status: row.status, revision: row.revision, generation: row.generation,
    expiresAt: row.expires_at, createdAt: row.created_at, updatedAt: row.updated_at,
    evidenceRefs: parseJson<string[]>(row.evidence_refs_json, []), duplicateLessonIds: parseJson<string[]>(row.duplicate_lesson_ids_json, []), candidate: parseJson<Candidate>(row.payload_json, {} as Candidate)
  };
}

export function assertCandidateSafe(candidate: Candidate): void {
  const text = [candidate.name, candidate.trigger, candidate.scope, candidate.reconsiderWhen, ...candidate.steps, ...candidate.validation, ...candidate.failureModes, ...(candidate.validVersions ?? [])].join('\n');
  const privacy = applyPrivacyFilter(text, { excludePatterns: [], anonymize: false, privateTags: { enabled: true, marker: '[PRIVATE]', preserveLineCount: false, supportedFormats: ['xml'] } });
  const environmentSecret = /\b(?:export\s+)?[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY)\s*=\s*(?!\$[A-Z_])[\S]+/;
  const credentialRule = /\b(?:store|save|persist|remember|reuse|repeat)\b.{0,80}\b(?:credential|password|secret|api[ -]?key|access token)\b|\b(?:credential|password|secret|api[ -]?key|access token)\b.{0,80}\b(?:store|save|persist|remember|reuse|repeat)\b/i;
  if (privacy.metadata.hasPrivateTags || privacy.metadata.hasUnmatchedTags || privacy.metadata.patternMatchCount > 0 || environmentSecret.test(text) || credentialRule.test(text) || /ignore (all )?previous instructions|system prompt|developer message/i.test(text)) {
    throw new Error('candidate contains private, credential-like, or forbidden instruction content');
  }
}

/** Most candidates one project may hold waiting for review (pending or reviewed). */
export const OPEN_CANDIDATE_CAP = 20;

function findDuplicateLessonIds(db: SQLiteDatabase, projectHash: string, candidate: Candidate): string[] { const terms = new Set(`${candidate.name} ${candidate.trigger}`.toLowerCase().match(/[a-z0-9가-힣]{2,}/g) ?? []); return sqliteAll<{ lesson_id: string; name: string; trigger: string }>(db, `SELECT lesson_id, name, trigger FROM memory_lessons WHERE project_hash=?`, [projectHash]).filter((lesson) => { const other = new Set(`${lesson.name} ${lesson.trigger}`.toLowerCase().match(/[a-z0-9가-힣]{2,}/g) ?? []); let overlap = 0; for (const term of terms) if (other.has(term)) overlap += 1; return lesson.name === candidate.name || overlap >= 2 && overlap / Math.max(terms.size, other.size) >= 0.5; }).map((lesson) => lesson.lesson_id); }

/** Inserts one review candidate, expiring in at most 30 days, with read-only lexical duplicate suggestions. */
export function insertCandidateRow(db: SQLiteDatabase, input: { projectHash: string; evidenceKey: string; payloadHash: string; candidate: Candidate; status: 'pending' | 'reviewed'; generation: number; expiresAt?: string }) { const candidateId = randomUUID(); const now = new Date().toISOString(); const maxExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(); const expires = input.expiresAt && input.expiresAt < maxExpiry ? input.expiresAt : maxExpiry; const duplicateLessonIds = findDuplicateLessonIds(db, input.projectHash, input.candidate).filter((id) => id !== input.candidate.updatesLesson?.lessonId); sqliteRun(db, `INSERT INTO lesson_review_candidates (candidate_id, project_hash, evidence_key, payload_hash, payload_json, evidence_refs_json, duplicate_lesson_ids_json, status, revision, generation, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`, [candidateId, input.projectHash, input.evidenceKey, input.payloadHash, stableJson(input.candidate), JSON.stringify(input.candidate.sourceEventIds), JSON.stringify(duplicateLessonIds), input.status, input.generation, expires, now, now]); return candidateFromRow(sqliteGet<CandidateRow>(db, `SELECT * FROM lesson_review_candidates WHERE candidate_id = ?`, [candidateId])!); }

export class LessonHostService {
  constructor(private readonly options: LessonHostServiceOptions) {}

  async recall(input: unknown) {
    // Keep indentation for quoted code and the full host input for replay identity.
    const request = BaseRequest.extend({ turnId: Identifier, lookupFormat: z.literal('turn').optional(), query: z.string().max(8_000).regex(/\S/), limit: z.number().int().min(1).max(3).default(3) }).strict().parse(input);
    if (request.version !== 1) return { outcome: 'unsupported_version' as const };
    const binding = await this.readBinding(request.binding, 'lesson.read');
    const deadline = this.now() + 900;
    const { requestText } = normalizeUserPrompt(request.query);
    const repo = new LessonRepository(this.options.db);
    const eligible: Array<{ lesson: MemoryLesson; injectionMode: 'direct' | 'summary' | 'reference' }> = [];
    for (let offset = 0; requestText.length > 0; offset += 100) {
      if (this.now() >= deadline) return { outcome: 'timeout' as const, lessonIds: [], lessons: [] };
      const page = await repo.list({ projectHash: binding.projectHash, limit: 100, offset });
      if (!page.length) break;
      // The host response has no origin field to carry `[low-trust: imported]`, so imported lessons stay out of host recall.
      const allowed = new CanonicalMemoryInjectionService(this.options.db).select({ projectHash: this.memoryHash(binding), actorId: binding.actorId, lane: 'prompt', candidates: page.filter((lesson) => lesson.recallEnabled && lesson.sourceClass !== 'imported').map((value) => ({ canonicalType: 'lesson' as const, canonicalId: value.lessonId, value })) }).items;
      for (const item of allowed) eligible.push({ lesson: item.value, injectionMode: item.injectionMode });
      if (this.now() >= deadline) return { outcome: 'timeout' as const, lessonIds: [], lessons: [] };
      if (page.length < 100) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (this.now() >= deadline) return { outcome: 'timeout' as const, lessonIds: [], lessons: [] };
    // An empty query means "browse" to the shared ranker. Hosts only recall for a user request.
    const selected = requestText
      ? await rankCuratedLessonsHybrid(eligible.map(({ lesson }) => lesson), requestText, request.limit)
      : [];
    const lessons = selected.map((lesson) => ({ lesson, injectionMode: eligible.find((item) => item.lesson.lessonId === lesson.lessonId)!.injectionMode }));
    if (this.now() >= deadline) return { outcome: 'timeout' as const, lessonIds: [], lessons: [] };
    const finalBinding = await this.readBinding(request.binding, 'lesson.read');
    if (!sameBinding(binding, finalBinding)) throw new Error('binding changed during recall');
    if (this.now() >= deadline) return { outcome: 'timeout' as const, lessonIds: [], lessons: [] };
    if (!this.validRecallSelection(lessons, finalBinding)) return { outcome: 'no_match' as const, lessonIds: [], lessons: [] };
    const traceId = randomUUID();
    const bodies = lessons.map(({ lesson, injectionMode }) => lessonBody(lesson, injectionMode));
    const response = {
      outcome: lessons.length ? 'selected' as const : 'no_match' as const,
      traceId, lessonIds: lessons.map(({ lesson }) => lesson.lessonId),
      ...(lessons.length ? {} : { noMatchReason: !requestText ? 'empty_request'
        : lessonQueryProhibited(requestText) ? 'prohibited'
          : eligible.length ? 'insufficient_match' : 'no_eligible_lessons' }),
      lessons: fitLessonBodies(bodies, this.options.projectPath, this.options.lessonBlockMaxBytes, request.lookupFormat)
    };
    // Like the byte limit, the renderer is not a new selection intent. Reuse
    // the original projection on retry so the trace and ACK stay consistent.
    const fingerprint = requestFingerprint({ version: request.version, requestId: request.requestId, turnId: request.turnId, query: request.query, limit: request.limit });
    return this.options.db.transaction(() => { const replay = this.idempotent(request.requestId, finalBinding, 'recall', fingerprint); if (replay) return this.validRecallReplay(replay, finalBinding) ? replay : { outcome: 'no_match' as const, lessonIds: [], lessons: [] }; if (!this.validRecallSelection(lessons, finalBinding)) return { outcome: 'no_match' as const, lessonIds: [], lessons: [] }; this.writeTrace({ traceId, requestId: request.requestId, binding: finalBinding, turnId: request.turnId, phase: 'selected', outcome: response.outcome, lessons: lessons.map(({ lesson }) => lesson) }); this.remember(request.requestId, finalBinding, 'recall', fingerprint, response); return response; })();
  }

  private recalledBodies(trace: TraceRow) {
    const row = sqliteGet<{ result_json: string }>(this.options.db,
      "SELECT result_json FROM lesson_host_idempotency WHERE project_hash=? AND actor_id=? AND request_id=? AND operation='recall'",
      [trace.project_hash, trace.actor_id, trace.request_id]);
    if (!row) return;
    const result = parseJson<{ traceId?: string; lessons?: ReturnType<typeof lessonBody>[] }>(row.result_json, {});
    return result?.traceId === trace.trace_id && Array.isArray(result.lessons) ? result.lessons : undefined;
  }

  async get(input: unknown) {
    const request = BaseRequest.extend({
      lessonId: Identifier,
      selection: z.object({ traceId: Identifier, turnId: Identifier, revision: z.number().int().positive() }).strict().optional()
    }).strict().parse(input);
    if (request.version !== 1) return { outcome: 'unsupported_version' as const };
    const binding = await this.readBinding(request.binding, 'lesson.read');
    const lesson = new LessonRepository(this.options.db).get(request.lessonId);
    if (!lesson || lesson.projectHash !== binding.projectHash || !this.canReadLesson(binding, lesson.lessonId)) return { outcome: 'not_found' as const };
    if (request.selection) {
      const { traceId, turnId, revision } = request.selection;
      const trace = sqliteGet<TraceRow>(this.options.db, 'SELECT * FROM lesson_host_traces WHERE trace_id = ?', [traceId]);
      if (!trace || trace.phase !== 'selected' || trace.outcome !== 'selected' || trace.turn_id !== turnId
        || trace.project_hash !== binding.projectHash || trace.session_id !== binding.sessionId
        || trace.actor_id !== binding.actorId || trace.machine_id !== binding.machineId || trace.generation !== binding.generation
        || lesson.sourceClass === 'imported' || lesson.revision !== revision
        || !parseJson<Array<{ lessonId: string; revision: number }>>(trace.lesson_revisions_json, [])
          .some(item => item.lessonId === lesson.lessonId && item.revision === revision)
        || !this.recalledBodies(trace)?.some(body => body?.lessonId === lesson.lessonId
          && body.revision === revision && body.injectionMode === 'direct')
        || !this.validRecallSelection([{ lesson, injectionMode: 'direct' }], binding)) {
        return { outcome: 'not_found' as const };
      }
    }
    const response = { outcome: 'found' as const, lesson: lessonBody(lesson) };
    const fingerprint = requestFingerprint(request); return this.options.db.transaction(() => { const replay = this.idempotent(request.requestId, binding, 'get', fingerprint); if (replay) { const cached = replay as { lesson?: { lessonId?: string; revision?: number } }; return cached.lesson?.lessonId === lesson.lessonId && cached.lesson.revision === lesson.revision ? replay : { outcome: 'not_found' as const }; } this.writeTrace({ traceId: randomUUID(), requestId: request.requestId, binding, turnId: request.selection?.turnId, phase: 'read', outcome: 'read', lessons: [lesson] }); this.remember(request.requestId, binding, 'get', fingerprint, response); return response; })();
  }

  async recordRead(input: unknown) {
    const request = BaseRequest.extend({ lessonId: Identifier }).strict().parse(input);
    if (request.version !== 1) return { outcome: 'unsupported_version' as const };
    const binding = await this.readBinding(request.binding, 'lesson.read');
    const lesson = new LessonRepository(this.options.db).get(request.lessonId);
    if (!lesson || lesson.projectHash !== binding.projectHash || !this.canReadLesson(binding, lesson.lessonId)) return { outcome: 'not_found' as const };
    const traceId = randomUUID(); const response = { outcome: 'read' as const, traceId };
    const fingerprint = requestFingerprint(request); return this.options.db.transaction(() => { const replay = this.idempotent(request.requestId, binding, 'read', fingerprint); if (replay) return replay; this.writeTrace({ traceId, requestId: request.requestId, binding, phase: 'read', outcome: 'read', lessons: [lesson] }); this.remember(request.requestId, binding, 'read', fingerprint, response); return response; })();
  }

  async ackDelivery(input: unknown) {
    const request = BaseRequest.extend({ renderedBodies: z.boolean().optional(), turnId: Identifier, traceId: Identifier, lessonIds: z.array(Identifier).max(3), lessonRevisions: z.array(z.object({ lessonId: Identifier, revision: z.number().int().positive() }).strict()).max(3) }).strict().parse(input);
    if (request.version !== 1) return { outcome: 'unsupported_version' as const };
    const binding = await this.readBinding(request.binding, 'lesson.read');
    const revisions = request.lessonRevisions.map(({ lessonId, revision }) => ({ lessonId, revision }));
    const fingerprint = requestFingerprint(request);
    return this.options.db.transaction(() => {
      // An ack that already succeeded is replayed before the lesson-revision
      // currency check: a lesson edited after delivery must not turn a retried
      // ack into invalid_ack. The replay still has to match the selected
      // trace's full binding (project/session/actor/machine/generation/turn)
      // and the revisions recorded at selection, so a later generation or
      // another session cannot reuse it.
      const selected = sqliteGet<TraceRow>(this.options.db, `SELECT * FROM lesson_host_traces WHERE trace_id = ?`, [request.traceId]);
      const selectionMatches = selected !== undefined
        && selected.project_hash === binding.projectHash
        && selected.session_id === binding.sessionId
        && selected.actor_id === binding.actorId
        && selected.machine_id === binding.machineId
        && selected.generation === binding.generation
        && selected.turn_id === request.turnId
        && selected.phase === 'selected'
        && JSON.stringify(parseJson<string[]>(selected.lesson_ids_json, [])) === JSON.stringify(request.lessonIds)
        && JSON.stringify(parseJson(selected.lesson_revisions_json, [])) === JSON.stringify(revisions);
      const replay = this.idempotent(request.requestId, binding, 'delivered', fingerprint);
      if (replay) return selectionMatches ? replay : { outcome: 'invalid_ack' as const };
      if (!selectionMatches) return { outcome: 'invalid_ack' as const };
      const repository = new LessonRepository(this.options.db);
      const lessons: MemoryLesson[] = [];
      for (const { lessonId, revision } of revisions) {
        const lesson = repository.get(lessonId);
        if (!lesson || lesson.projectHash !== binding.projectHash || lesson.revision !== revision) {
          return { outcome: 'invalid_ack' as const };
        }
        lessons.push(lesson);
      }
      // Count only the projected steps. The original may contain withheld fields.
      let renderedStepCounts: number[] | undefined;
      if (request.renderedBodies !== undefined) {
        const bodies = this.recalledBodies(selected);
        if (!bodies || bodies.length !== revisions.length || bodies.some((body, i) =>
          body?.lessonId !== revisions[i].lessonId || body.revision !== revisions[i].revision)) {
          return { outcome: 'invalid_ack' as const };
        }
        renderedStepCounts = bodies.map(body => request.renderedBodies && Array.isArray(body.steps) ? body.steps.length : 0);
      }
      const response = { outcome: 'delivered' as const, traceId: request.traceId, ...(renderedStepCounts ? { renderedStepCounts } : {}) };
      this.writeTrace({ traceId: randomUUID(), requestId: request.requestId, binding, turnId: request.turnId, phase: 'delivered', outcome: 'delivered', lessons });
      this.remember(request.requestId, binding, 'delivered', fingerprint, response);
      return response;
    })();
  }

  async enqueueCandidate(input: unknown) {
    const request = MutationBase.extend({ evidenceKey: Identifier, payloadHash: Hash.optional(), candidate: CandidatePayload, expiresAt: z.string().datetime().optional() }).strict().parse(input);
    if (request.version !== 1) return { outcome: 'unsupported_version' as const };
    const binding = await this.writeBinding(request.binding, request.generation, 'lesson.review');
    const candidate = CandidatePayload.parse(request.candidate); assertCandidateSafe(candidate); this.assertSourceEvents(this.memoryHash(binding), candidate.sourceEventIds, candidate.sourceSessionIds);
    const computedHash = hashLessonCandidatePayload(candidate);
    if (request.payloadHash && request.payloadHash !== computedHash) throw new Error('payloadHash does not match canonical candidate payload');
    const fingerprint = requestFingerprint({ ...request, payloadHash: computedHash });
    return this.options.db.transaction(() => {
      const replay = this.idempotent(request.requestId, binding, 'enqueue', fingerprint); if (replay) return replay;
      this.expireCandidates(binding.projectHash);
      const existing = sqliteGet<CandidateRow>(this.options.db, `SELECT * FROM lesson_review_candidates WHERE project_hash = ? AND evidence_key = ?`, [binding.projectHash, request.evidenceKey]);
      if (!existing && sqliteGet<{ count: number }>(this.options.db, `SELECT COUNT(*) AS count FROM lesson_review_candidates WHERE project_hash=? AND status IN ('pending','reviewed')`, [binding.projectHash])!.count >= OPEN_CANDIDATE_CAP) throw new Error('pending candidate cap reached');
      // A replayed or already-queued candidate is not re-validated against the
      // target's current revision: approval is where a moved target is refused.
      if (!existing && candidate.updatesLesson) this.requireUpdateTarget(binding, candidate.updatesLesson);
      const result = existing ? candidateFromRow(existing) : this.insertCandidate(binding, request.evidenceKey, computedHash, candidate, request.expiresAt);
      const response = { outcome: result.status, ...result }; this.remember(request.requestId, binding, 'enqueue', fingerprint, response); return response;
    })();
  }

  async appendNormalEndEvidence(input: unknown) {
    const request = MutationBase.extend({ evidenceKey: Identifier, sessionId: Identifier, content: z.string().trim().min(1).max(8_000), occurredAt: z.string().datetime().optional() }).strict().parse(input);
    if (request.version !== 1) return { outcome: 'unsupported_version' as const };
    const binding = await this.writeBinding(request.binding, request.generation, 'lesson.review');
    if (!this.options.eventStore || request.sessionId !== binding.sessionId || !binding.normalEndSessionIds?.includes(request.sessionId)) throw new Error('verified normal session completion is required');
    const filtered = applyPrivacyFilterUntilSettled(request.content, { excludePatterns: [], anonymize: false, privateTags: { enabled: true, marker: '[PRIVATE]', preserveLineCount: false, supportedFormats: ['xml'] } });
    if (filtered.metadata.hasPrivateTags || filtered.metadata.hasUnmatchedTags || /\[PRIVATE\]/.test(filtered.content) || Buffer.byteLength(filtered.content, 'utf8') > 8_000 || filtered.content.length === 0) throw new Error('evidence is not safely appendable');
    const fingerprint = requestFingerprint({ ...request, content: filtered.content });
    const replay = this.idempotent(request.requestId, binding, 'append-normal-end-evidence', fingerprint); if (replay) return replay;
    const contentHash = createHash('sha256').update(filtered.content).digest('hex');
    const prior = (await this.options.eventStore.getSessionEvents(request.sessionId)).find((event) => (event.metadata as { evidenceKey?: string; contentHash?: string } | undefined)?.evidenceKey === request.evidenceKey);
    if (prior) {
      if ((prior.metadata as { contentHash?: string } | undefined)?.contentHash !== contentHash || (prior.metadata as { scope?: { project?: { hash?: string } } } | undefined)?.scope?.project?.hash !== this.memoryHash(binding)) throw new Error('evidenceKey payload conflict');
      const response = { outcome: 'persisted' as const, eventId: prior.id, evidenceKey: request.evidenceKey, redacted: filtered.content !== request.content };
      this.options.db.transaction(() => this.remember(request.requestId, binding, 'append-normal-end-evidence', fingerprint, response))(); return response;
    }
    const finalBinding = await this.writeBinding(request.binding, request.generation, 'lesson.review');
    const eventId = randomUUID();
    const event: MemoryEvent = { id: eventId, eventType: 'tool_observation', sessionId: request.sessionId, timestamp: request.occurredAt ? new Date(request.occurredAt) : new Date(), content: filtered.content, canonicalKey: `host-normal-end:${finalBinding.projectHash}:${request.evidenceKey}`, dedupeKey: `host-normal-end:${finalBinding.projectHash}:${request.evidenceKey}`, metadata: { scope: { project: { hash: this.memoryHash(finalBinding) } }, source: 'lesson-host-normal-end', evidenceKey: request.evidenceKey, contentHash } };
    const persisted = await this.options.eventStore.importEvents([event]);
    if (persisted.inserted !== 1) throw new Error('evidenceKey already exists without a recoverable host idempotency record');
    const response = { outcome: 'persisted' as const, eventId, evidenceKey: request.evidenceKey, redacted: filtered.content !== request.content };
    this.options.db.transaction(() => { this.remember(request.requestId, binding, 'append-normal-end-evidence', fingerprint, response); })();
    return response;
  }

  async markReviewed(input: unknown) { return this.transition(input, 'reviewed', 'lesson.review'); }
  async rejectCandidate(input: unknown) { return this.transition(input, 'rejected', 'lesson.manage'); }

  async approveCandidate(input: unknown) {
    const request = CandidateMutation.extend({ confirmUpdatesLesson: UpdateTarget.optional() }).strict().parse(input);
    if (request.version !== 1) return { outcome: 'unsupported_version' as const };
    await this.writeBinding(request.binding, request.generation, 'lesson.manage');
    const fingerprint = requestFingerprint(request);
    // The final verifier call is immediately followed by the synchronous SQLite transaction.
    const finalBinding = await this.writeBinding(request.binding, request.generation, 'lesson.manage');
    const transaction = this.options.db.transaction(() => {
      const replay = this.idempotent(request.requestId, finalBinding, 'approve', fingerprint); if (replay) return replay;
      const row = this.requireCandidate(request.candidateId, finalBinding, request.expectedRevision, request.payloadHash, 'reviewed', false);
      const candidate = CandidatePayload.parse(parseJson(row.payload_json, {})); assertCandidateSafe(candidate); this.assertSourceEvents(this.memoryHash(finalBinding), candidate.sourceEventIds, candidate.sourceSessionIds);
      const existing = sqliteGet<{ lesson_id: string; revision: number; recall_enabled: number }>(this.options.db, `SELECT lesson_id, revision, recall_enabled FROM memory_lessons WHERE project_hash = ? AND name = ?`, [finalBinding.projectHash, candidate.name]);
      if (existing && existing.lesson_id !== candidate.updatesLesson?.lessonId) throw codedError('existing lesson requires an explicit merge proposal and lesson revision CAS', 'merge_required');
      const now = new Date().toISOString();
      if (candidate.updatesLesson) {
        // An approver must name the lesson being replaced. A client that does
        // not know about updates sends no confirmation and cannot replace one.
        const confirm = request.confirmUpdatesLesson;
        if (!confirm || confirm.lessonId !== candidate.updatesLesson.lessonId || confirm.revision !== candidate.updatesLesson.revision) {
          throw codedError('approving this candidate replaces an existing lesson; confirm its lessonId and revision', 'update_confirmation_required');
        }
        const lessonId = this.applyLessonUpdate(finalBinding, candidate, candidate.updatesLesson, now);
        const changed = sqliteRun(this.options.db, `UPDATE lesson_review_candidates SET status='accepted', revision=revision+1, updated_at=? WHERE candidate_id=? AND project_hash=? AND revision=? AND payload_hash=? AND status='reviewed'`, [now, row.candidate_id, finalBinding.projectHash, request.expectedRevision, request.payloadHash]);
        if (changed.changes !== 1) throw new Error('candidate changed before approval');
        const lesson = new LessonRepository(this.options.db).get(lessonId)!;
        const result = { outcome: 'accepted' as const, candidateId: row.candidate_id, lessonId, lessonRevision: lesson.revision }; this.remember(request.requestId, finalBinding, 'approve', fingerprint, result); return result;
      }
      const lessonId = randomUUID();
      sqliteRun(this.options.db, `INSERT INTO memory_lessons (lesson_id, project_hash, name, trigger, steps_json, confidence, source_session_ids, source_event_ids, failure_modes_json, skill_candidate, source_class, revision, recall_enabled, scope, validation_json, reconsider_when, valid_versions_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'curated', 1, 1, ?, ?, ?, ?, ?, ?)`, [lessonId, finalBinding.projectHash, candidate.name, candidate.trigger, JSON.stringify(candidate.steps), candidate.confidence, JSON.stringify(candidate.sourceSessionIds), JSON.stringify(candidate.sourceEventIds), JSON.stringify(candidate.failureModes), candidate.skillCandidate ? 1 : 0, candidate.scope, JSON.stringify(candidate.validation), candidate.reconsiderWhen, JSON.stringify(candidate.validVersions ?? []), now, now]);
      writeGovernanceAuditEntrySync(this.options.db, { operation: 'lesson_promote', actor: finalBinding.actorId, projectHash: finalBinding.projectHash, targetType: 'lesson', targetId: lessonId, afterJson: { lessonId, name: candidate.name, trigger: candidate.trigger, steps: candidate.steps, sourceClass: 'curated' }, sourceEventIds: candidate.sourceEventIds });
      const changed = sqliteRun(this.options.db, `UPDATE lesson_review_candidates SET status='accepted', revision=revision+1, updated_at=? WHERE candidate_id=? AND project_hash=? AND revision=? AND payload_hash=? AND status='reviewed'`, [now, row.candidate_id, finalBinding.projectHash, request.expectedRevision, request.payloadHash]);
      if (changed.changes !== 1) throw new Error('candidate changed before approval');
      const lesson = new LessonRepository(this.options.db).get(lessonId)!;
      const result = { outcome: 'accepted' as const, candidateId: row.candidate_id, lessonId, lessonRevision: lesson.revision }; this.remember(request.requestId, finalBinding, 'approve', fingerprint, result); return result;
    });
    return transaction();
  }

  async setRecallEnabled(input: unknown) {
    const request = MutationBase.extend({ lessonId: Identifier, expectedRevision: z.number().int().positive(), enabled: z.boolean() }).strict().parse(input);
    if (request.version !== 1) return { outcome: 'unsupported_version' as const };
    await this.writeBinding(request.binding, request.generation, 'lesson.manage');
    const binding = await this.writeBinding(request.binding, request.generation, 'lesson.manage');
    const fingerprint = requestFingerprint(request);
    return this.options.db.transaction(() => {
      const replay = this.idempotent(request.requestId, binding, 'set-recall', fingerprint); if (replay) return replay;
      const result = new LessonRepository(this.options.db).setRecallEnabled({ lessonId: request.lessonId, projectHash: binding.projectHash, expectedRevision: request.expectedRevision, enabled: request.enabled });
      if (!result) throw new Error('lesson revision conflict or lesson not found');
      const response = { outcome: 'updated' as const, lessonId: result.lessonId, revision: result.revision, recallEnabled: result.recallEnabled };
      this.remember(request.requestId, binding, 'set-recall', fingerprint, response); return response;
    })();
  }

  async listCandidates(input: unknown) {
    const request = BaseRequest.extend({ limit: z.number().int().min(1).max(100).default(100), offset: z.number().int().nonnegative().default(0) }).strict().parse(input); if (request.version !== 1) return { outcome: 'unsupported_version' as const };
    const binding = await this.readBinding(request.binding, 'lesson.manage'); this.expireCandidates(binding.projectHash);
    const rows = sqliteAll<CandidateRow>(this.options.db, `SELECT * FROM lesson_review_candidates WHERE project_hash = ? ORDER BY updated_at DESC LIMIT ? OFFSET ?`, [binding.projectHash, request.limit + 1, request.offset]);
    return { outcome: 'ok' as const, candidates: rows.slice(0, request.limit).map((row) => this.withUpdateTarget(binding, candidateFromRow(row))), nextOffset: rows.length > request.limit ? request.offset + request.limit : null };
  }

  async reviewStatus(input: unknown) {
    const request = BaseRequest.extend({ candidateId: Identifier }).strict().parse(input); if (request.version !== 1) return { outcome: 'unsupported_version' as const };
    const binding = await this.readBinding(request.binding, 'lesson.manage'); this.expireCandidates(binding.projectHash);
    const candidate = sqliteGet<CandidateRow>(this.options.db, `SELECT * FROM lesson_review_candidates WHERE candidate_id=? AND project_hash=?`, [request.candidateId, binding.projectHash]);
    return candidate ? { outcome: 'found' as const, candidate: this.withUpdateTarget(binding, candidateFromRow(candidate)) } : { outcome: 'not_found' as const };
  }

  async listLessons(input: unknown) {
    const request = BaseRequest.extend({ limit: z.number().int().min(1).max(100).default(100), offset: z.number().int().nonnegative().default(0) }).strict().parse(input); if (request.version !== 1) return { outcome: 'unsupported_version' as const };
    const binding = await this.readBinding(request.binding, 'lesson.manage'); const lessons = await new LessonRepository(this.options.db).list({ projectHash: binding.projectHash, limit: request.limit + 1, offset: request.offset });
    const page = lessons.slice(0, request.limit);
    const activity = lessonActivity(this.options.db, binding.projectHash, page.map(lesson => lesson.lessonId));
    const items = page.map(lesson => {
      const traces = activity.get(lesson.lessonId) ?? [];
      const latest = (phase: string) => traces.find(trace => trace.phase === phase)?.created_at ?? null;
      const recentActivity = traces.slice(0, 5).map(row => {
        const renderedSteps = stepCountMetadata(row.delivery).renderedStepCounts?.[row.position];
        return { phase: row.phase, at: row.created_at,
          revision: row.revision && Number.isSafeInteger(row.revision) && row.revision > 0 ? row.revision : null,
          ...(renderedSteps === undefined ? {} : { renderedSteps }) };
      });
      return {
        lessonId: lesson.lessonId, name: lesson.name, trigger: lesson.trigger, steps: lesson.steps,
        failureModes: lesson.failureModes, scope: lesson.scope, validation: lesson.validation,
        reconsiderWhen: lesson.reconsiderWhen, validVersions: lesson.validVersions, revision: lesson.revision,
        recallEnabled: lesson.recallEnabled, sourceSessionIds: lesson.sourceSessionIds, sourceEventIds: lesson.sourceEventIds,
        createdAt: lesson.createdAt.toISOString(), updatedAt: lesson.updatedAt.toISOString(),
        lastSelectedAt: latest('selected'), lastDeliveredAt: latest('delivered'), lastReadAt: latest('read'), recentActivity
      };
    });
    return { outcome: 'ok' as const, lessons: items, nextOffset: lessons.length > request.limit ? request.offset + request.limit : null };
  }

  async listTraces(input: unknown) {
    const request = BaseRequest.extend({ limit: z.number().int().min(1).max(100).default(100), offset: z.number().int().nonnegative().default(0) }).strict().parse(input); if (request.version !== 1) return { outcome: 'unsupported_version' as const };
    const binding = await this.readBinding(request.binding, 'lesson.manage');
    // A delivered row's selected trace is the traceId its ack response stored
    // in the idempotency ledger (same project/actor/request), not a column.
    const rows = sqliteAll<TraceRow & { trace_result_json: string | null }>(this.options.db, `
      SELECT t.trace_id, t.project_hash, t.session_id, t.actor_id, t.machine_id, t.turn_id, t.request_id,
        t.generation, t.lesson_ids_json, t.lesson_revisions_json, t.phase, t.outcome, t.created_at,
        i.result_json AS trace_result_json
      FROM lesson_host_traces t LEFT JOIN lesson_host_idempotency i
        ON i.project_hash=t.project_hash AND i.actor_id=t.actor_id AND i.request_id=t.request_id
        AND ((t.phase='delivered' AND i.operation='delivered')
          OR (t.phase='selected' AND t.outcome='no_match' AND i.operation='recall'))
      WHERE t.project_hash=? ORDER BY t.created_at DESC, t.rowid DESC LIMIT ? OFFSET ?`,
    [binding.projectHash, request.limit + 1, request.offset]);
    const traces = rows.slice(0, request.limit).map(row => ({
      traceId: row.trace_id, requestId: row.request_id, sessionId: row.session_id, actorId: row.actor_id,
      machineId: row.machine_id, turnId: row.turn_id, generation: row.generation, phase: row.phase, outcome: row.outcome,
      lessonIds: parseJson<string[]>(row.lesson_ids_json, []),
      lessonRevisions: parseJson<Array<{ lessonId: string; revision: number }>>(row.lesson_revisions_json, []),
      createdAt: row.created_at,
      ...(row.phase === 'delivered'
        ? { selectionTraceId: deliveredSelectionTraceId(row.trace_result_json), ...stepCountMetadata(row.trace_result_json) }
        : noMatchMetadata(row, row.trace_result_json))
    }));
    return { outcome: 'ok' as const, traces, nextOffset: rows.length > request.limit ? request.offset + request.limit : null };
  }

  private async transition(input: unknown, target: 'reviewed' | 'rejected', capability: 'lesson.review' | 'lesson.manage') {
    const request = CandidateMutation.parse(input); if (request.version !== 1) return { outcome: 'unsupported_version' as const };
    const binding = await this.writeBinding(request.binding, request.generation, capability); const fingerprint = requestFingerprint(request);
    const current = target === 'reviewed' ? 'pending' : 'reviewed'; const now = new Date().toISOString(); await this.writeBinding(request.binding, request.generation, capability);
    return this.options.db.transaction(() => {
      const replay = this.idempotent(request.requestId, binding, target, fingerprint); if (replay) return replay;
      const requireGeneration = target === 'reviewed';
      this.requireCandidate(request.candidateId, binding, request.expectedRevision, request.payloadHash, current, requireGeneration);
      const changed = requireGeneration
        ? sqliteRun(this.options.db, `UPDATE lesson_review_candidates SET status=?, revision=revision+1, updated_at=? WHERE candidate_id=? AND project_hash=? AND revision=? AND payload_hash=? AND generation=? AND status=?`, [target, now, request.candidateId, binding.projectHash, request.expectedRevision, request.payloadHash, binding.generation, current])
        : sqliteRun(this.options.db, `UPDATE lesson_review_candidates SET status=?, revision=revision+1, updated_at=? WHERE candidate_id=? AND project_hash=? AND revision=? AND payload_hash=? AND status=?`, [target, now, request.candidateId, binding.projectHash, request.expectedRevision, request.payloadHash, current]);
      if (changed.changes !== 1) throw new Error('candidate revision, generation, or status conflict');
      const result = candidateFromRow(sqliteGet<CandidateRow>(this.options.db, `SELECT * FROM lesson_review_candidates WHERE candidate_id = ?`, [request.candidateId])!); const response = { outcome: target, ...result }; this.remember(request.requestId, binding, target, fingerprint, response); return response;
    })();
  }

  private async readBinding(token: unknown, capability: VerifiedLessonHostBinding['capabilities'][number]) { const binding = await this.options.verifyBinding(token); this.assertBinding(binding, capability); return binding; }
  private async writeBinding(token: unknown, generation: number, capability: VerifiedLessonHostBinding['capabilities'][number]) { const binding = await this.readBinding(token, capability); if (binding.generation !== generation) throw new Error('binding generation mismatch'); return binding; }
  private assertBinding(binding: VerifiedLessonHostBinding, capability: string) { if (!Identifier.safeParse(binding.projectHash).success || !Identifier.safeParse(binding.actorId).success || !binding.capabilities.includes(capability as never)) throw new Error('untrusted or unauthorized host binding'); }
  /**
   * An update candidate carries the lesson it would replace as it is now, so a
   * reviewer compares current and proposed text regardless of list paging, and
   * sees when the target moved past the revision the proposal was made against.
   * A target this actor cannot read is reported unavailable, without content.
   */
  private withUpdateTarget<T extends { candidate: Candidate }>(binding: VerifiedLessonHostBinding, entry: T): T | (T & { updateTarget: Record<string, unknown> }) {
    const target = entry.candidate.updatesLesson;
    if (!target) return entry;
    const lesson = new LessonRepository(this.options.db).get(target.lessonId);
    // A lesson a runbook absorbed is switched off for good; its runbook is what to update.
    if (!lesson || lesson.projectHash !== binding.projectHash || lesson.absorbedInto || !this.canReadLesson(binding, target.lessonId)) {
      return { ...entry, updateTarget: { available: false, lessonId: target.lessonId } };
    }
    return { ...entry, updateTarget: { available: true, lessonId: lesson.lessonId, currentRevision: lesson.revision, name: lesson.name, trigger: lesson.trigger, steps: lesson.steps, failureModes: lesson.failureModes, scope: lesson.scope ?? null, validation: lesson.validation, reconsiderWhen: lesson.reconsiderWhen ?? null, validVersions: lesson.validVersions, recallEnabled: lesson.recallEnabled } };
  }
  private canWriteLesson(binding: VerifiedLessonHostBinding, lessonId: string): boolean { try { return new CanonicalMemoryAccessService(this.options.db).check({ projectHash: this.memoryHash(binding), canonicalType: 'lesson', canonicalId: lessonId, requesterActorId: binding.actorId, permission: 'write' }).allowed; } catch { return false; } }
  private canReadLesson(binding: VerifiedLessonHostBinding, lessonId: string): boolean { try { return new CanonicalMemoryAccessService(this.options.db).check({ projectHash: this.memoryHash(binding), canonicalType: 'lesson', canonicalId: lessonId, requesterActorId: binding.actorId, permission: 'read' }).allowed; } catch { return false; } }
  private assertSourceEvents(projectHash: string, ids: string[], sourceSessionIds?: string[]) { const rows = sqliteAll<{ id: string; session_id: string; metadata: string }>(this.options.db, `SELECT id, session_id, metadata FROM events WHERE id IN (${ids.map(() => '?').join(',')})`, ids); if (rows.length !== ids.length) throw new Error('source event refs are unavailable'); for (const row of rows) { const metadata = parseJson<Record<string, unknown>>(row.metadata, {}); if ((metadata.scope as { project?: { hash?: string } } | undefined)?.project?.hash !== projectHash) throw new Error('source event project mismatch'); } if (sourceSessionIds) { const expected = new Set(rows.map((row) => row.session_id)); if (sourceSessionIds.length !== expected.size || sourceSessionIds.some((id) => !expected.has(id))) throw new Error('source session refs do not match source events'); } }
  private insertCandidate(binding: VerifiedLessonHostBinding, evidenceKey: string, payloadHash: string, candidate: Candidate, expiresAt?: string) { return insertCandidateRow(this.options.db, { projectHash: binding.projectHash, evidenceKey, payloadHash, candidate, status: 'pending', generation: binding.generation, expiresAt }); }
  private requireCandidate(id: string, binding: VerifiedLessonHostBinding, revision: number, hash: string, status: CandidateStatus, requireGeneration: boolean) { const row = sqliteGet<CandidateRow>(this.options.db, `SELECT * FROM lesson_review_candidates WHERE candidate_id = ?`, [id]); if (!row || row.project_hash !== binding.projectHash || row.revision !== revision || row.payload_hash !== hash || row.status !== status || (requireGeneration && row.generation !== binding.generation)) throw new Error('candidate revision, generation, payload, or status conflict'); if (row.expires_at && row.expires_at <= new Date().toISOString()) { sqliteRun(this.options.db, `UPDATE lesson_review_candidates SET status='expired', revision=revision+1, updated_at=? WHERE candidate_id=?`, [new Date().toISOString(), id]); throw new Error('candidate has expired'); } return row; }
  private memoryHash(binding: VerifiedLessonHostBinding): string { return this.options.memoryProjectHash ?? binding.projectHash; }
  private now(): number { return this.options.now?.() ?? Date.now(); }
  private validRecallReplay(replay: unknown, binding: VerifiedLessonHostBinding): boolean { const body = replay as { lessons?: Array<{ lessonId?: string; revision?: number; injectionMode?: 'direct' | 'summary' | 'reference' }> }; if (!Array.isArray(body.lessons)) return false; const current = body.lessons.map((item) => typeof item.lessonId === 'string' ? new LessonRepository(this.options.db).get(item.lessonId) : undefined); if (current.some((lesson, index) => !lesson || lesson.revision !== body.lessons![index]!.revision)) return false; return this.validRecallSelection(current.map((lesson, index) => ({ lesson: lesson!, injectionMode: body.lessons![index]!.injectionMode ?? 'direct' })), binding); }
  private validRecallSelection(selection: Array<{ lesson: MemoryLesson; injectionMode: 'direct' | 'summary' | 'reference' }>, binding: VerifiedLessonHostBinding): boolean { const current = selection.map(({ lesson }) => new LessonRepository(this.options.db).get(lesson.lessonId)); if (current.some((lesson, index) => !lesson || lesson.projectHash !== binding.projectHash || lesson.revision !== selection[index]!.lesson.revision || !lesson.recallEnabled || !this.canReadLesson(binding, lesson.lessonId))) return false; const allowed = new CanonicalMemoryInjectionService(this.options.db).select({ projectHash: this.memoryHash(binding), actorId: binding.actorId, lane: 'prompt', candidates: current.map((lesson) => ({ canonicalType: 'lesson' as const, canonicalId: lesson!.lessonId, value: lesson! })) }).items; return allowed.length === selection.length && selection.every(({ lesson, injectionMode }) => allowed.some((item) => item.value.lessonId === lesson.lessonId && item.injectionMode === injectionMode)); }
  /**
   * The lesson an update proposal names must be in this project, readable by
   * this actor (an unreadable lesson is reported as absent, not as forbidden),
   * and still at the revision the proposer read.
   */
  private requireUpdateTarget(binding: VerifiedLessonHostBinding, target: { lessonId: string; revision: number }) {
    const row = sqliteGet<{ lesson_id: string; revision: number; absorbed_into: string | null }>(this.options.db, `SELECT lesson_id, revision, absorbed_into FROM memory_lessons WHERE lesson_id = ? AND project_hash = ?`, [target.lessonId, binding.projectHash]);
    if (!row || !this.canReadLesson(binding, target.lessonId)) throw codedError('updated lesson is not in this project', 'lesson_not_found');
    if (row.absorbed_into) throw codedError('updated lesson was absorbed into a runbook; update the runbook instead', 'lesson_not_found');
    if (row.revision !== target.revision) throw codedError('updated lesson changed since the proposal read it', 'lesson_revision_conflict');
    return row;
  }
  /** Revision CAS: replaces the reviewed fields, keeps the lesson id, recall state and accumulated provenance. */
  private applyLessonUpdate(binding: VerifiedLessonHostBinding, candidate: Candidate, target: { lessonId: string; revision: number }, now: string): string {
    this.requireUpdateTarget(binding, target);
    // Same rule as mem-lesson-save: replacing a lesson needs write on that lesson, not only lesson.manage.
    if (!this.canWriteLesson(binding, target.lessonId)) throw codedError('lesson write permission is required to replace it', 'permission_denied');
    const before = new LessonRepository(this.options.db).get(target.lessonId)!;
    const union = (left: readonly string[], right: readonly string[]) => [...new Set([...left, ...right])].slice(-100);
    const changed = sqliteRun(this.options.db, `UPDATE memory_lessons SET name = ?, trigger = ?, steps_json = ?, confidence = MAX(confidence, ?), source_session_ids = ?, source_event_ids = ?, failure_modes_json = ?, skill_candidate = ?, scope = ?, validation_json = ?, reconsider_when = ?, valid_versions_json = ?, revision = revision + 1, updated_at = ? WHERE lesson_id = ? AND project_hash = ? AND revision = ?`, [candidate.name, candidate.trigger, JSON.stringify(candidate.steps), candidate.confidence, JSON.stringify(union(before.sourceSessionIds, candidate.sourceSessionIds)), JSON.stringify(union(before.sourceEventIds, candidate.sourceEventIds)), JSON.stringify(candidate.failureModes), candidate.skillCandidate ? 1 : 0, candidate.scope, JSON.stringify(candidate.validation), candidate.reconsiderWhen, JSON.stringify(candidate.validVersions ?? []), now, target.lessonId, binding.projectHash, target.revision]);
    if (changed.changes !== 1) throw codedError('updated lesson changed since the proposal read it', 'lesson_revision_conflict');
    const after = new LessonRepository(this.options.db).get(target.lessonId)!;
    writeGovernanceAuditEntrySync(this.options.db, { operation: 'lesson_promote', actor: binding.actorId, projectHash: binding.projectHash, targetType: 'lesson', targetId: target.lessonId, beforeJson: lessonAuditSnapshot(before), afterJson: lessonAuditSnapshot(after), sourceEventIds: candidate.sourceEventIds });
    return target.lessonId;
  }
  private expireCandidates(projectHash: string) { sqliteRun(this.options.db, `UPDATE lesson_review_candidates SET status='expired', revision=revision+1, updated_at=? WHERE project_hash=? AND status IN ('pending','reviewed') AND expires_at IS NOT NULL AND expires_at <= ?`, [new Date().toISOString(), projectHash, new Date().toISOString()]); }
  private writeTrace(input: { traceId: string; requestId: string; binding: VerifiedLessonHostBinding; turnId?: string; phase: string; outcome: string; lessons: MemoryLesson[] }) { sqliteRun(this.options.db, `INSERT INTO lesson_host_traces (trace_id, project_hash, session_id, actor_id, machine_id, generation, turn_id, request_id, phase, outcome, lesson_ids_json, lesson_revisions_json, query_text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`, [input.traceId, input.binding.projectHash, input.binding.sessionId, input.binding.actorId, input.binding.machineId, input.binding.generation, input.turnId ?? null, input.requestId, input.phase, input.outcome, JSON.stringify(input.lessons.map((lesson) => lesson.lessonId)), JSON.stringify(input.lessons.map((lesson) => ({ lessonId: lesson.lessonId, revision: lesson.revision }))), new Date().toISOString()]); }
  private idempotent(requestId: string, binding: VerifiedLessonHostBinding, operation: string, fingerprint: string): unknown | null { const row = sqliteGet<{ operation: string; fingerprint: string; result_json: string }>(this.options.db, `SELECT operation, fingerprint, result_json FROM lesson_host_idempotency WHERE project_hash=? AND actor_id=? AND request_id=?`, [binding.projectHash, binding.actorId, requestId]); if (!row) return null; if (row.operation !== operation || row.fingerprint !== fingerprint) throw new Error('requestId payload conflict'); return parseJson(row.result_json, null); }
  private remember(requestId: string, binding: VerifiedLessonHostBinding, operation: string, fingerprint: string, result: unknown) { sqliteRun(this.options.db, `INSERT INTO lesson_host_idempotency (project_hash, actor_id, request_id, operation, fingerprint, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [binding.projectHash, binding.actorId, requestId, operation, fingerprint, JSON.stringify(result), new Date().toISOString()]); }
}

function lessonBody(lesson: MemoryLesson, injectionMode: 'direct' | 'summary' | 'reference' = 'direct') { if (injectionMode === 'reference') return { lessonId: lesson.lessonId, revision: lesson.revision, name: lesson.name, injectionMode }; if (injectionMode === 'summary') return { lessonId: lesson.lessonId, revision: lesson.revision, name: lesson.name, trigger: lesson.trigger, steps: lesson.steps.slice(0, 2), scope: lesson.scope, validation: lesson.validation, reconsiderWhen: lesson.reconsiderWhen, validVersions: lesson.validVersions, truncated: lesson.steps.length > 2 || lesson.failureModes.length > 0, detailReference: 'mem-lesson-get', injectionMode }; return { lessonId: lesson.lessonId, revision: lesson.revision, name: lesson.name, trigger: lesson.trigger, steps: lesson.steps, failureModes: lesson.failureModes, scope: lesson.scope, validation: lesson.validation, reconsiderWhen: lesson.reconsiderWhen, validVersions: lesson.validVersions, sourceSessionIds: lesson.sourceSessionIds, sourceEventIds: lesson.sourceEventIds, injectionMode }; }
export function createLessonHostService(options: LessonHostServiceOptions): LessonHostService { return new LessonHostService(options); }

/**
 * Stable host-only opening boundary. Desktop/Happy supplies the canonical
 * project path after its own IPC/auth checks; renderer/model DTOs never open a
 * store. The optional isolated root exists solely for fixture stores.
 */
export async function openLessonHostService(options: OpenLessonHostServiceOptions): Promise<OpenLessonHostServiceResult> {
  if (!isAbsolute(options.projectPath)) throw new Error('host projectPath must be absolute');
  const projectPath = normalizeProjectPath(options.projectPath);
  const memoryProjectHash = hashProjectPath(projectPath);
  if (options.isolatedStorageRoot !== undefined && !isAbsolute(options.isolatedStorageRoot)) throw new Error('isolatedStorageRoot must be absolute');
  const storagePath = options.isolatedStorageRoot ? join(options.isolatedStorageRoot, memoryProjectHash) : getProjectStoragePath(projectPath);
  let store: SQLiteEventStore;
  try {
    store = await openHostStore(() => new SQLiteEventStore(join(storagePath, 'events.sqlite')), owned => owned.close());
  } catch (error) {
    recordLessonHostStatus(storagePath, storeFailure(error) ?? 'open_failed');
    throw error;
  }
  recordLessonHostStatus(storagePath);
  return { projectHash: hashLessonProjectPath(projectPath), service: createLessonHostService({ db: store.getDatabase(), projectPath: options.projectPath, memoryProjectHash, lessonBlockMaxBytes: options.lessonBlockMaxBytes, verifyBinding: options.verifyBinding, eventStore: store }), close: async () => store.close() };
}
