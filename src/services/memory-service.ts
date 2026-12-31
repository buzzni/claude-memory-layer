/**
 * Memory Service - Main entry point for memory operations
 * Coordinates EventStore, VectorStore, Retriever, and Graduation
 */

import * as os from 'os';

import type { RetrievalResult, UnifiedRetrievalResult } from '../core/retriever.js';
import { disposeDefaultEmbedder } from '../core/embedder.js';
import type { RuntimeModelReleaseReason } from '../core/runtime-resource-telemetry.js';
import type { VectorOptimizeOptions, VectorOptimizeResult, VectorPhysicalHealth } from '../core/vector-store.js';
import { resolveExistingStore } from '../core/registry/existing-store.js';
import { MemoryStoreResolutionError } from './read-only-diagnostics-service.js';
import type { PromotionResult } from '../core/shared-promoter.js';
import type { SharedMemoryServices } from '../extensions/shared-memory/index.js';
import type {
  AppendResult,
  CoreMemoryBlock,
  MemoryEvent,
  MemoryLesson,
  ToolObservationPayload,
  MemoryMode,
  EndlessModeConfig,
  WorkingSet,
  ConsolidatedMemory,
  EndlessModeStatus,
  ContinuityScore,
  SharedStoreConfig,
  Entry,
  OutboxStats,
  OutboxStatsOptions,
  OutboxRecoveryOptions,
  OutboxRecoveryResult,
  ProjectScopeRepairOptions,
  ProjectScopeRepairResult
} from '../core/types.js';
import type { EndlessMemoryServices } from '../extensions/endless-memory/index.js';
import type { SessionStartLessonUsage } from '../core/lesson-follow-through.js';
import {
  type EmbeddingMaintenanceService,
  type EmbeddingModelMaintenanceOptions,
  type EmbeddingModelMaintenanceResult
} from '../core/engine/embedding-maintenance-service.js';
import type { MemoryRuntimeService } from '../core/engine/memory-runtime-service.js';
import type { GraduationRunResult } from '../core/graduation-worker.js';
import type { DeleteSessionEventsOptions, DerivationLiveness, RecentEventsReadOptions } from '../core/sqlite-event-store.js';
import type { IngestInterceptor } from '../core/ingest-interceptor.js';
import type { MemoryIngestService } from '../core/engine/memory-ingest-service.js';
import type { MemoryQueryService } from '../core/engine/memory-query-service.js';
import type { CanonicalMemoryInjection } from '../core/operations/canonical-memory-injection-service.js';
import type {
  RecordReferenceNavigationInput,
  RecordReferenceNavigationResult,
  RetrievalTelemetryContext,
  RetrievalTelemetryStats
} from '../core/retrieval-telemetry.js';
import { createMemoryServiceComposition } from '../core/engine/memory-service-composition.js';
import {
  getProjectStoragePath as defaultGetProjectStoragePath,
  hashLessonProjectPath,
  hashProjectPath as defaultHashProjectPath
} from '../core/registry/project-path.js';
import { getSessionProject as defaultGetSessionProject, isSharedMemoryStore } from '../core/registry/session-registry.js';
import {
  DEFAULT_ENABLED_SHARED_STORE_CONFIG,
  DEFAULT_SHARED_STORAGE_PATH,
  DISABLED_SHARED_STORE_CONFIG,
  type MemoryServiceConfig
} from './memory-service-config.js';
import { createMemoryServiceRegistry } from './memory-service-registry.js';
import { loadMemoryOperationsConfig } from './operations-config-loader.js';
import {
  type AccessedMemory,
  type DailyHelpfulnessStats,
  type HelpfulMemory,
  type HelpfulnessStats,
  type RecordQueryTraceInput,
  type RetrievalAnalyticsService,
  type RetrievalDisclosureExpansion,
  type RetrievalDisclosureExpandOptions,
  type RetrievalDisclosureSearchOptions,
  type RetrievalDisclosureSearchResponse,
  type RetrievalDisclosureService,
  type RetrievalDisclosureSource,
  type RetrievalDisclosureSourceOptions,
  type RetrievalOrchestrator,
  type RetrievalTrace,
  type RetrievalTraceStats,
  type RetrieveMemoriesOptions,
  type UsefulnessHistoryEntry,
  type UsefulnessHistoryOptions
} from '../core/engine/retrieval-services.js';
export { getProjectStoragePath, hashProjectPath } from '../core/registry/project-path.js';
export {
  getSessionProject,
  registerSession,
  type SessionRegistry,
  type SessionRegistryEntry,
  loadSessionRegistry
} from '../core/registry/session-registry.js';

export {
  DEFAULT_ENABLED_SHARED_STORE_CONFIG,
  DEFAULT_SHARED_STORAGE_PATH,
  DISABLED_SHARED_STORE_CONFIG,
  resolveSharedMemoryStoragePath,
  SHARED_MEMORY_STORAGE_PATH_ENV,
  type MemoryServiceConfig
} from './memory-service-config.js';

export interface MemoryServiceCapabilities {
  canonicalWrites: boolean;
  telemetryWrites: boolean;
  freshnessImports: boolean;
  /** False when queries are embedded by a configured queryEmbedder instead of a model in this process. */
  localEmbeddingModel: boolean;
}

export class MemoryService {
  readonly capabilities: MemoryServiceCapabilities;
  private readonly retrievalOrchestrator: RetrievalOrchestrator;
  private readonly retrievalDisclosureService: RetrievalDisclosureService;
  private readonly retrievalAnalyticsService: RetrievalAnalyticsService;
  private readonly embeddingMaintenanceService: EmbeddingMaintenanceService;
  private readonly runtimeService: MemoryRuntimeService;

  // Endless Mode components
  private readonly endlessMemoryServices: EndlessMemoryServices;

  // Shared Store components (cross-project knowledge)
  private sharedMemoryServices!: SharedMemoryServices;
  private projectHash: string | null = null;
  private projectPath: string | null = null;

  private readonly readOnly: boolean;
  private readonly lightweightMode: boolean;
  private readonly embeddingOnly: boolean;
  private readonly ingestService: MemoryIngestService;
  private readonly queryService: MemoryQueryService;

  constructor(config: MemoryServiceConfig & { projectHash?: string; projectPath?: string; sharedStoreConfig?: SharedStoreConfig }) {
    this.readOnly = config.readOnly ?? false;
    this.lightweightMode = config.lightweightMode ?? false;
    this.embeddingOnly = config.embeddingOnly ?? false;
    this.capabilities = {
      canonicalWrites: !this.readOnly,
      telemetryWrites: !this.readOnly,
      freshnessImports: !this.readOnly,
      localEmbeddingModel: config.queryEmbedder === undefined
    };

    // Store project hash for shared store operations
    this.projectHash = config.projectHash || null;
    this.projectPath = config.projectPath || null;
    const sharedStoreConfig = config.sharedStoreConfig ?? DEFAULT_ENABLED_SHARED_STORE_CONFIG;

    const composition = createMemoryServiceComposition({
      config: {
        ...config,
        storagePath: config.storagePath,
        readOnly: this.readOnly,
        lightweightMode: this.lightweightMode,
        embeddingOnly: this.embeddingOnly,
        sharedStoreConfig
      },
      defaultSharedStoragePath: DEFAULT_SHARED_STORAGE_PATH,
      defaultSharedStoreConfig: DEFAULT_ENABLED_SHARED_STORE_CONFIG,
      initialize: () => this.initialize(),
      getProjectHash: () => this.projectHash,
      getProjectPath: () => this.projectPath,
      llmSummaryGenerator: config.llmSummaryGenerator
    });

    this.retrievalOrchestrator = composition.retrievalOrchestrator;
    this.retrievalDisclosureService = composition.retrievalDisclosureService;
    this.retrievalAnalyticsService = composition.retrievalAnalyticsService;
    this.ingestService = composition.ingestService;
    this.queryService = composition.queryService;
    this.endlessMemoryServices = composition.endlessMemoryServices;
    this.sharedMemoryServices = composition.sharedMemoryServices;
    this.runtimeService = composition.runtimeService;
    this.embeddingMaintenanceService = composition.embeddingMaintenanceService;
  }

  /**
   * Initialize all components
   */
  async initialize(): Promise<void> {
    await this.runtimeService.initialize();
  }

  registerIngestBefore(interceptor: IngestInterceptor): () => void {
    return this.ingestService.registerIngestBefore(interceptor);
  }

  registerIngestAfter(interceptor: IngestInterceptor): () => void {
    return this.ingestService.registerIngestAfter(interceptor);
  }

  registerIngestOnError(interceptor: IngestInterceptor): () => void {
    return this.ingestService.registerIngestOnError(interceptor);
  }

  /**
   * Start a new session
   */
  async startSession(sessionId: string, projectPath?: string): Promise<void> {
    return this.ingestService.startSession(sessionId, projectPath);
  }

  /**
   * End a session
   */
  async endSession(sessionId: string, summary?: string): Promise<void> {
    return this.ingestService.endSession(sessionId, summary);
  }

  /**
   * Store a user prompt
   */
  async storeUserPrompt(
    sessionId: string,
    content: string,
    metadata?: Record<string, unknown>
  ): Promise<AppendResult> {
    return this.ingestService.storeUserPrompt(sessionId, content, metadata);
  }

  /**
   * Store an agent response. A caller that cut it passes the numbers of the
   * memories the whole answer cites.
   */
  async storeAgentResponse(
    sessionId: string,
    content: string,
    metadata?: Record<string, unknown>,
    citedNumbers?: number[]
  ): Promise<AppendResult> {
    return this.ingestService.storeAgentResponse(sessionId, content, metadata, citedNumbers);
  }

  /**
   * Store a session summary
   */
  async storeSessionSummary(
    sessionId: string,
    summary: string,
    metadata?: Record<string, unknown>
  ): Promise<AppendResult> {
    return this.ingestService.storeSessionSummary(sessionId, summary, metadata);
  }

  /**
   * Backfill session summaries for recent sessions that are missing them.
   * Called from session-start hook to catch sessions that ended without Stop hook.
   */
  async backfillMissingSummaries(currentSessionId: string, limit = 5): Promise<void> {
    return this.ingestService.backfillMissingSummaries(currentSessionId, limit);
  }

  /** Session ids an LLM summary call is due for; see MemoryIngestService.getSessionsDueForLlmSummary. */
  async getSessionsDueForLlmSummary(currentSessionId: string, limit = 5): Promise<string[]> {
    return this.ingestService.getSessionsDueForLlmSummary(currentSessionId, limit);
  }

  /**
   * Generate a rule-based session summary from stored events.
   * Called at session end (Stop hook) when no LLM-generated summary exists.
   * Skips if a summary already exists for this session.
   */
  async generateSessionSummary(sessionId: string): Promise<void> {
    return this.ingestService.generateSessionSummary(sessionId);
  }

  /** Lessons stay per project where a .claude-memory-root marker shares the memory store. */
  private lessonProjectHash(): string {
    return this.projectPath ? hashLessonProjectPath(this.projectPath) : this.projectHash ?? '';
  }

  /** Curated project lessons, for the prompt-injection lesson lane. */
  async listProjectLessons(limit = 25): Promise<MemoryLesson[]> {
    return this.queryService.listProjectLessons(this.lessonProjectHash(), limit);
  }

  /** Curated lessons selected for automatic prompt injection by actor binding. */
  async listProjectLessonInjections(
    actorId: string | undefined,
    limit = 25,
    options: { versionConditional?: boolean } = {}
  ): Promise<CanonicalMemoryInjection<MemoryLesson>[]> {
    return this.queryService.listProjectLessonInjections(this.lessonProjectHash(), actorId, limit, {
      ...options,
      memoryProjectHash: this.projectHash ?? undefined
    });
  }

  async getSessionStartLessonUsage(since: Date): Promise<Map<string, SessionStartLessonUsage>> {
    return this.queryService.getSessionStartLessonUsage(since);
  }

  async listProjectRunbookIds(): Promise<string[]> {
    return this.queryService.listProjectRunbookIds(this.lessonProjectHash());
  }

  /** Core memory blocks (project/user), for unconditional session-start injection. */
  async getCoreMemoryBlocks(): Promise<CoreMemoryBlock[]> {
    return this.queryService.getCoreMemoryBlocks(this.projectHash ?? '');
  }

  /** Core blocks selected for SessionStart injection by actor binding. */
  async getCoreMemoryBlockInjections(
    actorId: string | undefined
  ): Promise<CanonicalMemoryInjection<CoreMemoryBlock>[]> {
    return this.queryService.getCoreMemoryBlockInjections(this.projectHash ?? '', actorId);
  }

  /**
   * Generate an outcome-focused summary via the injected LLM generator.
   * Slow: callers must keep this off any hook response path.
   * Returns false when nothing durable was stored.
   */
  async generateLlmSessionSummary(sessionId: string): Promise<boolean> {
    return this.ingestService.generateLlmSessionSummary(sessionId);
  }

  /**
   * Store a tool observation
   */
  async storeToolObservation(
    sessionId: string,
    payload: ToolObservationPayload
  ): Promise<AppendResult> {
    return this.ingestService.storeToolObservation(sessionId, payload);
  }

  /** Counts a hook input the capture policy kept out of the store. */
  async recordCaptureSkipped(reason: string): Promise<void> {
    return this.ingestService.recordCaptureSkipped(reason);
  }

  /**
   * Retrieve relevant memories for a query
   */
  async retrieveMemories(
    query: string,
    options?: RetrieveMemoriesOptions
  ): Promise<UnifiedRetrievalResult> {
    return this.retrievalOrchestrator.retrieveMemories(query, options);
  }

  /**
   * Layer 1 retrieval disclosure: lightweight search envelopes for UI/API/agent use.
   */
  async searchDisclosure(
    query: string,
    options?: RetrievalDisclosureSearchOptions
  ): Promise<RetrievalDisclosureSearchResponse> {
    return this.retrievalDisclosureService.search(query, options);
  }

  /**
   * Layer 2 retrieval disclosure: expand a search result into surrounding timeline context.
   */
  async expandDisclosure(
    resultId: string,
    options?: RetrievalDisclosureExpandOptions
  ): Promise<RetrievalDisclosureExpansion | null> {
    return this.retrievalDisclosureService.expand(resultId, options);
  }

  /**
   * Layer 3 retrieval disclosure: resolve a search result to its raw source event.
   */
  async sourceDisclosure(
    resultId: string,
    options?: RetrievalDisclosureSourceOptions
  ): Promise<RetrievalDisclosureSource | null> {
    return this.retrievalDisclosureService.source(resultId, options);
  }

  /**
   * Fast keyword search using SQLite FTS5
   * Much faster than vector search - no embedding model needed
   */
  async keywordSearch(
    query: string,
    options?: { topK?: number; minScore?: number; includeToolObservations?: boolean; excludeSessionId?: string }
  ): Promise<Array<{event: MemoryEvent; score: number}>> {
    return this.queryService.keywordSearch(query, options);
  }

  /**
   * Rebuild FTS index (call after database upgrade)
   */
  async rebuildFtsIndex(): Promise<number> {
    return this.queryService.rebuildFtsIndex();
  }

  /**
   * Get a single event by id (indexed lookup).
   */
  async getEvent(id: string): Promise<MemoryEvent | null> {
    return this.queryService.getEvent(id);
  }

  /**
   * Resolve an event from its citation id via the reverse index.
   */
  async getEventByCitationId(citationId: string): Promise<MemoryEvent | null> {
    return this.queryService.getEventByCitationId(citationId);
  }

  /** All events at/after an ISO timestamp (ascending, uncapped). */
  async getEventsAfter(sinceIso: string): Promise<MemoryEvent[]> {
    return this.queryService.getEventsAfter(sinceIso);
  }

  /** Aggregate event counts by type (SQL GROUP BY). */
  async getEventTypeCounts(): Promise<Array<{ eventType: string; count: number }>> {
    return this.queryService.getEventTypeCounts();
  }

  /** Count distinct sessions (SQL). */
  async getDistinctSessionCount(): Promise<number> {
    return this.queryService.getDistinctSessionCount();
  }

  /** Per-day event counts with type breakdown since an ISO timestamp (SQL). */
  async getDailyEventCounts(
    sinceIso: string
  ): Promise<Array<{ day: string; total: number; prompts: number; responses: number; tools: number }>> {
    return this.queryService.getDailyEventCounts(sinceIso);
  }

  /**
   * Get session history
   */
  async getSessionHistory(sessionId: string): Promise<MemoryEvent[]> {
    return this.queryService.getSessionHistory(sessionId);
  }

  /**
   * Get recent events
   */
  async getRecentEvents(limit: number = 100, options?: RecentEventsReadOptions): Promise<MemoryEvent[]> {
    return this.queryService.getRecentEvents(limit, options);
  }

  /**
   * Get memory statistics
   */

  async getOutboxStats(options?: OutboxStatsOptions): Promise<OutboxStats> {
    return this.queryService.getOutboxStats(options);
  }

  async recoverStuckOutboxItems(options?: OutboxRecoveryOptions): Promise<OutboxRecoveryResult> {
    return this.queryService.recoverStuckOutboxItems(options);
  }

  async repairLegacyProjectScope(options?: ProjectScopeRepairOptions): Promise<ProjectScopeRepairResult> {
    return this.queryService.repairLegacyProjectScope(options);
  }

  async getRetrievalTraceStats(): Promise<RetrievalTraceStats> {
    return this.retrievalAnalyticsService.getRetrievalTraceStats();
  }

  async getRecentRetrievalTraces(limit: number = 50): Promise<RetrievalTrace[]> {
    return this.retrievalAnalyticsService.getRecentRetrievalTraces(limit);
  }

  async getStats(): Promise<{
    totalEvents: number;
    vectorCount: number;
    levelStats: Array<{ level: string; count: number }>;
  }> {
    return this.queryService.getStats();
  }

  /**
   * Process pending embeddings
   */
  async processPendingEmbeddings(maxBatches?: number): Promise<number> {
    return this.runtimeService.processPendingEmbeddings(maxBatches);
  }

  /**
   * Get events by memory level
   */
  async getEventsByLevel(level: string, options?: { limit?: number; offset?: number }): Promise<MemoryEvent[]> {
    return this.queryService.getEventsByLevel(level, options);
  }

  /**
   * Get memory level for a specific event
   */
  async getEventLevel(eventId: string): Promise<string | null> {
    return this.queryService.getEventLevel(eventId);
  }

  /** Answer-capable L1+ evidence lane used by strict hook retrieval. */
  async searchGraduatedEvidence(query: string, limit: number = 10, options?: { excludeSessionId?: string }) {
    return this.queryService.searchGraduatedEvidence(query, limit, options);
  }

  /** Aggregate-only graduation liveness for health and status surfaces. */
  async getDerivationLiveness(): Promise<DerivationLiveness> {
    return this.queryService.getDerivationLiveness(
      this.projectHash && !isSharedMemoryStore(this.projectHash) ? this.projectHash : undefined
    );
  }

  /**
   * Format retrieval results as context for Claude
   */
  formatAsContext(result: RetrievalResult): string {
    return this.retrievalOrchestrator.formatAsContext(result);
  }

  // ============================================================
  // Shared Store Methods (Cross-Project Knowledge)
  // ============================================================

  /**
   * Check if shared store is enabled and initialized
   */
  isSharedStoreEnabled(): boolean {
    return this.sharedMemoryServices.isEnabled();
  }

  /**
   * Promote an entry to shared storage
   */
  async promoteToShared(entry: Entry): Promise<PromotionResult> {
    return this.sharedMemoryServices.promoteToShared(entry, this.projectHash);
  }

  /**
   * Get shared store statistics
   */
  async getSharedStoreStats(): Promise<{
    total: number;
    averageConfidence: number;
    topTopics: Array<{ topic: string; count: number }>;
    totalUsageCount: number;
  } | null> {
    return this.sharedMemoryServices.getStats();
  }

  /**
   * Search shared troubleshooting entries
   */
  async searchShared(
    query: string,
    options?: { topK?: number; minConfidence?: number }
  ) {
    return this.sharedMemoryServices.search(query, options);
  }

  /**
   * Get project hash for this service
   */
  getProjectHash(): string | null {
    return this.projectHash;
  }

  // ============================================================
  // Endless Mode Methods
  // ============================================================

  /**
   * Initialize Endless Mode components
   */
  async initializeEndlessMode(): Promise<void> {
    return this.endlessMemoryServices.initializeEndlessMode();
  }

  /**
   * Get Endless Mode configuration
   */
  async getEndlessConfig(): Promise<EndlessModeConfig> {
    return this.endlessMemoryServices.getEndlessConfig();
  }

  /**
   * Set Endless Mode configuration
   */
  async setEndlessConfig(config: Partial<EndlessModeConfig>): Promise<void> {
    return this.endlessMemoryServices.setEndlessConfig(config);
  }

  /**
   * Set memory mode (session or endless)
   */
  async setMode(mode: MemoryMode): Promise<void> {
    return this.endlessMemoryServices.setMode(mode);
  }

  /**
   * Get current memory mode
   */
  getMode(): MemoryMode {
    return this.endlessMemoryServices.getMode();
  }

  /**
   * Check if endless mode is active
   */
  isEndlessModeActive(): boolean {
    return this.endlessMemoryServices.isEndlessModeActive();
  }

  /**
   * Add event to Working Set (Endless Mode)
   */
  async addToWorkingSet(eventId: string, relevanceScore?: number): Promise<void> {
    return this.endlessMemoryServices.addToWorkingSet(eventId, relevanceScore);
  }

  /**
   * Get the current Working Set
   */
  async getWorkingSet(): Promise<WorkingSet | null> {
    return this.endlessMemoryServices.getWorkingSet();
  }

  /**
   * Search consolidated memories
   */
  async searchConsolidated(
    query: string,
    options?: { topK?: number }
  ): Promise<ConsolidatedMemory[]> {
    return this.endlessMemoryServices.searchConsolidated(query, options);
  }

  /**
   * Get all consolidated memories
   */
  async getConsolidatedMemories(limit?: number): Promise<ConsolidatedMemory[]> {
    return this.endlessMemoryServices.getConsolidatedMemories(limit);
  }

  /**
   * Increment access count for memories that were used in prompts
   */
  async incrementMemoryAccess(
    refs: Array<string | { kind: import('../core/memory-ref.js').MemoryKind; id: string }>
  ): Promise<void> {
    return this.retrievalOrchestrator.incrementMemoryAccess(refs);
  }

  /**
   * Get most accessed memories from events
   */
  async getMostAccessedMemories(limit: number = 10): Promise<AccessedMemory[]> {
    return this.retrievalAnalyticsService.getMostAccessedMemories(limit);
  }

  /**
   * Record a memory retrieval for helpfulness tracking
   */
  async recordRetrieval(
    eventId: string,
    sessionId: string,
    score: number,
    query: string,
    options?: {
      traceId?: string;
      source?: string;
      injectedContent?: string;
      memoryKind?: import('../core/memory-ref.js').MemoryKind;
      memoryProjectId?: string | null;
      deliveryStatus?: import('../core/retrieval-telemetry.js').DeliveryStatus;
      deliveryEvidence?: import('../core/retrieval-telemetry.js').DeliveryEvidenceSource;
      shownNumber?: number;
    } & RetrievalTelemetryContext
  ): Promise<void> {
    return this.retrievalOrchestrator.recordRetrieval(eventId, sessionId, score, query, options);
  }

  /**
   * Record what actually happened to a delivery after selection (specs R3).
   * Hooks call this once their context has really been written out.
   */
  async recordDeliveryOutcome(input: {
    traceId: string;
    status: import('../core/retrieval-telemetry.js').DeliveryStatus;
    evidence: import('../core/retrieval-telemetry.js').DeliveryEvidenceSource;
    deliveredAt?: Date;
    refs?: Array<{ kind: import('../core/memory-ref.js').MemoryKind; id: string; projectId?: string | null }>;
  }): Promise<number> {
    return this.retrievalOrchestrator.recordDeliveryOutcome(input);
  }

  /**
   * Record a query-level retrieval trace (used by user-prompt-submit hook).
   * Feeds the retrieval_traces table that powers dashboard stats.
   */
  async recordQueryTrace(input: RecordQueryTraceInput): Promise<string | undefined> {
    return this.retrievalOrchestrator.recordQueryTrace(input);
  }

  /**
   * Evaluate helpfulness of retrievals in a session (called at session end)
   */
  async evaluateSessionHelpfulness(sessionId: string): Promise<void> {
    await this.retrievalAnalyticsService.evaluateSessionHelpfulness(sessionId);
  }

  /**
   * Backfill helpfulness evaluation for sessions that ended without Stop hook.
   * Call on first turn of a new session to catch missed evaluations.
   */
  async evaluatePendingSessions(currentSessionId: string): Promise<void> {
    await this.retrievalAnalyticsService.evaluatePendingSessions(currentSessionId);
  }

  /**
   * Get most helpful memories ranked by helpfulness score
   */
  async getHelpfulMemories(limit: number = 10): Promise<HelpfulMemory[]> {
    return this.retrievalAnalyticsService.getHelpfulMemories(limit);
  }

  /**
   * Get helpfulness statistics for dashboard
   */
  async getHelpfulnessStats(since?: Date, until?: Date): Promise<HelpfulnessStats> {
    return this.retrievalAnalyticsService.getHelpfulnessStats(since, until);
  }

  /** Get one aggregate per UTC day using a single indexed range query. */
  async getHelpfulnessStatsByDay(since: Date, until: Date): Promise<DailyHelpfulnessStats[]> {
    return this.retrievalAnalyticsService.getHelpfulnessStatsByDay(since, until);
  }

  /**
   * Per-question usefulness/evidence history for the dashboard: each
   * retrieval query with its injected memories, measured helpfulness,
   * content grounding, and evidence snippets.
   */
  async getUsefulnessHistory(options: UsefulnessHistoryOptions = {}): Promise<UsefulnessHistoryEntry[]> {
    return this.retrievalAnalyticsService.getUsefulnessHistory(options);
  }

  async getRetrievalTelemetryStats(): Promise<RetrievalTelemetryStats> {
    return this.retrievalAnalyticsService.getRetrievalTelemetryStats();
  }

  async getUsefulnessAggregateV2(options: import('../core/engine/retrieval-analytics-service.js').UsefulnessAggregateV2Options = {}) {
    return this.retrievalAnalyticsService.getUsefulnessAggregateV2(options);
  }

  async recordReferenceNavigation(
    input: RecordReferenceNavigationInput
  ): Promise<RecordReferenceNavigationResult> {
    return this.retrievalAnalyticsService.recordReferenceNavigation({
      ...input,
      targetProjectId: input.targetProjectId === undefined ? this.projectHash : input.targetProjectId
    });
  }

  /** Per-client retrieval instrumentation coverage (specs R2). */
  async getRetrievalClientCoverage(options: { since?: Date; until?: Date } = {}) {
    return this.retrievalAnalyticsService.getRetrievalClientCoverage(options);
  }

  /** Typed selection totals by memory kind (specs R1). */
  async getTypedSelectionSummary(options: { since?: Date; until?: Date; resolveLegacy?: boolean } = {}) {
    return this.retrievalAnalyticsService.getTypedSelectionSummary(options);
  }

  /** Bounded re-evaluation of deliveries whose observation window closed (specs R3). */
  async reevaluateBoundedUsefulness(options: { limit?: number; now?: Date } = {}) {
    return this.retrievalAnalyticsService.reevaluateBoundedUsefulness(options);
  }

  /**
   * Mark a consolidated memory as accessed
   */
  async markMemoryAccessed(memoryId: string): Promise<void> {
    return this.endlessMemoryServices.markMemoryAccessed(memoryId);
  }

  /**
   * Calculate continuity score for current context
   */
  async calculateContinuity(
    content: string,
    metadata?: { files?: string[]; entities?: string[] }
  ): Promise<ContinuityScore | null> {
    return this.endlessMemoryServices.calculateContinuity(content, metadata);
  }

  /**
   * Record activity (for consolidation idle trigger)
   */
  recordActivity(): void {
    this.endlessMemoryServices.recordActivity();
  }

  /**
   * Force a consolidation run
   */
  async forceConsolidation(): Promise<number> {
    return this.endlessMemoryServices.forceConsolidation();
  }

  /**
   * Get Endless Mode status
   */
  async getEndlessModeStatus(): Promise<EndlessModeStatus> {
    return this.endlessMemoryServices.getEndlessModeStatus();
  }

  // ============================================================
  // Turn Grouping Methods
  // ============================================================

  /**
   * Get events grouped by turn for a session
   */
  async getSessionTurns(sessionId: string, options?: { limit?: number; offset?: number }): Promise<Array<{
    turnId: string;
    events: MemoryEvent[];
    startedAt: Date;
    promptPreview: string;
    eventCount: number;
    toolCount: number;
    hasResponse: boolean;
  }>> {
    return this.queryService.getSessionTurns(sessionId, options);
  }

  /**
   * Get all events for a specific turn. Pass sessionId: a turn id can be
   * shared by two sessions (forked or re-imported Codex transcripts).
   */
  async getEventsByTurn(turnId: string, options?: { sessionId?: string }): Promise<MemoryEvent[]> {
    return this.queryService.getEventsByTurn(turnId, options);
  }

  /**
   * Count total turns for a session
   */
  async countSessionTurns(sessionId: string): Promise<number> {
    return this.queryService.countSessionTurns(sessionId);
  }

  /**
   * Backfill turn_ids from metadata for events stored before the migration
   */
  async backfillTurnIds(): Promise<number> {
    return this.queryService.backfillTurnIds();
  }

  /**
   * Delete a session's events (for force reimport); with `importedFrom`, only
   * the rows a reimport from that source puts back. `audit` is recorded in the
   * same transaction as the delete.
   */
  async deleteSessionEvents(sessionId: string, options?: DeleteSessionEventsOptions): Promise<number> {
    return this.queryService.deleteSessionEvents(sessionId, options);
  }

  /** Whether an exact user prompt is stored for this session (append dedupe key). */
  async hasSessionUserPrompt(sessionId: string, contents: readonly string[]): Promise<boolean> {
    return this.queryService.hasSessionUserPrompt(sessionId, contents);
  }

  /**
   * Format Endless Mode context for Claude
   */
  async formatEndlessContext(query: string): Promise<string> {
    return this.endlessMemoryServices.formatEndlessContext(query);
  }

  /**
   * Force a graduation evaluation run
   */
  async forceGraduation(): Promise<GraduationRunResult> {
    return this.runtimeService.forceGraduation();
  }

  getEmbeddingModelName(): string {
    return this.embeddingMaintenanceService.getEmbeddingModelName();
  }

  async getVectorPhysicalHealth(logicalVectorCount?: number): Promise<VectorPhysicalHealth> {
    await this.initialize();
    return this.queryService.getVectorPhysicalHealth(logicalVectorCount);
  }

  async countAllVectors(): Promise<number> {
    return this.queryService.countAllVectors();
  }

  async optimizeVectors(options?: VectorOptimizeOptions): Promise<VectorOptimizeResult> {
    await this.initialize();
    return this.queryService.optimizeVectors(options);
  }

  async createVectorReadSmokeVerifier(): Promise<() => Promise<boolean>> {
    await this.initialize();
    return this.queryService.createVectorReadSmokeVerifier();
  }

  async persistVectorOptimizeResult(result: VectorOptimizeResult): Promise<void> {
    await this.initialize();
    await this.queryService.persistVectorOptimizeResult(result);
  }

  /**
   * Ensure embedding model metadata is in sync and optionally migrate vectors.
   * Migration strategy: clear vector index + clear embedding outbox + re-enqueue all events.
   */
  async ensureEmbeddingModelForImport(
    options?: EmbeddingModelMaintenanceOptions
  ): Promise<EmbeddingModelMaintenanceResult> {
    return this.embeddingMaintenanceService.ensureEmbeddingModelForImport(options);
  }

  /**
   * Backward-compatible alias used by some hooks
   */
  async close(): Promise<void> {
    await this.shutdown();
  }

  /**
   * Shutdown service
   */
  async shutdown(): Promise<void> {
    await this.runtimeService.shutdown();
  }
}

const defaultRegistry = createMemoryServiceRegistry<MemoryService>({
  // operations flags come from ~/.claude-code/memory/operations.json unless a
  // caller passes them explicitly; without this, no production surface (hooks,
  // MCP server, daemon) could ever enable codifyLite/graphExpansion/etc.
  createService: (config) => new MemoryService({ operations: loadMemoryOperationsConfig(), ...config }),
  disposeService: (service) => service.shutdown(),
  hashProjectPath: defaultHashProjectPath,
  getProjectStoragePath: defaultGetProjectStoragePath,
  getSessionProject: defaultGetSessionProject,
  homedir: os.homedir,
  disabledSharedStoreConfig: DISABLED_SHARED_STORE_CONFIG
});

export const getDefaultMemoryService = defaultRegistry.getDefaultMemoryService;
const emptyReadOnlyMemoryService = {
  capabilities: { canonicalWrites: false, telemetryWrites: false, freshnessImports: false, localEmbeddingModel: false },
  initialize: async () => undefined,
  shutdown: async () => undefined,
  retrieveMemories: async () => ({
    memories: [],
    outcomeDiagnostics: {
      outcomeReason: 'no_project_events',
      laneCandidateCounts: {},
      filteredCounts: {},
      topScore: null,
      threshold: 0,
      freshnessState: 'unknown'
    }
  }),
  keywordSearch: async () => [],
  getSessionHistory: async () => [],
  getRecentEvents: async () => [],
  recordQueryTrace: async () => undefined
} as unknown as MemoryService;

export function getReadOnlyMemoryService(): MemoryService {
  return resolveReadOnlyService(undefined, defaultRegistry.getReadOnlyMemoryService);
}

export function getReadOnlyMemoryServiceForProject(projectPath: string): MemoryService {
  return resolveReadOnlyService(
    projectPath,
    () => defaultRegistry.getReadOnlyMemoryServiceForProject(projectPath)
  );
}

function resolveReadOnlyService(
  projectOrHash: string | undefined,
  create: () => MemoryService
): MemoryService {
  const resolution = resolveExistingStore(projectOrHash);
  if (resolution.status === 'missing') return emptyReadOnlyMemoryService;
  if (resolution.status !== 'existing') {
    throw new MemoryStoreResolutionError(resolution.status, resolution.reason);
  }
  return create();
}

export const getMemoryServiceForProject = defaultRegistry.getMemoryServiceForProject;
export const getMemoryServiceForSession = defaultRegistry.getMemoryServiceForSession;
export const getQueryEmbeddingMemoryService = defaultRegistry.getQueryEmbeddingMemoryService;
export const getQueryEmbeddingMemoryServiceForProject = defaultRegistry.getQueryEmbeddingMemoryServiceForProject;
export const getLightweightMemoryService = defaultRegistry.getLightweightMemoryService;
export const getLightweightMemoryServiceForProject = defaultRegistry.getLightweightMemoryServiceForProject;
export const createMemoryService = defaultRegistry.createMemoryService;
export async function shutdownMemoryServices(
  reason: RuntimeModelReleaseReason = 'process-shutdown'
): Promise<void> {
  const failures: unknown[] = [];
  // Services own background workers that can still be executing the shared
  // embedder. Stop and drain those workers before disposing the native model.
  try {
    await defaultRegistry.shutdownAll();
  } catch (error) {
    failures.push(error);
  }
  try {
    await disposeDefaultEmbedder(reason);
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, 'Failed to release memory runtime resources');
  }
}
