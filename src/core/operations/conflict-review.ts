import { z } from 'zod';
import { sqliteAll, sqliteGet, sqliteTransaction, type SQLiteDatabase } from '../sqlite-wrapper.js';
import { writeGovernanceAuditEntrySync } from './governance-audit.js';

type Decision = 'pending' | 'approved' | 'dismissed';

interface ReviewInput {
  projectHash: string;
  conflictId: string;
  decision?: Decision;
  sourceId?: string;
  expectedRevision?: string;
  apply?: boolean;
}

// Only a direct, live observation of the same actor pair can support a decision.
const sourcePredicate = `
  source.project_hash = perspective_observations.project_hash
  AND source.observer_actor_id = perspective_observations.observer_actor_id
  AND source.observed_actor_id = perspective_observations.observed_actor_id
  AND source.deleted_at IS NULL AND source.level <> 'contradiction'
  AND source.observation_id IN (
    SELECT value FROM json_each(CASE WHEN json_valid(perspective_observations.source_observation_ids_json)
      THEN perspective_observations.source_observation_ids_json ELSE '[]' END)
    WHERE type = 'text' AND typeof(key) = 'integer'
  )`;

// The append-only decision is independent of consolidation, which replaces observation metadata.
const latest = `FROM memory_governance_audit AS review
  WHERE review.project_hash = perspective_observations.project_hash
    AND review.target_type = 'perspective_observation'
    AND review.target_id = perspective_observations.observation_id
    AND review.operation = 'perspective_review'
  ORDER BY review.rowid DESC LIMIT 1`;

const approvedSourceId = `CASE WHEN json_valid(review.after_json) THEN
  CASE WHEN json_extract(review.after_json, '$.decision') = 'approved'
    THEN json_extract(review.after_json, '$.sourceId') END
END`;

function hasReviewAudit(db: SQLiteDatabase): boolean {
  return !!sqliteGet(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_governance_audit'");
}

export function conflictStatusSql(db: SQLiteDatabase): string {
  if (!hasReviewAudit(db)) {
    return "'pending'";
  }
  return `COALESCE((SELECT CASE
    WHEN NOT json_valid(review.after_json) THEN 'pending'
    WHEN json_extract(review.after_json, '$.decision') = 'dismissed' THEN 'dismissed'
    WHEN EXISTS (
      SELECT 1 FROM perspective_observations AS source WHERE ${sourcePredicate}
        AND source.observation_id = (${approvedSourceId})
    ) THEN 'approved'
    ELSE 'pending' END ${latest}), 'pending')`;
}

export function approvedSourceQuery(db: SQLiteDatabase, scope: {
  projectHash: string;
  observerActorId: string;
  observedActorId: string;
  sessionId?: string;
}): { sql: string; params: string[] } | undefined {
  if (!hasReviewAudit(db)) return undefined;
  const { projectHash, observerActorId, observedActorId, sessionId } = scope;
  // Drive the query from reviewed conflicts only, using the project/operation index.
  // Keep IDs in SQLite so a large review history never becomes a JSON parameter.
  return {
    sql: `SELECT source.observation_id
      FROM memory_governance_audit AS review
      JOIN perspective_observations ON perspective_observations.observation_id = review.target_id
      JOIN perspective_observations AS source ON source.observation_id = (${approvedSourceId}) AND ${sourcePredicate}
      WHERE review.rowid IN (
        SELECT MAX(rowid) FROM memory_governance_audit
        WHERE project_hash = ? AND operation = 'perspective_review' AND target_type = 'perspective_observation'
        GROUP BY target_id
      ) AND perspective_observations.project_hash = review.project_hash
        AND perspective_observations.observer_actor_id = ?
        AND perspective_observations.observed_actor_id = ?
        AND perspective_observations.level = 'contradiction'
        AND perspective_observations.deleted_at IS NULL
        ${sessionId ? `AND (perspective_observations.session_id = ? OR perspective_observations.session_id IS NULL)
                       AND (source.session_id = ? OR source.session_id IS NULL)` : ''}`,
    params: [projectHash, observerActorId, observedActorId, ...(sessionId ? [sessionId, sessionId] : [])]
  };
}

export function reviewConflict(db: SQLiteDatabase, input: ReviewInput) {
  const { projectHash, conflictId, decision, sourceId, apply } = input;
  if (!projectHash || !z.string().uuid().safeParse(conflictId).success) throw new Error('Invalid project or conflict ID');
  if (sourceId !== undefined && !z.string().uuid().safeParse(sourceId).success) throw new Error('Invalid observation ID');
  if (apply && (!decision || !input.expectedRevision)) throw new Error('Preview first and specify a decision and --expect');
  if ((decision === 'approved') !== (sourceId !== undefined)) throw new Error('Approval requires one source ID');

  return sqliteTransaction(db, () => {
    const statusSql = conflictStatusSql(db);
    const where = "project_hash = ? AND observation_id = ? AND level = 'contradiction' AND deleted_at IS NULL";
    const conflict = sqliteGet<{ status: Decision; content: string }>(db,
      `SELECT ${statusSql} AS status, content FROM perspective_observations WHERE ${where}`,
      [projectHash, conflictId]);
    if (!conflict) throw new Error('Active contradiction not found in this project');
    const last = sqliteGet<{ revision: string; approvedId: string | null }>(db,
      `SELECT entry.audit_id AS revision, CASE WHEN json_valid(entry.after_json)
        THEN json_extract(entry.after_json, '$.sourceId') END AS approvedId
       FROM perspective_observations JOIN memory_governance_audit AS entry
         ON entry.rowid = (SELECT review.rowid ${latest}) WHERE perspective_observations.project_hash = ?
         AND perspective_observations.observation_id = ?`, [projectHash, conflictId]);
    const revision = last?.revision ?? 'initial';
    if (input.expectedRevision !== undefined && input.expectedRevision !== revision) {
      throw new Error('Review changed. Preview the conflict again.');
    }
    const sources = sqliteAll<{ id: string; content: string }>(db,
      `SELECT source.observation_id AS id, source.content FROM perspective_observations
       JOIN perspective_observations AS source ON ${sourcePredicate}
       WHERE perspective_observations.project_hash = ? AND perspective_observations.observation_id = ?
       ORDER BY source.observation_id LIMIT 51`, [projectHash, conflictId]);
    if (sources.some(source => !z.string().uuid().safeParse(source.id).success)) {
      throw new Error('Invalid linked observation ID');
    }
    if (sources.length > 50) throw new Error('Too many linked observations for a single review');
    if (decision === 'approved' && !sources.some(source => source.id === sourceId)) {
      throw new Error('Choose a visible linked observation from this project and actor pair');
    }
    const current = { decision: conflict.status, sourceId: conflict.status === 'approved' ? last?.approvedId : undefined };
    const proposed = decision ? { decision, sourceId } : current;
    if (decision && conflict.status !== 'pending' && decision !== 'pending') {
      throw new Error('Reopen this review before making another decision');
    }
    if (decision === 'pending' && conflict.status === 'pending') throw new Error('Review is already pending');
    const entry = apply ? writeGovernanceAuditEntrySync(db, {
      operation: 'perspective_review', projectHash, actor: 'local-cli',
      targetType: 'perspective_observation', targetId: conflictId, beforeJson: current, afterJson: proposed
    }) : undefined;
    return { conflictId, revision: entry?.auditId ?? revision, applied: !!entry,
      current: entry ? proposed : current, proposed, content: conflict.content, sources };
  });
}
