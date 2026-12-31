/**
 * Retrieval Orchestrator
 *
 * Coordinates MemoryService-level retrieval concerns around the lower-level
 * Retriever: initialization, rerank policy, project/shared scoping, optional
 * intent rewriting, and non-blocking retrieval trace telemetry.
 */

import {
  Retriever,
  type ProjectScopeMode,
  type RetrievalFacetFilter,
  type RetrievalMode,
  type RetrievalResult,
  type RetrievalStrategy,
  type UnifiedRetrievalResult
} from '../retriever.js';
import type { RetrievalDebugLane } from '../retrieval-debug-lanes.js';
import type { MemoryKind } from '../memory-ref.js';
import type {
  DeliveryEvidenceSource,
  DeliveryStatus,
  RetrievalOutcomeDiagnostics,
  RetrievalTelemetryContext,
  RetrievalTraceItemInput
} from '../retrieval-telemetry.js';
import {
  getRuntimeResourceTelemetry,
  type RuntimeRetrievalTelemetry
} from '../runtime-resource-telemetry.js';
import type { MemoryOperationsConfig } from '../types.js';

export interface RetrieveMemoriesOptions {
  topK?: number;
  minScore?: number;
  sessionId?: string;
  excludeSessionId?: string;
  includeShared?: boolean;
  adaptiveRerank?: boolean;
  intentRewrite?: boolean;
  keywordAliases?: string[][];
  projectScopeMode?: ProjectScopeMode;
  allowedProjectHashes?: string[];
  facets?: RetrievalFacetFilter[];
  strategy?: RetrievalStrategy;
  retrievalMode?: RetrievalMode;
  graphHop?: {
    enabled?: boolean;
    maxHops?: number;
    hopPenalty?: number;
  };
  /**
   * Disable automatic retrieval trace writes for read-only/navigation callers
   * that may receive secret-bearing ad-hoc queries.
   */
  recordTrace?: boolean;
  /** Presentation-aware telemetry. These values never affect ranking. */
  telemetry?: RetrievalTelemetryContext;
}

export interface RecordQueryTraceInput extends RetrievalTelemetryContext {
  /** Caller-provided trace id so helpfulness rows can link back to this trace */
  traceId?: string;
  /** Typed references for this trace (specs R1). */
  items?: RetrievalTraceItemInput[];
  sessionId?: string;
  queryText: string;
  rawQueryText?: string;
  queryRewriteKind?: string;
  strategy: string;
  candidateEventIds: string[];
  selectedEventIds: string[];
  confidence: string;
  outcomeDiagnostics?: RetrievalOutcomeDiagnostics;
}

interface HelpfulnessStats {
  avgScore: number;
  totalEvaluated: number;
  totalRetrievals: number;
  helpful: number;
  neutral: number;
  unhelpful: number;
}

type RerankWeights = {
  semantic: number;
  lexical: number;
  recency: number;
};

interface RetrievalTraceDetail {
  eventId: string;
  score: number;
  semanticScore?: number;
  lexicalScore?: number;
  recencyScore?: number;
  lanes?: RetrievalDebugLane[];
}

export interface RetrievalTraceStore {
  getHelpfulnessStats(): Promise<HelpfulnessStats>;
  recordRetrievalTrace(input: {
    traceId?: string;
    sessionId?: string;
    projectHash?: string;
    queryText: string;
    rawQueryText?: string;
    queryRewriteKind?: string;
    strategy?: string;
    candidateEventIds: string[];
    selectedEventIds: string[];
    candidateDetails?: RetrievalTraceDetail[];
    selectedDetails?: RetrievalTraceDetail[];
    confidence?: string;
    fallbackTrace?: string[];
    presentationMode?: RetrievalTelemetryContext['presentationMode'];
    triggerType?: RetrievalTelemetryContext['triggerType'];
    deliveryClient?: string;
    outcomeDiagnostics?: RetrievalOutcomeDiagnostics;
    items?: RetrievalTraceItemInput[];
    requestId?: string;
    evaluationRunId?: string;
    runtimeVersion?: string;
  }): Promise<string | undefined | void>;
}

export interface RetrievalAccessStore {
  incrementAccessCount(refs: Array<string | { kind: MemoryKind; id: string }>): Promise<void>;
  recordRetrieval(
    eventId: string,
    sessionId: string,
    score: number,
    query: string,
    options?: {
      traceId?: string;
      source?: string;
      injectedContent?: string;
      memoryKind?: MemoryKind;
      memoryProjectId?: string | null;
      deliveryStatus?: DeliveryStatus;
      deliveryEvidence?: DeliveryEvidenceSource;
      shownNumber?: number;
    } & RetrievalTelemetryContext
  ): Promise<void>;
  recordDeliveryOutcome?(input: {
    traceId: string;
    status: DeliveryStatus;
    evidence: DeliveryEvidenceSource;
    deliveredAt?: Date;
    refs?: Array<{ kind: MemoryKind; id: string; projectId?: string | null }>;
  }): Promise<number>;
}

export interface RetrievalOrchestratorDeps {
  initialize: () => Promise<void>;
  retriever: Retriever;
  traceStore: RetrievalTraceStore;
  accessStore: RetrievalAccessStore;
  getProjectHash: () => string | null;
  hasSharedStore: () => boolean;
  memoryOperationsConfig?: MemoryOperationsConfig;
  runtimeTelemetry?: RuntimeRetrievalTelemetry;
}

export class RetrievalOrchestrator {
  constructor(private readonly deps: RetrievalOrchestratorDeps) {
    this.deps.retriever.setQueryRewriter((query) => this.rewriteQueryIntent(query));
  }

  /**
   * Retrieve relevant memories for a query.
   */
  async retrieveMemories(
    query: string,
    options?: RetrieveMemoriesOptions
  ): Promise<UnifiedRetrievalResult> {
    const { recordTrace = true, telemetry, ...retrieverOptions } = options ?? {};
    const lightweightFastRead = this.isLightweightFastRead(options);
    const runtimeTelemetry = this.deps.runtimeTelemetry ?? getRuntimeResourceTelemetry();
    const retrievalTier = runtimeTelemetry.isModelLoaded() ? 'hot' : 'cold';
    const startedAt = runtimeTelemetry.now();
    let succeeded = false;

    try {
      if (!lightweightFastRead) {
        await this.deps.initialize();
      }

      // Note: Pending embeddings are processed by the background worker.
      // Don't block retrieval - search with whatever vectors are available.
      const rerankWeights = lightweightFastRead
        ? undefined
        : await this.getRerankWeights(options?.adaptiveRerank === true);
      const projectHash = this.deps.getProjectHash();
      const projectScopeMode = retrieverOptions.projectScopeMode ?? (projectHash ? 'strict' : 'global');
      const graphHop = this.resolveGraphHopOptions(retrieverOptions.graphHop);

      let result: UnifiedRetrievalResult;

      if (retrieverOptions.includeShared && this.deps.hasSharedStore()) {
        result = await this.deps.retriever.retrieveUnified(query, {
          ...retrieverOptions,
          intentRewrite: retrieverOptions.intentRewrite === true,
          rerankWeights,
          includeShared: true,
          graphHop,
          projectHash: projectHash || undefined,
          projectScopeMode,
          allowedProjectHashes: retrieverOptions.allowedProjectHashes
        });
      } else {
        result = await this.deps.retriever.retrieve(query, {
          ...retrieverOptions,
          intentRewrite: retrieverOptions.intentRewrite === true,
          rerankWeights,
          graphHop,
          projectHash: projectHash || undefined,
          projectScopeMode,
          allowedProjectHashes: retrieverOptions.allowedProjectHashes
        });
      }

      if (recordTrace) {
        try {
          await this.recordAutomaticTrace(query, result, options, projectHash, telemetry);
        } catch {
          // Non-blocking telemetry.
        }
      }

      succeeded = true;
      return result;
    } finally {
      // Lexical/fast retrieval is deliberately telemetry-write-free and model-free.
      if (!lightweightFastRead) {
        runtimeTelemetry.recordRetrieval(retrievalTier, runtimeTelemetry.now() - startedAt, succeeded);
      }
    }
  }

  /**
   * Format retrieval results as context for Claude.
   */
  formatAsContext(result: RetrievalResult): string {
    if (!result.context) {
      return '';
    }

    const confidence = result.matchResult.confidence;
    let header = '';

    if (confidence === 'high') {
      header = '🎯 **High-confidence memory match found:**\n\n';
    } else if (confidence === 'suggested') {
      header = '💡 **Suggested memories (may be relevant):**\n\n';
    }

    return header + result.context;
  }

  /**
   * Record a query-level retrieval trace used by hooks and dashboard stats.
   */
  async recordQueryTrace(input: RecordQueryTraceInput): Promise<string | undefined> {
    await this.deps.initialize();
    const traceId = await this.deps.traceStore.recordRetrievalTrace({
      ...input,
      projectHash: this.deps.getProjectHash() || undefined,
      candidateDetails: [],
      selectedDetails: [],
      fallbackTrace: [],
      outcomeDiagnostics: input.outcomeDiagnostics,
    });
    return typeof traceId === 'string' ? traceId : input.traceId;
  }

  /**
   * Record delivery evidence for an already-traced retrieval (specs R3).
   * Selection never implies delivery; this is the only path that can raise a
   * delivery beyond `formatted`.
   */
  async recordDeliveryOutcome(input: {
    traceId: string;
    status: DeliveryStatus;
    evidence: DeliveryEvidenceSource;
    deliveredAt?: Date;
    refs?: Array<{ kind: MemoryKind; id: string; projectId?: string | null }>;
  }): Promise<number> {
    if (!this.deps.accessStore.recordDeliveryOutcome) return 0;
    await this.deps.initialize();
    return this.deps.accessStore.recordDeliveryOutcome({
      ...input,
      refs: input.refs?.map((ref) => ({
        ...ref,
        projectId: ref.projectId === undefined ? this.deps.getProjectHash() || null : ref.projectId
      }))
    });
  }

  /**
   * Increment access count for memories that were injected into prompts.
   *
   * Access count writes are intentionally store-scoped: the SQLite access store
   * initializes itself and no-ops in read-only mode, so this avoids triggering
   * the heavier retrieval/vector initialization path for prompt telemetry.
   */
  async incrementMemoryAccess(refs: Array<string | { kind: MemoryKind; id: string }>): Promise<void> {
    if (refs.length === 0) return;

    await this.deps.accessStore.incrementAccessCount(refs);
  }

  /**
   * Record a selected retrieval for helpfulness analytics.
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
      memoryKind?: MemoryKind;
      memoryProjectId?: string | null;
      deliveryStatus?: DeliveryStatus;
      deliveryEvidence?: DeliveryEvidenceSource;
      shownNumber?: number;
    } & RetrievalTelemetryContext
  ): Promise<void> {
    await this.deps.initialize();
    await this.deps.accessStore.recordRetrieval(eventId, sessionId, score, query, {
      ...options,
      memoryProjectId: options?.memoryProjectId === undefined ? this.deps.getProjectHash() || null : options.memoryProjectId
    });
  }

  private resolveGraphHopOptions(
    callerOptions: RetrieveMemoriesOptions['graphHop'] | undefined
  ): RetrieveMemoriesOptions['graphHop'] | undefined {
    const graphExpansion = this.deps.memoryOperationsConfig?.graphExpansion;
    const durableOptions = graphExpansion?.enabled === true
      ? { enabled: true, maxHops: graphExpansion.maxHops }
      : undefined;

    if (!callerOptions) return durableOptions;
    if (!graphExpansion) return callerOptions;
    if (graphExpansion.enabled !== true) {
      return {
        ...callerOptions,
        enabled: false,
        maxHops: graphExpansion.maxHops ?? callerOptions.maxHops
      };
    }

    return {
      enabled: callerOptions.enabled === false ? false : true,
      maxHops: Math.min(
        graphExpansion.maxHops ?? Number.POSITIVE_INFINITY,
        callerOptions.maxHops ?? graphExpansion.maxHops ?? 1
      ),
      hopPenalty: callerOptions.hopPenalty
    };
  }

  private async recordAutomaticTrace(
    query: string,
    result: UnifiedRetrievalResult,
    options: RetrieveMemoriesOptions | undefined,
    projectHash: string | null,
    telemetry: RetrievalTelemetryContext | undefined
  ): Promise<void> {
    const selectedEventIds = result.memories.map((memory) => memory.event.id);
    const selectedDetails = (result.selectedDebug || []).map((detail) => ({
      eventId: detail.eventId,
      score: detail.score,
      semanticScore: detail.semanticScore,
      lexicalScore: detail.lexicalScore,
      recencyScore: detail.recencyScore,
      lanes: detail.lanes,
    }));
    const candidateDetails = (result.candidateDebug || []).map((detail) => ({
      eventId: detail.eventId,
      score: detail.score,
      semanticScore: detail.semanticScore,
      lexicalScore: detail.lexicalScore,
      recencyScore: detail.recencyScore,
      lanes: detail.lanes,
    }));
    const candidateEventIds = candidateDetails.length > 0
      ? candidateDetails.map((detail) => detail.eventId)
      : selectedEventIds;

    await this.deps.traceStore.recordRetrievalTrace({
      sessionId: options?.sessionId,
      projectHash: projectHash || undefined,
      queryText: result.effectiveQueryText || query,
      rawQueryText: result.rawQueryText || (result.queryRewriteKind ? query : undefined),
      queryRewriteKind: result.queryRewriteKind || 'none',
      strategy: options?.strategy || 'auto',
      candidateEventIds,
      selectedEventIds,
      candidateDetails,
      selectedDetails,
      confidence: result.matchResult.confidence,
      fallbackTrace: result.fallbackTrace || [],
      outcomeDiagnostics: result.outcomeDiagnostics,
      presentationMode: telemetry?.presentationMode,
      triggerType: telemetry?.triggerType,
      deliveryClient: telemetry?.deliveryClient,
      // Retriever lanes only ever return events, so the kind is known here.
      items: candidateEventIds.map((eventId, index) => ({
        kind: 'event' as const,
        id: eventId,
        projectId: projectHash,
        rank: index,
        selected: selectedEventIds.includes(eventId)
      })),
      requestId: telemetry?.requestId,
      evaluationRunId: telemetry?.evaluationRunId,
      runtimeVersion: telemetry?.runtimeVersion
    });
  }

  private isLightweightFastRead(options: RetrieveMemoriesOptions | undefined): boolean {
    const requiresSharedRuntime = options?.includeShared === true && this.deps.hasSharedStore();

    return options?.strategy === 'fast'
      && !requiresSharedRuntime
      && options.adaptiveRerank !== true;
  }

  private getConfiguredRerankWeights(): RerankWeights | undefined {
    const semantic = Number(process.env.MEMORY_RERANK_WEIGHT_SEMANTIC ?? '');
    const lexical = Number(process.env.MEMORY_RERANK_WEIGHT_LEXICAL ?? '');
    const recency = Number(process.env.MEMORY_RERANK_WEIGHT_RECENCY ?? '');

    const allFinite = [semantic, lexical, recency].every((value) => Number.isFinite(value));
    if (!allFinite) return undefined;

    const nonNegative = [semantic, lexical, recency].every((value) => value >= 0);
    const total = semantic + lexical + recency;
    if (!nonNegative || total <= 0) return undefined;

    return {
      semantic: semantic / total,
      lexical: lexical / total,
      recency: recency / total,
    };
  }

  private async getRerankWeights(adaptive: boolean): Promise<RerankWeights | undefined> {
    const configured = this.getConfiguredRerankWeights();
    if (configured) return configured;
    if (adaptive) return this.getAdaptiveRerankWeights();
    return undefined;
  }

  private async getAdaptiveRerankWeights(): Promise<RerankWeights | undefined> {
    try {
      const stats = await this.deps.traceStore.getHelpfulnessStats();
      if (stats.totalEvaluated < 20) return undefined;

      // Base weights.
      let semantic = 0.7;
      let lexical = 0.2;
      let recency = 0.1;

      if (stats.avgScore < 0.45) {
        semantic -= 0.1;
        lexical += 0.1;
      } else if (stats.avgScore > 0.75) {
        semantic += 0.05;
        lexical -= 0.05;
      }

      if (stats.unhelpful > stats.helpful) {
        recency += 0.05;
        semantic -= 0.03;
        lexical -= 0.02;
      }

      return { semantic, lexical, recency };
    } catch {
      return undefined;
    }
  }

  private async rewriteQueryIntent(query: string): Promise<string | null> {
    if (process.env.MEMORY_INTENT_REWRITE_ENABLED !== '1') return null;

    const apiUrl = process.env.COMPANY_STOCK_API_URL || process.env.COMPANY_INT_API_URL;
    if (!apiUrl) return null;

    const controller = new AbortController();
    const timeoutMs = Number(process.env.MEMORY_INTENT_REWRITE_TIMEOUT_MS || 5000);
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const prompt = [
        'Rewrite user query for memory retrieval intent expansion.',
        'Return plain text only, one line, no markdown.',
        `Query: ${query}`,
      ].join('\n');

      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: '*/*',
          Origin: process.env.COMPANY_INT_ORIGIN || 'http://company-int.aplusai.ai',
          Referer: process.env.COMPANY_INT_REFERER || 'http://company-int.aplusai.ai/',
        },
        body: JSON.stringify({
          question: prompt,
          company_name: null,
          conversation_id: null,
        }),
        signal: controller.signal,
      });

      const text = (await res.text()).trim();
      if (!text) return null;

      const oneLine = text
        .replace(/^data:\s*/gm, '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .join(' ')
        .slice(0, 240);

      if (!oneLine || oneLine.toLowerCase() === query.toLowerCase()) return null;
      return oneLine;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }
}

export function createRetrievalOrchestrator(
  deps: RetrievalOrchestratorDeps
): RetrievalOrchestrator {
  return new RetrievalOrchestrator(deps);
}
