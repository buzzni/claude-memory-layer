/**
 * Turns lessons pulled through Mongo sync into host review candidates.
 *
 * A pulled lesson was approved by a person on another machine, but no model or
 * local process may approve a lesson here: it enters the existing host review
 * queue (lesson_review_candidates) and becomes a lesson only when a person
 * approves it through the host UI. It never touches a local lesson. Identity is
 * the shared lesson id of `lesson export` (a hash of the name); the evidence key
 * adds a hash of the text, so a candidate the person rejected or that expired is
 * not proposed again, while a changed text is a new proposal.
 */
import { createHash } from 'crypto';

import type { LessonPullOutcome, MongoLessonSyncOptions, PulledSharedLesson } from '../core/mongo-sync-worker.js';
import { LessonRepository } from '../core/operations/lesson-repository.js';
import { serializeSharedLesson, sharedLessonId, toSharedLesson, type SharedLesson } from '../core/operations/lesson-share.js';
import type { SQLiteEventStore } from '../core/sqlite-event-store.js';
import { sqliteGet } from '../core/sqlite-wrapper.js';
import type { MemoryEvent, MemoryLesson } from '../core/types.js';
import { assertCandidateSafe, CandidatePayload, hashLessonCandidatePayload, insertCandidateRow, OPEN_CANDIDATE_CAP } from './lesson-host-service.js';

export const SYNCED_LESSON_EVIDENCE_PREFIX = 'mongo-sync-lesson';

type ProposalOutcome = Exclude<LessonPullOutcome, 'invalid'>;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function syncedLessonEvidenceKey(lesson: SharedLesson): string {
  return `${SYNCED_LESSON_EVIDENCE_PREFIX}:${lesson.id}:${sha256(serializeSharedLesson(lesson)).slice(0, 16)}`;
}

/** Shared ids of every lesson in the project, whatever its source class or recall state. */
async function localSharedIds(repository: LessonRepository, projectHash: string): Promise<Set<string>> {
  const ids = new Set<string>();
  for (let offset = 0; ; offset += 500) {
    const page: MemoryLesson[] = await repository.list({ projectHash, limit: 500, offset });
    for (const lesson of page) {
      ids.add(sharedLessonId(lesson.name));
      const shared = toSharedLesson(lesson);
      if ('lesson' in shared) ids.add(shared.lesson.id);
    }
    if (page.length < 500) return ids;
  }
}

/**
 * The candidate a host reviewer sees. The host contract requires scope, at
 * least one validation result and reconsider-when on every candidate, and
 * cites source events of this project; a lesson without them is `ineligible`.
 */
function toCandidate(lesson: SharedLesson, receipt: { eventId: string; sessionId: string }) {
  const parsed = CandidatePayload.safeParse({
    name: lesson.name,
    trigger: lesson.trigger,
    steps: lesson.steps,
    confidence: lesson.confidence,
    sourceSessionIds: [receipt.sessionId],
    sourceEventIds: [receipt.eventId],
    failureModes: lesson.failureModes,
    skillCandidate: lesson.skillCandidate,
    scope: lesson.scope,
    validation: lesson.validation,
    reconsiderWhen: lesson.reconsiderWhen,
    ...(lesson.validVersions.length > 0 ? { validVersions: lesson.validVersions } : {})
  });
  if (!parsed.success) return null;
  try {
    assertCandidateSafe(parsed.data);
  } catch {
    return null;
  }
  return parsed.data;
}

/**
 * The local event the candidate cites as evidence: which origin sent the
 * lesson. Approval checks that cited events exist in this project, and the
 * `mongoSync` marker labels the row as coming from another machine. Its id is
 * derived from the evidence key, so a retry finds the same row.
 */
function receiptEvent(projectHash: string, memoryProjectHash: string, evidenceKey: string, item: PulledSharedLesson): MemoryEvent {
  const { lesson, origin } = item;
  const key = `${SYNCED_LESSON_EVIDENCE_PREFIX}:${projectHash}:${evidenceKey}`;
  return {
    id: `${SYNCED_LESSON_EVIDENCE_PREFIX}-${sha256(key).slice(0, 32)}`,
    eventType: 'tool_observation',
    sessionId: `${SYNCED_LESSON_EVIDENCE_PREFIX}:${origin.instanceId}`,
    timestamp: new Date(),
    content: `Lesson "${lesson.name}" (shared id ${lesson.id}) was approved on another machine (instance ${origin.instanceId}) `
      + 'and arrived through Mongo sync. It waits in the lesson review queue and is not a lesson here until a person approves it.',
    canonicalKey: key,
    dedupeKey: key,
    metadata: {
      scope: { project: { hash: memoryProjectHash } },
      source: SYNCED_LESSON_EVIDENCE_PREFIX,
      evidenceKey,
      sharedLessonId: lesson.id,
      mongoSync: { originInstanceId: origin.instanceId, ...(origin.hostname ? { originHostname: origin.hostname } : {}) }
    }
  };
}

/** `memoryProjectHash`: scope of the shared memory store the receipt event joins; default: the lesson project. */
export function createSyncedLessonProposer(store: SQLiteEventStore, projectHash: string, memoryProjectHash: string = projectHash): MongoLessonSyncOptions['propose'] {
  return async (items) => {
    const db = store.getDatabase();
    const repository = new LessonRepository(db);
    const present = await localSharedIds(repository, projectHash);
    const exists = (sql: string, params: unknown[]) => sqliteGet<{ found: number }>(db, sql, params) !== undefined;
    const known = (evidenceKey: string) => exists(`SELECT 1 AS found FROM lesson_review_candidates WHERE project_hash = ? AND evidence_key = ?`, [projectHash, evidenceKey]);
    // Another version of the same lesson already waiting: approving both would collide on the name.
    const rivalOpen = (name: string) => exists(`SELECT 1 AS found FROM lesson_review_candidates WHERE project_hash = ? AND status IN ('pending','reviewed') AND json_extract(payload_json, '$.name') = ?`, [projectHash, name]);
    const openCount = () => sqliteGet<{ count: number }>(db, `SELECT COUNT(*) AS count FROM lesson_review_candidates WHERE project_hash = ? AND status IN ('pending','reviewed') AND (expires_at IS NULL OR expires_at > ?)`, [projectHash, new Date().toISOString()])!.count;

    const outcomes: ProposalOutcome[] = [];
    for (const item of items) {
      const evidenceKey = syncedLessonEvidenceKey(item.lesson);
      if (present.has(item.lesson.id) || repository.getByProjectAndName(projectHash, item.lesson.name)) {
        outcomes.push('present');
        continue;
      }
      if (known(evidenceKey) || rivalOpen(item.lesson.name)) {
        outcomes.push('already_proposed');
        continue;
      }
      const receipt = receiptEvent(projectHash, memoryProjectHash, evidenceKey, item);
      const candidate = toCandidate(item.lesson, { eventId: receipt.id, sessionId: receipt.sessionId });
      if (!candidate) {
        outcomes.push('ineligible');
        continue;
      }
      if (openCount() >= OPEN_CANDIDATE_CAP) {
        outcomes.push('queue_full');
        continue;
      }
      await store.importEvents([receipt]);
      if (!exists(`SELECT 1 AS found FROM events WHERE id = ?`, [receipt.id])) throw new Error('could not record the lesson sync receipt event');
      const outcome = db.transaction((): ProposalOutcome => {
        if (repository.getByProjectAndName(projectHash, candidate.name)) return 'present';
        if (known(evidenceKey) || rivalOpen(candidate.name)) return 'already_proposed';
        if (openCount() >= OPEN_CANDIDATE_CAP) return 'queue_full';
        // `reviewed`: the background review step is done (a person approved the lesson where it came from and it
        // passed the candidate safety check here). Only approveCandidate, a person's host UI action, makes a lesson.
        // Generation 0: no host worker created it; approval and rejection do not check the generation.
        insertCandidateRow(db, { projectHash, evidenceKey, payloadHash: hashLessonCandidatePayload(candidate), candidate, status: 'reviewed', generation: 0 });
        return 'proposed';
      }).immediate();
      outcomes.push(outcome);
    }
    return outcomes;
  };
}
