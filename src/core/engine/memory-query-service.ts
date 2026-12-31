import type {
  CoreMemoryBlock,
  MemoryEvent,
  MemoryLesson,
  OutboxStats,
  OutboxStatsOptions,
  OutboxRecoveryOptions,
  OutboxRecoveryResult,
  ProjectScopeRepairOptions,
  ProjectScopeRepairResult
} from '../types.js';
import type { DeleteSessionEventsOptions, DerivationLiveness, RecentEventsReadOptions } from '../sqlite-event-store.js';
import type { SQLiteDatabase } from '../sqlite-wrapper.js';
import type { VectorOptimizeOptions, VectorOptimizeResult, VectorPhysicalHealth } from '../vector-store.js';
import { LessonRepository } from '../operations/lesson-repository.js';
import { readSessionStartLessonUsage, type SessionStartLessonUsage } from '../lesson-follow-through.js';
import { CoreMemoryBlockRepository } from '../operations/core-memory-block-repository.js';
import {
  CanonicalMemoryInjectionService,
  type CanonicalMemoryInjection
} from '../operations/canonical-memory-injection-service.js';

interface RankedKeywordResult {
  event: MemoryEvent;
  rank: number;
}

export interface GraduatedEvidenceResult extends RankedKeywordResult {
  level: string;
  accessCount: number;
}

export interface MemorySessionTurn {
  turnId: string;
  events: MemoryEvent[];
  startedAt: Date;
  promptPreview: string;
  eventCount: number;
  toolCount: number;
  hasResponse: boolean;
}

export type MemoryOutboxStats = OutboxStats;

export interface MemoryStats {
  totalEvents: number;
  vectorCount: number;
  levelStats: Array<{ level: string; count: number }>;
}

interface QueryStore {
  keywordSearch(query: string, topK: number, options?: { includeToolObservations?: boolean; excludeSessionId?: string }): Promise<RankedKeywordResult[]>;
  searchGraduatedEvidence?(query: string, limit: number, options?: { excludeSessionId?: string }): Promise<GraduatedEvidenceResult[]>;
  getEvent(id: string): Promise<MemoryEvent | null>;
  getSessionEvents(sessionId: string): Promise<MemoryEvent[]>;
  getRecentEvents(limit: number, options?: RecentEventsReadOptions): Promise<MemoryEvent[]>;
  countEvents?(): Promise<number>;
  /** Present on the SQLite store; lessons live outside the events table. */
  getDatabase?(): SQLiteDatabase;
}

interface QueryMaintenanceStore extends QueryStore {
  rebuildFtsIndex(): Promise<number>;
  getOutboxStats(options?: OutboxStatsOptions): Promise<MemoryOutboxStats>;
  recoverStuckOutboxItems(options?: OutboxRecoveryOptions): Promise<OutboxRecoveryResult>;
  repairLegacyProjectScope(options?: ProjectScopeRepairOptions): Promise<ProjectScopeRepairResult>;
  getEventsByLevel(level: string, options?: { limit?: number; offset?: number }): Promise<MemoryEvent[]>;
  getEventLevel(eventId: string): Promise<string | null>;
  getSessionTurns(sessionId: string, options?: { limit?: number; offset?: number }): Promise<MemorySessionTurn[]>;
  getEventsByTurn(turnId: string, options?: { sessionId?: string }): Promise<MemoryEvent[]>;
  getEventByCitationId(citationId: string): Promise<MemoryEvent | null>;
  getEventsAfter(sinceIso: string): Promise<MemoryEvent[]>;
  getEventTypeCounts(): Promise<Array<{ eventType: string; count: number }>>;
  getDistinctSessionCount(): Promise<number>;
  getDailyEventCounts(sinceIso: string): Promise<Array<{ day: string; total: number; prompts: number; responses: number; tools: number }>>;
  countSessionTurns(sessionId: string): Promise<number>;
  backfillTurnIds(): Promise<number>;
  deleteSessionEventsWithIds(sessionId: string, options?: DeleteSessionEventsOptions): Promise<{ deleted: number; eventIds: string[] }>;
  hasSessionUserPrompt(sessionId: string, contents: readonly string[]): Promise<boolean>;
  getDerivationLiveness(projectHash?: string): Promise<DerivationLiveness>;
}

interface MemoryQueryServiceDeps {
  vectorStore: {
    count(): Promise<number>;
    countAll?(): Promise<number>;
    getPhysicalHealth(logicalVectorCount?: number): Promise<VectorPhysicalHealth>;
    optimizeAll(options?: VectorOptimizeOptions): Promise<VectorOptimizeResult>;
    createReadSmokeVerifier?(): Promise<() => Promise<boolean>>;
    persistOptimizeResult?(result: VectorOptimizeResult): void;
    deleteEvents?(eventIds: readonly string[]): Promise<void>;
  };
  graduation: { getStats(): Promise<Array<{ level: string; count: number }>> };
}

function normalizeRelativeFtsScores(results: RankedKeywordResult[]): Array<{ event: MemoryEvent; score: number }> {
  // FTS5/BM25 ranks are ordered ascending: the smallest value is the best.
  // Normalize best->1 and worst->0. The previous formula inverted this and
  // filtered exact matches while retaining the weakest tail results.
  const bestRank = Math.min(...results.map((r) => r.rank));
  const worstRank = Math.max(...results.map((r) => r.rank));
  const rankRange = worstRank - bestRank;

  return results.map((r) => ({
    event: r.event,
    score: rankRange === 0 ? 1 : 1 - (r.rank - bestRank) / rankRange
  }));
}

// bm25 magnitude that maps to 0.5. Calibrated on hook query traces from three
// project stores (4k-14k events): single common-token hits sit at p50 3.6-5.5,
// identifier hits at p50 26-177. See the PR that introduced the experiment.
const FTS_ABSOLUTE_HALF_SCORE_RANK = 15;

const absoluteFtsScoreEnabled = () => process.env.CLAUDE_MEMORY_FTS_ABSOLUTE_SCORE_EXPERIMENT === 'true';

function normalizeAbsoluteFtsScores(results: RankedKeywordResult[]): Array<{ event: MemoryEvent; score: number }> {
  // Score each hit from its own bm25 magnitude so a lone weak match no longer
  // inherits 1.0 from being first. x/(x+k) never reaches 1 and keeps order
  // across the heavy tail of long prompts.
  return results.map((r) => ({ event: r.event, score: -r.rank / (-r.rank + FTS_ABSOLUTE_HALF_SCORE_RANK) }));
}

/**
 * Thin-core query service for lightweight read and maintenance paths.
 *
 * Higher-level retrieval orchestration lives in RetrievalOrchestrator;
 * this service keeps storage-backed read models and maintenance delegates separate.
 */
export class MemoryQueryService {
  constructor(
    private readonly initialize: () => Promise<void>,
    private readonly queryStore: QueryStore,
    private readonly deps?: MemoryQueryServiceDeps
  ) {}

  /**
   * Curated lessons for prompt injection.
   *
   * Lessons are stored outside the events table, so they never appear in
   * semantic or keyword retrieval. Without this lookup the whole lesson feature
   * is write-only: an agent can save runbooks that nothing will ever surface.
   */
  async listProjectLessons(projectHash: string, limit = 25): Promise<MemoryLesson[]> {
    await this.initialize();
    const db = this.queryStore.getDatabase?.();
    if (!db || !projectHash) return [];
    try {
      return await new LessonRepository(db).list({ projectHash, limit });
    } catch {
      // Lesson retrieval is supplementary: never fail a prompt over it.
      return [];
    }
  }

  /** Session-start lesson listings and engagement since `since`, by lesson id. */
  async getSessionStartLessonUsage(since: Date): Promise<Map<string, SessionStartLessonUsage>> {
    await this.initialize();
    const db = this.queryStore.getDatabase?.();
    if (!db) return new Map();
    try {
      return readSessionStartLessonUsage(db, since);
    } catch {
      // Ordering signal only: an older store without the typed columns keeps
      // the recency order.
      return new Map();
    }
  }

  async listProjectLessonInjections(
    projectHash: string,
    actorId: string | undefined,
    _limit = 25,
    options: { versionConditional?: boolean; memoryProjectHash?: string } = {}
  ): Promise<CanonicalMemoryInjection<MemoryLesson>[]> {
    await this.initialize();
    const db = this.queryStore.getDatabase?.();
    if (!db || !projectHash) return [];
    try {
      const repository = new LessonRepository(db);
      const lessons: MemoryLesson[] = [];
      for (let offset = 0; ; offset += 500) {
        const page = await repository.list({ projectHash, limit: 500, offset });
        lessons.push(...page);
        if (page.length < 500) break;
      }
      return new CanonicalMemoryInjectionService(db).select({
        projectHash: options.memoryProjectHash ?? projectHash,
        actorId,
        lane: 'prompt',
        versionConditional: options.versionConditional,
        candidates: lessons.map((lesson) => ({
          canonicalType: 'lesson',
          canonicalId: lesson.lessonId,
          value: lesson
        }))
      }).items;
    } catch {
      // Injection is supplementary: a missing actor in an enforcement mode
      // must fail closed without breaking the surrounding hook.
      return [];
    }
  }

  /** Lessons that absorbed others (consolidated runbooks). */
  async listProjectRunbookIds(projectHash: string): Promise<string[]> {
    await this.initialize();
    const db = this.queryStore.getDatabase?.();
    if (!db || !projectHash) return [];
    return new LessonRepository(db).listRunbookIds(projectHash);
  }

  /**
   * Core memory blocks (project/user) for legacy unconditional session-start
   * injection. Stored outside the events table, same reasoning as lessons:
   * without this lookup, agent self-edits via mem-core-block-update would
   * never resurface anywhere.
   */
  async getCoreMemoryBlocks(projectHash: string): Promise<CoreMemoryBlock[]> {
    await this.initialize();
    const db = this.queryStore.getDatabase?.();
    if (!db || !projectHash) return [];
    try {
      return await new CoreMemoryBlockRepository(db).listByProject(projectHash);
    } catch {
      // Core memory block injection is supplementary: never fail a prompt over it.
      return [];
    }
  }

  async getCoreMemoryBlockInjections(
    projectHash: string,
    actorId: string | undefined
  ): Promise<CanonicalMemoryInjection<CoreMemoryBlock>[]> {
    await this.initialize();
    const db = this.queryStore.getDatabase?.();
    if (!db || !projectHash) return [];
    try {
      const blocks = await new CoreMemoryBlockRepository(db).listByProject(projectHash);
      return new CanonicalMemoryInjectionService(db).select({
        projectHash,
        actorId,
        lane: 'session_start',
        candidates: blocks.map((block) => ({
          canonicalType: 'core_memory_block',
          canonicalId: block.blockKey,
          value: block
        }))
      }).items;
    } catch {
      // Same fail-closed hook behavior as curated lessons above.
      return [];
    }
  }

  async keywordSearch(
    query: string,
    options?: { topK?: number; minScore?: number; includeToolObservations?: boolean; excludeSessionId?: string }
  ): Promise<Array<{ event: MemoryEvent; score: number }>> {
    await this.initialize();

    const results = await this.queryStore.keywordSearch(query, options?.topK ?? 10, {
      includeToolObservations: options?.includeToolObservations,
      excludeSessionId: options?.excludeSessionId
    });
    if (results.length === 0) return [];

    // bm25 ranks are always negative; the store's LIKE fallback reports 0 and
    // has no magnitude to score, so it keeps the list-relative scores.
    const hasBm25Ranks = results.every((r) => r.rank < 0);
    const normalize = absoluteFtsScoreEnabled() && hasBm25Ranks ? normalizeAbsoluteFtsScores : normalizeRelativeFtsScores;
    return normalize(results)
      .filter((r) => !options?.minScore || r.score >= options.minScore);
  }

  async searchGraduatedEvidence(
    query: string,
    limit: number = 10,
    options?: { excludeSessionId?: string }
  ): Promise<GraduatedEvidenceResult[]> {
    await this.initialize();
    if (!this.queryStore.searchGraduatedEvidence) return [];
    return this.queryStore.searchGraduatedEvidence(query, limit, options);
  }

  async getEvent(id: string): Promise<MemoryEvent | null> {
    await this.initialize();
    return this.queryStore.getEvent(id);
  }

  async getEventByCitationId(citationId: string): Promise<MemoryEvent | null> {
    await this.initialize();
    return this.getMaintenanceStore('getEventByCitationId').getEventByCitationId(citationId);
  }

  async getEventsAfter(sinceIso: string): Promise<MemoryEvent[]> {
    await this.initialize();
    return this.getMaintenanceStore('getEventsAfter').getEventsAfter(sinceIso);
  }

  async getEventTypeCounts(): Promise<Array<{ eventType: string; count: number }>> {
    await this.initialize();
    return this.getMaintenanceStore('getEventTypeCounts').getEventTypeCounts();
  }

  async getDistinctSessionCount(): Promise<number> {
    await this.initialize();
    return this.getMaintenanceStore('getDistinctSessionCount').getDistinctSessionCount();
  }

  async getDailyEventCounts(
    sinceIso: string
  ): Promise<Array<{ day: string; total: number; prompts: number; responses: number; tools: number }>> {
    await this.initialize();
    return this.getMaintenanceStore('getDailyEventCounts').getDailyEventCounts(sinceIso);
  }

  async getSessionHistory(sessionId: string): Promise<MemoryEvent[]> {
    await this.initialize();
    return this.queryStore.getSessionEvents(sessionId);
  }

  async getRecentEvents(limit: number = 100, options?: RecentEventsReadOptions): Promise<MemoryEvent[]> {
    await this.initialize();
    return this.queryStore.getRecentEvents(limit, options);
  }

  async rebuildFtsIndex(): Promise<number> {
    await this.initialize();
    return this.getMaintenanceStore('rebuildFtsIndex').rebuildFtsIndex();
  }

  async getOutboxStats(options?: OutboxStatsOptions): Promise<MemoryOutboxStats> {
    await this.initialize();
    return this.getMaintenanceStore('getOutboxStats').getOutboxStats(options);
  }

  async recoverStuckOutboxItems(options?: OutboxRecoveryOptions): Promise<OutboxRecoveryResult> {
    await this.initialize();
    return this.getMaintenanceStore('recoverStuckOutboxItems').recoverStuckOutboxItems(options);
  }

  async repairLegacyProjectScope(options?: ProjectScopeRepairOptions): Promise<ProjectScopeRepairResult> {
    await this.initialize();
    return this.getMaintenanceStore('repairLegacyProjectScope').repairLegacyProjectScope(options);
  }

  async getStats(): Promise<MemoryStats> {
    await this.initialize();

    const deps = this.getStatsDeps();
    // Counting via SQL, not by materializing rows: the old
    // getRecentEvents(10000).length both capped the reported total at 10k and
    // loaded every event body into memory to produce a single number.
    const totalEvents = this.queryStore.countEvents
      ? await this.queryStore.countEvents()
      : (await this.queryStore.getRecentEvents(10000)).length;
    // Public storage stats retain the historical logical-count contract.
    // countAll() includes duplicate embedding versions and tool-observation
    // tables and is reserved for compaction integrity checks.
    const vectorCount = await deps.vectorStore.count();
    const levelStats = await deps.graduation.getStats();

    return {
      totalEvents,
      vectorCount,
      levelStats
    };
  }

  async getVectorPhysicalHealth(logicalVectorCount?: number): Promise<VectorPhysicalHealth> {
    await this.initialize();
    return this.getStatsDeps().vectorStore.getPhysicalHealth(logicalVectorCount);
  }

  /** Count rows across every vector table for pre/post maintenance integrity checks. */
  async countAllVectors(): Promise<number> {
    await this.initialize();
    const vectorStore = this.getStatsDeps().vectorStore;
    return vectorStore.countAll ? vectorStore.countAll() : vectorStore.count();
  }

  async optimizeVectors(options?: VectorOptimizeOptions): Promise<VectorOptimizeResult> {
    await this.initialize();
    return this.getStatsDeps().vectorStore.optimizeAll(options);
  }

  async createVectorReadSmokeVerifier(): Promise<() => Promise<boolean>> {
    await this.initialize();
    return this.getStatsDeps().vectorStore.createReadSmokeVerifier?.() ?? (async () => true);
  }

  async persistVectorOptimizeResult(result: VectorOptimizeResult): Promise<void> {
    await this.initialize();
    this.getStatsDeps().vectorStore.persistOptimizeResult?.(result);
  }

  async getEventsByLevel(level: string, options?: { limit?: number; offset?: number }): Promise<MemoryEvent[]> {
    await this.initialize();
    return this.getMaintenanceStore('getEventsByLevel').getEventsByLevel(level, options);
  }

  async getEventLevel(eventId: string): Promise<string | null> {
    await this.initialize();
    return this.getMaintenanceStore('getEventLevel').getEventLevel(eventId);
  }

  async getDerivationLiveness(projectHash?: string): Promise<DerivationLiveness> {
    await this.initialize();
    return this.getMaintenanceStore('getDerivationLiveness').getDerivationLiveness(projectHash);
  }

  async getSessionTurns(
    sessionId: string,
    options?: { limit?: number; offset?: number }
  ): Promise<MemorySessionTurn[]> {
    await this.initialize();
    return this.getMaintenanceStore('getSessionTurns').getSessionTurns(sessionId, options);
  }

  async getEventsByTurn(turnId: string, options?: { sessionId?: string }): Promise<MemoryEvent[]> {
    await this.initialize();
    return this.getMaintenanceStore('getEventsByTurn').getEventsByTurn(turnId, options);
  }

  async countSessionTurns(sessionId: string): Promise<number> {
    await this.initialize();
    return this.getMaintenanceStore('countSessionTurns').countSessionTurns(sessionId);
  }

  async backfillTurnIds(): Promise<number> {
    await this.initialize();
    return this.getMaintenanceStore('backfillTurnIds').backfillTurnIds();
  }

  async deleteSessionEvents(sessionId: string, options?: DeleteSessionEventsOptions): Promise<number> {
    await this.initialize();
    const { deleted, eventIds } = await this.getMaintenanceStore('deleteSessionEventsWithIds')
      .deleteSessionEventsWithIds(sessionId, options);
    // A force reimport puts the rows back under new ids and queues them for
    // embedding, so a vector left here would belong to no event. The rows are
    // already gone: a vector delete that fails must not fail the reimport.
    // Retriever.searchVisibleVectors drops a hit whose event is gone, so the
    // vectors left behind cost search rounds and disk; VectorStore.search
    // itself does not filter them.
    try {
      await this.deps?.vectorStore.deleteEvents?.(eventIds);
    } catch (error) {
      console.warn(
        `[MemoryQueryService] could not delete the vectors of ${eventIds.length} deleted events of session ${sessionId}; orphaned vectors remain:`,
        error instanceof Error ? error.message : error
      );
    }
    return deleted;
  }

  async hasSessionUserPrompt(sessionId: string, contents: readonly string[]): Promise<boolean> {
    if (contents.length === 0) return false;
    await this.initialize();
    return this.getMaintenanceStore('hasSessionUserPrompt').hasSessionUserPrompt(sessionId, contents);
  }

  private getMaintenanceStore(method: keyof QueryMaintenanceStore): QueryMaintenanceStore {
    const store = this.queryStore as QueryStore & Partial<QueryMaintenanceStore>;
    if (typeof store[method] !== 'function') {
      throw new Error(`MemoryQueryService requires queryStore.${String(method)}() for this operation`);
    }
    return store as QueryMaintenanceStore;
  }

  private getStatsDeps(): MemoryQueryServiceDeps {
    if (!this.deps) {
      throw new Error('MemoryQueryService requires vectorStore and graduation dependencies for getStats()');
    }
    return this.deps;
  }
}
