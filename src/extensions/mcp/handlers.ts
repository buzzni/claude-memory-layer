/**
 * MCP Tool Handlers
 * Implementation of tool calls
 */

import { randomUUID } from 'crypto';
import { readProjectSearchAliases } from './project-search-aliases.js';
import { recordReferenceNavigationOnDb } from '../../core/retrieval-navigation.js';
import { evaluateDerivedEvidenceShadow } from '../../core/operations/derived-evidence-candidates.js';
import type { RecordReferenceNavigationResult } from '../../core/retrieval-telemetry.js';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import * as path from 'node:path';

import {
  getDefaultMemoryService,
  getReadOnlyMemoryService,
  getReadOnlyMemoryServiceForProject,
  getMemoryServiceForProject,
  getQueryEmbeddingMemoryService,
  getQueryEmbeddingMemoryServiceForProject,
  shutdownMemoryServices,
  type MemoryService
} from '../../services/memory-service.js';
import {
  createReadOnlyDiagnosticsService,
  MemoryStoreResolutionError,
  type ReadOnlyDiagnosticsService
} from '../../services/read-only-diagnostics-service.js';
import { SQLiteEventStore, notActiveQuarantinedSql } from '../../core/sqlite-event-store.js';
import { createSharedEventStore } from '../../core/shared-event-store.js';
import { createSharedStore, type SharedActorIdentity } from '../../core/shared-store.js';
import { EntityRepo } from '../../core/entity-repo.js';
import { createSQLiteDatabase, sqliteClose, sqliteGet, sqliteAll, type SQLiteDatabase } from '../../core/sqlite-wrapper.js';
import { createSessionHistoryImporter, forceSkipReason, type ImportResult } from '../../services/session-history-importer.js';
import { createCodexSessionHistoryImporter } from '../../services/codex-session-history-importer.js';
import { createHermesSessionHistoryImporter } from '../../services/hermes-session-history-importer.js';
import {
  fetchExternalMarketContext,
  renderExternalMarketContextReport,
  type ExternalMarketProvider
} from '../../core/external-market-context.js';
import { generateCitationId } from '../../core/citation-generator.js';
import { fenceRecallBlock, sanitizeRecallText } from '../../core/recall-sanitizer.js';
import { eventOrigin, memoryOriginLabelSuffix, type MemoryOrigin } from '../../core/memory-origin.js';
import { getProjectStoragePath, hashLessonProjectPath, hashProjectPath, resolveMemoryRootMarkerPath } from '../../core/registry/project-path.js';
import { ExistingStoreReadError, withExistingStoreReadSnapshot } from '../../core/registry/existing-store.js';
import { applyPrivacyFilter, applyPrivacyFilterUntilSettled, maskSensitiveInput, maskUrlCredentials } from '../../core/privacy/filter.js';
import {
  ActionRepository,
  ActorCardRepository,
  ActorRepository,
  CanonicalMemoryAccessService,
  CanonicalMemoryInjectionService,
  resolveCanonicalMemoryPermissionMode,
  CheckpointRepository,
  CoreMemoryBlockRepository,
  FacetRepository,
  FrontierService,
  GraphPathService,
  LessonCandidateService,
  LessonRepository,
  LessonService,
  MemoryAssetCatalogService,
  MemoryAssetPermissionSchema,
  MemoryAssetPermissionService,
  SharedCanonicalMemoryAssetReadService,
  MemoryAssetStatusSchema,
  MemoryAssetTypeSchema,
  MemoryAssetVisibilitySchema,
  PerspectiveObservationRepository,
  QueryEntityExtractor,
  RETENTION_POLICY_VERSION,
  runRetentionAudit,
  TemporalGraphService,
  type FrontierItem,
  type GraphPathExpandResult,
  type MemoryAction,
  type MemoryAsset,
  type MemoryAssetBinding,
  type MemoryAssetGrant,
  type MemoryAssetCatalogSyncResult,
  type MemoryCheckpoint,
  type CanonicalMemoryInjection,
  type MemoryFacetAssignment,
  type QueryEntityCandidate,
  type TemporalGraphExpandResult
} from '../../core/operations/index.js';
import { SharedMemoryActorAdapter } from '../shared-memory/shared-memory-actor-adapter.js';
import { resolveSharedMemoryStoragePath } from '../../services/memory-service-config.js';
import { DEFAULT_EMBEDDING_MODEL } from '../../extensions/vector/embedder.js';
import {
  expandKeywordQuery,
  keywordConcepts,
  isGenericContinuationQuery,
  isShortRepairFollowUpQuery,
  isLowSignalContextContent
} from '../../core/retrieval-quality.js';
import type { RetrievalMode } from '../../core/retriever.js';
import type { RetrievalOutcomeDiagnostics, RetrievalOutcomeReason } from '../../core/retrieval-telemetry.js';
import {
  ContextCompressor,
  summarizeCompressionTelemetry,
  type ContextCompressionMetadata,
  type ContextCompressionMode
} from '../../core/context-compressor.js';
import type {
  ActorCard,
  Config,
  CoreMemoryBlock,
  CoreMemoryBlockKey,
  Entity,
  EventType,
  MemoryLesson,
  MemoryActor,
  MemoryEvent,
  OutboxStats,
  PerspectiveObservation,
  PerspectiveObservationLevel
} from '../../core/types.js';
import { fitTokenBudget, loadTokenBudget, type TokenBudget } from './context-token-budget.js';
import { retrieveSemanticMemories } from '../../adapters/claude/hooks/semantic-daemon-client.js';
import {
  extractLessonWithLlm,
  getLessonProviderName,
  isLlmLessonExtractionEnabled
} from '../../adapters/llm/lesson-extraction-llm.js';
import { CliProviderError } from '../../adapters/llm/cli-provider.js';
import { CIRCUIT_OPEN_CODE, readProviderCircuitStates } from '../../adapters/llm/provider-circuit-breaker.js';
import type { LessonExtractionStats } from '../../core/operations/lesson-candidate-service.js';
import { rankCuratedLessonsHybrid } from './hybrid-lesson-ranking.js';
import { rankCuratedLessons } from './lesson-ranking.js';
import { isReadOnlyMcpRuntime, READ_ONLY_MCP_TOOL_NAMES } from './read-only-runtime.js';
import { DaemonQueryEmbedder, isQueryEmbeddingUnavailableError } from './daemon-query-embedder.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

type ToolResult = CallToolResult;

type MemoryToolArgs = Record<string, unknown>;

/** Release process-scoped services owned by MCP handlers. */
export const shutdownMcpMemoryServices = shutdownMemoryServices;

/**
 * Cached because the MCP server's cwd is fixed for the life of the process —
 * the client sets it at spawn — and resolving it shells out to git.
 */
let autoProjectPathCache: { cwd: string; resolved: string | null } | undefined;

/**
 * The project this MCP server was spawned for, inferred from its own cwd.
 *
 * Callers that omit `projectPath` used to land on the global store, which
 * nothing in a hook-driven deployment ever writes to — every hook writes to a
 * per-project store. A search without the argument therefore returned nothing
 * while the project store held thousands of events, and the caller had no
 * signal that it had queried the wrong place.
 *
 * cwd is a sound signal here: clients spawn one stdio server per session with
 * cwd set to that session's directory. `hashProjectPath` already folds
 * worktrees and subdirectories onto the main checkout, so any cwd inside a
 * repository lands on exactly the store the hooks write to.
 *
 * Returns null unless a store already exists. That guard matters:
 * `getMemoryServiceForProject` creates a store for whatever path it is given,
 * so an unguarded fallback would litter `projects/` with empty stores for
 * every non-project directory an MCP server happens to start in.
 */
function resolveAutoProjectPath(): string | null {
  const cwd = process.cwd();
  if (autoProjectPathCache?.cwd === cwd) return autoProjectPathCache.resolved;

  let resolved: string | null = null;
  try {
    if (existsSync(path.join(getProjectStoragePath(cwd), 'events.sqlite'))) {
      resolved = cwd;
    }
  } catch {
    // Unreadable cwd or a git invocation that fails: fall back to global
    // rather than failing the tool call.
  }

  autoProjectPathCache = { cwd, resolved };
  return resolved;
}

/**
 * Fills in `projectPath` from the server's cwd when the caller omitted it.
 *
 * Applied once at the entry point rather than at each use, because several
 * tools read `args.projectPath` independently (the perspective validator, the
 * import guard, the import handler); resolving in one place keeps them from
 * disagreeing about which project a single call is about.
 *
 * An explicitly supplied value is never overridden, including a relative one —
 * that stays an error rather than being silently replaced.
 */
export function withAutoProjectPath(args: Record<string, unknown>): Record<string, unknown> {
  if (hasSuppliedArg(args, 'projectPath')) return args;
  const autoPath = resolveAutoProjectPath();
  if (!autoPath) return args;
  return { ...args, projectPath: autoPath };
}

function resolveMemoryService(name: string, args: MemoryToolArgs): MemoryService {
  const projectPath = typeof args.projectPath === 'string' ? args.projectPath.trim() : '';
  if (usesLocalEmbeddingModel(name, args)) {
    return projectPath.length > 0 ? getMemoryServiceForProject(projectPath) : getDefaultMemoryService();
  }
  const queryEmbedder = getDaemonQueryEmbedder();
  return projectPath.length > 0
    ? getQueryEmbeddingMemoryServiceForProject(projectPath, queryEmbedder)
    : getQueryEmbeddingMemoryService(queryEmbedder);
}

const MCP_LOCAL_MODEL_ENV = 'CLAUDE_MEMORY_MCP_LOCAL_MODEL';

/**
 * The MCP server keeps no embedding model of its own: one did cost 1.4 GB per
 * conversation, and the semantic daemon already holds one. Search queries are
 * embedded by the daemon, and the embedding outbox is left to the hooks.
 * Only a call that asks to process embeddings now loads the model here, as
 * does every call when CLAUDE_MEMORY_MCP_LOCAL_MODEL=true (for a machine
 * without the hooks that run the daemon).
 */
function usesLocalEmbeddingModel(name: string, args: MemoryToolArgs): boolean {
  if (process.env[MCP_LOCAL_MODEL_ENV] === 'true') return true;
  return (name === 'mem-import-latest' && args.processEmbeddings === true)
    || (name === 'mem-context-pack' && args.refreshEmbeddings === true);
}

let daemonQueryEmbedder: DaemonQueryEmbedder | null = null;

function getDaemonQueryEmbedder(): DaemonQueryEmbedder {
  daemonQueryEmbedder ??= new DaemonQueryEmbedder();
  return daemonQueryEmbedder;
}

function resolveReadOnlyMemoryService(args: MemoryToolArgs): MemoryService {
  const projectPath = typeof args.projectPath === 'string' ? args.projectPath.trim() : '';
  return projectPath.length > 0
    ? getReadOnlyMemoryServiceForProject(projectPath)
    : getReadOnlyMemoryService();
}

const LIGHTWEIGHT_READ_TOOL_NAMES = new Set([
  'mem-timeline',
  'mem-details',
  'mem-stats',
  'mem-project-timeline',
  'mem-source-ref'
]);

function hasSuppliedArg(args: Record<string, unknown>, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(args, name) && args[name] !== undefined;
}

function hasEnabledOrMalformedBooleanPerspectiveArg(args: Record<string, unknown>, name: string): boolean {
  return hasSuppliedArg(args, name) && args[name] !== false;
}

function hasMemContextPackPerspectiveArgs(args: Record<string, unknown>): boolean {
  return hasSuppliedArg(args, 'observerActorId')
    || hasSuppliedArg(args, 'targetActorId')
    || hasSuppliedArg(args, 'observedActorId')
    || hasEnabledOrMalformedBooleanPerspectiveArg(args, 'includeActorCard')
    || hasEnabledOrMalformedBooleanPerspectiveArg(args, 'includePerspectiveObservations')
    || hasEnabledOrMalformedBooleanPerspectiveArg(args, 'limitToSession')
    || hasSuppliedArg(args, 'reasoningLevel');
}

function isAbsoluteProjectPath(value: string): boolean {
  return path.isAbsolute(value) || path.win32.isAbsolute(value);
}

function validateMemContextPackPerspectiveArgs(args: Record<string, unknown>): void {
  const projectPath = optionalString(args.projectPath);
  if (!projectPath || !isAbsoluteProjectPath(projectPath)) {
    throw new Error('mem-context-pack perspective context requires an explicit absolute projectPath before memory access');
  }
  requiredOperationString(args.observerActorId, 'observerActorId');
  requiredOperationString(args.targetActorId ?? args.observedActorId, 'targetActorId');
}

type McpHandlerDomainName = 'compatibility' | 'context-search' | 'source-import' | 'operations' | 'graph-lessons' | 'governance-assets' | 'perspective-shared';

/**
 * Every MCP tool result leaves through here (registry domains and the
 * compatibility handleToolCall alike), so this is where recalled text in tool
 * output is sanitized before it reaches the agent.
 */
export async function handleToolCallInDomain(
  domain: McpHandlerDomainName,
  name: string,
  rawArgs: Record<string, unknown>
): Promise<ToolResult> {
  const result = await dispatchToolCall(domain, name, rawArgs);
  return {
    ...result,
    content: result.content.map((item) => item.type === 'text' ? { ...item, text: sanitizeRecallText(item.text) } : item)
  };
}

async function dispatchToolCall(
  _domain: McpHandlerDomainName,
  name: string,
  rawArgs: Record<string, unknown>
): Promise<ToolResult> {
  try {
    const constrainedReads = isReadOnlyMcpRuntime();
    if (constrainedReads && (!READ_ONLY_MCP_TOOL_NAMES.has(name)
      || (name === 'mem-context-pack' && rawArgs.refreshLatest === true))) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Error [read_only_runtime]: This MCP runtime supports snapshot reads only; imports and writes require an authorized writable runtime.' }],
        structuredContent: { code: 'read_only_runtime', retryable: false, remediation: 'writable_runtime' }
      };
    }
    if (name === 'external-market-context') {
      return await handleExternalMarketContext(rawArgs);
    }

    if (name === 'mem-handoff') return await handleMemHandoff(rawArgs);

    // Every memory tool below shares one project, so resolve it once here.
    const args = withAutoProjectPath(rawArgs);

    if (name === 'mem-context-pack' && hasMemContextPackPerspectiveArgs(args)) {
      validateMemContextPackPerspectiveArgs(args);
    }

    const tokenBudget = name === 'mem-context-pack'
      ? await validateMemContextPackBudgetArgs(args)
      : undefined;

    if (MEMORY_OPERATION_TOOL_NAMES.has(name)) {
      return await handleMemoryOperationTool(name, args);
    }

    if (SHARED_MEMORY_ACTOR_TOOL_NAMES.has(name)) {
      return await handleSharedMemoryActorTool(name, args);
    }

    if (name === 'mem-import-latest' || (name === 'mem-context-pack' && args.refreshLatest === true)) {
      const projectPath = optionalString(args.projectPath);
      if (!projectPath || !path.isAbsolute(projectPath)) {
        const toolName = name === 'mem-context-pack' ? 'mem-context-pack refreshLatest' : 'mem-import-latest';
        return {
          content: [{ type: 'text', text: `Error: ${toolName} requires an explicit absolute projectPath.` }],
          isError: true
        };
      }
    }

    if (name === 'mem-stats') {
      return await handleReadOnlyMemStats(args);
    }

    const ownsReadOnlyService = constrainedReads || (name === 'mem-context-pack' && args.refreshLatest === false);
    const memoryService = ownsReadOnlyService
      ? resolveReadOnlyMemoryService(args)
      : resolveMemoryService(name, args);
    try {
      if (!ownsReadOnlyService && !LIGHTWEIGHT_READ_TOOL_NAMES.has(name)) {
        await memoryService.initialize();
      }

      switch (name) {
      case 'mem-search':
        return await handleMemSearch(memoryService, args);

      case 'mem-timeline':
        return await handleMemTimeline(memoryService, args);

      case 'mem-details':
        return await handleMemDetails(memoryService, args);

      case 'mem-context-pack':
        return await handleMemContextPack(memoryService, args, tokenBudget);

      case 'mem-import-latest':
        return await handleMemImportLatest(memoryService, args);

      case 'mem-project-timeline':
        return await handleMemProjectTimeline(memoryService, args);

      case 'mem-source-ref':
        return await handleMemSourceRef(memoryService, args);

        default:
          return {
            content: [{ type: 'text', text: `Unknown tool: ${name}` }],
            isError: true
          };
      }
    } finally {
      if (ownsReadOnlyService) {
        try {
          await memoryService.shutdown();
        } catch (error) {
          // Snapshot/service cleanup is best effort. Do not replace a completed
          // read response (or its original failure) with a secondary close error.
          if (process.env.CLAUDE_MEMORY_DEBUG) {
            console.error('Read-only memory service cleanup failed:', safeErrorSummary(error));
          }
        }
      }
    }
  } catch (error) {
    return safeMcpErrorResult(error);
  }
}

/**
 * Compatibility dispatcher retained for callers importing the historical
 * handleToolCall path. The MCP server itself dispatches through the bounded
 * registry domains and calls handleToolCallInDomain instead.
 */
export async function handleToolCall(
  name: string,
  rawArgs: Record<string, unknown>
): Promise<ToolResult> {
  return handleToolCallInDomain('compatibility', name, rawArgs);
}

const MEMORY_OPERATION_TOOL_NAMES = new Set([
  'mem-facet-query',
  'mem-facet-tag',
  'mem-action-list',
  'mem-action-update',
  'mem-frontier',
  'mem-checkpoint-create',
  'mem-checkpoint-list',
  'mem-retention-audit',
  'mem-graph-query',
  'mem-lesson-candidates',
  'mem-lesson-list',
  'mem-lesson-get',
  'mem-lesson-save',
  'mem-asset-create',
  'mem-asset-get',
  'mem-asset-list',
  'mem-asset-catalog-sync',
  'mem-asset-update',
  'mem-asset-bind',
  'mem-asset-grant-set',
  'mem-asset-check',
  'mem-actor-list',
  'mem-actor-card-get',
  'mem-actor-card-upsert',
  'mem-entity-supersede',
  'mem-core-block-get',
  'mem-core-block-update',
  'mem-perspective-query',
  'mem-perspective-context',
  'mem-perspective-observation-create',
  'mem-perspective-observation-delete'
]);

const SHARED_MEMORY_ACTOR_TOOL_NAMES = new Set([
  'mem-shared-actor-link',
  'mem-shared-actor-status',
  'mem-shared-actor-unlink',
  'mem-shared-search',
  'mem-shared-asset-get'
]);

interface MemoryOperationContext {
  projectPath: string;
  projectHash: string;
  /** Keys lesson rows; differs from projectHash only below a .claude-memory-root marker. */
  lessonProjectHash: string;
  db: SQLiteDatabase;
}

async function handleSharedMemoryActorTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const projectHash = hashProjectPath(requiredProjectPath(args));
  const requesterActorId = requesterActorIdArg(args);
  switch (name) {
    case 'mem-shared-actor-link': {
      const sharedPrincipalId = requiredOperationString(args.sharedPrincipalId, 'sharedPrincipalId');
      const result = await withSharedMemoryActorAdapter(async (adapter) => {
        const identity = await adapter.link({
          projectHash,
          actorId: requesterActorId,
          sharedPrincipalId
        });
        return jsonResult({ operation: name, projectHash, identity: formatSharedActorIdentity(identity) });
      }, { createIfMissing: true });
      if (!result) throw new Error('Shared memory store could not be created');
      return result;
    }
    case 'mem-shared-actor-status': {
      const result = await withSharedMemoryActorAdapter(async (adapter) => {
        const identity = await adapter.status({ projectHash, actorId: requesterActorId });
        return jsonResult({
          operation: name,
          projectHash,
          linked: Boolean(identity),
          identity: identity ? formatSharedActorIdentity(identity) : undefined
        });
      });
      return result ?? jsonResult({ operation: name, projectHash, linked: false });
    }
    case 'mem-shared-actor-unlink': {
      const result = await withSharedMemoryActorAdapter(async (adapter) => {
        const unlinked = await adapter.unlink({ projectHash, actorId: requesterActorId });
        return jsonResult({ operation: name, projectHash, unlinked });
      });
      return result ?? jsonResult({ operation: name, projectHash, unlinked: false });
    }
    case 'mem-shared-search': {
      const query = requiredOperationString(args.query, 'query');
      const topK = numberArg(args.topK, 5, 1, 20);
      const minConfidence = boundedNumberArg(args.minConfidence, 0.5, 0, 1);
      const result = await withSharedMemoryActorAdapter(async (adapter) => {
        const result = await adapter.search({
          projectHash,
          actorId: requesterActorId,
          query,
          topK,
          minConfidence
        });
        return jsonResult({
          operation: name,
          projectHash,
          linked: Boolean(result.identity),
          sourceProjectHashes: result.sourceProjectHashes,
          count: result.entries.length,
          entries: result.entries.map(formatSharedTroubleshootingEntry)
        });
      });
      return result ?? jsonResult({
        operation: name,
        projectHash,
        linked: false,
        sourceProjectHashes: [],
        count: 0,
        entries: []
      });
    }
    case 'mem-shared-asset-get': {
      const sourceProjectPath = requiredOperationString(args.sourceProjectPath, 'sourceProjectPath');
      if (!isAbsoluteProjectPath(sourceProjectPath)) {
        throw new Error('sourceProjectPath must be an absolute project path');
      }
      const sourceActorId = requiredOperationString(args.sourceActorId, 'sourceActorId');
      const sourceProjectHash = hashProjectPath(sourceProjectPath);
      const canonicalType = requiredOperationString(args.canonicalType, 'canonicalType');
      const canonicalId = requiredOperationString(args.canonicalId, 'canonicalId');
      if (canonicalType !== 'lesson' && canonicalType !== 'core_memory_block') {
        throw new Error('canonicalType must be lesson or core_memory_block');
      }
      const result = await withSharedMemoryActorAdapter(async (adapter) => {
        if (!await adapter.sharesPrincipalWith({
          projectHash,
          actorId: requesterActorId,
          sourceProjectHash,
          sourceActorId
        })) {
          return jsonResult({ operation: name, projectHash, found: false });
        }

        const sourceDbPath = path.join(getProjectStoragePath(sourceProjectPath), 'events.sqlite');
        if (!existsSync(sourceDbPath)) return jsonResult({ operation: name, projectHash, found: false });
        const sourceDb = createSQLiteDatabase(sourceDbPath, { readonly: true, walMode: false });
        try {
          const requiredTables = [
            'memory_assets',
            'memory_asset_bindings',
            'memory_asset_grants',
            canonicalType === 'lesson' ? 'memory_lessons' : 'core_memory_blocks'
          ];
          if (!requiredTables.every((tableName) => sqliteTableExists(sourceDb, tableName))) {
            return jsonResult({ operation: name, projectHash, found: false });
          }
          const asset = await new SharedCanonicalMemoryAssetReadService(sourceDb).get({
            projectHash: sourceProjectHash,
            lessonProjectHash: hashLessonProjectPath(sourceProjectPath),
            actorId: sourceActorId,
            canonicalType,
            canonicalId
          });
          return jsonResult({
            operation: name,
            projectHash,
            found: Boolean(asset),
            asset: asset ? formatSharedCanonicalMemoryAsset(asset) : undefined
          });
        } finally {
          sqliteClose(sourceDb);
        }
      });
      return result ?? jsonResult({ operation: name, projectHash, found: false });
    }
    default:
      throw new Error(`Unknown shared memory actor tool: ${name}`);
  }
}

async function withSharedMemoryActorAdapter<T>(
  callback: (adapter: SharedMemoryActorAdapter) => Promise<T>,
  options: { createIfMissing?: boolean } = {}
): Promise<T | null> {
  const sharedStoragePath = resolveSharedMemoryStoragePath();
  const dbPath = path.join(sharedStoragePath, 'shared.duckdb');
  if (!existsSync(dbPath)) {
    if (!options.createIfMissing) return null;
    mkdirSync(sharedStoragePath, { recursive: true });
  }
  const eventStore = createSharedEventStore(dbPath);
  await eventStore.initialize();
  try {
    return await callback(new SharedMemoryActorAdapter(createSharedStore(eventStore)));
  } finally {
    await eventStore.close();
  }
}

function sqliteTableExists(db: SQLiteDatabase, tableName: string): boolean {
  return Boolean(sqliteGet<{ name: string }>(
    db,
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
    [tableName]
  ));
}

function formatSharedActorIdentity(identity: SharedActorIdentity): Record<string, unknown> {
  return {
    projectHash: sanitizeOperationString(identity.projectHash, 240),
    actorId: sanitizeOperationString(identity.actorId, 240),
    sharedPrincipalId: sanitizeOperationString(identity.sharedPrincipalId, 240),
    createdAt: isoDate(identity.createdAt),
    updatedAt: isoDate(identity.updatedAt)
  };
}

function formatSharedTroubleshootingEntry(entry: {
  entryId: string;
  sourceProjectHash: string;
  sourceEntryId: string;
  title: string;
  symptoms: string[];
  rootCause: string;
  solution: string;
  topics: string[];
  technologies?: string[];
  confidence: number;
}): Record<string, unknown> {
  return {
    entryId: sanitizeOperationString(entry.entryId, 240),
    sourceProjectHash: sanitizeOperationString(entry.sourceProjectHash, 240),
    sourceEntryId: sanitizeOperationString(entry.sourceEntryId, 240),
    title: sanitizeOperationString(entry.title, 240),
    symptoms: compactStringArray(entry.symptoms, 20, 240),
    rootCause: sanitizeOperationString(entry.rootCause, 500),
    solution: sanitizeOperationString(entry.solution, 500),
    topics: compactStringArray(entry.topics, 20, 120),
    technologies: compactStringArray(entry.technologies, 20, 120),
    confidence: entry.confidence
  };
}

function formatSharedCanonicalMemoryAsset(asset: {
  asset: MemoryAsset;
  canonicalType: 'lesson' | 'core_memory_block';
  canonicalId: string;
  value: MemoryLesson | CoreMemoryBlock;
}): Record<string, unknown> {
  const canonical = asset.canonicalType === 'lesson'
    ? formatLesson(asset.value as MemoryLesson)
    : formatCoreMemoryBlock(asset.value as CoreMemoryBlock);
  return {
    asset: formatMemoryAsset(asset.asset),
    canonicalType: asset.canonicalType,
    canonicalId: sanitizeOperationString(asset.canonicalId, 240),
    canonical
  };
}

async function handleMemoryOperationTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  if (name === 'mem-retention-audit' && args.dryRun === false) {
    throw new Error('mem-retention-audit is dry-run only; hard delete and mutating retention actions are not exposed');
  }

  return await withMemoryOperationContext(args, async (context) => {
    switch (name) {
      case 'mem-facet-query':
        return jsonResult(await handleFacetQuery(context, args));
      case 'mem-facet-tag':
        return jsonResult(await handleFacetTag(context, args));
      case 'mem-action-list':
        return jsonResult(await handleActionList(context, args));
      case 'mem-action-update':
        return jsonResult(await handleActionUpdate(context, args));
      case 'mem-frontier':
        return jsonResult(await handleFrontier(context, args));
      case 'mem-checkpoint-create':
        return jsonResult(await handleCheckpointCreate(context, args));
      case 'mem-checkpoint-list':
        return jsonResult(await handleCheckpointList(context, args));
      case 'mem-retention-audit':
        return jsonResult(handleRetentionAudit(context, args));
      case 'mem-graph-query':
        return jsonResult(handleGraphQuery(context, args));
      case 'mem-lesson-candidates':
        return jsonResult(await handleLessonCandidates(context, args));
      case 'mem-lesson-list':
        return jsonResult(await handleLessonList(context, args));
      case 'mem-lesson-get':
        return jsonResult(await handleLessonGet(context, args), { keepPaths: true });
      case 'mem-lesson-save':
        return jsonResult(await handleLessonSave(context, args));
      case 'mem-asset-create':
        return jsonResult(await handleMemoryAssetCreate(context, args));
      case 'mem-asset-get':
        return jsonResult(await handleMemoryAssetGet(context, args));
      case 'mem-asset-list':
        return jsonResult(await handleMemoryAssetList(context, args));
      case 'mem-asset-catalog-sync':
        return jsonResult(await handleMemoryAssetCatalogSync(context, args));
      case 'mem-asset-update':
        return jsonResult(await handleMemoryAssetUpdate(context, args));
      case 'mem-asset-bind':
        return jsonResult(await handleMemoryAssetBind(context, args));
      case 'mem-asset-grant-set':
        return jsonResult(await handleMemoryAssetGrantSet(context, args));
      case 'mem-asset-check':
        return jsonResult(handleMemoryAssetCheck(context, args));
      case 'mem-actor-list':
        return jsonResult(await handleActorList(context, args));
      case 'mem-actor-card-get':
        return jsonResult(await handleActorCardGet(context, args));
      case 'mem-actor-card-upsert':
        return jsonResult(await handleActorCardUpsert(context, args));
      case 'mem-entity-supersede':
        return jsonResult(await handleEntitySupersede(context, args));
      case 'mem-core-block-get':
        return jsonResult(await handleCoreMemoryBlockGet(context, args));
      case 'mem-core-block-update':
        return jsonResult(await handleCoreMemoryBlockUpdate(context, args));
      case 'mem-perspective-query':
        return jsonResult(await handlePerspectiveQuery(context, args));
      case 'mem-perspective-context':
        return jsonResult(await handlePerspectiveContext(context, args));
      case 'mem-perspective-observation-create':
        return jsonResult(await handlePerspectiveObservationCreate(context, args));
      case 'mem-perspective-observation-delete':
        return jsonResult(await handlePerspectiveObservationDelete(context, args));
      default:
        throw new Error(`Unknown memory operation tool: ${name}`);
    }
  }, READ_ONLY_MEMORY_OPERATION_TOOL_NAMES.has(name));
}

/** Pure reads served from one validated snapshot; they never create, migrate, or write the canonical store. */
const READ_ONLY_MEMORY_OPERATION_TOOL_NAMES = new Set(['mem-lesson-get', 'mem-lesson-list']);

/**
 * Columns the lesson reader cannot default. Later additions (revision,
 * recall_enabled, scope, validation_json, ...) are optional so stores written
 * by older releases stay readable.
 */
const LESSON_READ_REQUIRED_COLUMNS = {
  memory_lessons: [
    'lesson_id', 'project_hash', 'name', 'trigger', 'steps_json', 'confidence',
    'source_session_ids', 'source_event_ids', 'failure_modes_json', 'skill_candidate',
    'created_at', 'updated_at'
  ]
} as const;

async function withMemoryOperationContext<T>(
  args: Record<string, unknown>,
  callback: (context: MemoryOperationContext) => Promise<T> | T,
  readOnly = false
): Promise<T> {
  const projectPath = requiredProjectPath(args);
  const projectHash = hashProjectPath(projectPath);
  const lessonProjectHash = hashLessonProjectPath(projectPath);
  if (readOnly) {
    // Lesson references must remain readable when the canonical store is
    // mounted read-only. One snapshot keeps WAL/SHM bookkeeping off the source
    // store, and a missing store is reported instead of created.
    return await withExistingStoreReadSnapshot(
      projectHash,
      (db) => callback({ projectPath, projectHash, lessonProjectHash, db }),
      { requiredColumns: LESSON_READ_REQUIRED_COLUMNS }
    );
  }
  const storagePath = getProjectStoragePath(projectPath);
  const store = new SQLiteEventStore(path.join(storagePath, 'events.sqlite'), { readonly: false });
  try {
    await store.initialize();
    return await callback({ projectPath, projectHash, lessonProjectHash, db: store.getDatabase() });
  } finally {
    await store.close();
  }
}

async function handleFacetQuery(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new FacetRepository(context.db);
  const facets = await repository.query(omitUndefined({
    projectHash: context.projectHash,
    targetType: optionalString(args.targetType),
    targetId: optionalString(args.targetId),
    dimension: optionalString(args.dimension),
    value: optionalString(args.value),
    source: optionalString(args.source),
    limit: numberArg(args.limit, 50, 1, 100)
  }));
  return {
    operation: 'mem-facet-query',
    projectHash: context.projectHash,
    count: facets.length,
    facets: facets.map(formatFacet)
  };
}

async function handleFacetTag(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new FacetRepository(context.db);
  const sourceEventIds = stringArrayOperationArg(args.sourceEventIds, 20);
  const facet = await repository.assign({
    projectHash: context.projectHash,
    targetType: requiredOperationString(args.targetType, 'targetType'),
    targetId: requiredOperationString(args.targetId, 'targetId'),
    dimension: requiredOperationString(args.dimension, 'dimension'),
    value: sanitizeOperationString(requiredOperationString(args.value, 'value'), 240),
    confidence: numberArg(args.confidence, 1, 0, 1),
    source: optionalString(args.source) ?? 'manual',
    evidenceEventIds: sourceEventIds,
    actor: sanitizeOperationString(requiredOperationString(args.actor, 'actor'), 120)
  });
  return {
    operation: 'mem-facet-tag',
    projectHash: context.projectHash,
    facet: formatFacet(facet)
  };
}

async function handleActionList(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new ActionRepository(context.db);
  const actions = await repository.list(omitUndefined({
    projectHash: context.projectHash,
    status: optionalString(args.status),
    includeTerminal: booleanArg(args.includeTerminal, false),
    limit: numberArg(args.limit, 50, 1, 100)
  }));
  return {
    operation: 'mem-action-list',
    projectHash: context.projectHash,
    count: actions.length,
    actions: actions.map(formatAction)
  };
}

async function handleActionUpdate(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new ActionRepository(context.db);
  const updateInput: Record<string, unknown> = {
    actionId: requiredOperationString(args.actionId, 'actionId'),
    projectHash: context.projectHash,
    status: requiredOperationString(args.status, 'status'),
    actor: sanitizeOperationString(requiredOperationString(args.actor, 'actor'), 120)
  };
  const sourceEventIds = stringArrayOperationArg(args.sourceEventIds, 20);
  if (sourceEventIds.length > 0) updateInput.sourceEventIds = sourceEventIds;
  const note = optionalString(args.note);
  if (note) updateInput.note = sanitizeOperationString(note, 500);

  const action = await repository.update(updateInput);
  return {
    operation: 'mem-action-update',
    projectHash: context.projectHash,
    action: formatAction(action)
  };
}

async function handleMemHandoff(args: Record<string, unknown>): Promise<ToolResult> {
  const projectPath = optionalString(args.projectPath);
  if (!projectPath || !isAbsoluteProjectPath(projectPath)) {
    throw new Error('mem-handoff requires an explicit absolute projectPath');
  }
  const projectHash = hashProjectPath(projectPath);
  const empty = { operation: 'mem-handoff', projectHash, checkpoint: null, nextAction: null, unfinished: [] };
  try {
    const handoff = await withExistingStoreReadSnapshot(projectHash, async (db) => {
      const tables = new Set(sqliteAll<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table'")
        .map(({ name }) => name));
      if (!tables.has('memory_checkpoints')) return empty;

      const now = new Date();
      const saved = new CheckpointRepository(db).latestForHandoff(projectHash, now);
      if (!saved) return empty;

      const preCompact = saved.stateJson.kind === 'pre_compact';
      const frontierTables = ['memory_actions', 'memory_action_edges', 'memory_leases', 'memory_facets'];
      const frontier = frontierTables.every((table) => tables.has(table))
        ? new FrontierService(db).rankForHandoff(projectHash, now)
        : { unfinished: [], nextAction: null };
      const formatAction = ({ action, sourceRefs }: (typeof frontier.unfinished)[number]) => ({
        actionId: sanitizeOperationString(action.actionId, 120),
        title: sanitizeOperationString(action.title, 160),
        status: action.status,
        sourceRefs: compactStringArray(sourceRefs, 3, 120)
      });
      const sources = preCompact && saved.sourceEventIds.length && saved.sessionId && tables.has('events')
        ? sqliteAll<{ id: string; event_type: string; metadata: string; content: string }>(db,
          `SELECT id, event_type, metadata, content FROM events
           WHERE session_id = ? AND id IN (SELECT value FROM json_each(?))
             AND json_valid(metadata) AND ${notActiveQuarantinedSql()}`,
          [saved.sessionId, JSON.stringify(saved.sourceEventIds)])
        : [];
      const visible = new Map(sources.filter(({ metadata, content }) => {
        const parsed: unknown = JSON.parse(metadata);
        return isPlainRecord(parsed) && !eventBelongsToDifferentProject({ metadata: parsed, content }, projectPath);
      }).map(({ id, event_type }) => [id, event_type]));
      // PreCompact stores the response ID after its prompt IDs.
      const responseId = saved.sourceEventIds.at(-1);
      const responseVisible = responseId !== undefined && visible.get(responseId) === 'agent_response'
        && saved.sourceEventIds.every((id) => visible.has(id)) && saved.sourceEventIds.indexOf(responseId) < 5;
      return {
        ...empty,
        checkpoint: {
          checkpointId: saved.checkpointId,
          kind: preCompact ? 'pre_compact' : 'checkpoint',
          sessionId: saved.sessionId && sanitizeOperationString(saved.sessionId, 120),
          createdAt: isoDate(saved.createdAt),
          title: sanitizeOperationString(saved.title, 160),
          summary: sanitizeOperationString(saved.summary, 360),
          sourceEventIds: compactStringArray(saved.sourceEventIds, 5, 120),
          ...(responseVisible && typeof saved.stateJson.lastResponse === 'string'
            ? { lastResponse: sanitizeOperationString(saved.stateJson.lastResponse, 360) }
            : {})
        },
        unfinished: frontier.unfinished.map(formatAction),
        nextAction: frontier.nextAction ? formatAction(frontier.nextAction) : null
      };
    });
    return jsonResult(handoff);
  } catch (error) {
    if (error instanceof ExistingStoreReadError && error.storeStatus === 'missing') return jsonResult(empty);
    throw error;
  }
}

async function handleFrontier(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const service = new FrontierService(context.db);
  const frontier = await service.rank({
    projectHash: context.projectHash,
    includeBlocked: booleanArg(args.includeBlocked, false),
    limit: numberArg(args.limit, 50, 1, 100)
  });
  return {
    operation: 'mem-frontier',
    projectHash: context.projectHash,
    count: frontier.length,
    frontier: frontier.map(formatFrontierItem)
  };
}

async function handleCheckpointCreate(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new CheckpointRepository(context.db);
  const targetType = requiredOperationString(args.targetType, 'targetType');
  const targetId = requiredOperationString(args.targetId, 'targetId');
  if (targetType !== 'action' && targetType !== 'session') {
    throw new Error('mem-checkpoint-create targetType must be action or session');
  }
  const label = sanitizeOperationString(requiredOperationString(args.label, 'label'), 240);
  const createInput: Record<string, unknown> = {
    projectHash: context.projectHash,
    title: label,
    summary: label,
    stateJson: sanitizeOperationRecord(isPlainRecord(args.state) ? args.state : {}),
    sourceEventIds: stringArrayOperationArg(args.sourceEventIds, 20),
    actor: sanitizeOperationString(requiredOperationString(args.actor, 'actor'), 120)
  };
  if (targetType === 'action') createInput.actionId = targetId;
  if (targetType === 'session') createInput.sessionId = targetId;

  const checkpoint = await repository.create(createInput);
  return {
    operation: 'mem-checkpoint-create',
    projectHash: context.projectHash,
    checkpoint: formatCheckpoint(checkpoint)
  };
}

async function handleCheckpointList(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new CheckpointRepository(context.db);
  const targetType = optionalString(args.targetType);
  const targetId = optionalString(args.targetId);
  const listInput: Record<string, unknown> = {
    projectHash: context.projectHash,
    limit: numberArg(args.limit, 50, 1, 100)
  };
  if (targetType || targetId) {
    if (targetType !== 'action' && targetType !== 'session') {
      throw new Error('mem-checkpoint-list targetType must be action or session when targetId is provided');
    }
    if (!targetId) throw new Error('mem-checkpoint-list targetId is required when targetType is provided');
    if (targetType === 'action') listInput.actionId = targetId;
    if (targetType === 'session') listInput.sessionId = targetId;
  }

  const checkpoints = await repository.list(listInput);
  return {
    operation: 'mem-checkpoint-list',
    projectHash: context.projectHash,
    count: checkpoints.length,
    checkpoints: checkpoints.map(formatCheckpoint)
  };
}

function handleRetentionAudit(context: MemoryOperationContext, args: Record<string, unknown>): Record<string, unknown> {
  const policyVersion = optionalString(args.policyVersion);
  if (policyVersion && policyVersion !== RETENTION_POLICY_VERSION) {
    throw new Error(`mem-retention-audit only supports retention policy ${RETENTION_POLICY_VERSION}`);
  }
  const report = runRetentionAudit(context.db, {
    projectHash: context.projectHash,
    dryRun: true,
    targetType: optionalString(args.targetType),
    targetId: optionalString(args.targetId),
    limit: numberArg(args.limit, 50, 1, 500),
    sampleLimit: numberArg(args.sampleLimit, 10, 0, 100),
    projectPath: context.projectPath
  });
  return {
    operation: 'mem-retention-audit',
    projectHash: context.projectHash,
    report
  };
}

function handleGraphQuery(context: MemoryOperationContext, args: Record<string, unknown>): Record<string, unknown> {
  const query = requiredOperationString(args.query, 'query');
  const extractor = new QueryEntityExtractor(context.db);
  const extraction = extractor.extract(
    [query, optionalString(args.startEntityTitle)].filter(Boolean).join(' '),
    { maxCandidates: numberArg(args.candidateLimit, 20, 1, 50) }
  );
  const startNodes = uniqueEntityStartNodes(extraction.candidates);
  const direction = graphDirectionArg(args.direction);
  const maxHops = numberArg(args.maxHops, 1, 1, 2);
  const maxResults = numberArg(args.limit, 20, 1, 100);
  const asOf = optionalDateArg(args.asOf, 'asOf');

  const base = {
    operation: 'mem-graph-query',
    projectHash: context.projectHash,
    query: sanitizeOperationString(query, 500),
    candidates: extraction.candidates.map(formatQueryEntityCandidate)
  };

  if (asOf) {
    const temporal = new TemporalGraphService(context.db).expand({
      startNodes,
      asOf,
      knownAt: optionalDateArg(args.knownAt, 'knownAt'),
      direction,
      maxHops,
      maxResults
    });
    return { ...base, temporal: formatTemporalGraphResult(temporal) };
  }

  const graph = new GraphPathService(context.db).expand({ startNodes, direction, maxHops, maxResults });
  return { ...base, graph: formatGraphResult(graph) };
}

/**
 * specs/lesson-recall-hooks R4 — single-lesson lookup. The session-start index
 * carries names only (ids would eat a fifth of its budget), so the model needs
 * a direct fetch instead of paging the whole catalog through mem-lesson-list.
 */
async function handleLessonGet(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new LessonRepository(context.db);
  const access = new CanonicalMemoryAccessService(context.db);
  const requesterActorId = optionalRequesterActorIdArg(args);
  access.requireRequester(requesterActorId);
  const lessonId = optionalString(args.lessonId);
  const name = optionalString(args.name);
  if (!lessonId && !name) {
    throw new Error('mem-lesson-get requires lessonId or name.');
  }
  const base = { operation: 'mem-lesson-get', projectHash: context.lessonProjectHash, permissionMode: access.mode };
  const lesson = lessonId
    ? repository.get(lessonId)
    : repository.getByProjectAndName(context.lessonProjectHash, name as string);
  // get() is keyed by id alone; never hand back a row from another project's scope.
  if (!lesson || (lesson.projectHash && lesson.projectHash !== context.lessonProjectHash)) {
    return { ...base, found: false };
  }
  if (access.mode !== 'legacy') {
    const decision = access.check({
      projectHash: context.projectHash,
      canonicalType: 'lesson',
      canonicalId: lesson.lessonId,
      requesterActorId,
      permission: 'read'
    });
    if (!decision.allowed) return { ...base, found: false };
  }
  // Opening a lesson from the session-start index is navigation of a delivered
  // reference. Recording it with the lesson kind links the open back to the
  // trace that delivered it (specs R1/R3); without the kind, this open could be
  // attributed to a same-id event delivery.
  let navigation: RecordReferenceNavigationResult = { outcome: 'unattributed', traceId: null, repeated: false };
  try {
    navigation = recordReferenceNavigationOnDb(context.db, {
      targetEventId: lesson.lessonId,
      targetKind: 'lesson',
      targetProjectId: context.projectHash,
      action: 'expand',
      navigationClient: 'mcp'
    });
  } catch {
    // Lesson disclosure stays available if telemetry cannot be written.
  }
  return {
    ...base,
    found: true,
    lesson: formatLesson(lesson, true),
    navigation: { outcome: navigation.outcome, traceId: navigation.traceId }
  };
}

async function handleLessonList(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new LessonRepository(context.db);
  const access = new CanonicalMemoryAccessService(context.db);
  const requesterActorId = optionalRequesterActorIdArg(args);
  access.requireRequester(requesterActorId);
  const limit = numberArg(args.limit, 50, 1, 100);
  const listInput = {
    projectHash: context.lessonProjectHash,
    skillCandidate: typeof args.skillCandidate === 'boolean' ? args.skillCandidate : undefined
  };
  const minConfidence = typeof args.minConfidence === 'number' ? Math.min(1, Math.max(0, args.minConfidence)) : undefined;
  let filtered: MemoryLesson[];
  if (access.mode === 'legacy') {
    const lessons = await repository.list(omitUndefined({ ...listInput, limit }));
    filtered = minConfidence === undefined
      ? lessons
      : lessons.filter((lesson) => Number(lesson.confidence ?? 0) >= minConfidence);
  } else {
    filtered = [];
    const pageSize = Math.max(100, limit);
    let offset = 0;
    while (filtered.length < limit) {
      const page = await repository.list(omitUndefined({ ...listInput, limit: pageSize, offset }));
      for (const lesson of page) {
        if (minConfidence !== undefined && Number(lesson.confidence ?? 0) < minConfidence) continue;
        const decision = access.check({
          projectHash: context.projectHash,
          canonicalType: 'lesson',
          canonicalId: lesson.lessonId,
          requesterActorId,
          permission: 'read'
        });
        if (decision.allowed) filtered.push(lesson);
        if (filtered.length === limit) break;
      }
      if (page.length < pageSize) break;
      offset += page.length;
    }
  }
  return {
    operation: 'mem-lesson-list',
    projectHash: context.lessonProjectHash,
    permissionMode: access.mode,
    count: filtered.length,
    lessons: filtered.map((lesson) => ({
      lessonId: sanitizeOperationString(String(lesson.lessonId ?? ''), 120),
      name: sanitizeOperationString(String(lesson.name ?? ''), 240),
      trigger: lesson.trigger ? sanitizeOperationString(String(lesson.trigger), 500) : undefined,
      confidence: Number(lesson.confidence ?? 0),
      skillCandidate: Boolean(lesson.skillCandidate),
      steps: Array.isArray(lesson.steps) ? lesson.steps.slice(0, 10).map((step) => sanitizeOperationString(String(step), 500)) : [],
      failureModes: Array.isArray(lesson.failureModes) ? lesson.failureModes.slice(0, 10).map((mode) => sanitizeOperationString(String(mode), 300)) : [],
      sourceEventIds: Array.isArray(lesson.sourceEventIds) ? lesson.sourceEventIds.slice(0, 10).map((id) => sanitizeOperationString(String(id), 120)) : [],
      sourceSessionIds: Array.isArray(lesson.sourceSessionIds) ? lesson.sourceSessionIds.slice(0, 10).map((id) => sanitizeOperationString(String(id), 120)) : [],
      createdAt: isoDate(lesson.createdAt),
      updatedAt: isoDate(lesson.updatedAt)
    }))
  };
}

/**
 * Splits the calls the open provider circuit skipped out of the extraction
 * stats (the service counts them as attempts that failed) and picks the note.
 * Distinguish "no patterns exist" from "extraction could not run": an empty
 * candidate list with failures, circuit skips or budget skips means retry (or
 * fix the provider), not that the project holds nothing reusable.
 */
export function describeLessonExtraction(
  candidateCount: number,
  stats: LessonExtractionStats,
  skippedByCircuit: number,
  circuit: { reason: string | null; nextProbeAt: string | null } | null
): { extraction: LessonExtractionStats & { skippedByCircuit: number }; note: string } {
  const extraction = {
    ...stats,
    freshAttempts: stats.freshAttempts - skippedByCircuit,
    failures: stats.failures - skippedByCircuit,
    skippedByCircuit
  };
  const note = skippedByCircuit > 0
    ? `The lesson provider circuit is open${circuit?.reason ? ` (${circuit.reason})` : ''}: ${skippedByCircuit} group(s) were skipped `
      + 'without calling the provider, and nothing was cached. '
      + `Call again after the next probe${circuit?.nextProbeAt ? ` at ${circuit.nextProbeAt}` : ''}.`
    : candidateCount === 0 && extraction.failures > 0
      ? 'Extraction failed for every uncached group (provider unavailable?). This is not evidence that no patterns exist — retry once the lesson provider CLI is reachable.'
      : stats.skippedNoExtractor > 0
        ? `LLM lesson extraction is disabled (CLAUDE_MEMORY_LESSON_MODE=off); ${stats.skippedNoExtractor} mined group(s) cannot produce lesson text until it is re-enabled.`
        : stats.skippedByBudget > 0
          ? `Read-only detection. ${stats.skippedByBudget} group(s) still await extraction (per-call budget); call again to continue. Review a candidate and call mem-lesson-save to promote it.`
          : 'Read-only detection. Review a candidate and call mem-lesson-save to promote it into a curated lesson.';
  return { extraction, note };
}

async function handleLessonCandidates(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  // With extraction disabled, no extractor is wired at all: an always-null
  // extractor would have its nulls cached as permanent "no lesson" verdicts
  // that keep suppressing the groups after extraction is re-enabled.
  const extractionEnabled = isLlmLessonExtractionEnabled();
  let skippedByCircuit = 0;
  const result = await new LessonCandidateService(context.db, {
    lessonExtractor: extractionEnabled
      ? async (source) => {
          try {
            return await extractLessonWithLlm(source);
          } catch (error) {
            if (error instanceof CliProviderError && error.code === CIRCUIT_OPEN_CODE) skippedByCircuit += 1;
            throw error;
          }
        }
      : undefined
  }).findCandidates({
    projectHash: context.projectHash,
    minSessions: typeof args.minSessions === 'number' ? args.minSessions : undefined,
    limit: numberArg(args.limit, 25, 1, 100)
  });
  const { extraction, note } = describeLessonExtraction(
    result.candidates.length,
    result.extraction,
    skippedByCircuit,
    skippedByCircuit > 0 ? readProviderCircuitStates()[getLessonProviderName()] ?? null : null
  );
  // Shadow evaluation of the same candidates (specs R4). Read-only: it attaches
  // provenance and applies the promotion safeguards, and nothing it returns is
  // retrievable — promotion is still an explicit mem-lesson-save.
  const shadow = evaluateDerivedEvidenceShadow(context.db, result.candidates, {
    projectId: context.projectHash
  });
  const blockedById = new Map(shadow.blocked.map((entry) => [entry.candidateId, entry]));
  const shadowById = new Map(shadow.shadowCandidates.map((entry) => [entry.candidateId, entry]));
  const describeShadow = (candidateId: string) => {
    const entry = shadowById.get(candidateId) ?? blockedById.get(candidateId);
    if (!entry) return undefined;
    return {
      state: entry.promotion.state,
      rejections: entry.promotion.rejections,
      usableForRecall: entry.promotion.usableForRecall,
      applicability: entry.applicability.map((line) => sanitizeOperationString(line, 300)),
      validity: entry.validity,
      generatorVersion: entry.generatorVersion,
      sourceRefs: entry.sourceRefs.slice(0, 10).map((ref) => ({
        kind: ref.kind,
        id: sanitizeOperationString(ref.id, 120)
      })),
      sourceClock: entry.sourceClock
    };
  };
  return {
    operation: 'mem-lesson-candidates',
    projectHash: context.projectHash,
    scannedSessions: result.scannedSessions,
    eligibleSessions: result.eligibleSessions,
    count: result.candidates.length,
    extraction,
    candidates: result.candidates.map((rawCandidate) => {
      const entry = shadowById.get(rawCandidate.candidateId) ?? blockedById.get(rawCandidate.candidateId);
      const sensitive = entry?.promotion.rejections.includes('sensitive_material') === true;
      const candidate = sensitive && entry
        ? { ...rawCandidate, name: entry.name, trigger: entry.trigger, steps: entry.steps, failureModes: [] }
        : rawCandidate;
      return ({
      candidateId: sanitizeOperationString(candidate.candidateId, 120),
      name: sanitizeOperationString(candidate.name, 240),
      trigger: sanitizeOperationString(candidate.trigger, 500),
      confidence: candidate.confidence,
      steps: candidate.steps.slice(0, 10).map((step) => sanitizeOperationString(step, 500)),
      failureModes: candidate.failureModes.slice(0, 10).map((mode) => sanitizeOperationString(mode, 300)),
      sourceSessionIds: candidate.sourceSessionIds.slice(0, 10).map((id) => sanitizeOperationString(id, 120)),
      sourceEventIds: candidate.sourceEventIds.slice(0, 10).map((id) => sanitizeOperationString(id, 120)),
      shadow: describeShadow(candidate.candidateId)
      });
    }),
    shadowEvaluation: {
      mode: shadow.mode,
      generatorVersion: shadow.generatorVersion,
      evaluated: shadow.evaluated,
      shadowCandidates: shadow.shadowCandidates.length,
      blocked: shadow.blocked.length,
      rejectionCounts: shadow.rejectionCounts,
      unresolvedSourceRefs: shadow.unresolvedSourceRefs,
      note: shadow.note
    },
    note
  };
}

async function handleLessonSave(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const access = new CanonicalMemoryAccessService(context.db);
  const requesterActorId = optionalRequesterActorIdArg(args);
  access.requireRequester(requesterActorId);
  const name = requiredOperationString(args.name, 'name');
  const actor = requiredOperationString(args.actor, 'actor');
  if (access.mode !== 'legacy') {
    if (actor !== requesterActorId) {
      throw new Error('actor must match requesterActorId when canonical memory permissions are enforced');
    }
    const existing = new LessonRepository(context.db).getByProjectAndName(context.lessonProjectHash, name);
    if (existing) {
      access.require({
        projectHash: context.projectHash,
        canonicalType: 'lesson',
        canonicalId: existing.lessonId,
        requesterActorId,
        permission: 'write'
      });
    } else {
      access.requireUnregisteredWrite(requesterActorId);
    }
  }
  const lesson = await new LessonService(context.db, { memoryProjectHash: context.projectHash }).saveCurated({
    projectHash: context.lessonProjectHash,
    actor,
    name,
    trigger: requiredOperationString(args.trigger, 'trigger'),
    steps: requiredOperationStringArray(args.steps, 'steps', 100),
    confidence: typeof args.confidence === 'number' ? args.confidence : undefined,
    sourceSessionIds: optionalOperationStringArray(args.sourceSessionIds, 'sourceSessionIds', 100),
    sourceEventIds: optionalOperationStringArray(args.sourceEventIds, 'sourceEventIds', 100),
    failureModes: optionalOperationStringArray(args.failureModes, 'failureModes', 100),
    skillCandidate: typeof args.skillCandidate === 'boolean' ? args.skillCandidate : undefined
  });
  return {
    operation: 'mem-lesson-save',
    projectHash: context.lessonProjectHash,
    permissionMode: access.mode,
    ...(access.mode === 'legacy' || access.check({
      projectHash: context.projectHash, canonicalType: 'lesson', canonicalId: lesson.lessonId, requesterActorId, permission: 'read'
    }).allowed ? { lesson: formatLesson(lesson) } : { updated: true })
  };
}

/**
 * A proposal that revises a lesson copies its revision and full text from this
 * view, so every field an update replaces is included, and steps and failure
 * modes go up to the candidate schema bound (20) with an explicit truncation
 * flag instead of a silent cut. Only that lookup keeps paths.
 */
const LESSON_LIST_FIELD_MAX = 20;
function formatLesson(lesson: Omit<MemoryLesson, 'validation' | 'validVersions' | 'revision' | 'recallEnabled'> & Partial<Pick<MemoryLesson, 'validation' | 'validVersions' | 'revision' | 'recallEnabled'>>, keepPaths = false): Record<string, unknown> {
  const capped = (values: readonly string[], chars: number) => values.slice(0, LESSON_LIST_FIELD_MAX).map((value) => sanitizeOperationString(value, chars, keepPaths));
  return {
    lessonId: sanitizeOperationString(lesson.lessonId, 120),
    revision: lesson.revision ?? 1,
    name: sanitizeOperationString(lesson.name, 240, keepPaths),
    trigger: sanitizeOperationString(lesson.trigger, 500, keepPaths),
    confidence: Number(lesson.confidence),
    skillCandidate: Boolean(lesson.skillCandidate),
    sourceClass: lesson.sourceClass === 'curated' || lesson.sourceClass === 'imported' ? lesson.sourceClass : 'derived',
    steps: capped(lesson.steps, 500),
    stepsTruncated: lesson.steps.length > LESSON_LIST_FIELD_MAX,
    failureModes: capped(lesson.failureModes, 300),
    failureModesTruncated: lesson.failureModes.length > LESSON_LIST_FIELD_MAX,
    scope: lesson.scope === undefined ? null : sanitizeOperationString(lesson.scope, 500, keepPaths),
    validation: capped(lesson.validation ?? [], 500),
    reconsiderWhen: lesson.reconsiderWhen === undefined ? null : sanitizeOperationString(lesson.reconsiderWhen, 500, keepPaths),
    validVersions: capped(lesson.validVersions ?? [], 120),
    recallEnabled: lesson.recallEnabled ?? true,
    // Set when a runbook absorbed this lesson: revise the runbook, not this one.
    absorbedInto: lesson.absorbedInto === undefined ? null : sanitizeOperationString(lesson.absorbedInto, 120),
    sourceEventIds: lesson.sourceEventIds.slice(0, 10).map((id) => sanitizeOperationString(id, 120)),
    sourceSessionIds: lesson.sourceSessionIds.slice(0, 10).map((id) => sanitizeOperationString(id, 120)),
    createdAt: isoDate(lesson.createdAt),
    updatedAt: isoDate(lesson.updatedAt)
  };
}

function requesterActorIdArg(args: Record<string, unknown>): string {
  // Principal identifiers must remain byte-for-byte stable. Output and audit
  // payloads are sanitized separately; mutating the id here can authorize a
  // different principal from the one supplied by the caller.
  return requiredOperationString(args.requesterActorId, 'requesterActorId');
}

function optionalRequesterActorIdArg(args: Record<string, unknown>): string | undefined {
  return args.requesterActorId === undefined ? undefined : requesterActorIdArg(args);
}

function memoryAssetMetadataArg(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) throw new Error('metadata must be an object');
  return sanitizeOperationRecord(value);
}

async function handleMemoryAssetCreate(
  context: MemoryOperationContext,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const service = new MemoryAssetPermissionService(context.db);
  const asset = await service.create({
    projectHash: context.projectHash,
    requesterActorId: requesterActorIdArg(args),
    assetId: optionalString(args.assetId),
    assetType: MemoryAssetTypeSchema.parse(args.assetType),
    title: requiredOperationString(args.title, 'title'),
    status: args.status === undefined ? undefined : MemoryAssetStatusSchema.parse(args.status),
    visibility: args.visibility === undefined ? undefined : MemoryAssetVisibilitySchema.parse(args.visibility),
    sourceRefs: optionalOperationStringArray(args.sourceRefs, 'sourceRefs', 100),
    metadata: memoryAssetMetadataArg(args.metadata)
  });
  return {
    operation: 'mem-asset-create',
    projectHash: context.projectHash,
    asset: formatMemoryAsset(asset)
  };
}

async function handleMemoryAssetGet(
  context: MemoryOperationContext,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const asset = await new MemoryAssetPermissionService(context.db).get({
    projectHash: context.projectHash,
    requesterActorId: requesterActorIdArg(args),
    assetId: requiredOperationString(args.assetId, 'assetId')
  });
  return {
    operation: 'mem-asset-get',
    projectHash: context.projectHash,
    found: Boolean(asset),
    asset: asset ? formatMemoryAsset(asset) : undefined
  };
}

async function handleMemoryAssetList(
  context: MemoryOperationContext,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const assets = await new MemoryAssetPermissionService(context.db).list({
    projectHash: context.projectHash,
    requesterActorId: requesterActorIdArg(args),
    assetType: args.assetType === undefined ? undefined : MemoryAssetTypeSchema.parse(args.assetType),
    status: args.status === undefined ? undefined : MemoryAssetStatusSchema.parse(args.status),
    limit: numberArg(args.limit, 50, 1, 100)
  });
  return {
    operation: 'mem-asset-list',
    projectHash: context.projectHash,
    count: assets.length,
    assets: assets.map(formatMemoryAsset)
  };
}

async function handleMemoryAssetCatalogSync(
  context: MemoryOperationContext,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const result = await new MemoryAssetCatalogService(context.db).sync({
    projectHash: context.projectHash,
    lessonProjectHash: context.lessonProjectHash,
    requesterActorId: requesterActorIdArg(args),
    apply: booleanArg(args.apply, false),
    limit: numberArg(args.limit, 100, 1, 500)
  });
  return formatMemoryAssetCatalogResult(result);
}

async function handleMemoryAssetUpdate(
  context: MemoryOperationContext,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const service = new MemoryAssetPermissionService(context.db);
  const requesterActorId = requesterActorIdArg(args);
  const asset = await service.update({
    projectHash: context.projectHash,
    requesterActorId,
    assetId: requiredOperationString(args.assetId, 'assetId'),
    expectedVersion: args.expectedVersion as number | undefined,
    title: optionalString(args.title),
    status: args.status === undefined ? undefined : MemoryAssetStatusSchema.parse(args.status),
    visibility: args.visibility === undefined ? undefined : MemoryAssetVisibilitySchema.parse(args.visibility),
    sourceRefs: hasSuppliedArg(args, 'sourceRefs')
      ? optionalOperationStringArray(args.sourceRefs, 'sourceRefs', 100)
      : undefined,
    metadata: memoryAssetMetadataArg(args.metadata)
  });
  return {
    operation: 'mem-asset-update',
    projectHash: context.projectHash,
    ...(service.check({
      projectHash: context.projectHash, assetId: asset.assetId, requesterActorId, permission: 'read'
    }).decision.allowed ? { asset: formatMemoryAsset(asset) } : { updated: true })
  };
}

async function handleMemoryAssetBind(
  context: MemoryOperationContext,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const binding = await new MemoryAssetPermissionService(context.db).bind({
    projectHash: context.projectHash,
    requesterActorId: requesterActorIdArg(args),
    assetId: requiredOperationString(args.assetId, 'assetId'),
    actorId: requiredOperationString(args.targetActorId, 'targetActorId'),
    injectionMode: args.injectionMode as MemoryAssetBinding['injectionMode'] | undefined,
    priority: args.priority as number | undefined,
    enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined
  });
  return {
    operation: 'mem-asset-bind',
    projectHash: context.projectHash,
    binding: formatMemoryAssetBinding(binding)
  };
}

async function handleMemoryAssetGrantSet(
  context: MemoryOperationContext,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const permissions = zArrayMemoryAssetPermissions(args.permissions);
  const grant = await new MemoryAssetPermissionService(context.db).setGrant({
    projectHash: context.projectHash,
    requesterActorId: requesterActorIdArg(args),
    assetId: requiredOperationString(args.assetId, 'assetId'),
    actorId: requiredOperationString(args.targetActorId, 'targetActorId'),
    permissions
  });
  return {
    operation: 'mem-asset-grant-set',
    projectHash: context.projectHash,
    grant: formatMemoryAssetGrant(grant)
  };
}

function handleMemoryAssetCheck(
  context: MemoryOperationContext,
  args: Record<string, unknown>
): Record<string, unknown> {
  const result = new MemoryAssetPermissionService(context.db).check({
    projectHash: context.projectHash,
    requesterActorId: requesterActorIdArg(args),
    assetId: requiredOperationString(args.assetId, 'assetId'),
    permission: MemoryAssetPermissionSchema.parse(args.permission)
  });
  return {
    operation: 'mem-asset-check',
    projectHash: context.projectHash,
    assetId: requiredOperationString(args.assetId, 'assetId'),
    decision: result.decision
  };
}

function zArrayMemoryAssetPermissions(value: unknown): Array<'read' | 'write' | 'bind' | 'grant'> {
  if (!Array.isArray(value)) throw new Error('permissions must be an array');
  return value.map((permission) => MemoryAssetPermissionSchema.parse(permission));
}

function formatMemoryAsset(asset: MemoryAsset): Record<string, unknown> {
  return {
    assetId: sanitizeOperationString(asset.assetId, 240),
    assetType: asset.assetType,
    title: sanitizeOperationString(asset.title, 240),
    ownerActorId: sanitizeOperationString(asset.ownerActorId, 240),
    version: asset.version,
    status: asset.status,
    visibility: asset.visibility,
    sourceRefs: compactStringArray(asset.sourceRefs, 20, 240),
    metadata: asset.metadata ? compactRecord(sanitizeOperationRecord(asset.metadata), 20) : undefined,
    createdAt: isoDate(asset.createdAt),
    updatedAt: isoDate(asset.updatedAt)
  };
}

function formatMemoryAssetBinding(binding: MemoryAssetBinding): Record<string, unknown> {
  return {
    assetId: sanitizeOperationString(binding.assetId, 240),
    actorId: sanitizeOperationString(binding.actorId, 240),
    injectionMode: binding.injectionMode,
    priority: binding.priority,
    enabled: binding.enabled,
    createdAt: isoDate(binding.createdAt),
    updatedAt: isoDate(binding.updatedAt)
  };
}

function formatMemoryAssetGrant(grant: MemoryAssetGrant): Record<string, unknown> {
  return {
    assetId: sanitizeOperationString(grant.assetId, 240),
    actorId: sanitizeOperationString(grant.actorId, 240),
    permissions: grant.permissions,
    createdBy: sanitizeOperationString(grant.createdBy, 240),
    createdAt: isoDate(grant.createdAt),
    updatedAt: isoDate(grant.updatedAt)
  };
}

function formatMemoryAssetCatalogResult(result: MemoryAssetCatalogSyncResult): Record<string, unknown> {
  const items = result.items.slice(0, 25).map((item) => ({
    canonicalType: item.candidate.canonicalType,
    canonicalId: sanitizeOperationString(item.candidate.canonicalId, 240),
    assetId: sanitizeOperationString(item.candidate.assetId, 240),
    assetType: item.candidate.assetType,
    title: sanitizeOperationString(item.candidate.title, 240),
    status: item.candidate.status,
    sourceRefs: compactStringArray(item.candidate.sourceRefs, 10, 240),
    action: item.action,
    reason: item.reason ? sanitizeOperationString(item.reason, 300) : undefined
  }));
  return {
    operation: 'mem-asset-catalog-sync',
    projectHash: result.projectHash,
    dryRun: result.dryRun,
    totalCandidates: result.totalCandidates,
    scanned: result.scanned,
    truncated: result.truncated,
    planned: result.planned,
    created: result.created,
    existing: result.existing,
    conflicts: result.conflicts,
    returnedItems: items.length,
    items
  };
}

async function handleActorList(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new ActorRepository(context.db);
  const actors = await repository.list(omitUndefined({
    projectHash: context.projectHash,
    kind: actorKindArg(args.kind),
    source: optionalString(args.source),
    limit: numberArg(args.limit, 50, 1, 100)
  }));
  return {
    operation: 'mem-actor-list',
    projectHash: context.projectHash,
    count: actors.length,
    actors: actors.map(formatActor)
  };
}

async function handleActorCardGet(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new ActorCardRepository(context.db);
  const card = await repository.get({
    projectHash: context.projectHash,
    observerActorId: requiredOperationString(args.observerActorId, 'observerActorId'),
    observedActorId: requiredOperationString(args.observedActorId ?? args.targetActorId, 'observedActorId')
  });
  return {
    operation: 'mem-actor-card-get',
    projectHash: context.projectHash,
    found: Boolean(card),
    card: card ? formatActorCard(card) : undefined
  };
}

async function handleActorCardUpsert(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new ActorCardRepository(context.db);
  const card = await repository.upsert({
    projectHash: context.projectHash,
    observerActorId: requiredOperationString(args.observerActorId, 'observerActorId'),
    observedActorId: requiredOperationString(args.observedActorId ?? args.targetActorId, 'observedActorId'),
    entries: actorCardEntriesArg(args.entries),
    sourceEventIds: stringArrayOperationArg(args.sourceEventIds, 20),
    updatedBy: sanitizeOperationString(requiredOperationString(args.actor, 'actor'), 120)
  });
  return {
    operation: 'mem-actor-card-upsert',
    projectHash: context.projectHash,
    card: formatActorCard(card)
  };
}

async function handleEntitySupersede(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new EntityRepo(context.db);
  const { old: oldEntity, new: newEntity, alreadySuperseded } = await repository.supersede(
    requiredOperationString(args.oldEntityId, 'oldEntityId'),
    requiredOperationString(args.newEntityId, 'newEntityId'),
    {
      actor: sanitizeOperationString(requiredOperationString(args.actor, 'actor'), 120),
      sourceEventIds: stringArrayOperationArg(args.sourceEventIds, 20)
    }
  );
  return {
    operation: 'mem-entity-supersede',
    projectHash: context.projectHash,
    alreadySuperseded,
    old: formatEntity(oldEntity),
    new: formatEntity(newEntity)
  };
}

function formatEntity(entity: Entity): Record<string, unknown> {
  return {
    entityId: entity.entityId,
    entityType: entity.entityType,
    title: sanitizeOperationString(entity.title, 200),
    status: entity.status,
    stage: entity.stage,
    createdAt: isoDate(entity.createdAt),
    updatedAt: isoDate(entity.updatedAt)
  };
}

function coreMemoryBlockKeyArg(value: unknown): CoreMemoryBlockKey | undefined {
  if (value === undefined) return undefined;
  if (value !== 'project' && value !== 'user') {
    throw new Error('blockKey must be "project" or "user"');
  }
  return value;
}

async function handleCoreMemoryBlockGet(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new CoreMemoryBlockRepository(context.db);
  const access = new CanonicalMemoryAccessService(context.db);
  const requesterActorId = optionalRequesterActorIdArg(args);
  access.requireRequester(requesterActorId);
  const blockKey = coreMemoryBlockKeyArg(args.blockKey);
  let blocks: CoreMemoryBlock[];
  if (blockKey) {
    const block = await repository.get({ projectHash: context.projectHash, blockKey });
    blocks = block ? [block] : [];
  } else {
    blocks = await repository.listByProject(context.projectHash);
  }
  const readable = access.mode === 'legacy'
    ? blocks
    : blocks.filter((block) => access.check({
      projectHash: context.projectHash,
      canonicalType: 'core_memory_block',
      canonicalId: block.blockKey,
      requesterActorId,
      permission: 'read'
    }).allowed);
  return {
    operation: 'mem-core-block-get',
    projectHash: context.projectHash,
    permissionMode: access.mode,
    blocks: readable.map(formatCoreMemoryBlock)
  };
}

async function handleCoreMemoryBlockUpdate(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const access = new CanonicalMemoryAccessService(context.db);
  const requesterActorId = optionalRequesterActorIdArg(args);
  access.requireRequester(requesterActorId);
  const blockKey = coreMemoryBlockKeyArg(requiredOperationString(args.blockKey, 'blockKey'))!;
  const actor = requiredOperationString(args.actor, 'actor');
  if (access.mode !== 'legacy') {
    if (actor !== requesterActorId) {
      throw new Error('actor must match requesterActorId when canonical memory permissions are enforced');
    }
    access.require({
      projectHash: context.projectHash,
      canonicalType: 'core_memory_block',
      canonicalId: blockKey,
      requesterActorId,
      permission: 'write'
    });
  }
  const repository = new CoreMemoryBlockRepository(context.db);
  const block = await repository.upsert({
    projectHash: context.projectHash,
    blockKey,
    // Empty content is the documented way to retire a stale block: the
    // session-start hook skips empty blocks, so this clears the injection.
    content: requiredPossiblyEmptyOperationString(args.content, 'content'),
    sourceEventIds: stringArrayOperationArg(args.sourceEventIds, 20),
    updatedBy: sanitizeOperationString(actor, 120)
  });
  return {
    operation: 'mem-core-block-update',
    projectHash: context.projectHash,
    permissionMode: access.mode,
    ...(access.mode === 'legacy' || access.check({
      projectHash: context.projectHash, canonicalType: 'core_memory_block', canonicalId: blockKey, requesterActorId, permission: 'read'
    }).allowed ? { block: formatCoreMemoryBlock(block) } : { updated: true })
  };
}

async function handlePerspectiveQuery(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new PerspectiveObservationRepository(context.db);
  const observations = await repository.query(buildPerspectiveObservationQuery(context, args), { preferApproved: true });
  return {
    operation: 'mem-perspective-query',
    projectHash: context.projectHash,
    count: observations.length,
    observations: observations.map(formatPerspectiveObservation)
  };
}

async function handlePerspectiveContext(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const bundle = await loadPerspectiveContextBundle(context, args, {
    query: optionalString(args.query),
    defaultLimit: numberArg(args.limit, perspectiveObservationLimit(args.reasoningLevel), 1, 100)
  });
  return {
    operation: 'mem-perspective-context',
    projectHash: context.projectHash,
    observerActorId: bundle.observerActorId,
    targetActorId: bundle.targetActorId,
    actorCard: bundle.card ? formatActorCard(bundle.card) : undefined,
    observations: bundle.observations.map(formatPerspectiveObservation),
    count: bundle.observations.length
  };
}

async function handlePerspectiveObservationCreate(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new PerspectiveObservationRepository(context.db);
  const observation = await repository.create({
    projectHash: context.projectHash,
    observerActorId: requiredOperationString(args.observerActorId, 'observerActorId'),
    observedActorId: requiredOperationString(args.observedActorId ?? args.targetActorId, 'observedActorId'),
    sessionId: optionalString(args.sessionId),
    level: perspectiveLevelArg(args.level, 'explicit'),
    content: sanitizeOperationString(requiredOperationString(args.content, 'content'), 1000),
    confidence: boundedNumberArg(args.confidence, 0.5, 0, 1),
    sourceEventIds: stringArrayOperationArg(args.sourceEventIds, 20),
    sourceObservationIds: stringArrayOperationArg(args.sourceObservationIds, 20),
    createdBy: perspectiveCreatedByArg(args.createdBy),
    metadata: isPlainRecord(args.metadata) ? sanitizeOperationRecord(args.metadata) : undefined,
    actor: sanitizeOperationString(requiredOperationString(args.actor, 'actor'), 120)
  });
  return {
    operation: 'mem-perspective-observation-create',
    projectHash: context.projectHash,
    observation: formatPerspectiveObservation(observation)
  };
}

async function handlePerspectiveObservationDelete(context: MemoryOperationContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const repository = new PerspectiveObservationRepository(context.db);
  const observation = await repository.deleteSoft({
    projectHash: context.projectHash,
    observationId: requiredOperationString(args.observationId, 'observationId'),
    actor: sanitizeOperationString(requiredOperationString(args.actor, 'actor'), 120)
  });
  return {
    operation: 'mem-perspective-observation-delete',
    projectHash: context.projectHash,
    observation: formatPerspectiveObservation(observation)
  };
}

/**
 * Still strict: by the time this runs, withAutoProjectPath has already filled
 * in the cwd-derived path when one was available, so reaching the throw means
 * neither the caller nor the environment identified a project.
 */
function requiredProjectPath(args: Record<string, unknown>): string {
  const projectPath = optionalString(args.projectPath);
  if (!projectPath || !isAbsoluteProjectPath(projectPath)) {
    throw new Error(
      'memory operation tools require an explicit absolute projectPath '
      + `(no memory store exists for the server working directory "${process.cwd()}")`
    );
  }
  return projectPath;
}

function requiredOperationString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} is required`);
  }
  return value.trim();
}

/**
 * The field must be present and a string, but may be empty. Used where an
 * empty value is a meaningful instruction (clearing a core memory block)
 * rather than a missing argument.
 */
function requiredPossiblyEmptyOperationString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${field} is required`);
  }
  return value.trim();
}

function optionalOperationStringArray(value: unknown, field: string, maxItems: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  return stringArrayOperationArg(value, maxItems);
}

function requiredOperationStringArray(value: unknown, field: string, maxItems: number): string[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  const values = stringArrayOperationArg(value, maxItems);
  if (values.length === 0) throw new Error(`${field} must contain at least one item`);
  return values;
}

function booleanArg(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function stringArrayOperationArg(value: unknown, maxItems: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => typeof item === 'string' ? item.trim() : '')
    .filter(Boolean)
    .slice(0, Math.max(0, maxItems));
}

function graphDirectionArg(value: unknown): 'outgoing' | 'incoming' | 'both' {
  return value === 'outgoing' || value === 'incoming' || value === 'both' ? value : 'both';
}

function optionalDateArg(value: unknown, fieldName: string): Date | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new Error(`${fieldName} must be an ISO-8601 date string`);
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error(`${fieldName} must be a valid ISO-8601 date string`);
  return parsed;
}

const MEMORY_ACTOR_KINDS = new Set(['user', 'assistant', 'subagent', 'tool', 'system', 'integration', 'unknown']);
const PERSPECTIVE_LEVELS = new Set<PerspectiveObservationLevel>(['explicit', 'deductive', 'inductive', 'contradiction']);
const PERSPECTIVE_CREATED_BY = new Set(['rule', 'llm', 'manual', 'import']);
const ACTOR_CARD_ENTRY_PATTERN = /^(IDENTITY|ATTRIBUTE|RELATIONSHIP|INSTRUCTION):\s*\S/;

type PerspectiveCreatedBy = 'rule' | 'llm' | 'manual' | 'import';

interface PerspectiveContextBundle {
  observerActorId: string;
  targetActorId: string;
  card: ActorCard | null;
  observations: PerspectiveObservation[];
}

function actorKindArg(value: unknown): MemoryActor['kind'] | undefined {
  return typeof value === 'string' && MEMORY_ACTOR_KINDS.has(value) ? value as MemoryActor['kind'] : undefined;
}

function actorCardEntriesArg(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error('entries must be a non-empty array of actor card entries');
  }
  if (value.length === 0) {
    throw new Error('entries must contain at least one actor card entry');
  }
  if (value.length > 40) {
    throw new Error('actor card supports at most 40 entries');
  }

  return value.map((item) => {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error('actor card entries must be non-empty strings');
    }
    const normalized = item.replace(/\s+/g, ' ').trim();
    if (normalized.length > 200) {
      throw new Error('actor card entries must be 200 characters or fewer');
    }
    const sanitized = sanitizeOperationString(normalized, 200);
    if (!ACTOR_CARD_ENTRY_PATTERN.test(sanitized)) {
      throw new Error('actor card entry prefix must be one of IDENTITY:, ATTRIBUTE:, RELATIONSHIP:, or INSTRUCTION:');
    }
    if (/\[REDACTED(?:_KEY)?\]|\[path\]/i.test(sanitized)) {
      throw new Error('actor card entries must not contain secrets, redacted values, or private paths');
    }
    return sanitized;
  });
}

function perspectiveLevelArg(value: unknown, fallback: PerspectiveObservationLevel): PerspectiveObservationLevel {
  return typeof value === 'string' && PERSPECTIVE_LEVELS.has(value as PerspectiveObservationLevel)
    ? value as PerspectiveObservationLevel
    : fallback;
}

function perspectiveLevelsArg(value: unknown): PerspectiveObservationLevel[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const selected = value
    .map((item) => typeof item === 'string' ? item : '')
    .filter((item): item is PerspectiveObservationLevel => PERSPECTIVE_LEVELS.has(item as PerspectiveObservationLevel));
  return selected.length > 0 ? Array.from(new Set(selected)) : undefined;
}

function perspectiveCreatedByArg(value: unknown): PerspectiveCreatedBy {
  return typeof value === 'string' && PERSPECTIVE_CREATED_BY.has(value) ? value as PerspectiveCreatedBy : 'manual';
}

function perspectiveObservationLimit(reasoningLevel: unknown): number {
  if (reasoningLevel === 'minimal') return 3;
  if (reasoningLevel === 'low') return 6;
  if (reasoningLevel === 'high') return 20;
  return 12;
}

function sourceRefHints(sourceEventIds: string[]): string[] {
  return sourceEventIds
    .slice(0, 5)
    .map((id) => `mem-source-ref ids=['${generateCitationId(id)}']`);
}

function buildPerspectiveObservationQuery(
  context: MemoryOperationContext,
  args: Record<string, unknown>,
  overrides: { query?: string; sessionId?: string; limit?: number } = {}
): Record<string, unknown> {
  const query = overrides.query ?? optionalString(args.query);
  const sessionId = overrides.sessionId ?? optionalString(args.sessionId);
  const observedActorId = optionalString(args.observedActorId) ?? optionalString(args.targetActorId);
  return omitUndefined({
    projectHash: context.projectHash,
    observerActorId: optionalString(args.observerActorId),
    observedActorId,
    sessionId,
    levels: perspectiveLevelsArg(args.levels),
    query: query ? sanitizeOperationString(query, 500) : undefined,
    includeDeleted: typeof args.includeDeleted === 'boolean' && args.includeDeleted ? true : undefined,
    limit: overrides.limit ?? numberArg(args.limit, 50, 1, 100)
  });
}

async function loadPerspectiveContextBundle(
  context: MemoryOperationContext,
  args: Record<string, unknown>,
  options: { query?: string; defaultLimit: number }
): Promise<PerspectiveContextBundle> {
  const observerActorId = requiredOperationString(args.observerActorId, 'observerActorId');
  const targetActorId = requiredOperationString(args.targetActorId ?? args.observedActorId, 'targetActorId');
  const includeActorCard = args.includeActorCard !== false;
  const includePerspectiveObservations = args.includePerspectiveObservations !== false;
  const cardRepository = includeActorCard ? new ActorCardRepository(context.db) : undefined;
  const observationRepository = includePerspectiveObservations ? new PerspectiveObservationRepository(context.db) : undefined;
  const limitToSession = booleanArg(args.limitToSession, false);
  const sessionId = limitToSession ? optionalString(args.sessionId) : undefined;

  const card = cardRepository
    ? await cardRepository.get({ projectHash: context.projectHash, observerActorId, observedActorId: targetActorId })
    : null;
  const observations = observationRepository
    ? await observationRepository.query(omitUndefined({
      projectHash: context.projectHash,
      observerActorId,
      observedActorId: targetActorId,
      sessionId,
      query: options.query ? sanitizeOperationString(options.query, 500) : undefined,
      limit: options.defaultLimit
    }), { preferApproved: !!optionalString(args.query) })
    : [];

  return { observerActorId, targetActorId, card, observations };
}

function uniqueEntityStartNodes(candidates: QueryEntityCandidate[]): Array<{ type: 'entity'; id: string }> {
  const seen = new Set<string>();
  const startNodes: Array<{ type: 'entity'; id: string }> = [];
  for (const candidate of candidates) {
    if (!candidate.entityId) continue;
    if (seen.has(candidate.entityId)) continue;
    seen.add(candidate.entityId);
    startNodes.push({ type: 'entity', id: candidate.entityId });
  }
  return startNodes;
}

function omitUndefined<T extends Record<string, unknown>>(value: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

function formatActor(actor: MemoryActor): Record<string, unknown> {
  return omitUndefined({
    actorId: sanitizeOperationString(actor.actorId, 160),
    projectHash: actor.projectHash,
    kind: actor.kind,
    displayName: sanitizeOperationString(actor.displayName, 160),
    source: sanitizeOperationString(actor.source, 120),
    metadata: actor.metadata ? compactRecord(actor.metadata, 10) : undefined,
    createdAt: isoDate(actor.createdAt),
    updatedAt: isoDate(actor.updatedAt)
  });
}

function formatActorCard(card: ActorCard): Record<string, unknown> {
  return {
    cardId: card.cardId,
    projectHash: card.projectHash,
    observerActorId: sanitizeOperationString(card.observerActorId, 160),
    observedActorId: sanitizeOperationString(card.observedActorId, 160),
    entries: compactStringArray(card.entries, 40, 200),
    sourceEventIds: compactStringArray(card.sourceEventIds, 10, 120),
    sourceRefs: sourceRefHints(card.sourceEventIds),
    updatedBy: card.updatedBy ? sanitizeOperationString(card.updatedBy, 120) : undefined,
    createdAt: isoDate(card.createdAt),
    updatedAt: isoDate(card.updatedAt)
  };
}

function formatCoreMemoryBlock(block: CoreMemoryBlock): Record<string, unknown> {
  return {
    projectHash: block.projectHash,
    blockKey: block.blockKey,
    content: sanitizeOperationString(block.content, 1200),
    sourceEventIds: compactStringArray(block.sourceEventIds, 10, 120),
    sourceRefs: sourceRefHints(block.sourceEventIds),
    updatedBy: block.updatedBy ? sanitizeOperationString(block.updatedBy, 120) : undefined,
    createdAt: isoDate(block.createdAt),
    updatedAt: isoDate(block.updatedAt)
  };
}

function formatPerspectiveObservation(observation: PerspectiveObservation): Record<string, unknown> {
  return omitUndefined({
    observationId: observation.observationId,
    projectHash: observation.projectHash,
    observerActorId: sanitizeOperationString(observation.observerActorId, 160),
    observedActorId: sanitizeOperationString(observation.observedActorId, 160),
    sessionId: observation.sessionId ? sanitizeOperationString(observation.sessionId, 160) : undefined,
    level: observation.level,
    content: sanitizeOperationString(observation.content, 1000),
    confidence: observation.confidence,
    sourceEventIds: compactStringArray(observation.sourceEventIds, 10, 120),
    sourceObservationIds: compactStringArray(observation.sourceObservationIds, 10, 120),
    sourceRefs: sourceRefHints(observation.sourceEventIds),
    createdBy: observation.createdBy,
    metadata: observation.metadata ? compactRecord(observation.metadata, 10) : undefined,
    createdAt: isoDate(observation.createdAt),
    updatedAt: isoDate(observation.updatedAt),
    deletedAt: isoDate(observation.deletedAt)
  });
}

function formatFacet(facet: MemoryFacetAssignment): Record<string, unknown> {
  return {
    id: facet.id,
    targetType: facet.targetType,
    targetId: facet.targetId,
    dimension: facet.dimension,
    value: facet.value,
    confidence: facet.confidence,
    source: facet.source,
    evidenceEventIds: compactStringArray(facet.evidenceEventIds, 10, 120),
    projectHash: facet.projectHash,
    createdAt: isoDate(facet.createdAt),
    updatedAt: isoDate(facet.updatedAt)
  };
}

function formatAction(action: MemoryAction): Record<string, unknown> {
  return {
    actionId: action.actionId,
    projectHash: action.projectHash,
    title: action.title,
    status: action.status,
    priority: action.priority,
    sourceEventIds: compactStringArray(action.sourceEventIds, 10, 120),
    relatedEntityIds: compactStringArray(action.relatedEntityIds, 10, 120),
    currentCheckpointId: action.currentCheckpointId,
    leaseId: action.leaseId,
    createdAt: isoDate(action.createdAt),
    updatedAt: isoDate(action.updatedAt)
  };
}

function formatFrontierItem(item: FrontierItem): Record<string, unknown> {
  return {
    action: formatAction(item.action),
    score: item.score,
    reasons: compactStringArray(item.reasons, 10, 300),
    sourceRefs: compactArray(item.sourceRefs, 10)
  };
}

function formatCheckpoint(checkpoint: MemoryCheckpoint): Record<string, unknown> {
  return {
    checkpointId: checkpoint.checkpointId,
    projectHash: checkpoint.projectHash,
    actionId: checkpoint.actionId,
    sessionId: checkpoint.sessionId,
    title: checkpoint.title,
    summary: checkpoint.summary,
    stateJson: compactRecord(checkpoint.stateJson, 8),
    sourceEventIds: compactStringArray(checkpoint.sourceEventIds, 10, 120),
    createdAt: isoDate(checkpoint.createdAt),
    expiresAt: isoDate(checkpoint.expiresAt)
  };
}

function formatQueryEntityCandidate(candidate: QueryEntityCandidate): Record<string, unknown> {
  return omitUndefined({
    text: candidate.text,
    normalized: candidate.normalized,
    source: candidate.source,
    confidence: candidate.confidence,
    entityId: candidate.entityId,
    entityType: candidate.entityType,
    canonicalKey: candidate.canonicalKey,
    matchedAlias: candidate.matchedAlias
  });
}

function formatGraphResult(result: GraphPathExpandResult): Record<string, unknown> {
  return {
    startNodes: compactArray(result.startNodes, 10),
    effectiveMaxHops: result.effectiveMaxHops,
    paths: compactArray(result.paths, 20)
  };
}

function formatTemporalGraphResult(result: TemporalGraphExpandResult): Record<string, unknown> {
  return {
    startNodes: compactArray(result.startNodes, 10),
    asOf: result.asOf,
    knownAt: result.knownAt,
    effectiveMaxHops: result.effectiveMaxHops,
    supported: result.supported,
    paths: compactArray(result.paths, 20)
  };
}

function isoDate(value: unknown): string | undefined {
  if (!value) return undefined;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return undefined;
}

/**
 * keepPaths is for a lesson body only: its steps are followed, and an update
 * proposal copies them back, so a masked path would be lost for good.
 * Credentials are masked either way.
 */
function jsonResult(payload: Record<string, unknown>, options: { keepPaths?: boolean } = {}): ToolResult {
  return textResult(JSON.stringify(sanitizeOperationOutput(payload, 0, options.keepPaths), null, 2));
}

function sanitizeOperationRecord(input: Record<string, unknown>): Record<string, unknown> {
  return compactRecord(maskSensitiveInput(input), 30);
}

function compactStringArray(value: unknown, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, Math.max(0, maxItems))
    .map((item) => sanitizeOperationString(String(item), maxLength))
    .filter((item) => item.length > 0);
}

function compactArray(value: unknown, maxItems: number): unknown[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, Math.max(0, maxItems)).map((item) => sanitizeOperationOutput(item, 1));
}

function compactRecord(input: unknown, maxEntries: number): Record<string, unknown> {
  if (!isPlainRecord(input)) return {};
  const entries = Object.entries(input);
  const compacted = Object.fromEntries(
    entries
      .slice(0, Math.max(0, maxEntries))
      .map(([key, item]) => [sanitizeOperationKey(key), sanitizeOperationOutput(item, 1)])
  );
  if (entries.length > maxEntries) {
    compacted.__truncated = entries.length - maxEntries;
  }
  return compacted;
}

function sanitizeOperationOutput(value: unknown, depth = 0, keepPaths = false): unknown {
  if (typeof value === 'string') return sanitizeOperationString(value, 1000, keepPaths);
  if (value instanceof Date) return value.toISOString();
  if (depth >= 4) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 25).map((item) => sanitizeOperationOutput(item, depth + 1, keepPaths));
  if (isPlainRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 30)
        .map(([key, item]) => [sanitizeOperationKey(key), sanitizeOperationOutput(item, depth + 1, keepPaths)])
    );
  }
  return value;
}

function sanitizeOperationKey(key: string): string {
  if (/(api.*key|api.*token|access.*token|refresh.*token|client.*secret|private.*key|secret|password|passwd)/i.test(key)) {
    return '[REDACTED_KEY]';
  }
  return sanitizeOperationString(key, 120);
}

function sanitizeOperationString(value: string, maxLength: number, keepPaths = false): string {
  // Per field, before JSON.stringify escapes controls into text that the
  // result-level pass cannot see but a JSON consumer decodes back. First, so an
  // invisible character cannot split a secret's name past the masking below.
  const visible = sanitizeRecallText(value);
  const masked = maskSensitiveInput({ value: visible }).value;
  const asString = typeof masked === 'string' ? masked : visible;
  const scrubbed = keepPaths ? maskUrlCredentials(asString) : asString
    .replace(/[A-Za-z]:[\\/][^\s'"`<>)]*/g, '[path]')
    .replace(/~[\\/][^\s'"`<>)]*/g, '[path]')
    .replace(/(^|[\s([{=,:;])\/(?!\/)[^\s'"`<>)]*/g, '$1[path]');
  return safeInline(scrubbed, maxLength);
}

async function handleExternalMarketContext(args: Record<string, unknown>): Promise<ToolResult> {
  const report = await fetchExternalMarketContext({
    company: optionalString(args.company),
    dartCorpCode: optionalString(args.dartCorpCode),
    symbol: optionalString(args.symbol),
    providers: providerListArg(args.providers),
    fredSeries: stringListArg(args.fredSeries),
    includeSnapshot: args.includeSnapshot !== false
  });
  return textResult(renderExternalMarketContextReport(report));
}

async function handleMemSearch(memoryService: MemoryService, args: Record<string, unknown>): Promise<ToolResult> {
  const query = requiredOperationString(args.query, 'query');
  const topK = numberArg(args.topK, 5, 1, 20);
  const fetchTopK = Math.min(topK * 3, 20);
  const sessionId = optionalString(args.sessionId);
  const eventType = eventTypeArg(args.eventType);

  const search = await retrieveMcpMemories(memoryService, query, {
    topK, fetchTopK, sessionId, eventType, projectPath: optionalString(args.projectPath)
  });
  await recordMcpExplicitSearchTrace(memoryService, {
    sessionId,
    memories: search.memories,
    diagnostics: search.diagnostics,
    requestId: optionalString(args.requestId) ?? `mcp-search:${randomUUID()}`
  });

  const lines: string[] = [
    '## Memory Search Results',
    '',
    `Found ${search.memories.length} relevant memories:`,
    ''
  ];

  if (search.warning) {
    lines.push(search.warning, '');
  }

  for (let i = 0; i < search.memories.length; i++) {
    const m = search.memories[i];
    const citationId = generateCitationId(m.event.id);
    const date = m.event.timestamp.toISOString().split('T')[0];
    const preview = sanitizeOperationString(m.event.content, 100);

    lines.push(`### ${i + 1}. [mem:${citationId}] (score: ${m.score.toFixed(2)})`);
    lines.push(`**Type**: ${m.event.eventType}${memoryOriginLabelSuffix(eventOrigin(m.event))} | **Date**: ${date}`);
    lines.push(`> ${preview}`);
    lines.push('');
  }

  lines.push('---');
  lines.push('*Use `mem-details` with IDs for full content.*');

  return {
    content: [{ type: 'text', text: lines.join('\n') }]
  };
}

interface McpMemoryRetrievalOptions {
  topK: number;
  fetchTopK?: number;
  sessionId?: string;
  eventType?: EventType;
  retrievalMode?: RetrievalMode;
  /** Absolute project path; lets a read-only service borrow the semantic daemon's vector lane. */
  projectPath?: string;
}

interface McpMemoryRetrievalResult {
  memories: ContextPackMemory[];
  warning?: string;
  diagnostics?: RetrievalOutcomeDiagnostics;
}

const SEMANTIC_VECTOR_FALLBACK_WARNING = 'Warning: semantic/vector retrieval unavailable; used keyword fallback.';
const SEMANTIC_VECTOR_FALLBACK_FAILED_WARNING = 'Warning: semantic/vector retrieval unavailable; keyword fallback failed.';

async function retrieveMcpMemories(
  memoryService: MemoryService,
  query: string,
  options: McpMemoryRetrievalOptions
): Promise<McpMemoryRetrievalResult> {
  const fetchTopK = Math.max(options.topK, options.fetchTopK ?? options.topK);

  const keywordAliases = readProjectSearchAliases(options.projectPath, query);
  const keywordQuery = keywordAliases.length ? expandKeywordQuery(query, keywordAliases) : query;

  const scopedKeywordCandidates = (candidates: ContextPackMemory[]) => keywordAliases.length
    ? candidates.filter(({ event }) => !eventBelongsToDifferentProject(event, options.projectPath))
    : candidates;

  // Explicit tool_observation queries need their own lane: those events are
  // excluded from both embedding (no semantic hits) and the default keyword
  // lane, so the hybrid path can no longer return them at all.
  if (options.eventType === 'tool_observation') {
    const candidates = options.sessionId
      ? rankSessionKeywordMatches(query, await memoryService.getSessionHistory(options.sessionId), fetchTopK, keywordAliases)
      : await memoryService.keywordSearch(keywordQuery, { topK: fetchTopK, includeToolObservations: true });
    const memories = selectMcpMemoryResults(scopedKeywordCandidates(candidates), options.topK, options.eventType);
    return {
      memories,
      diagnostics: basicMcpRetrievalDiagnostics(memories.length > 0 ? 'selected' : 'no_keyword_candidates', memories, 0)
    };
  }

  const retrieveOptions = {
    topK: fetchTopK,
    ...(keywordAliases.length ? { keywordAliases } : {}),
    sessionId: options.sessionId,
    recordTrace: false,
    ...(memoryService.capabilities?.canonicalWrites === false ? { strategy: 'fast' as const } : {}),
    ...(options.retrievalMode ? { retrievalMode: options.retrievalMode } : {})
  };

  try {
    const result = await memoryService.retrieveMemories(query, retrieveOptions);
    if (memoryService.capabilities?.canonicalWrites !== false) {
      return {
        memories: selectMcpMemoryResults(result.memories, options.topK, options.eventType),
        diagnostics: result.outcomeDiagnostics
      };
    }

    const semantic = await retrieveReadOnlySemanticLane(memoryService, query, { ...options, fetchTopK });
    const merged = semantic ? mergeSemanticAheadOfLexical(semantic, result.memories, fetchTopK) : result.memories;
    return {
      memories: selectMcpMemoryResults(merged, options.topK, options.eventType),
      warning: semantic
        ? 'Read-only retrieval: semantic lane served by the semantic daemon; telemetry is disabled.'
        : 'Read-only retrieval: used lexical search; semantic/vector retrieval and telemetry are disabled.',
      diagnostics: result.outcomeDiagnostics
    };
  } catch (error) {
    if (isQueryEmbeddingUnavailableError(error)) {
      // The retriever reached its vector stage and no daemon answered for the
      // query vector: keep the result of its keyword stage, filters included.
      const lexical = await memoryService.retrieveMemories(query, { ...retrieveOptions, strategy: 'fast' });
      return {
        memories: selectMcpMemoryResults(lexical.memories, options.topK, options.eventType),
        warning: SEMANTIC_VECTOR_FALLBACK_WARNING,
        diagnostics: lexical.outcomeDiagnostics
      };
    }
    if (!isVectorSchemaMismatchError(error)) {
      throw error;
    }

    try {
      const candidates = options.sessionId
        ? rankSessionKeywordMatches(
          query,
          await memoryService.getSessionHistory(options.sessionId),
          fetchTopK,
          keywordAliases
        )
        : await memoryService.keywordSearch(keywordQuery, { topK: fetchTopK });
      const memories = selectMcpMemoryResults(scopedKeywordCandidates(candidates), options.topK, options.eventType);
      return {
        memories,
        warning: SEMANTIC_VECTOR_FALLBACK_WARNING,
        diagnostics: basicMcpRetrievalDiagnostics('stale_vector_schema', memories, 0)
      };
    } catch {
      return {
        memories: [],
        warning: SEMANTIC_VECTOR_FALLBACK_FAILED_WARNING,
        diagnostics: basicMcpRetrievalDiagnostics('stale_vector_schema', [], 0)
      };
    }
  }
}

function selectMcpMemoryResults(memories: ContextPackMemory[], topK: number, eventType?: EventType): ContextPackMemory[] {
  return memories
    .filter((memory) => !isLowSignalContextContent(memory.event.content || ''))
    .filter((memory) => eventType === undefined || memory.event.eventType === eventType)
    .slice(0, topK);
}

const READ_ONLY_SEMANTIC_DAEMON_TIMEOUT_MS = 1500;
const READ_ONLY_SEMANTIC_MIN_SCORE = 0.3;

/**
 * A read-only service is model-free by contract (#102), so its own retrieval is lexical. The
 * long-lived semantic daemon already holds the embedding model and serves read-only vector
 * queries for the hooks; borrow it here without ever starting one. Returns null when the lane
 * is not applicable or the daemon is unavailable, and the caller keeps the lexical result.
 * A session-filtered query stays lexical: the daemon treats sessionId as its caller's session,
 * not as a result filter.
 */
async function retrieveReadOnlySemanticLane(
  memoryService: MemoryService,
  query: string,
  options: McpMemoryRetrievalOptions & { fetchTopK: number }
): Promise<ContextPackMemory[] | null> {
  if (options.sessionId !== undefined) return null;
  if (!options.projectPath || !path.isAbsolute(options.projectPath)) return null;
  let hits;
  try {
    hits = await retrieveSemanticMemories(
      {
        sessionId: 'mcp-read-only',
        projectPath: options.projectPath,
        prompt: query,
        topK: options.fetchTopK,
        minScore: READ_ONLY_SEMANTIC_MIN_SCORE
      },
      READ_ONLY_SEMANTIC_DAEMON_TIMEOUT_MS,
      { allowDaemonStart: false }
    );
  } catch {
    return null;
  }
  const memories: ContextPackMemory[] = [];
  for (const hit of hits) {
    if (!hit.id) continue;
    const event = await memoryService.getEvent(hit.id);
    if (event) memories.push({ event, score: hit.score ?? 0 });
  }
  return memories;
}

function mergeSemanticAheadOfLexical(
  semantic: ContextPackMemory[],
  lexical: ContextPackMemory[],
  limit: number
): ContextPackMemory[] {
  const seen = new Set<string>();
  const merged: ContextPackMemory[] = [];
  for (const memory of [...semantic, ...lexical]) {
    if (seen.has(memory.event.id)) continue;
    seen.add(memory.event.id);
    merged.push(memory);
    if (merged.length >= limit) break;
  }
  return merged;
}

function basicMcpRetrievalDiagnostics(
  outcomeReason: RetrievalOutcomeReason,
  memories: ContextPackMemory[],
  threshold: number
): RetrievalOutcomeDiagnostics {
  return {
    outcomeReason,
    laneCandidateCounts: {},
    filteredCounts: {},
    topScore: memories[0]?.score ?? null,
    threshold,
    freshnessState: 'unknown'
  };
}

function contextPackOutcomeDiagnostics(
  base: RetrievalOutcomeDiagnostics | undefined,
  candidates: ContextPackMemory[],
  selected: ContextPackMemory[]
): RetrievalOutcomeDiagnostics {
  if (selected.length > 0) {
    return { ...(base ?? basicMcpRetrievalDiagnostics('selected', candidates, 0)), outcomeReason: 'selected' };
  }
  if (candidates.length > 0) {
    const fallback = base ?? basicMcpRetrievalDiagnostics('context_pack_policy_filtered', candidates, 0);
    return {
      ...fallback,
      outcomeReason: 'context_pack_policy_filtered',
      filteredCounts: {
        ...fallback.filteredCounts,
        context_pack_policy: candidates.length
      }
    };
  }
  return base ?? basicMcpRetrievalDiagnostics('no_keyword_candidates', [], 0);
}

function eventTypeArg(value: unknown): EventType | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const normalized = String(value).trim();
  if (
    normalized === 'user_prompt' ||
    normalized === 'agent_response' ||
    normalized === 'tool_observation' ||
    normalized === 'session_summary'
  ) {
    return normalized;
  }
  throw new Error('Invalid eventType: expected user_prompt, agent_response, tool_observation, or session_summary');
}

function isVectorSchemaMismatchError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no vector column/i.test(message)
    || /query vector dimension/i.test(message)
    || /vector[^\n]{0,80}dimension/i.test(message)
    || /dimension[^\n]{0,80}vector/i.test(message)
    || /lancedb[^\n]{0,120}schema/i.test(message);
}

function rankSessionKeywordMatches(
  query: string,
  events: MemoryEvent[],
  topK: number,
  aliases: string[][]
): ContextPackMemory[] {
  const concepts = keywordConcepts(tokenizeKeywordQuery(query), aliases);
  if (concepts.length === 0) return [];

  return events
    .map((event) => ({ event, score: scoreKeywordMatch(event.content, concepts) }))
    .filter((match) => match.score > 0)
    .sort((a, b) => b.score - a.score || b.event.timestamp.getTime() - a.event.timestamp.getTime())
    .slice(0, topK);
}

function tokenizeKeywordQuery(value: string): string[] {
  return Array.from(new Set(
    value
      .toLowerCase()
      .split(/[^a-z0-9가-힣_]+/)
      .map((token) => token.trim())
      .filter((token) => token.length > 1)
  ));
}

function scoreKeywordMatch(content: string, concepts: string[][]): number {
  const haystack = content.toLowerCase();
  const hits = concepts.filter((group) => group.some((term) => haystack.includes(term))).length;
  return hits / concepts.length;
}

async function handleMemTimeline(memoryService: MemoryService, args: Record<string, unknown>): Promise<ToolResult> {
  const ids = stringArrayOperationArg(args.ids, 100);
  const windowSize = numberArg(args.windowSize, 3, 0, 50);

  const recentEvents = await memoryService.getRecentEvents(10000);

  const lines: string[] = [
    '## Timeline Context',
    ''
  ];

  for (const targetId of ids) {
    // Find the target event
    const targetEvent = recentEvents.find(e =>
      e.id === targetId || generateCitationId(e.id) === targetId
    );

    if (!targetEvent) {
      lines.push(`Event ${targetId} not found.`);
      continue;
    }

    // Get session events, keeping raw handoff artifacts available through mem-details
    // while suppressing them from default timeline context windows.
    const sessionEvents = recentEvents
      .filter(e => e.sessionId === targetEvent.sessionId)
      .filter(e => e.id === targetEvent.id || !isLowSignalContextContent(e.content || ''))
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

    const eventIndex = sessionEvents.findIndex(e => e.id === targetEvent.id);
    const start = Math.max(0, eventIndex - windowSize);
    const end = Math.min(sessionEvents.length, eventIndex + windowSize + 1);

    lines.push(`### Session: ${targetEvent.sessionId.slice(0, 8)}`);
    lines.push('');

    for (let i = start; i < end; i++) {
      const e = sessionEvents[i];
      const isTarget = e.id === targetEvent.id;
      const marker = isTarget ? '**→**' : '   ';
      const time = e.timestamp.toLocaleTimeString();
      const lowSignal = isLowSignalContextContent(e.content || '');
      const preview = lowSignal
        ? '[low-signal context artifact suppressed; use mem-details for raw source]'
        : sanitizeOperationString(e.content, 60);
      const citationId = generateCitationId(e.id);

      lines.push(`${marker} ${time} [${citationId}] ${e.eventType}${memoryOriginLabelSuffix(eventOrigin(e))}: ${preview}`);
    }

    lines.push('');
  }

  return {
    content: [{ type: 'text', text: lines.join('\n') }]
  };
}

async function handleMemDetails(memoryService: MemoryService, args: Record<string, unknown>): Promise<ToolResult> {
  const ids = stringArrayOperationArg(args.ids, 200);

  if (ids.length === 0) {
    return { content: [{ type: 'text', text: '## No memory ids provided.' }] };
  }

  const recentEvents = await memoryService.getRecentEvents(10000);

  const lines: string[] = [];

  for (const targetId of ids) {
    const event = recentEvents.find(e =>
      e.id === targetId || generateCitationId(e.id) === targetId
    );

    if (!event) {
      lines.push(`## Event ${targetId} not found.`);
      lines.push('');
      continue;
    }

    const citationId = generateCitationId(event.id);
    const date = event.timestamp.toISOString();

    lines.push(`## Memory: [mem:${citationId}]`);
    lines.push('');
    lines.push(`**Session**: ${event.sessionId}`);
    lines.push(`**Type**: ${event.eventType}`);
    lines.push(`**Origin**: ${eventOrigin(event)}`);
    lines.push(`**Date**: ${date}`);
    lines.push('');
    lines.push('**Content**:');
    // Redact secrets/PII before disclosure. mem-details intentionally returns
    // full (untruncated) content, but every other read tool sanitizes, so this
    // must not be the one path that leaks raw captured transcript data.
    // The fence outruns any backtick run inside, so content cannot close it.
    lines.push(fenceRecallBlock(applyPrivacyFilter(event.content, MCP_PRIVACY_CONFIG).content));
    lines.push('');
    lines.push('---');
    lines.push('');
    if (memoryService.capabilities?.telemetryWrites === false) continue;
    try {
      await memoryService.recordReferenceNavigation({
        targetEventId: event.id,
        targetKind: 'event',
        action: 'details',
        navigationClient: 'mcp'
      });
    } catch {
      // Source disclosure remains available if telemetry cannot be written.
    }
  }

  return {
    content: [{ type: 'text', text: lines.join('\n') }]
  };
}

async function handleMemContextPack(
  memoryService: MemoryService, args: Record<string, unknown>, tokenBudget?: TokenBudget
): Promise<ToolResult> {
  const query = stringArg(args.query, 'recent project context');
  const topK = numberArg(args.topK, 5, 1, 12);
  const recentLimit = numberArg(args.recentLimit, 30, 1, 200);
  const sessionLimit = numberArg(args.sessionLimit, 5, 1, 20);
  const sessionId = optionalString(args.sessionId);
  const projectPath = optionalString(args.projectPath);
  const requesterActorId = optionalRequesterActorIdArg(args);
  if (
    projectPath
    && path.isAbsolute(projectPath)
    && resolveCanonicalMemoryPermissionMode() !== 'legacy'
    && !requesterActorId
  ) {
    throw new Error('requesterActorId is required for canonical memory injection when permissions are enforced');
  }
  const maxContextChars = contextPackMaxCharsArg(args);
  const compression = contextCompressionModeArg(args.compression, maxContextChars !== undefined);
  const retrievalMode = contextPackRetrievalModeArg(args.retrievalMode);
  const compressionTelemetry: ContextCompressionMetadata[] = [];
  const formatOptions: ContextPackFormatOptions = {
    compression,
    telemetry: compressionTelemetry,
    telemetryEventIds: new Set<string>()
  };
  const genericContinuationQuery = isGenericContinuationQuery(query);
  const explicitFreshnessRefresh = args.refreshLatest === true;
  const autoFreshnessRefresh = memoryService.capabilities?.freshnessImports !== false
    && args.refreshLatest !== false
    && !explicitFreshnessRefresh
    && genericContinuationQuery
    && sessionId === undefined
    && projectPath !== undefined
    && path.isAbsolute(projectPath);
  const retrievalTopK = Math.min(topK * 3, 12);
  const freshnessRun = explicitFreshnessRefresh || autoFreshnessRefresh
    ? await runLatestImport(memoryService, {
      projectPath: projectPath || '',
      sources: sourceListArg(args.refreshSources),
      sessionLimit: numberArg(args.refreshSessionLimit, 1, 1, 10),
      messageLimit: numberArg(args.refreshMessageLimit, 200, 1, 1000),
      force: args.refreshForce === true,
      processEmbeddings: args.refreshEmbeddings === true,
      sessionsDir: optionalString(args.sessionsDir),
      stateDb: optionalString(args.stateDb)
    })
    : undefined;

  const search = await retrieveMcpMemories(memoryService, query, { topK: retrievalTopK, sessionId, retrievalMode, projectPath });
  const recentEvents = await memoryService.getRecentEvents(recentLimit);
  const curatedLessons = await loadCuratedLessons(projectPath, requesterActorId, optionalString(args.query), memoryService.capabilities?.canonicalWrites === false);

  const timelineEvents = selectContextPackTimelineEvents(
    recentEvents,
    projectPath,
    genericContinuationQuery
  );
  const sessions = summarizeSessions(timelineEvents, sessionLimit, formatOptions);
  const recentSessionIds = new Set(sessions.map((session) => session.sessionId));
  const relevantMemories = selectContextPackMemories(search.memories, {
    genericContinuationQuery,
    topK,
    recentSessionIds,
    projectPath
  });
  const hasPerspectiveContext = optionalString(args.observerActorId) !== undefined
    || optionalString(args.targetActorId) !== undefined
    || optionalString(args.observedActorId) !== undefined;
  let perspectiveBundle: PerspectiveContextBundle | undefined;
  let perspectiveWarning: string | undefined;
  if (hasPerspectiveContext) {
    try {
      const readPerspective = (context: MemoryOperationContext) => loadPerspectiveContextBundle(context, args, {
        query, defaultLimit: perspectiveObservationLimit(args.reasoningLevel)
      });
      perspectiveBundle = memoryService.capabilities?.canonicalWrites === false
        ? await withExistingStoreReadSnapshot(hashProjectPath(requiredProjectPath(args)), (db) => readPerspective({
          projectPath: requiredProjectPath(args), projectHash: hashProjectPath(requiredProjectPath(args)), lessonProjectHash: hashLessonProjectPath(requiredProjectPath(args)), db
        }))
        : await withMemoryOperationContext(args, readPerspective);
    } catch (error) {
      perspectiveWarning = `Warning: perspective context unavailable; project memories returned without perspective lane (${safeErrorSummary(error)}).`;
    }
  }

  const lines: string[] = [
    '## Project Context Pack',
    '',
    `- Query: ${safeInline(query, 160)}`
  ];
  const countsStart = lines.length;
  lines.push(
    `- Relevant memories: ${relevantMemories.length}`,
    `- Recent events inspected: ${recentEvents.length}`,
    `- Recent sessions shown: ${Math.min(sessionLimit, sessions.length)}`
  );
  const countsEnd = lines.length;

  if (freshnessRun) {
    const refreshMode = autoFreshnessRefresh ? 'auto' : 'attempted';
    lines.push(
      `- Freshness refresh: ${refreshMode} before retrieval (${freshnessRun.sources.join(', ')})`,
      `- Refresh limits: sessions=${freshnessRun.sessionLimit} messages=${freshnessRun.messageLimit} force=${freshnessRun.force ? 'yes' : 'no'} embeddings=${freshnessRun.processEmbeddings ? `processed ${freshnessRun.embeddingsProcessed ?? 0}` : 'skipped'}`
    );
  }

  if (compression !== 'off' || maxContextChars !== undefined) {
    const budgetLabel = maxContextChars !== undefined && (!tokenBudget || args.maxChars != null) ? `; maxChars=${maxContextChars}` : '';
    const tokenLabel = tokenBudget ? `; maxTokens=${tokenBudget.limit} (${tokenBudget.encoding})` : '';
    lines.push(`- Compression: ${compression}${budgetLabel}${tokenLabel}`);
  }

  if (search.warning) {
    lines.push(`- ${search.warning}`);
  }
  if (perspectiveWarning) {
    lines.push(`- ${perspectiveWarning}`);
  }

  if (genericContinuationQuery) {
    lines.push('- Generic continuation query: recent project timeline prioritized.');
  }
  lines.push('');

  const noticeStart = lines.length;
  if (compression !== 'off' || maxContextChars !== undefined) {
    lines.push('### Compression Notice', '');
    lines.push('- Context-pack compression is applied only to LLM-facing previews; original events remain available through source refs.');
    lines.push('- Privacy filters run before compression and final preview sanitization runs after compression.');
    if (tokenBudget) {
      lines.push(`- Hard output budget: ${tokenBudget.limit} tokens including follow-up lookups.`);
    } else if (maxContextChars !== undefined) {
      lines.push(`- Hard output budget: ${maxContextChars} characters; use follow-up lookups to expand trimmed sources.`);
    }
    lines.push('');
  }

  const noticeEnd = lines.length;

  if (freshnessRun) {
    lines.push('### Freshness Refresh', '');
    for (const summary of freshnessRun.summaries) {
      if (summary.result) {
        lines.push(formatImportSummary(summary.source, summary.result), ...formatForceSkips(summary.source, summary.result));
      } else {
        lines.push(`- ${summary.source}: failed (${summary.error ?? 'details suppressed'})`);
      }
    }
    const failedCount = freshnessRun.summaries.filter((summary) => summary.error).length;
    if (failedCount > 0) {
      lines.push('', `Warnings: ${failedCount} refresh source(s) failed; local path details were suppressed.`);
    }
    lines.push('');
  }

  // Follow-up repair is a rendering hint only. It must not opt into
  // continuation retrieval, timeline filtering or automatic imports.
  const prioritizeTimeline = maxContextChars !== undefined
    && (genericContinuationQuery || isShortRepairFollowUpQuery(query));
  const sessionBlockEnds: number[] = [];
  if (genericContinuationQuery) {
    appendCuratedLessons(lines, curatedLessons);
    appendRecentTimeline(lines, sessions, formatOptions, prioritizeTimeline ? sessionBlockEnds : undefined);
  }
  const blocks = relevantMemories.map((match, index) =>
    formatRelevantMemoryLine(match.event, match.score, index + 1, formatOptions));
  const memoryBlockEnds = appendRelevantMemories(lines, blocks.map(block => block.full));
  const afterMemories = lines.length;
  if (!genericContinuationQuery) {
    appendCuratedLessons(lines, curatedLessons);
    appendRecentTimeline(lines, sessions, formatOptions, prioritizeTimeline ? sessionBlockEnds : undefined);
  }

  if (perspectiveBundle) {
    appendPerspectiveContext(lines, perspectiveBundle);
  }

  if (!tokenBudget || tokenBudget.limit >= 450) {
    appendCompressionTelemetry(lines, compressionTelemetry, maxContextChars);
  }

  const sourceIds = relevantMemories
    .slice(0, 5)
    .map((match) => generateCitationId(match.event.id));
  const followUpStart = lines.length;
  if (sourceIds.length > 0) {
    lines.push('### Follow-up Lookups', '');
    lines.push(`- Source refs: mem-source-ref ids=[${sourceIds.map((id) => `'${id}'`).join(', ')}]`);
    lines.push('- Wider timeline: mem-project-timeline with the same projectPath');
    lines.push('');
  }

  // Capture the actual lookup section before shortening the notice. A heading
  // in user content cannot replace these references.
  const suffix = tokenBudget && sourceIds.length ? '\n' + lines.slice(followUpStart).join('\n') : '';
  const fit = (value: string) => tokenBudget
    ? fitTokenBudget(value, suffix, maxContextChars ?? CONTEXT_PACK_MAX_CHARS_CAP, tokenBudget)
    : applyContextPackBudget(value, maxContextChars);
  const trailingLines = lines.length - afterMemories;
  const full = lines.join('\n');
  const { text: originalText, retainedPrefixLength } = fit(full);
  let text = originalText;
  let returnedCount = memoryBlockEnds.filter(end => end <= retainedPrefixLength).length;
  // Compare only complete blocks. A follow-up link or the truncation
  // marker cannot finish a session preview or a search result.
  const nextSessionEnd = sessionBlockEnds.find(end => end > retainedPrefixLength);
  const canRecoverSearch = returnedCount < memoryBlockEnds.length;
  if (maxContextChars !== undefined && (canRecoverSearch || nextSessionEnd !== undefined)) {
    const lookup = sourceIds.length ? 'mem-source-ref' : 'mem-project-timeline';
    if (tokenBudget && sourceIds.length) {
      // The footer already names the lookup tool. Reclaim only diagnostic
      // counts and repeated guidance, never warnings or source metadata.
      lines.splice(noticeStart, noticeEnd - noticeStart);
      lines.splice(countsStart, countsEnd - countsStart);
    } else {
      lines.splice(noticeStart, noticeEnd - noticeStart, `- Filtered previews. Expand via ${lookup}.`, '');
    }
    const compact = lines.join('\n');
    const candidate = fit(compact);
    // Both sets of offsets follow the notice. Compare in the original coordinates.
    const compactPrefix = candidate.retainedPrefixLength + (full.length - compact.length);
    const compactCount = memoryBlockEnds.filter(end => end <= compactPrefix).length;
    const gainsSession = nextSessionEnd !== undefined && nextSessionEnd <= compactPrefix;
    if (compactCount > returnedCount || (compactCount === returnedCount && gainsSession)) {
      text = candidate.text;
      returnedCount = compactCount;
    }

    // Only ordinary token-limited searches can trade detailed metadata for
    // more complete evidence. Use the filtered previews from the first pass.
    if (tokenBudget && !prioritizeTimeline && returnedCount < blocks.length) {
      const tailStart = lines.length - trailingLines;
      const reduced = lines.slice(0, tailStart - blocks.length);
      const ends = appendMemoryBlocks(reduced, blocks.map(block => block.brief));
      const brief = fit(reduced.concat(lines.slice(tailStart)).join('\n'));
      const count = ends.filter(end => end <= brief.retainedPrefixLength).length;
      if (count > returnedCount) {
        text = brief.text;
        returnedCount = count;
      }
    }
  }
  await recordMcpContextPackTrace(memoryService, {
    query,
    sessionId,
    candidates: search.memories,
    selected: relevantMemories,
    diagnostics: {
      ...contextPackOutcomeDiagnostics(search.diagnostics, search.memories, relevantMemories),
      contextPackDelivery: { returnedCount }
    },
    // One id per tool invocation: a caller-supplied id when present, otherwise
    // a generated one, so this client's request volume is countable and a
    // second trace for the same request cannot double-count it (specs R2).
    requestId: optionalString(args.requestId) ?? `mcp-context-pack:${randomUUID()}`
  });
  return textResult(text);
}

/**
 * Trace one explicit `mem-search` call (specs R2).
 *
 * The query text is deliberately not persisted: an ad-hoc search may contain a
 * secret the caller never intended to store, and this path exists to make the
 * client's request volume and its outcome reason measurable — not to log
 * queries. Diagnostics, client, and a per-invocation request id are enough for
 * per-client coverage without keeping the query.
 */
async function recordMcpExplicitSearchTrace(
  memoryService: MemoryService,
  input: {
    sessionId?: string;
    memories: ContextPackMemory[];
    diagnostics?: RetrievalOutcomeDiagnostics;
    requestId: string;
  }
): Promise<void> {
  if (memoryService.capabilities?.telemetryWrites === false) return;
  if (typeof memoryService.recordQueryTrace !== 'function') return;
  try {
    const selectedIds = uniqueContextPackEventIds(input.memories);
    await memoryService.recordQueryTrace({
      sessionId: input.sessionId,
      queryText: '[mcp-search] explicit query (not stored)',
      queryRewriteKind: 'none',
      strategy: 'mcp-search',
      candidateEventIds: selectedIds,
      selectedEventIds: selectedIds,
      items: selectedIds.map((id, index) => ({
        kind: 'event' as const,
        id,
        rank: index,
        selected: true
      })),
      confidence: input.memories.length > 0 ? 'suggested' : 'none',
      presentationMode: 'reference',
      triggerType: 'explicit_search',
      deliveryClient: 'mcp',
      requestId: input.requestId,
      runtimeVersion: process.env.CLAUDE_MEMORY_LAYER_VERSION,
      outcomeDiagnostics: input.diagnostics
    });
  } catch {
    // Best-effort usage telemetry must not break a read-only search.
  }
}

async function recordMcpContextPackTrace(
  memoryService: MemoryService,
  input: {
    query: string;
    sessionId?: string;
    candidates: ContextPackMemory[];
    selected: ContextPackMemory[];
    diagnostics?: RetrievalOutcomeDiagnostics;
    requestId?: string;
  }
): Promise<void> {
  // Structural service doubles and older compatible facades may not expose
  // capabilities yet. Only an explicit read-only capability disables writes;
  // the write itself remains best-effort below.
  if (memoryService.capabilities?.telemetryWrites === false) return;
  try {
    const candidateIds = uniqueContextPackEventIds(input.candidates);
    const selectedIds = new Set(uniqueContextPackEventIds(input.selected));
    await memoryService.recordQueryTrace({
      sessionId: input.sessionId,
      queryText: sanitizeOperationString(input.query, 1000),
      queryRewriteKind: 'none',
      strategy: 'mcp-context-pack',
      candidateEventIds: candidateIds,
      selectedEventIds: Array.from(selectedIds),
      // Context pack only ever selects events, so the kind is known (specs R1).
      items: candidateIds.map((id, index) => ({
        kind: 'event' as const,
        id,
        rank: index,
        selected: selectedIds.has(id)
      })),
      confidence: input.selected.length > 0 ? 'suggested' : 'none',
      // Identifies the MCP client's request so its coverage is measurable and a
      // duplicate trace for the same request collapses (specs R2).
      requestId: input.requestId,
      runtimeVersion: process.env.CLAUDE_MEMORY_LAYER_VERSION,
      triggerType: 'context_pack',
      deliveryClient: 'mcp',
      outcomeDiagnostics: input.diagnostics
    });
  } catch {
    // Best-effort usage telemetry must not break read-only MCP context retrieval.
  }
}

function uniqueContextPackEventIds(memories: ContextPackMemory[]): string[] {
  return Array.from(new Set(memories.map((memory) => memory.event.id).filter(Boolean)));
}

type LatestImportSource = 'claude' | 'codex' | 'hermes';

interface LatestImportSummary {
  source: LatestImportSource;
  result?: ImportResult;
  error?: string;
}

interface LatestImportRun {
  sources: LatestImportSource[];
  sessionLimit: number;
  messageLimit: number;
  force: boolean;
  processEmbeddings: boolean;
  embeddingsProcessed?: number;
  summaries: LatestImportSummary[];
}

interface LatestImportRunOptions {
  projectPath: string;
  sources: LatestImportSource[];
  sessionLimit: number;
  messageLimit: number;
  force: boolean;
  processEmbeddings: boolean;
  sessionsDir?: string;
  stateDb?: string;
}

async function runLatestImport(memoryService: MemoryService, options: LatestImportRunOptions): Promise<LatestImportRun> {
  const summaries: LatestImportSummary[] = [];

  for (const source of options.sources) {
    try {
      if (source === 'claude') {
        const importer = createSessionHistoryImporter(memoryService);
        summaries.push({
          source,
          result: await importer.importProject(options.projectPath, {
            projectPath: options.projectPath,
            sessionLimit: options.sessionLimit,
            limit: options.messageLimit,
            force: options.force,
            auditActor: 'mcp'
          })
        });
      } else if (source === 'codex') {
        const importer = createCodexSessionHistoryImporter(memoryService, { sessionsDir: options.sessionsDir });
        summaries.push({
          source,
          result: await importer.importProject(options.projectPath, {
            projectPath: options.projectPath,
            sessionLimit: options.sessionLimit,
            limit: options.messageLimit,
            force: options.force,
            auditActor: 'mcp'
          })
        });
      } else {
        const importer = createHermesSessionHistoryImporter(memoryService, { stateDbPath: options.stateDb });
        summaries.push({
          source,
          result: await importer.importProject(options.projectPath, {
            projectPath: options.projectPath,
            sessionLimit: options.sessionLimit,
            limit: options.messageLimit,
            force: options.force,
            auditActor: 'mcp'
          })
        });
      }
    } catch (error) {
      summaries.push({ source, error: safeErrorSummary(error) });
    }
  }

  const embeddingsProcessed = options.processEmbeddings
    ? await memoryService.processPendingEmbeddings()
    : undefined;

  return {
    sources: options.sources,
    sessionLimit: options.sessionLimit,
    messageLimit: options.messageLimit,
    force: options.force,
    processEmbeddings: options.processEmbeddings,
    embeddingsProcessed,
    summaries
  };
}

async function handleMemImportLatest(memoryService: MemoryService, args: Record<string, unknown>): Promise<ToolResult> {
  const projectPath = optionalString(args.projectPath);
  if (!projectPath) {
    return {
      content: [{ type: 'text', text: 'Error: mem-import-latest requires an explicit projectPath.' }],
      isError: true
    };
  }

  const importRun = await runLatestImport(memoryService, {
    projectPath,
    sources: sourceListArg(args.sources),
    sessionLimit: numberArg(args.sessionLimit, 1, 1, 10),
    messageLimit: numberArg(args.messageLimit, 200, 1, 1000),
    force: args.force === true,
    processEmbeddings: args.processEmbeddings === true,
    sessionsDir: optionalString(args.sessionsDir),
    stateDb: optionalString(args.stateDb)
  });

  const lines: string[] = [
    '## Latest Session Import',
    '',
    '- Project: supplied',
    `- Sources: ${importRun.sources.join(', ')}`,
    `- Recent session limit per source: ${importRun.sessionLimit}`,
    `- Message limit per source: ${importRun.messageLimit}`,
    `- Force reimport: ${importRun.force ? 'yes' : 'no'}`,
    `- Embeddings: ${importRun.processEmbeddings ? `processed ${importRun.embeddingsProcessed ?? 0}` : 'skipped'}`,
    '',
    '### Source Results',
    ''
  ];

  for (const summary of importRun.summaries) {
    if (summary.result) {
      lines.push(formatImportSummary(summary.source, summary.result), ...formatForceSkips(summary.source, summary.result));
    } else {
      lines.push(`- ${summary.source}: failed (${summary.error ?? 'details suppressed'})`);
    }
  }

  const failedCount = importRun.summaries.filter((summary) => summary.error).length;
  if (failedCount > 0) {
    lines.push('', `Warnings: ${failedCount} source(s) failed; local path details were suppressed.`);
  }

  return textResult(lines.join('\n'));
}

async function handleMemProjectTimeline(memoryService: MemoryService, args: Record<string, unknown>): Promise<ToolResult> {
  const limit = numberArg(args.limit, 50, 1, 500);
  const sessionLimit = numberArg(args.sessionLimit, 10, 1, 50);
  const recentEvents = await memoryService.getRecentEvents(limit);
  const timelineEvents = recentEvents.filter((event) => !isLowSignalContextContent(event.content || ''));
  const sessions = summarizeSessions(timelineEvents, sessionLimit);

  const lines: string[] = [
    '## Project Memory Timeline',
    '',
    `Events inspected: ${recentEvents.length}`,
    `Sessions shown: ${sessions.length}`,
    ''
  ];

  if (sessions.length === 0) {
    lines.push('No recent project events found.', '');
  } else {
    for (const session of sessions) {
      lines.push(formatSessionSummary(session));
    }
  }

  return textResult(lines.join('\n'));
}

async function handleMemSourceRef(memoryService: MemoryService, args: Record<string, unknown>): Promise<ToolResult> {
  const ids = Array.isArray(args.ids)
    ? args.ids.map((id) => String(id)).filter((id) => id.trim().length > 0)
    : [];
  const maxContentChars = numberArg(args.maxContentChars, 500, 80, 2000);
  const lookupLimit = numberArg(args.lookupLimit, 10000, 1, 50000);
  const includeNeighbors = args.includeNeighbors === true;
  const neighborWindow = includeNeighbors ? numberArg(args.neighborWindow, 1, 0, 5) : 0;
  const recentEvents = await memoryService.getRecentEvents(lookupLimit);
  const sessionEventCache = new Map<string, Promise<MemoryEvent[]>>();

  const lines: string[] = ['## Source References', ''];

  if (ids.length === 0) {
    lines.push('No IDs supplied.', '');
    return textResult(lines.join('\n'));
  }

  for (const requestedId of ids) {
    const event = findEventByReference(recentEvents, requestedId);
    if (!event) {
      lines.push(`### ${safeInline(requestedId, 80)} not found`, '');
      continue;
    }

    const citationId = generateCitationId(event.id);
    const metadata = safeMetadata(event.metadata);
    lines.push(`### [mem:${citationId}]`);
    lines.push(`- Event ID: ${event.id}`);
    lines.push(`- Source Ref: event:${event.id}`);
    lines.push(`- Source Type: ${sourceTypeForEvent(event)}`);
    lines.push(`- Session: ${event.sessionId}`);
    lines.push(`- Type: ${event.eventType}`);
    lines.push(`- Origin: ${eventOrigin(event)}`);
    lines.push(`- Timestamp: ${event.timestamp.toISOString()}`);

    const metadataLines = Object.entries(metadata).map(([key, value]) => `  - ${key}: ${formatMetadataValue(value)}`);
    if (metadataLines.length > 0) {
      lines.push('- Safe Metadata:');
      lines.push(...metadataLines);
    }

    lines.push('- Redacted Preview:');
    lines.push(`  > ${safeInline(event.content, maxContentChars)}`);
    if (neighborWindow > 0) {
      try {
        let sessionEventsPromise = sessionEventCache.get(event.sessionId);
        if (!sessionEventsPromise) {
          sessionEventsPromise = memoryService.getSessionHistory(event.sessionId);
          sessionEventCache.set(event.sessionId, sessionEventsPromise);
        }
        const sessionEvents = await sessionEventsPromise;
        appendSourceRefNeighborContext(lines, event, sessionEvents, neighborWindow, maxContentChars);
      } catch {
        lines.push('- Neighbor Context: unavailable (details suppressed)');
      }
    }
    lines.push('');
    if (memoryService.capabilities?.telemetryWrites === false) continue;
    try {
      await memoryService.recordReferenceNavigation({
        targetEventId: event.id,
        targetKind: 'event',
        action: 'source_ref',
        navigationClient: 'mcp'
      });
    } catch {
      // Source disclosure remains available if telemetry cannot be written.
    }
  }

  return textResult(lines.join('\n'));
}

interface ContextPackMemory {
  event: MemoryEvent;
  score: number;
}

async function loadCuratedLessons(
  projectPath: string | undefined,
  requesterActorId: string | undefined,
  query?: string,
  lexicalOnly = false
): Promise<CanonicalMemoryInjection<MemoryLesson>[]> {
  if (!projectPath || !path.isAbsolute(projectPath)) return [];
  const storagePath = getProjectStoragePath(projectPath);
  const dbPath = path.join(storagePath, 'events.sqlite');
  if (!existsSync(dbPath)) return [];
  let db: SQLiteDatabase | undefined;
  try {
    db = createSQLiteDatabase(dbPath, {
      readonly: true,
      snapshot: true,
      canonicalMemoryRoot: path.dirname(path.dirname(storagePath)),
      walMode: false
    });
    const table = sqliteGet<{ name: string }>(
      db,
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
      ['memory_lessons']
    );
    if (!table) return [];
    const projectHash = hashProjectPath(projectPath);
    const lessonProjectHash = hashLessonProjectPath(projectPath);
    const repository = new LessonRepository(db);
    const selector = new CanonicalMemoryInjectionService(db);
    const pageSize = 500;
    const candidates: CanonicalMemoryInjection<MemoryLesson>[] = [];
    // Semantic top-1 margins require the entire eligible snapshot: discarding
    // an ambiguous earlier page would make a weaker later candidate look safe.
    for (let offset = 0; ; offset += pageSize) {
      const lessons = await repository.list({ projectHash: lessonProjectHash, limit: pageSize, offset });
      const items = selector.select({
        projectHash,
        actorId: requesterActorId,
        lane: 'context_pack',
        candidates: lessons
          .filter((lesson) => lesson.sourceClass === 'curated')
          .map((lesson) => ({ canonicalType: 'lesson', canonicalId: lesson.lessonId, value: lesson }))
      }).items;
      candidates.push(...items);
      if (lessons.length < pageSize || (!query?.trim() && candidates.length >= 3)) break;
    }
    const lessons = candidates.map((item) => item.value);
    const ranked = lexicalOnly ? rankCuratedLessons(lessons, query, 3) : await rankCuratedLessonsHybrid(lessons, query, 3);
    return ranked
      .flatMap((lesson) => {
        const item = candidates.find((candidate) => candidate.value.lessonId === lesson.lessonId);
        return item ? [item] : [];
      });
  } catch {
    return [];
  } finally {
    if (db) sqliteClose(db);
  }
}

interface ContextPackFormatOptions {
  compression: ContextCompressionMode;
  telemetry?: ContextCompressionMetadata[];
  telemetryEventIds?: Set<string>;
}

const DEFAULT_CONTEXT_PACK_FORMAT_OPTIONS: ContextPackFormatOptions = { compression: 'off' };

interface ContextPackSelectionOptions {
  genericContinuationQuery: boolean;
  topK: number;
  recentSessionIds: Set<string>;
  projectPath?: string;
}

const GENERIC_RELEVANT_MEMORY_LIMIT = 2;
const GENERIC_RECENT_MEMORY_MIN_SCORE = 0.7;
const GENERIC_STALE_MEMORY_MIN_SCORE = 0.8;
const GENERIC_SESSION_SUMMARY_MIN_SCORE = 0.7;
const GENERIC_TIMELINE_FRESHNESS_WINDOW_MS = 2 * 60 * 60 * 1000;

interface SessionSummary {
  sessionId: string;
  firstAt: Date;
  lastAt: Date;
  events: MemoryEvent[];
  eventCounts: Record<EventType, number>;
  source: string;
  lastPreview: string;
  /** Origin of the event lastPreview quotes; its label goes outside the preview. */
  lastOrigin: MemoryOrigin;
}

function summarizeSessions(
  events: MemoryEvent[],
  sessionLimit: number,
  formatOptions: ContextPackFormatOptions = DEFAULT_CONTEXT_PACK_FORMAT_OPTIONS
): SessionSummary[] {
  const bySession = new Map<string, MemoryEvent[]>();
  for (const event of events) {
    const sessionEvents = bySession.get(event.sessionId) || [];
    sessionEvents.push(event);
    bySession.set(event.sessionId, sessionEvents);
  }

  const summaries: Array<SessionSummary & { lastEvent: MemoryEvent }> = Array.from(bySession.entries())
    .map(([sessionId, sessionEvents]) => {
      const sorted = sessionEvents.slice().sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
      const last = sorted[sorted.length - 1];
      return {
        sessionId,
        firstAt: sorted[0].timestamp,
        lastAt: last.timestamp,
        events: sorted,
        eventCounts: countEventTypes(sorted),
        source: dominantSource(sorted),
        lastPreview: '',
        lastOrigin: eventOrigin(last),
        lastEvent: last
      };
    })
    .sort((a, b) => b.lastAt.getTime() - a.lastAt.getTime())
    .slice(0, sessionLimit);

  return summaries.map(({ lastEvent, ...summary }) => ({
    ...summary,
    lastPreview: contextPackPreview(lastEvent, 180, formatOptions)
  }));
}

function selectContextPackMemories(
  memories: ContextPackMemory[],
  options: ContextPackSelectionOptions
): ContextPackMemory[] {
  const selected = memories.filter((memory) => shouldShowContextPackMemory(memory, options));
  if (!options.genericContinuationQuery) return selected.slice(0, options.topK);

  return selected
    .slice()
    .sort((a, b) => contextPackMemoryPriority(b, options) - contextPackMemoryPriority(a, options))
    .slice(0, Math.min(options.topK, GENERIC_RELEVANT_MEMORY_LIMIT));
}

function selectContextPackTimelineEvents(
  events: MemoryEvent[],
  projectPath: string | undefined,
  genericContinuationQuery: boolean
): MemoryEvent[] {
  const filtered = events.filter((event) => shouldShowContextPackTimelineEvent(
    event,
    projectPath,
    genericContinuationQuery
  ));
  if (!genericContinuationQuery || filtered.length === 0) return filtered;

  const newestTimestamp = Math.max(...filtered.map((event) => event.timestamp.getTime()));
  const freshEvents = filtered.filter((event) => newestTimestamp - event.timestamp.getTime() <= GENERIC_TIMELINE_FRESHNESS_WINDOW_MS);
  return freshEvents.length > 0 ? freshEvents : filtered;
}

function shouldShowContextPackTimelineEvent(
  event: MemoryEvent,
  projectPath: string | undefined,
  genericContinuationQuery: boolean
): boolean {
  const content = event.content || '';
  if (isLowSignalContextContent(content)) return false;
  if (event.eventType === 'tool_observation') return false;
  if (eventBelongsToDifferentProject(event, projectPath)) return false;
  if (genericContinuationQuery && isGenericContinuationQuery(content)) return false;
  return true;
}

function shouldShowContextPackMemory(memory: ContextPackMemory, options: ContextPackSelectionOptions): boolean {
  const content = memory.event.content || '';
  if (isLowSignalContextContent(content)) return false;
  if (memory.event.eventType === 'tool_observation') return false;
  if (eventBelongsToDifferentProject(memory.event, options.projectPath)) return false;
  if (!options.genericContinuationQuery) return true;

  if (isGenericContinuationQuery(content)) return false;
  if (memory.event.eventType === 'session_summary') return memory.score >= GENERIC_SESSION_SUMMARY_MIN_SCORE;
  if (options.recentSessionIds.has(memory.event.sessionId)) return memory.score >= GENERIC_RECENT_MEMORY_MIN_SCORE;
  return memory.score >= GENERIC_STALE_MEMORY_MIN_SCORE;
}

function eventBelongsToDifferentProject(event: Pick<MemoryEvent, 'metadata' | 'content'>, projectPath?: string): boolean {
  if (!projectPath) return false;
  const metadata = event.metadata || {};
  const metadataProjectRefs = metadataProjectReferenceValues(metadata);
  const metadataProjectHash = metadataProjectHashValue(metadata);

  if (metadataProjectRefs.length > 0 || metadataProjectHash) {
    const pathMatches = metadataProjectRefs.some((value) => projectReferenceMatches(value, projectPath));
    const currentProjectHash = hashProjectPath(projectPath);
    const hashMatches = metadataProjectHash === currentProjectHash;
    // A recorded path that no longer string-matches can still resolve onto the
    // same store: a sibling instance under a .claude-memory-root marker, or a
    // worktree of this repository. Same store means same project.
    const convergesOntoSameStore = !pathMatches && !hashMatches
      && metadataProjectRefs.some((value) => safeHashProjectPath(value) === currentProjectHash);
    return !pathMatches && !hashMatches && !convergesOntoSameStore;
  }

  if (isUnscopedImportedHistory(metadata)) return true;

  return mentionsDifferentWorkspaceProject(event.content || '', projectPath);
}

function isUnscopedImportedHistory(metadata: Record<string, unknown>): boolean {
  return typeof metadata.importedFrom === 'string'
    || typeof metadata.sourceSessionId === 'string'
    || typeof metadata.sourceSessionHash === 'string'
    || typeof metadata.transcriptPath === 'string';
}

const PROJECT_METADATA_KEYS = new Set([
  'projectPath',
  'sourceProjectPath',
  'workspacePath',
  'sourceWorkspacePath',
  'cwd',
  'sourceCwd',
  'currentWorkingDirectory',
  'projectRoot',
  'repoPath',
  'repositoryPath'
]);

function metadataProjectScope(metadata: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!isPlainRecord(metadata.scope)) return undefined;
  return isPlainRecord(metadata.scope.project) ? metadata.scope.project : undefined;
}

function metadataProjectHashValue(metadata: Record<string, unknown>): string | undefined {
  const value = metadataProjectScope(metadata)?.hash;
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim().toLowerCase()
    : undefined;
}

function metadataProjectReferenceValues(metadata: Record<string, unknown>): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(metadata)) {
    if (!PROJECT_METADATA_KEYS.has(key)) continue;
    if (typeof value === 'string' && value.trim().length > 0) {
      values.push(value.trim());
    }
  }
  const scopedPath = metadataProjectScope(metadata)?.path;
  if (typeof scopedPath === 'string' && scopedPath.trim().length > 0) {
    values.push(scopedPath.trim());
  }
  return values;
}

function projectReferenceMatches(reference: string, projectPath: string): boolean {
  const normalizedReference = normalizeProjectReference(reference);
  const normalizedProjectPath = normalizeProjectReference(projectPath);
  if (normalizedReference === normalizedProjectPath) return true;
  return normalizedReference.startsWith(`${normalizedProjectPath}/`);
}

function normalizeProjectReference(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/\/+$/g, '').toLowerCase();
}

function safeHashProjectPath(value: string): string | undefined {
  try {
    return hashProjectPath(value);
  } catch {
    return undefined;
  }
}

function mentionsDifferentWorkspaceProject(content: string, projectPath?: string): boolean {
  const currentProject = basenameOfPath(projectPath);
  if (!currentProject) return false;

  // Inside a marker-converged workspace, content routinely names sibling
  // instance directories — that cross-instance reach is what the marker
  // exists for, so the basename heuristic must not flag names that are
  // actual children of the marker root. Names outside the marker workspace
  // still go through the comparison below: the marker converges its own
  // subtree, not the rest of the machine.
  const markerRoot = projectPath ? resolveMemoryRootMarkerPath(projectPath) : null;

  const workspaceProjectNames = Array.from(content.matchAll(/[\\/](?:workspace|workspaces|projects)[\\/]([^\\/\s'"`<>]+)/gi))
    .map((match) => normalizeProjectName(match[1]))
    .filter((name) => name.length > 0);

  if (workspaceProjectNames.length === 0) return false;
  const markerSiblings = markerRoot ? markerSiblingProjectNames(markerRoot) : null;
  return !workspaceProjectNames.some(
    (name) => name === currentProject || (markerSiblings?.has(name) ?? false)
  );
}

/** Directory names under the marker root — the instances the marker converges. */
function markerSiblingProjectNames(markerRoot: string): Set<string> {
  try {
    return new Set(
      readdirSync(markerRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => normalizeProjectName(entry.name))
        .filter((name) => name.length > 0)
    );
  } catch {
    return new Set();
  }
}

function basenameOfPath(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parts = value
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean);
  const last = parts[parts.length - 1];
  return last ? normalizeProjectName(last) : undefined;
}

function normalizeProjectName(value: string): string {
  return value.trim().replace(/[.,;:!?]+$/g, '').toLowerCase();
}

function contextPackMemoryPriority(memory: ContextPackMemory, options: ContextPackSelectionOptions): number {
  const recentBoost = options.recentSessionIds.has(memory.event.sessionId) ? 2 : 0;
  const typeBoost = memory.event.eventType === 'session_summary'
    ? 0.5
    : memory.event.eventType === 'agent_response'
      ? 0.3
      : 0;
  return recentBoost + typeBoost + Math.min(memory.score, 1) + memory.event.timestamp.getTime() / 1e15;
}

function appendRelevantMemories(lines: string[], blocks: string[]): number[] {
  lines.push('### Relevant Memories', '');
  if (blocks.length === 0) {
    lines.push('No relevant memories found.', '');
    return [];
  }
  return appendMemoryBlocks(lines, blocks);
}

function appendMemoryBlocks(lines: string[], blocks: string[]): number[] {
  let offset = lines.join('\n').length + 1;
  return blocks.map(block => {
    lines.push(block);
    const end = offset + block.trimEnd().length;
    offset += block.length + 1;
    return end;
  });
}

/**
 * specs/lesson-learning-reliability R4 — a delivered lesson id must resolve
 * through mem-lesson-get. Pointing at mem-lesson-list made the model page the
 * catalog (or reach for the event paths mem-details/mem-source-ref) with an id
 * those tools cannot resolve.
 */
export function appendCuratedLessons(lines: string[], lessons: CanonicalMemoryInjection<MemoryLesson>[]): void {
  if (lessons.length === 0) return;
  lines.push('### Curated Lessons', '');
  for (const { value: lesson, injectionMode } of lessons.slice(0, 3)) {
    lines.push(`- [lesson:${sanitizeOperationString(lesson.lessonId, 120)}] ${sanitizeOperationString(lesson.name, 180)}`);
    if (injectionMode === 'reference') {
      lines.push('  - Reference only: use mem-lesson-get with the same projectPath and this lessonId.');
      continue;
    }
    lines.push(`  - Apply when: ${sanitizeOperationString(lesson.trigger, 240)}`);
    if (lesson.scope) lines.push(`  - Scope: ${sanitizeOperationString(lesson.scope, 240)}`);
    for (const value of lesson.validation ?? []) lines.push(`  - Validate: ${sanitizeOperationString(value, 300)}`);
    for (const value of lesson.failureModes) lines.push(`  - Caution: ${sanitizeOperationString(value, 300)}`);
    if (lesson.reconsiderWhen) lines.push(`  - Reconsider: ${sanitizeOperationString(lesson.reconsiderWhen, 240)}`);
    if (lesson.validVersions?.length) lines.push(`  - Versions: ${sanitizeOperationString(lesson.validVersions.join(', '), 240)}`);
    const stepLimit = injectionMode === 'summary' ? 2 : 5;
    if (injectionMode === 'summary' || lesson.steps.length > stepLimit) lines.push('  - Partial lesson: retrieve the full body with mem-lesson-get before applying.');
    for (const step of lesson.steps.slice(0, stepLimit)) {
      lines.push(`  - ${sanitizeOperationString(step, 300)}`);
    }
  }
  lines.push('- Details: use mem-lesson-get with the same projectPath and the lessonId above.', '');
}

function appendRecentTimeline(
  lines: string[],
  sessions: SessionSummary[],
  formatOptions: ContextPackFormatOptions,
  sessionBlockEnds?: number[]
): void {
  lines.push('### Recent Project Timeline', '');
  if (sessions.length === 0) {
    lines.push('No recent project events found.', '');
    return;
  }

  const compact = formatOptions.compression !== 'off';
  let offset = sessionBlockEnds ? lines.reduce((length, line) => length + line.length + 1, 0) : 0;
  for (const session of sessions) {
    const block = formatSessionSummary(session, compact);
    lines.push(block);
    sessionBlockEnds?.push(offset + block.trimEnd().length);
    offset += block.length + 1;
  }
}

function appendPerspectiveContext(lines: string[], bundle: PerspectiveContextBundle): void {
  lines.push('### Perspective Context', '');
  lines.push(`- Observer: ${sanitizeOperationString(bundle.observerActorId, 160)}`);
  lines.push(`- Target: ${sanitizeOperationString(bundle.targetActorId, 160)}`);
  if (!bundle.card && bundle.observations.length === 0) {
    lines.push('- No actor card or perspective observations found.', '');
    return;
  }

  const lanes = partitionPerspectiveObservationLanes(bundle.observations);
  lines.push('', 'Perspective Retrieval Lanes:');
  lines.push(`- actor_card=${bundle.card ? 1 : 0}; explicit_observations=${lanes.explicit.length}; derived_observations=${lanes.derived.length}; contradiction_observations=${lanes.contradiction.length}`);

  if (bundle.card) {
    lines.push('', 'Actor Card:');
    for (const entry of bundle.card.entries.slice(0, 40)) {
      lines.push(`- [actor_card] ${sanitizeOperationString(entry, 200)}`);
    }
    const refs = sourceRefHints(bundle.card.sourceEventIds);
    if (refs.length > 0) lines.push(`- Source refs: ${refs.join('; ')}`);
  }

  appendPerspectiveObservationLane(lines, 'Contradiction observations:', lanes.contradiction);
  appendPerspectiveObservationLane(lines, 'Explicit observations:', lanes.explicit);
  appendPerspectiveObservationLane(lines, 'Derived observations:', lanes.derived);
  lines.push('');
}

function partitionPerspectiveObservationLanes(observations: PerspectiveObservation[]): {
  contradiction: PerspectiveObservation[];
  explicit: PerspectiveObservation[];
  derived: PerspectiveObservation[];
} {
  return {
    contradiction: observations.filter((observation) => observation.level === 'contradiction'),
    explicit: observations.filter((observation) => observation.level === 'explicit'),
    derived: observations.filter((observation) => observation.level === 'deductive' || observation.level === 'inductive')
  };
}

function appendPerspectiveObservationLane(
  lines: string[],
  title: string,
  observations: PerspectiveObservation[]
): void {
  if (observations.length === 0) return;

  lines.push('', title);
  for (const observation of observations.slice(0, 20)) {
    const sourceRefs = sourceRefHints(observation.sourceEventIds);
    const refSuffix = sourceRefs.length > 0 ? ` | ${sourceRefs.join('; ')}` : '';
    lines.push(`- [perspective:${observation.level} ${observation.confidence.toFixed(2)}] ${sanitizeOperationString(observation.content, 500)}${refSuffix}`);
  }
}

function countEventTypes(events: MemoryEvent[]): Record<EventType, number> {
  return events.reduce((acc, event) => {
    acc[event.eventType] = (acc[event.eventType] || 0) + 1;
    return acc;
  }, {} as Record<EventType, number>);
}

function dominantSource(events: MemoryEvent[]): string {
  const counts = new Map<string, number>();
  for (const event of events) {
    const source = sourceForEvent(event);
    counts.set(source, (counts.get(source) || 0) + 1);
  }

  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] || 'unknown';
}

function sourceForEvent(event: MemoryEvent): string {
  const metadata = event.metadata || {};
  for (const key of ['sourceAgent', 'agent', 'source']) {
    const value = metadata[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      const safeSource = safeInline(value.trim(), 120);
      return safeSource.length > 0 ? safeSource : 'unknown';
    }
  }
  return 'native';
}

function sourceTypeForEvent(event: MemoryEvent): string {
  if (event.eventType === 'tool_observation') return 'tool_output';
  if (typeof event.metadata?.importedFrom === 'string') return 'imported_history';
  if (typeof event.metadata?.transcriptPath === 'string') return 'transcript';
  return 'raw_event';
}

function appendSourceRefNeighborContext(
  lines: string[],
  event: MemoryEvent,
  sessionEvents: MemoryEvent[],
  neighborWindow: number,
  maxContentChars: number
): void {
  const sorted = sessionEvents
    .slice()
    .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime() || a.id.localeCompare(b.id));
  const targetIndex = sorted.findIndex((candidate) => candidate.id === event.id);

  lines.push('- Neighbor Context:');
  if (targetIndex < 0) {
    lines.push('  - unavailable (source event not found in session history)');
    return;
  }

  const start = Math.max(0, targetIndex - neighborWindow);
  const end = Math.min(sorted.length, targetIndex + neighborWindow + 1);
  const neighbors = sorted
    .map((candidate, index) => ({ event: candidate, index }))
    .slice(start, end)
    .filter((candidate) => candidate.event.id !== event.id);
  if (neighbors.length === 0) {
    lines.push('  - none within requested window');
    return;
  }

  const previewChars = Math.max(80, Math.min(maxContentChars, 300));
  for (const neighbor of neighbors) {
    const direction = neighbor.index < targetIndex ? 'before' : 'after';
    const citationId = generateCitationId(neighbor.event.id);
    lines.push(
      `  - ${direction} [mem:${citationId}] sourceRef=event:${neighbor.event.id} type=${neighbor.event.eventType} origin=${eventOrigin(neighbor.event)} timestamp=${neighbor.event.timestamp.toISOString()}`
    );
    lines.push(`    > ${safeInline(neighbor.event.content, previewChars)}`);
  }
}

function formatRelevantMemoryLine(
  event: MemoryEvent,
  score: number,
  index: number,
  formatOptions: ContextPackFormatOptions = DEFAULT_CONTEXT_PACK_FORMAT_OPTIONS
): { full: string; brief: string } {
  const citation = `${index}. [mem:${generateCitationId(event.id)}]`;
  const provenance = `type=${event.eventType} origin=${eventOrigin(event)}`;
  const date = event.timestamp.toISOString();
  const previewBudget = formatOptions.compression === 'off' ? 260 : 180;
  const source = sourceForEvent(event);
  const preview = contextPackPreview(event, previewBudget, formatOptions);
  return {
    full: `${citation} score=${score.toFixed(2)} ${provenance} date=${date} session=${event.sessionId}\n   source=${source}\n   ${preview}\n`,
    brief: `${citation} ${provenance} date=${date.slice(0, 10)} source=${source}\n   ${preview}\n`
  };
}

function formatSessionSummary(session: SessionSummary, compact = false): string {
  const countSummary = (Object.entries(session.eventCounts) as Array<[EventType, number]>)
    .map(([type, count]) => `${type}: ${count}`)
    .join(', ');
  if (compact) {
    return [
      `- Session: ${session.sessionId}`,
      `  Events: ${session.events.length}; Source: ${session.source}; Counts: ${countSummary || 'n/a'}`,
      `  Last${memoryOriginLabelSuffix(session.lastOrigin)}: ${session.lastPreview}`,
      ''
    ].join('\n');
  }
  return [
    `- Session: ${session.sessionId}`,
    `  Window: ${session.firstAt.toISOString()} → ${session.lastAt.toISOString()}`,
    `  Events: ${session.events.length}`,
    `  Source: ${session.source}`,
    `  Counts: ${countSummary || 'n/a'}`,
    `  Last${memoryOriginLabelSuffix(session.lastOrigin)}: ${session.lastPreview}`,
    ''
  ].join('\n');
}

function findEventByReference(events: MemoryEvent[], requestedId: string): MemoryEvent | undefined {
  const raw = requestedId.trim();
  const normalized = normalizeReference(raw);
  return events.find((event) => {
    const citationId = generateCitationId(event.id);
    return event.id === normalized ||
      event.id === raw ||
      `event:${event.id}` === raw ||
      citationId === normalized ||
      `mem:${citationId}` === raw ||
      `[mem:${citationId}]` === raw;
  });
}

function normalizeReference(id: string): string {
  let normalized = id.trim();
  const memMatch = normalized.match(/^\[?mem:([A-Za-z0-9]{6})\]?$/);
  if (memMatch) return memMatch[1];
  if (normalized.startsWith('event:')) normalized = normalized.slice('event:'.length);
  return normalized;
}

const SAFE_METADATA_KEYS = new Set([
  'source',
  'sourceAgent',
  'agent',
  'model',
  'provider',
  'toolName',
  'turnId',
  'messageId',
  'role'
]);

function safeMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!metadata) return {};
  const allowed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (SAFE_METADATA_KEYS.has(key)) allowed[key] = value;
  }
  return maskSensitiveInput(allowed);
}

const MCP_PRIVACY_CONFIG: Config['privacy'] = {
  excludePatterns: ['password', 'secret', 'api_key', 'api-key', 'token', 'bearer'],
  anonymize: false,
  privateTags: {
    enabled: true,
    marker: '[REDACTED]',
    preserveLineCount: false,
    supportedFormats: ['xml', 'bracket', 'comment']
  }
};

const CONTEXT_PACK_MAX_CHARS_CAP = 50000;
const CONTEXT_PACK_MIN_HARD_BUDGET_CHARS = 1000;
const MCP_CONTEXT_COMPRESSOR = new ContextCompressor();

function contextPackPreview(
  event: MemoryEvent,
  maxLength: number,
  options: ContextPackFormatOptions = DEFAULT_CONTEXT_PACK_FORMAT_OPTIONS
): string {
  if (options.compression === 'off') return safeInline(event.content, maxLength);
  const privacyFiltered = applyPrivacyFilter(event.content, MCP_PRIVACY_CONFIG).content;
  const compressed = MCP_CONTEXT_COMPRESSOR.compress(privacyFiltered, {
    mode: options.compression,
    source: sourceForEvent(event),
    sourceRef: `mem:${generateCitationId(event.id)}`,
    metadata: {
      ...safeCompressionMetadata(event.metadata),
      eventType: event.eventType
    }
  });
  options.telemetryEventIds ??= new Set<string>();
  if (!options.telemetryEventIds.has(event.id)) {
    options.telemetry?.push(compressed.metadata);
    options.telemetryEventIds.add(event.id);
  }
  return sanitizeOperationString(compressed.text, maxLength);
}

function safeCompressionMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!metadata) return {};
  const selected: Record<string, unknown> = {};
  for (const key of ['contentType', 'content_type', 'mimeType', 'mime_type', 'toolName']) {
    const value = metadata[key];
    if (typeof value === 'string') selected[key] = value;
  }
  return selected;
}

function appendCompressionTelemetry(lines: string[], metadata: ContextCompressionMetadata[], maxChars: number | undefined): void {
  if (metadata.length === 0) return;
  if (maxChars !== undefined && maxChars < 1800) return;
  const summary = summarizeCompressionTelemetry(metadata);
  const sources = summary.bySource.map((item) => `${item.source}:${item.items}`).join(',');
  const strategies = summary.byStrategy.map((item) => `${item.strategy}:${item.items}`).join(',');
  const sourceRefsAvailable = metadata.filter((item) => item.sourceRef !== undefined).length;
  lines.push(
    '- Compression telemetry: '
      + `items=${summary.totalItems} originalChars=${summary.totalOriginalChars} compressedChars=${summary.totalCompressedChars} savedChars=${summary.totalSavedChars} omittedLines=${summary.totalOmittedLines} sourceRefsPreserved=${summary.sourceRefsPreserved}/${sourceRefsAvailable} sources=${sources || 'n/a'} strategies=${strategies || 'n/a'}`,
    ''
  );
}

function contextCompressionModeArg(value: unknown, hasBudget: boolean): ContextCompressionMode {
  if (value === undefined) return hasBudget ? 'safe' : 'off';
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'off' || normalized === 'safe' || normalized === 'aggressive') return normalized;
  throw new Error('Invalid compression: expected off, safe, or aggressive');
}

function contextPackRetrievalModeArg(value: unknown): RetrievalMode | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'session-event-hybrid') return 'session-event-hybrid';
  if (normalized === 'event') return 'event';
  throw new Error('Invalid retrievalMode: expected session-event-hybrid or event');
}

async function validateMemContextPackBudgetArgs(args: Record<string, unknown>): Promise<TokenBudget | undefined> {
  const maxContextChars = contextPackMaxCharsArg(args);
  contextCompressionModeArg(args.compression, maxContextChars !== undefined);
  contextPackRetrievalModeArg(args.retrievalMode);
  if (args.tokenEncoding === undefined) return undefined;
  return loadTokenBudget(args.tokenEncoding, contextPackTokenLimit(args));
}

function contextPackTokenLimit(args: Record<string, unknown>): number | undefined {
  return optionalNumberArg(args.maxTokens, 'maxTokens', 250, Math.floor(CONTEXT_PACK_MAX_CHARS_CAP / 4));
}

function contextPackMaxCharsArg(args: Record<string, unknown>): number | undefined {
  const maxChars = optionalNumberArg(args.maxChars, 'maxChars', CONTEXT_PACK_MIN_HARD_BUDGET_CHARS, CONTEXT_PACK_MAX_CHARS_CAP);
  if (args.tokenEncoding !== undefined) return maxChars ?? CONTEXT_PACK_MAX_CHARS_CAP;
  const maxTokens = contextPackTokenLimit(args);
  const tokenChars = maxTokens === undefined ? undefined : maxTokens * 4;
  if (maxChars !== undefined && tokenChars !== undefined) return Math.min(maxChars, tokenChars);
  return maxChars ?? tokenChars;
}

function optionalNumberArg(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${name}: expected number between ${min} and ${max}`);
  }
  return Math.floor(parsed);
}

function applyContextPackBudget(
  text: string,
  maxChars: number | undefined
): { text: string; retainedPrefixLength: number } {
  if (maxChars === undefined || text.length <= maxChars) return { text, retainedPrefixLength: text.length };

  const followUpMarker = '\n### Follow-up Lookups';
  const followUpIndex = text.indexOf(followUpMarker);
  const suffix = followUpIndex >= 0 ? text.slice(followUpIndex) : '';
  const prefix = followUpIndex >= 0 ? text.slice(0, followUpIndex) : text;
  const marker = '\n\n[context-pack truncated to fit maxChars; expand with source refs for full content]\n';
  const prefixBudget = Math.max(0, maxChars - suffix.length - marker.length);
  if (prefix.length <= prefixBudget) {
    return { text: `${prefix}${marker}${suffix}`, retainedPrefixLength: prefix.length };
  }

  // Track only the surviving original prefix. The ellipsis and follow-up
  // suffix cannot complete a budget-cut memory block.
  const sliced = prefix.slice(0, Math.max(0, prefixBudget - 3));
  const lastLineBreak = sliced.lastIndexOf('\n');
  const retained = (lastLineBreak > prefixBudget * 0.6
    ? sliced.slice(0, lastLineBreak)
    : sliced.replace(/\s+\S*$/g, '')).trimEnd();
  const ellipsis = prefixBudget >= 3 ? '...' : '';
  return {
    text: `${retained}${ellipsis}${marker}${suffix}`.slice(0, maxChars),
    retainedPrefixLength: retained.length
  };
}

// Until settled (#311): every value an operation tool stores ends here.
function safeInline(content: string, maxLength: number): string {
  const filtered = applyPrivacyFilterUntilSettled(content, MCP_PRIVACY_CONFIG).content;
  const normalized = filtered.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLength - 3))}...`;
}

function stringArg(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function stringListArg(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const selected = value.map((item) => String(item).trim()).filter(Boolean);
  return selected.length > 0 ? Array.from(new Set(selected)) : undefined;
}

function providerListArg(value: unknown): ExternalMarketProvider[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('Invalid providers: expected a non-empty array of dart, fred, or finnhub');
  }
  const allowed = new Set<ExternalMarketProvider>(['dart', 'fred', 'finnhub']);
  const selected: ExternalMarketProvider[] = [];
  for (const item of value) {
    const normalized = String(item).trim().toLowerCase() as ExternalMarketProvider;
    if (!allowed.has(normalized)) {
      throw new Error('Invalid providers: expected dart, fred, or finnhub');
    }
    if (!selected.includes(normalized)) selected.push(normalized);
  }
  return selected;
}

function sourceListArg(value: unknown): LatestImportSource[] {
  const fallback: LatestImportSource[] = ['hermes', 'codex'];
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('Invalid sources: expected a non-empty array of claude, codex, or hermes');
  }

  const allowed = new Set<LatestImportSource>(['claude', 'codex', 'hermes']);
  const selected: LatestImportSource[] = [];
  for (const item of value) {
    const normalized = String(item).trim().toLowerCase() as LatestImportSource;
    if (!allowed.has(normalized)) {
      throw new Error('Invalid source: expected claude, codex, or hermes');
    }
    if (!selected.includes(normalized)) selected.push(normalized);
  }
  return selected;
}

function formatImportSummary(source: LatestImportSource, result: ImportResult): string {
  return `- ${source}: sessions=${result.totalSessions} messages=${result.totalMessages} prompts=${result.importedPrompts} responses=${result.importedResponses} skipped=${result.skippedDuplicates} errors=${result.errors.length}`;
}

/** One line per reason a source skipped a session's force reimport; the error lines' paths stay out. */
function formatForceSkips(source: LatestImportSource, result: ImportResult): string[] {
  const skipped = new Map<string, number>();
  for (const error of result.errors) {
    const reason = forceSkipReason(error);
    if (reason !== undefined) skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
  }
  return [...skipped].map(([reason, sessions]) => `- ${source}: force reimport skipped for ${sessions} session(s), nothing deleted (${reason})`);
}

function safeErrorSummary(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const scrubbedPaths = raw
    .replace(/[A-Za-z]:[\\/][^\s'"`<>)]*/g, '[path]')
    .replace(/~[\\/][^\s'"`<>)]*/g, '[path]')
    .replace(/(^|[\s([{=,:;])\/(?!\/)[^\s'"`<>)]*/g, '$1[path]')
    .replace(/(^|[\s([{=,:;])(?:\.{1,2}[\\/])?[^\s'"`<>)]*\.(?:db|sqlite|jsonl|log|txt)\b[^\s'"`<>)]*/g, '$1[path]');
  return safeInline(scrubbedPaths, 180) || 'details suppressed';
}

function safeMcpErrorResult(error: unknown): ToolResult {
  const raw = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  const resolution = error instanceof MemoryStoreResolutionError || error instanceof ExistingStoreReadError
    ? error
    : undefined;
  const code = resolution?.reason
    ?? (resolution?.storeStatus === 'missing' ? 'store_missing' : undefined)
    ?? (raw.includes('readonly database') || raw.includes('read-only database')
      ? 'readonly_runtime'
      : 'runtime_error');
  const remediation = code === 'readonly_runtime'
    ? 'runtime_configuration'
    : code === 'snapshot_unavailable' || code === 'snapshot_inconsistent'
      ? 'snapshot_runtime'
      : resolution
        ? 'store_validation'
        : 'retry_or_inspect_runtime';
  const message = resolution
    ? `Memory store is ${resolution.storeStatus}; canonical storage was not modified.`
    : safeErrorSummary(error);
  return {
    content: [{ type: 'text', text: `Error [${code}]: ${message}` }],
    structuredContent: {
      code,
      ...(resolution ? { storeStatus: resolution.storeStatus } : {}),
      retryable: code === 'snapshot_inconsistent',
      remediation
    },
    isError: true
  };
}

function numberArg(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function boundedNumberArg(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function formatMetadataValue(value: unknown): string {
  if (Array.isArray(value)) return value.map((item) => formatMetadataValue(item)).join(', ');
  if (value && typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function textResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }] };
}

type McpOutboxStats = OutboxStats;

interface McpStatsStorageView {
  storageView: string;
  storagePathLabel: string;
  embedderModel: string;
  vectorTableDimension: string;
}

function formatMcpProcessingAge(ageMs: number | null): string {
  if (ageMs === null || !Number.isFinite(ageMs)) return 'none';
  const minutes = Math.round(ageMs / 60000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function formatMcpOutboxQueueStats(stats: McpOutboxStats['embedding']): string {
  return `pending=${stats.pending}, processing=${stats.processing}, failed=${stats.failed}, retryableFailed=${stats.retryableFailed ?? 0}, quarantinedFailed=${stats.quarantinedFailed ?? 0}, stuck=${stats.stuckProcessing}, oldestProcessingAge=${formatMcpProcessingAge(stats.oldestProcessingAgeMs)}, total=${stats.total}`;
}

type McpStatsReader = Pick<
  ReadOnlyDiagnosticsService,
  'storeStatus' | 'getStats' | 'getOutboxStats' | 'getDistinctSessionCount' | 'getEventTypeCounts'
>;

async function handleReadOnlyMemStats(args: Record<string, unknown>): Promise<ToolResult> {
  const projectPath = optionalString(args.projectPath);
  const memoryService = createReadOnlyDiagnosticsService(projectPath);
  try {
    await memoryService.initialize();
    return await handleMemStats(memoryService, args);
  } finally {
    await memoryService.shutdown().catch(() => undefined);
  }
}

async function handleMemStats(memoryService: McpStatsReader, args: Record<string, unknown>): Promise<ToolResult> {
  const stats = await memoryService.getStats();
  const outboxStats = await readMcpOutboxStats(memoryService);
  const storageView = buildMcpStatsStorageView(optionalString(args.projectPath));

  // Aggregate in SQL. Deriving these by scanning 10k materialized events both
  // silently capped every number at the scan limit and pulled the full event
  // bodies into memory to compute three integers.
  const [sessionCount, eventTypeCounts] = await Promise.all([
    memoryService.getDistinctSessionCount(),
    memoryService.getEventTypeCounts()
  ]);

  const lines: string[] = [
    '## Memory Statistics',
    '',
    `- **Total Events**: ${stats.totalEvents}`,
    `- **Total Vectors**: ${stats.vectorCount}`,
    `- **Sessions**: ${sessionCount}`,
    '',
    '### Storage View / Freshness',
    '',
    `- Store Status: ${memoryService.storeStatus}`,
    `- Storage View: ${storageView.storageView}`,
    `- Storage Path Label: ${storageView.storagePathLabel}`,
    `- Embedder Model: ${storageView.embedderModel}`,
    `- Vector Table Dimension: ${storageView.vectorTableDimension}`,
    `- Pending Embeddings: ${outboxStats.embedding.pending}`,
    `- Embedding Outbox: ${formatMcpOutboxQueueStats(outboxStats.embedding)}`,
    `- Vector Outbox Pending: ${outboxStats.vector.pending}`,
    `- Vector Outbox: ${formatMcpOutboxQueueStats(outboxStats.vector)}`,
    '- MCP/CLI parity: CLI `stats -p <project>` and MCP `mem-stats(projectPath=...)` should use this same storage view label.',
    '- Restart guidance: if CLI and MCP counts differ for this storage view after import/build, restart the long-lived MCP/Hermes gateway process.',
    '',
    '### Events by Type',
    ''
  ];

  for (const { eventType, count } of eventTypeCounts) {
    lines.push(`- ${eventType}: ${count}`);
  }

  return {
    content: [{ type: 'text', text: lines.join('\n') }]
  };
}

async function readMcpOutboxStats(memoryService: Pick<McpStatsReader, 'getOutboxStats'>): Promise<McpOutboxStats> {
  try {
    return await memoryService.getOutboxStats();
  } catch {
    return {
      embedding: { pending: 0, processing: 0, failed: 0, retryableFailed: 0, quarantinedFailed: 0, total: 0, stuckProcessing: 0, oldestProcessingAgeMs: null },
      vector: { pending: 0, processing: 0, failed: 0, retryableFailed: 0, quarantinedFailed: 0, total: 0, stuckProcessing: 0, oldestProcessingAgeMs: null }
    };
  }
}

function buildMcpStatsStorageView(projectPath?: string): McpStatsStorageView {
  const embedderModel = process.env.CLAUDE_MEMORY_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL;
  const requestedProjectPath = projectPath?.trim();
  if (requestedProjectPath) {
    const projectHash = hashProjectPath(requestedProjectPath);
    return {
      storageView: `project:${projectHash}`,
      storagePathLabel: `~/.claude-code/memory/projects/${projectHash}`,
      embedderModel,
      vectorTableDimension: 'unknown (not recorded in current vector metadata)'
    };
  }

  return {
    storageView: 'global',
    storagePathLabel: '~/.claude-code/memory',
    embedderModel,
    vectorTableDimension: 'unknown (not recorded in current vector metadata)'
  };
}
