import { createHash, randomUUID } from 'crypto';
import { z } from 'zod';

import {
  sqliteAll,
  sqliteGet,
  sqliteRun,
  sqliteTransaction,
  toDateFromSQLite,
  type SQLiteDatabase
} from '../sqlite-wrapper.js';
import {
  CreatePerspectiveObservationInputSchema,
  DeletePerspectiveObservationInputSchema,
  ListPerspectiveObservationsBySourceInputSchema,
  PerspectiveObservationSchema,
  QueryPerspectiveObservationsInputSchema,
  type PerspectiveObservation
} from '../types.js';
import {
  sanitizeGovernanceAuditValue,
  writeGovernanceAuditEntry
} from './governance-audit.js';
import { listApprovedSourceIds } from './conflict-review.js';
import { VectorOutbox, type OutboxConfig } from '../vector-outbox.js';

export interface PerspectiveObservationRepositoryOptions {
  vectorOutbox?: false | VectorOutbox | Partial<OutboxConfig>;
}

interface PerspectiveObservationRow {
  observation_id: string;
  project_hash: string;
  observer_actor_id: string;
  observed_actor_id: string;
  session_id: string | null;
  level: string;
  content: string;
  confidence: number;
  source_event_ids_json: string;
  source_observation_ids_json: string;
  created_by: string;
  metadata_json: string | null;
  content_hash: string;
  source_hash: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

type ParsedObservationCreate = z.output<typeof CreatePerspectiveObservationInputSchema>;
type ParsedObservationQuery = z.output<typeof QueryPerspectiveObservationsInputSchema>;

type ObservationFilter = {
  clauses: string[];
  params: unknown[];
};

function projectHashToStorage(projectHash: string | undefined): string {
  return projectHash ?? '';
}

function projectHashFromStorage(projectHash: string): string | undefined {
  return projectHash.length > 0 ? projectHash : undefined;
}

function parseStringArray(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : [];
  } catch {
    return [];
  }
}

function parseJsonRecord(value: string | null): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeStoredString(value: string): string {
  const sanitized = sanitizeGovernanceAuditValue(value);
  return typeof sanitized === 'string' ? sanitized.trim() : String(value).trim();
}

function sanitizeStoredStringArray(values: string[]): string[] {
  return values.map(sanitizeStoredString).filter((value) => value.length > 0);
}

function sanitizeStoredRecord(value: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!value) return undefined;
  return sanitizeGovernanceAuditValue(value) as Record<string, unknown>;
}

function stableHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function evidenceHash(sourceEventIds: string[], sourceObservationIds: string[]): string {
  return stableHash({
    sourceEventIds: [...sourceEventIds].sort(),
    sourceObservationIds: [...sourceObservationIds].sort()
  });
}

function rowToObservation(row: PerspectiveObservationRow): PerspectiveObservation {
  return PerspectiveObservationSchema.parse({
    observationId: row.observation_id,
    projectHash: projectHashFromStorage(row.project_hash),
    observerActorId: row.observer_actor_id,
    observedActorId: row.observed_actor_id,
    sessionId: row.session_id ?? undefined,
    level: row.level,
    content: row.content,
    confidence: Number(row.confidence),
    sourceEventIds: parseStringArray(row.source_event_ids_json),
    sourceObservationIds: parseStringArray(row.source_observation_ids_json),
    createdBy: row.created_by,
    metadata: parseJsonRecord(row.metadata_json),
    createdAt: toDateFromSQLite(row.created_at),
    updatedAt: toDateFromSQLite(row.updated_at),
    deletedAt: row.deleted_at ? toDateFromSQLite(row.deleted_at) : undefined
  });
}

function sanitizedObservationSnapshot(observation: PerspectiveObservation): Record<string, unknown> {
  return sanitizeGovernanceAuditValue({
    observationId: observation.observationId,
    projectHash: observation.projectHash,
    observerActorId: observation.observerActorId,
    observedActorId: observation.observedActorId,
    sessionId: observation.sessionId,
    level: observation.level,
    content: observation.content,
    confidence: observation.confidence,
    sourceEventIds: observation.sourceEventIds,
    sourceObservationIds: observation.sourceObservationIds,
    createdBy: observation.createdBy,
    metadata: observation.metadata,
    createdAt: observation.createdAt.toISOString(),
    updatedAt: observation.updatedAt.toISOString(),
    deletedAt: observation.deletedAt?.toISOString()
  }) as Record<string, unknown>;
}

function queryScore(observation: PerspectiveObservation, terms: string[]): number {
  if (terms.length === 0) return 0;
  const haystack = [observation.content, observation.level, observation.sessionId ?? ''].join(' ').toLowerCase();
  return terms.reduce((score, term) => score + (haystack.includes(term) ? 1 : 0), 0);
}

function columnName(name: string, alias?: string): string {
  return alias ? `${alias}.${name}` : name;
}

function buildObservationFilter(parsed: ParsedObservationQuery, alias?: string): ObservationFilter {
  const clauses = [`${columnName('project_hash', alias)} = ?`];
  const params: unknown[] = [projectHashToStorage(parsed.projectHash)];

  if (parsed.observerActorId) {
    clauses.push(`${columnName('observer_actor_id', alias)} = ?`);
    params.push(parsed.observerActorId);
  }
  if (parsed.observedActorId) {
    clauses.push(`${columnName('observed_actor_id', alias)} = ?`);
    params.push(parsed.observedActorId);
  }
  if (parsed.sessionId) {
    clauses.push(`(${columnName('session_id', alias)} = ? OR ${columnName('session_id', alias)} IS NULL)`);
    params.push(parsed.sessionId);
  }
  if (parsed.levels && parsed.levels.length > 0) {
    clauses.push(`${columnName('level', alias)} IN (${parsed.levels.map(() => '?').join(', ')})`);
    params.push(...parsed.levels);
  }
  if (!parsed.includeDeleted) {
    clauses.push(`${columnName('deleted_at', alias)} IS NULL`);
  }

  return { clauses, params };
}

function buildObservationFtsQuery(query: string): string {
  return query
    .replace(/['"(){}[\]^~*?:\\/-]/g, ' ')
    .split(/\s+/)
    .map((term) => term.trim())
    .filter((term) => term.length > 0)
    .slice(0, 32)
    .map((term) => `"${term.replace(/"/g, '""')}"*`)
    .join(' OR ');
}

function isFtsUnavailableError(error: unknown): boolean {
  const message = String(error instanceof Error ? error.message : error).toLowerCase();
  return message.includes('no such table: perspective_observations_fts')
    || message.includes('no such column: perspective_observations_fts')
    || message.includes('unable to use function match')
    || message.includes('malformed match expression');
}

export class PerspectiveObservationRepository {
  private vectorOutbox: VectorOutbox | null = null;
  private readonly vectorOutboxOption: PerspectiveObservationRepositoryOptions['vectorOutbox'];

  constructor(
    private readonly db: SQLiteDatabase,
    options: PerspectiveObservationRepositoryOptions = {}
  ) {
    this.vectorOutboxOption = options.vectorOutbox;
    if (options.vectorOutbox instanceof VectorOutbox) {
      this.vectorOutbox = options.vectorOutbox;
    }
  }

  private getVectorOutbox(): VectorOutbox | null {
    const option = this.vectorOutboxOption;
    if (option === false) return null;
    if (option instanceof VectorOutbox) {
      this.vectorOutbox = option;
      return option;
    }
    if (!this.vectorOutbox) {
      this.vectorOutbox = new VectorOutbox(this.db, option ?? {});
    }
    return this.vectorOutbox;
  }

  private enqueueObservationSync(observationId: string): void {
    const outbox = this.getVectorOutbox();
    if (!outbox) return;
    outbox.enqueueSync('perspective_observation', observationId);
  }

  async create(input: unknown): Promise<PerspectiveObservation> {
    const parsed = CreatePerspectiveObservationInputSchema.parse(input);
    const projectHash = projectHashToStorage(parsed.projectHash);
    const observerActorId = sanitizeStoredString(parsed.observerActorId);
    const observedActorId = sanitizeStoredString(parsed.observedActorId);
    const sessionId = parsed.sessionId ? sanitizeStoredString(parsed.sessionId) : undefined;
    const content = sanitizeStoredString(parsed.content);
    const sourceEventIds = sanitizeStoredStringArray(parsed.sourceEventIds);
    const sourceObservationIds = sanitizeStoredStringArray(parsed.sourceObservationIds);
    const createdBy = parsed.createdBy;
    const actor = parsed.actor ? sanitizeStoredString(parsed.actor) : undefined;
    const now = new Date().toISOString();
    const observationId = parsed.observationId ?? randomUUID();
    const contentHash = stableHash(content);
    const sourceHash = evidenceHash(sourceEventIds, sourceObservationIds);
    const metadata = sanitizeStoredRecord(parsed.metadata);

    let saved: PerspectiveObservation | null = null;
    const transaction = this.db.transaction(() => {
      sqliteRun(
        this.db,
        `INSERT INTO perspective_observations (
        observation_id, project_hash, observer_actor_id, observed_actor_id, session_id,
        level, content, confidence, source_event_ids_json, source_observation_ids_json,
        created_by, metadata_json, content_hash, source_hash, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(project_hash, observer_actor_id, observed_actor_id, level, content_hash, source_hash)
      DO UPDATE SET
        confidence = excluded.confidence,
        session_id = excluded.session_id,
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at,
        deleted_at = NULL`,
        [
          observationId,
          projectHash,
          observerActorId,
          observedActorId,
          sessionId ?? null,
          parsed.level,
          content,
          parsed.confidence,
          JSON.stringify(sourceEventIds),
          JSON.stringify(sourceObservationIds),
          createdBy,
          metadata ? JSON.stringify(metadata) : null,
          contentHash,
          sourceHash,
          now,
          now
        ]
      );

      saved = this.getByUnique(
        projectHash,
        observerActorId,
        observedActorId,
        parsed.level,
        contentHash,
        sourceHash
      );
      if (!saved) throw new Error('perspective observation was not saved');
      this.enqueueObservationSync(saved.observationId);
    });
    transaction();

    const savedObservation = saved;
    if (!savedObservation) throw new Error('perspective observation was not saved');
    await this.writeCreateAudit({ ...parsed, observerActorId, observedActorId, sessionId, content, sourceEventIds, sourceObservationIds, createdBy, actor, metadata }, savedObservation);
    return savedObservation;
  }

  async query(input: unknown, options: { preferApproved?: boolean } = {}): Promise<PerspectiveObservation[]> {
    const parsed = QueryPerspectiveObservationsInputSchema.parse(input);
    const { projectHash, observerActorId, observedActorId, sessionId } = parsed;
    if (options.preferApproved && parsed.query && !parsed.includeDeleted && projectHash && observerActorId && observedActorId) {
      // Keep decision validity and search results on the same read snapshot.
      return sqliteTransaction(this.db, () => {
        const approvedIds = listApprovedSourceIds(this.db, { projectHash, observerActorId, observedActorId, sessionId });
        return this.queryParsed(parsed, approvedIds);
      });
    }
    return this.queryParsed(parsed, []);
  }

  private queryParsed(parsed: ParsedObservationQuery, approvedIds: string[]): PerspectiveObservation[] {
    if (parsed.query) {
      const ftsQuery = buildObservationFtsQuery(parsed.query);
      if (ftsQuery) {
        const ftsResult = this.queryWithFts(parsed, ftsQuery, approvedIds);
        if (ftsResult) return ftsResult;
      }
    }

    return this.queryWithPrefetch(parsed, approvedIds);
  }

  private queryWithFts(parsed: ParsedObservationQuery, ftsQuery: string, approvedIds: string[]): PerspectiveObservation[] | null {
    const filter = buildObservationFilter(parsed, 'po');
    const approvedOrder = approvedIds.length
      ? '(po.observation_id IN (SELECT value FROM json_each(?))) DESC, '
      : '';
    try {
      const rows = sqliteAll<PerspectiveObservationRow>(
        this.db,
        `SELECT po.*
         FROM perspective_observations_fts fts
         JOIN perspective_observations po ON po.rowid = fts.rowid
         WHERE perspective_observations_fts MATCH ?
           AND ${filter.clauses.join(' AND ')}
         ORDER BY fts.rank, ${approvedOrder}po.confidence DESC, po.updated_at DESC
         LIMIT ?`,
        [ftsQuery, ...filter.params, ...(approvedIds.length ? [JSON.stringify(approvedIds)] : []), parsed.limit]
      );
      return rows.map(rowToObservation);
    } catch (error) {
      if (isFtsUnavailableError(error)) return null;
      throw error;
    }
  }

  private queryWithPrefetch(parsed: ParsedObservationQuery, approvedIds: string[]): PerspectiveObservation[] {
    const filter = buildObservationFilter(parsed);
    const rowLimit = parsed.query ? Math.min(parsed.limit * 5, 500) : parsed.limit;
    const rows = sqliteAll<PerspectiveObservationRow>(
      this.db,
      `SELECT * FROM perspective_observations
       WHERE ${filter.clauses.join(' AND ')}
       ORDER BY confidence DESC, updated_at DESC
       LIMIT ?`,
      [...filter.params, rowLimit]
    );
    const terms = parsed.query
      ? parsed.query.toLowerCase().split(/\s+/).map((term) => term.trim()).filter(Boolean)
      : [];
    const approved = new Set(approvedIds);
    const scoreRow = (row: PerspectiveObservationRow) => {
      const observation = rowToObservation(row);
      const score = queryScore(observation, terms);
      return { observation, score, preferred: score > 0 && approved.has(row.observation_id) ? 1 : 0 };
    };
    const candidates = rows.map(scoreRow);
    if (approved.size) {
      // Preserve the confidence window and recover only approved rows it missed.
      const prefetched = new Set(rows.map(row => row.observation_id));
      const missingIds = approvedIds.filter(id => !prefetched.has(id));
      if (missingIds.length) {
        const extraRows = sqliteAll<PerspectiveObservationRow>(
          this.db,
          `SELECT po.* FROM json_each(?) AS ids
           CROSS JOIN perspective_observations AS po ON po.observation_id = ids.value
           WHERE ${filter.clauses.join(' AND ')}`,
          [JSON.stringify(missingIds), ...filter.params]
        );
        for (const row of extraRows) {
          const item = scoreRow(row);
          if (item.score > 0) candidates.push(item);
        }
      }
    }
    return candidates
      .sort((a, b) => b.score - a.score || b.preferred - a.preferred
        || b.observation.confidence - a.observation.confidence
        || b.observation.updatedAt.getTime() - a.observation.updatedAt.getTime())
      .slice(0, parsed.limit)
      .map((item) => item.observation);
  }

  async listBySourceEvent(input: unknown): Promise<PerspectiveObservation[]> {
    const parsed = ListPerspectiveObservationsBySourceInputSchema.parse(input);
    const rows = sqliteAll<PerspectiveObservationRow>(
      this.db,
      `SELECT * FROM perspective_observations
       WHERE project_hash = ?
         AND deleted_at IS NULL
         AND EXISTS (
           SELECT 1
           FROM json_each(perspective_observations.source_event_ids_json)
           WHERE json_each.value = ?
         )
       ORDER BY confidence DESC, updated_at DESC
       LIMIT ?`,
      [projectHashToStorage(parsed.projectHash), parsed.sourceEventId, parsed.limit]
    );
    return rows.map(rowToObservation);
  }

  async deleteSoft(input: unknown): Promise<PerspectiveObservation> {
    const parsed = DeletePerspectiveObservationInputSchema.parse(input);
    const projectHash = projectHashToStorage(parsed.projectHash);
    const before = this.get(projectHash, parsed.observationId);
    if (!before) throw new Error('perspective observation not found');
    const deletedAt = new Date().toISOString();
    sqliteRun(
      this.db,
      `UPDATE perspective_observations
       SET deleted_at = ?, updated_at = ?
       WHERE project_hash = ? AND observation_id = ?`,
      [deletedAt, deletedAt, projectHash, parsed.observationId]
    );
    const after = this.get(projectHash, parsed.observationId);
    if (!after) throw new Error('perspective observation not found after delete');
    await writeGovernanceAuditEntry(this.db, {
      operation: 'perspective_observation_delete',
      actor: parsed.actor,
      projectHash: parsed.projectHash,
      targetType: 'perspective_observation',
      targetId: parsed.observationId,
      beforeJson: sanitizedObservationSnapshot(before),
      afterJson: sanitizedObservationSnapshot(after),
      sourceEventIds: after.sourceEventIds
    });
    return after;
  }

  get(projectHash: string, observationId: string): PerspectiveObservation | null {
    const row = sqliteGet<PerspectiveObservationRow>(
      this.db,
      `SELECT * FROM perspective_observations WHERE project_hash = ? AND observation_id = ?`,
      [projectHash, observationId]
    );
    return row ? rowToObservation(row) : null;
  }

  private getByUnique(
    projectHash: string,
    observerActorId: string,
    observedActorId: string,
    level: string,
    contentHash: string,
    sourceHash: string
  ): PerspectiveObservation | null {
    const row = sqliteGet<PerspectiveObservationRow>(
      this.db,
      `SELECT * FROM perspective_observations
       WHERE project_hash = ? AND observer_actor_id = ? AND observed_actor_id = ?
         AND level = ? AND content_hash = ? AND source_hash = ?`,
      [projectHash, observerActorId, observedActorId, level, contentHash, sourceHash]
    );
    return row ? rowToObservation(row) : null;
  }

  private async writeCreateAudit(
    parsed: ParsedObservationCreate,
    after: PerspectiveObservation
  ): Promise<void> {
    await writeGovernanceAuditEntry(this.db, {
      operation: 'perspective_observation_create',
      actor: parsed.actor ?? parsed.createdBy,
      projectHash: parsed.projectHash,
      targetType: 'perspective_observation',
      targetId: after.observationId,
      afterJson: sanitizedObservationSnapshot(after),
      sourceEventIds: parsed.sourceEventIds
    });
  }
}
