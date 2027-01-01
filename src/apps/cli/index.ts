#!/usr/bin/env node
/**
 * Code Memory CLI
 * Command-line interface for memory operations
 */

import { repairClientPrompts } from '../../core/repair-client-prompts.js';
import { Command } from 'commander';
import { exec } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { pathToFileURL } from 'url';
import {
  MemoryService,
  getDefaultMemoryService,
  getMemoryServiceForProject,
  getLightweightMemoryServiceForProject
} from '../../services/memory-service.js';
import { createReadOnlyDiagnosticsService } from '../../services/read-only-diagnostics-service.js';
import { CanonicalMemoryAccessService } from '../../core/operations/canonical-memory-access-service.js';
import { resolveCanonicalMemoryActorId } from '../../core/operations/canonical-memory-injection-service.js';
import { applyLessonMove, countLessons, planLessonMove } from '../../core/operations/lesson-move.js';
import { applyRunbookConsolidation, parseConsolidationDrafts, planRunbookConsolidation, planRunbookRevert, revertRunbookConsolidation } from '../../services/lesson-consolidation-service.js';
import { getProjectStoragePath, resolveProjectStoragePath, hashLessonProjectPath, hashProjectPath, resolveProjectAnchorPath } from '../../core/registry/project-path.js';
import { resolveCanonicalRepoIdentity } from '../../core/registry/repo-identity.js';
import { resolveExistingStore } from '../../core/registry/existing-store.js';
import { createSessionHistoryImporter, type ProgressEvent } from '../../services/session-history-importer.js';
import {
  createCodexSessionHistoryImporter,
  validateCodexSessions
} from '../../services/codex-session-history-importer.js';
import {
  createHermesSessionHistoryImporter,
  validateHermesSessions
} from '../../services/hermes-session-history-importer.js';
import { bootstrapKnowledgeBase } from '../../services/bootstrap-organizer.js';
import { startServer, stopServer, isServerRunning } from '../server/index.js';
import { SQLiteEventStore } from '../../core/sqlite-event-store.js';
import { createSQLiteDatabase, sqliteAll, sqliteClose, sqliteGet, type SQLiteDatabase } from '../../core/sqlite-wrapper.js';
import { MongoSyncWorker, type MongoSyncDirection } from '../../core/mongo-sync-worker.js';
import { reviewConflict } from '../../core/operations/conflict-review.js';
import { sanitizeRecallText } from '../../core/recall-sanitizer.js';
import { applyPrivacyFilterUntilSettled, maskSensitiveInput, maskUrlCredentials } from '../../core/privacy/filter.js';
import { EventTypeSchema, type Config } from '../../core/types.js';
import {
  ActionRepository,
  CheckpointRepository,
  FacetRepository,
  FrontierService,
  LessonRepository,
  LessonService,
  backfillPerspectiveSessionActors,
  type FrontierItem,
  type MemoryAction,
  type MemoryCheckpoint,
  type MemoryFacetAssignment,
  type PerspectiveSessionActorBackfillResult,
  applyCredentialRedaction,
  credentialRedactionExitCode,
  formatRedactionPlan,
  planMarkdownRedaction,
  planSqliteRedaction
} from '../../core/operations/index.js';
import { applyRetentionLifecycle } from '../../core/operations/retention-lifecycle.js';
import {
  applyLessonExport,
  applyLessonImport,
  countActions,
  DEFAULT_LESSON_SHARE_DIR,
  planLessonExport,
  planLessonImport,
  selectLessonsForExport
} from '../../core/operations/lesson-share.js';
import {
  CreateCheckpointInputSchema,
  ListActionsInputSchema,
  ListCheckpointsInputSchema,
  UpdateActionInputSchema
} from '../../core/operations/actions.js';
import { parseFacetAssignmentInput, parseFacetQuery } from '../../core/operations/facets.js';
import {
  formatDisclosureExpansion,
  formatDisclosureSearch,
  formatDisclosureSource,
  formatPlainSearchResults
} from './retrieval-disclosure-output.js';
import { getDefaultMcpServerEntry, installMcpServer } from './mcp-install.js';
import { readMcpClientConfigs } from './mcp-client-config.js';
import {
  checkCapturePolicy,
  checkToolOutputRetention,
  checkEmbeddingBackend,
  checkHooksInstalled,
  checkHostIngestion,
  checkHostRuntimes,
  checkHostVersions,
  checkSessionLessonOwner,
  checkLessonHost,
  checkMcpClientConfig,
  checkNodeVersion,
  checkPathConsistency,
  checkPluginFiles,
  checkPostToolUseHandlerLoads,
  checkProjectStoreAccess,
  checkProviderBreaker,
  checkSessionEndHandlerLoads,
  checkSessionEndPendingJobs,
  checkSqliteBinding,
  checkSummaryProvider,
  checkVectorStoreModule,
  doctorExitCode,
  formatDoctorReport,
  findClaudeMemoryPackage,
  gatherProviderBreakerFacts,
  gatherSummaryProviderFacts,
  inspectEnabledPlugin,
  type DoctorCheckResult,
  type EmbeddingBackendScript
} from './doctor.js';
import { repairEmbeddingBackend, runDoctor } from './doctor-fix.js';
import { loadCapturePolicy } from '../../adapters/claude/hooks/capture-policy.js';
import { loadMemoryOperationsConfig } from '../../services/operations-config-loader.js';
import { DISABLED_MEMORY_OPERATIONS_CONFIG } from '../../services/memory-service-config.js';
import {
  formatToolOutputRetentionReport,
  resolveToolOutputRetentionOptions,
  runToolOutputRetention,
  toolOutputRetentionExitCode
} from './tool-output-retention-command.js';
import { listPendingSessionEndJobs } from '../../adapters/claude/hooks/session-end-pending.js';
import {
  inspectPluginHookTargets,
  mergePluginHooksIntoSettings,
  PLUGIN_HOOKS,
  pluginHookCommands,
  removePluginHooksFromSettings,
  REQUIRED_HOOK_FILES,
  shellQuotePathForNode,
  type ClaudeSettingsWithHooks
} from './claude-settings-hooks.js';
import {
  codexMemoryHookCommands,
  hasCodexMemoryHook,
  mergeCodexMemoryHooks,
  parseCodexHooksConfig,
  removeCodexMemoryHooks,
  REQUIRED_CODEX_HOOK_FILES,
  type CodexHooksConfig
} from './codex-hooks-config.js';
import { resolveHookNodePath } from './hook-node-runtime.js';
import { checkHookNodes, checkRecentCapture, gatherCaptureFacts, type HookClient, type HookNodeProbe } from './doctor-capture.js';
import { recoverInstall } from './install-recovery.js';
import { checkInstallVersions } from './doctor-install-versions.js';
import { buildContextReport, contextChecks, DEFAULT_CONTEXT_DAYS, formatContextReport } from './doctor-context.js';
import {
  formatCodexValidationReport,
  writeCodexValidationReport,
  type CodexValidationReportFormat
} from './codex-validation-output.js';
import {
  formatHermesValidationReport,
  writeHermesValidationReport,
  type HermesValidationReportFormat
} from './hermes-validation-output.js';
import { runCodexImportOnce } from './codex-import-runner.js';
import { readCodexAutoImportStatus } from '../../services/codex-session-auto-import.js';
import { readCodexHostIngestStatus } from '../../services/codex-host-ingest.js';
import { runHermesImportOnce } from './hermes-import-runner.js';
import { formatDashboardStatus, resolveDashboardCommandOptions } from './dashboard-command.js';
import {
  formatLegacyProjectScopeRepairResult,
  resolveLegacyProjectScopeRepairOptions
} from './repair-command.js';
import {
  formatPruneToolObservationVectorsResult,
  resolvePruneToolObservationVectorsOptions
} from './prune-tool-observation-vectors-command.js';
import {
  formatBackfillTraceItemsResult,
  resolveBackfillTraceItemsOptions
} from './backfill-trace-items-command.js';
import { summarizeTypedSelections } from '../../core/retrieval-trace-ledger.js';
import { buildEconomicsReport, formatEconomicsMarkdown } from './economics-report.js';
import { buildRepeatedInstructionsReport, formatRepeatedInstructionsMarkdown } from './repeated-instructions.js';
import { addRepeatedRules, askLocalClaude, DEFAULT_RULES_MODEL, findRepeatedRules, formatRepeatedRulesMarkdown, saveRepeatedRules } from './repeated-rules.js';
import {
  buildMemoryAuditReport,
  formatMemoryAuditMarkdown,
  resolveMemoryAuditOptions,
  type MemoryAuditCommandOptions
} from './memory-audit-report.js';
import { emptyTypedSelectionSummary } from '../../core/retrieval-telemetry.js';
import { pruneToolObservationVectors } from '../../core/operations/tool-observation-vector-backfill.js';
import { backfillVectorCoverage } from '../../core/operations/vector-coverage-backfill.js';
import { formatBackfillVectorsResult, resolveBackfillVectorsOptions } from './backfill-vectors-command.js';
import { dropSpareEventVectorTables } from '../../core/operations/spare-vector-tables.js';
import { formatDropSpareVectorsResult, resolveDropSpareVectorsOptions } from './drop-spare-vectors-command.js';
import { formatSearchIndexReport, resolveSearchIndexOptions, runSearchIndexCommand } from './search-index-command.js';
import { formatPreviewableCommandFailure, openPreviewableStore } from './preview-store.js';
import {
  formatSupersedeSessionSummariesFailure,
  formatSupersedeSessionSummariesResult,
  resolveSupersedeSessionSummariesOptions,
  runSupersedeSessionSummaries
} from './supersede-session-summaries-command.js';
import {
  formatAutoHealToolObservationVectorsResult,
  resolveAutoHealToolObservationVectorsOptions
} from './auto-heal-tool-observation-vectors-command.js';
import {
  needsToolObservationVectorAutoHeal,
  runToolObservationVectorAutoHeal
} from '../../core/operations/tool-observation-vector-auto-heal.js';
import { VectorStore } from '../../core/vector-store.js';
import {
  formatRetentionAuditReport,
  resolveRetentionAuditOptions
} from './retention-audit-command.js';
import {
  emptyRetentionAuditReport,
  runRetentionAudit
} from '../../core/operations/retention-audit.js';
import {
  fetchExternalMarketContext,
  renderExternalMarketContextReport,
  type ExternalMarketProvider
} from '../../core/external-market-context.js';
import {
  DEFAULT_EMBEDDING_FALLBACK_MODEL,
  DEFAULT_EMBEDDING_MODEL,
  disposeDefaultEmbedder,
  getDefaultEmbedder
} from '../../extensions/vector/embedder.js';
import {
  formatProcessLockBusy,
  formatProcessRecoveryPreview,
  resolveProcessCommandOptions
} from './process-command.js';
import {
  formatMaintenanceLastRunStatus,
  formatMaintenanceRunReport,
  maintenanceAggregateReport,
  maintenanceRunRequiresAttention,
  parseMaintenanceMinFreeBytes,
  readMaintenanceLastRunStatus,
  runMaintenanceCycle,
  writeMaintenanceLastRunStatus
} from './maintenance-runner.js';
import {
  formatMaintenanceSchedulerStatus,
  getMaintenanceSchedulerStatus,
  installMaintenanceScheduler,
  parseMaintenanceInterval,
  uninstallMaintenanceScheduler
} from './maintenance-scheduler.js';
import {
  formatImportLockBusy,
  resolveImportCommandLockOptions
} from './import-command.js';
import { importExitCode } from './import-exit-code.js';
import {
  auditProjectScope,
  auditProjectScopeWindows,
  formatProjectScopeAudit,
  parseProjectScopeAuditDays
} from './project-scope-audit.js';
import {
  formatProjectBootstrapHealth,
  inspectProjectBootstrapHealth
} from './project-bootstrap-health.js';
import {
  formatVectorStatusJsonReport,
  formatVectorStatusReport,
  runVectorCompaction,
  resolveVectorStatusCommandOptions
} from './vector-command.js';
import {
  buildProductivityHealthReport,
  parseProductivityHealthMode,
  parseProductivityHealthProfile,
  type ProductivityHealthMode,
  type ProductivityHealthProfile
} from '../../core/productivity-health-report.js';
import {
  createMongoSyncPostProcessor,
  formatMongoSyncAuditOutcome,
  formatMongoSyncRun,
  mongoLessonSyncOptions,
  mongoSyncAuditExitCode,
  resolveMongoSyncProcessOptions,
  resolveMongoSyncTarget,
  runMongoSyncAudit,
  type RawMongoSyncTargetOptions
} from './mongo-sync-command.js';
import { WorkerLock } from '../../core/worker-lock.js';
import {
  formatRuntimeResourceJsonReport,
  formatRuntimeResourceReport
} from './runtime-resource-command.js';
import { collectRuntimeResourceReport } from '../../core/runtime-resource-telemetry.js';
import { eventOrigin, memoryOriginLabelSuffix } from '../../core/memory-origin.js';
import {
  formatEphemeralCleanupReport,
  formatStoreCleanupPreviewReport,
  runEphemeralCleanupCommand,
  runStoreCleanupPreviewCommand
} from './cleanup-command.js';
import {
  formatForgetBeforeReport,
  formatForgetTargetReport,
  resolveForgetSelection,
  runForgetBefore,
  runForgetTarget
} from './forget-command.js';

// ============================================================
// Hook Installation Utilities
// ============================================================

const CLAUDE_SETTINGS_PATH = path.join(os.homedir(), '.claude', 'settings.json');
const CODEX_HOOKS_PATH = path.join(os.homedir(), '.codex', 'hooks.json');

type ClaudeSettings = ClaudeSettingsWithHooks;

function getPluginPath(): string {
  // Try to find the dist directory
  const possiblePaths = [
    path.join(__dirname, '..'),  // When running from dist/cli
    path.join(__dirname, '../..', 'dist'),  // When running from src
    path.join(process.cwd(), 'dist'),  // Current working directory
  ];

  for (const p of possiblePaths) {
    const hooksPath = path.join(p, 'hooks', 'user-prompt-submit.js');
    if (fs.existsSync(hooksPath)) {
      return p;
    }
  }

  // Fallback to npm global installation path
  return path.join(os.homedir(), '.npm-global', 'lib', 'node_modules', 'claude-memory-layer', 'dist');
}

/**
 * The Node the hooks are registered to run with, or null after saying why
 * none is: a Node that cannot open the store would run every hook, store
 * nothing and say nothing.
 */
function hookNodeOrExplain(pluginPath: string): string | null {
  const binding = checkSqliteBinding();
  if (binding.status === 'pass') return resolveHookNodePath(pluginPath);
  console.error(`\n❌ ${binding.detail}`);
  console.error(`   Hooks run with the Node that registers them (${process.execPath}), so none were registered.`);
  console.error('   Run this command with the Node the package was installed with, or reinstall the package with this one:');
  console.error('   npm install -g claude-memory-layer@latest');
  return null;
}

/**
 * Every place a client is told to run this package's hooks, for the doctor to
 * start each the way the client does. The plugin runs its launcher with `node`
 * from PATH and nothing can register another one, so it has no command to run
 * again.
 */
function registeredHookClients(
  settings: ClaudeSettingsWithHooks,
  pluginPath: string,
  enabledPlugin: ReturnType<typeof inspectEnabledPlugin>
): HookClient[] {
  let codexCommands: string[] = [];
  try {
    codexCommands = codexMemoryHookCommands(loadCodexHooksConfig(), pluginPath);
  } catch {
    // an unreadable Codex hooks file registers nothing this can start
  }
  const pluginTarget = enabledPlugin?.status === 'verified' ? enabledPlugin.target : null;
  return [
    { client: 'Claude Code', commands: pluginHookCommands(settings, pluginPath), reinstall: 'claude-memory-layer install' },
    { client: 'Codex', commands: codexCommands, reinstall: 'claude-memory-layer codex hooks install' },
    { client: 'Claude Code plugin', commands: pluginTarget ? [`node ${shellQuotePathForNode(pluginTarget)}`] : [] }
  ];
}

/**
 * Reads the live `engines.node` range from the shipped package.json so doctor
 * enforces the same floor npm does — a hardcoded copy would keep passing on a
 * Node version the next release refuses to install on.
 */
function readEnginesNodeRange(packageRoot: string): string | undefined {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf-8')) as {
      engines?: { node?: string };
    };
    return manifest.engines?.node;
  } catch {
    return undefined;
  }
}

/**
 * The embedding backend healthcheck lives in scripts/postinstall-embedding-backend.cjs
 * (published as-is, listed in package.json `files`) rather than under src/, so
 * postinstall can run it standalone before any TypeScript is built. Loading it
 * by absolute path from packageRoot works in both dev and dist layouts, since
 * getPluginPath() already resolves packageRoot consistently across both.
 */
async function loadEmbeddingBackendScript(packageRoot: string): Promise<EmbeddingBackendScript | null> {
  try {
    const scriptPath = path.join(packageRoot, 'scripts', 'postinstall-embedding-backend.cjs');
    if (!fs.existsSync(scriptPath)) return null;
    // Node's ESM loader imports a CJS module's `module.exports` object as
    // named exports here since it's a static object literal.
    const mod = await import(pathToFileURL(scriptPath).href) as Partial<EmbeddingBackendScript>;
    return typeof mod.isEmbeddingBackendAvailable === 'function' ? mod as EmbeddingBackendScript : null;
  } catch {
    return null;
  }
}

function getMaintenanceCliPath(): string {
  const candidates = [
    process.argv[1]?.endsWith('.js') ? path.resolve(process.argv[1]) : '',
    path.join(getPluginPath(), 'cli', 'index.js')
  ];
  const cliPath = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (!cliPath) {
    throw new Error('Built CLI entrypoint not found. Run "npm run build" before installing maintenance.');
  }
  return cliPath;
}

function loadClaudeSettings(): ClaudeSettings {
  try {
    if (fs.existsSync(CLAUDE_SETTINGS_PATH)) {
      const content = fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf-8');
      return JSON.parse(content);
    }
  } catch (error) {
    console.error('Warning: Could not read existing settings:', error);
  }
  return {};
}

function saveClaudeSettings(settings: ClaudeSettings): void {
  const dir = path.dirname(CLAUDE_SETTINGS_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Atomic write
  const tempPath = CLAUDE_SETTINGS_PATH + '.tmp';
  fs.writeFileSync(tempPath, JSON.stringify(settings, null, 2));
  fs.renameSync(tempPath, CLAUDE_SETTINGS_PATH);
}

function loadCodexHooksConfig(configPath = CODEX_HOOKS_PATH): CodexHooksConfig {
  try {
    if (fs.existsSync(configPath)) {
      return parseCodexHooksConfig(JSON.parse(fs.readFileSync(configPath, 'utf-8')));
    }
  } catch (error) {
    throw new Error(`Could not read Codex hooks config at ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {};
}

function saveCodexHooksConfig(config: CodexHooksConfig, configPath = CODEX_HOOKS_PATH): void {
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${configPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(config, null, 2)}\n`);
    fs.renameSync(tempPath, configPath);
  } finally {
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
  }
}

type CodexValidateCommandOptions = {
  project?: string;
  sessionsDir?: string;
  limit?: string;
  format?: string;
  output?: string;
  dryRun?: boolean;
  anonymizeProjects?: boolean;
};

type HermesValidateCommandOptions = {
  project?: string;
  stateDb?: string;
  limit?: string;
  format?: string;
  output?: string;
  dryRun?: boolean;
};

type MarketContextCommandOptions = {
  company?: string;
  dartCorpCode?: string;
  symbol?: string;
  providers?: string;
  fredSeries?: string;
  json?: boolean;
  snapshot?: boolean;
};

type HealthCommandOptions = {
  productivity?: boolean;
  json?: boolean;
  project?: string;
  profile?: ProductivityHealthProfile | string;
  mode?: ProductivityHealthMode | string;
};

function resolveHealthProjectIdentity(projectPath: string | undefined): { scope: 'project' | 'global'; id: string } {
  if (!projectPath || projectPath.trim().length === 0) return { scope: 'global', id: 'global' };
  const normalized = projectPath.trim();
  return { scope: 'project', id: /^[a-f0-9]{8}$/.test(normalized) ? normalized : hashProjectPath(normalized) };
}

function scanCanonicalProjectStores(canonicalId: string): { scannedStoreCount: number; matchingStoreCount: number; unreadableStoreCount: number } {
  const memoryRoot = path.join(os.homedir(), '.claude-code', 'memory');
  const projectsRoot = path.join(memoryRoot, 'projects');
  let scannedStoreCount = 0;
  let matchingStoreCount = 0;
  let unreadableStoreCount = 0;
  let entries: fs.Dirent[];
  try {
    const projectsStat = fs.lstatSync(projectsRoot);
    if (!projectsStat.isDirectory() || projectsStat.isSymbolicLink()) {
      return { scannedStoreCount, matchingStoreCount, unreadableStoreCount: 1 };
    }
    entries = fs.readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return { scannedStoreCount, matchingStoreCount, unreadableStoreCount };
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[a-f0-9]{8}$/.test(entry.name)) continue;
    const storagePath = path.join(projectsRoot, entry.name);
    const dbPath = path.join(projectsRoot, entry.name, 'events.sqlite');
    if (!fs.existsSync(dbPath)) continue;
    scannedStoreCount++;
    if (!isOwnedStorePath(memoryRoot, storagePath, dbPath)) {
      unreadableStoreCount++;
      continue;
    }
    let db: SQLiteDatabase | undefined;
    try {
      db = createSQLiteDatabase(dbPath, {
        readonly: true,
        snapshot: true,
        canonicalMemoryRoot: memoryRoot,
        walMode: false
      });
      const sessionsTable = sqliteGet<{ name: string }>(
        db,
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
        ['sessions']
      );
      if (!sessionsTable) continue;
      const rows = sqliteAll<{ project_path: string | null }>(
        db,
        `SELECT DISTINCT project_path FROM sessions
         WHERE project_path IS NOT NULL AND TRIM(project_path) != ''
         LIMIT 20`
      );
      if (rows.some((row) => {
        try {
          return resolveCanonicalRepoIdentity(row.project_path!).canonicalId === canonicalId;
        } catch {
          return false;
        }
      })) {
        matchingStoreCount++;
      }
    } catch {
      unreadableStoreCount++;
    } finally {
      if (db) sqliteClose(db);
    }
  }
  return { scannedStoreCount, matchingStoreCount, unreadableStoreCount };
}

function isOwnedStorePath(memoryRoot: string, storagePath: string, dbPath: string): boolean {
  try {
    const storage = fs.lstatSync(storagePath);
    const database = fs.lstatSync(dbPath);
    const rootReal = fs.realpathSync(memoryRoot);
    const storageRelative = path.relative(rootReal, fs.realpathSync(storagePath));
    const databaseRelative = path.relative(rootReal, fs.realpathSync(dbPath));
    const inside = (relative: string) => relative === ''
      || (!relative.startsWith('..') && !path.isAbsolute(relative));
    return storage.isDirectory()
      && !storage.isSymbolicLink()
      && database.isFile()
      && !database.isSymbolicLink()
      && inside(storageRelative)
      && inside(databaseRelative);
  } catch {
    return false;
  }
}

function parseCommaList(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const selected = value.split(',').map((item) => item.trim()).filter(Boolean);
  return selected.length > 0 ? Array.from(new Set(selected)) : undefined;
}

function parseMarketProviders(value: string | undefined): ExternalMarketProvider[] | undefined {
  const entries = parseCommaList(value);
  if (!entries) return undefined;
  const allowed = new Set<ExternalMarketProvider>(['dart', 'fred', 'finnhub']);
  const selected: ExternalMarketProvider[] = [];
  for (const entry of entries) {
    const normalized = entry.toLowerCase() as ExternalMarketProvider;
    if (!allowed.has(normalized)) throw new Error('Invalid --providers: expected comma-separated dart,fred,finnhub');
    if (!selected.includes(normalized)) selected.push(normalized);
  }
  return selected;
}

function parsePositiveIntegerOption(value: string | undefined, optionName: string): number | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim();
  if (!/^\d+$/.test(normalized)) {
    throw new Error(`Invalid --${optionName}: expected a positive integer`);
  }
  const parsed = Number.parseInt(normalized, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid --${optionName}: expected a positive integer`);
  }
  return parsed;
}

function parseCodexValidationReportFormat(value: string | undefined): CodexValidationReportFormat {
  const normalized = (value ?? 'markdown').toLowerCase();
  if (normalized !== 'json' && normalized !== 'markdown') {
    throw new Error('Invalid --format: expected json or markdown');
  }
  return normalized;
}

function parseHermesValidationReportFormat(value: string | undefined): HermesValidationReportFormat {
  const normalized = (value ?? 'markdown').toLowerCase();
  if (normalized !== 'json' && normalized !== 'markdown') {
    throw new Error('Invalid --format: expected json or markdown');
  }
  return normalized;
}

async function runCodexValidationCommand(options: CodexValidateCommandOptions): Promise<void> {
  if (options.dryRun === false) {
    throw new Error('Codex validation is read-only; use explicit import commands for mutation');
  }

  const format = parseCodexValidationReportFormat(options.format);
  const report = await validateCodexSessions({
    sessionsDir: options.sessionsDir,
    projectPath: options.project,
    limit: parsePositiveIntegerOption(options.limit, 'limit'),
    anonymizeProjects: options.anonymizeProjects === true
  });

  const rendered = formatCodexValidationReport(report, format);
  process.stdout.write(rendered.endsWith('\n') ? rendered : `${rendered}\n`);

  if (options.output) {
    const outputPath = path.resolve(options.output);
    writeCodexValidationReport(outputPath, report, format);
    console.log(`\nReport written to ${outputPath}`);
  }
}

async function runHermesValidationCommand(options: HermesValidateCommandOptions): Promise<void> {
  if (options.dryRun === false) {
    throw new Error('Hermes validation is read-only; use explicit import commands for mutation');
  }

  const format = parseHermesValidationReportFormat(options.format);
  const report = await validateHermesSessions({
    stateDbPath: options.stateDb,
    projectPath: options.project,
    limit: parsePositiveIntegerOption(options.limit, 'limit')
  });

  const rendered = formatHermesValidationReport(report, format);
  process.stdout.write(rendered.endsWith('\n') ? rendered : `${rendered}\n`);

  if (options.output) {
    const outputPath = path.resolve(options.output);
    writeHermesValidationReport(outputPath, report, format);
    console.log(`\nReport written to ${outputPath}`);
  }
}

async function runMarketContextCommand(options: MarketContextCommandOptions): Promise<void> {
  const report = await fetchExternalMarketContext({
    company: options.company,
    dartCorpCode: options.dartCorpCode,
    symbol: options.symbol,
    providers: parseMarketProviders(options.providers),
    fredSeries: parseCommaList(options.fredSeries),
    includeSnapshot: options.snapshot !== false
  });

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderExternalMarketContextReport(report)}\n`);
  }
}

type OperationProjectContext = {
  projectPath: string;
  projectHash: string;
  storagePath: string;
  dbPath: string;
};

type OperationJsonOption = { json?: boolean };

const OPERATION_PRIVACY_CONFIG: Config['privacy'] = {
  excludePatterns: ['password', 'secret', 'api_key', 'api-key', 'token', 'bearer'],
  anonymize: false,
  privateTags: {
    enabled: true,
    marker: '[REDACTED]',
    preserveLineCount: false,
    supportedFormats: ['xml', 'bracket', 'comment']
  }
};

function resolveOperationProject(project: string | undefined): OperationProjectContext {
  const projectPath = path.resolve(project ?? process.cwd());
  const projectHash = hashProjectPath(projectPath);
  const storagePath = getProjectStoragePath(projectPath);
  return {
    projectPath,
    projectHash,
    storagePath,
    dbPath: path.join(storagePath, 'events.sqlite')
  };
}

/** Lesson commands key rows by the lesson project; events and permissions stay on the memory store's hash. */
function resolveLessonProject(project: string | undefined): OperationProjectContext & { memoryProjectHash: string } {
  const context = resolveOperationProject(project);
  return { ...context, projectHash: hashLessonProjectPath(context.projectPath), memoryProjectHash: context.projectHash };
}

function openOperationReadDatabase(context: OperationProjectContext): SQLiteDatabase | null {
  if (!fs.existsSync(context.dbPath)) return null;
  return createSQLiteDatabase(context.dbPath, {
    readonly: true,
    snapshot: true,
    canonicalMemoryRoot: path.dirname(path.dirname(context.storagePath)),
    walMode: false
  });
}

async function withOperationWriteDatabase<T>(
  context: OperationProjectContext,
  callback: (db: SQLiteDatabase) => Promise<T>
): Promise<T> {
  const store = new SQLiteEventStore(context.dbPath, { markdownMirrorRoot: context.storagePath });
  await store.initialize();
  try {
    return await callback(store.getDatabase());
  } finally {
    await store.close();
  }
}

async function withOperationExistingDatabase<T>(
  context: OperationProjectContext,
  emptyValue: T,
  requiredTables: string[],
  callback: (db: SQLiteDatabase) => Promise<T>
): Promise<T> {
  const db = openOperationReadDatabase(context);
  if (!db) return emptyValue;
  try {
    if (!requiredTables.every((table) => operationTableExists(db, table))) {
      return emptyValue;
    }
    return await callback(db);
  } finally {
    sqliteClose(db);
  }
}

function operationTableExists(db: SQLiteDatabase, table: string): boolean {
  const row = sqliteGet<{ name: string }>(
    db,
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
    [table]
  );
  return Boolean(row?.name);
}

function parseOperationLimit(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value.trim())) {
    throw new Error(`limit must be an integer between ${min} and ${max}`);
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`limit must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function parseOperationNumber(value: string | undefined, fallback: number, min: number, max: number, field: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`${field} must be a number between ${min} and ${max}`);
  }
  return parsed;
}

function requiredOperationOption(value: string | undefined, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} is required`);
  }
  return value.trim();
}

function optionalOperationOption(value: string | undefined): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function splitOperationList(value: string | string[] | undefined, maxItems: number): string[] {
  const raw = Array.isArray(value) ? value : (value ? [value] : []);
  return Array.from(new Set(
    raw.flatMap((item) => item.split(','))
      .map((item) => sanitizeOperationString(item.trim(), 120))
      .filter(Boolean)
  )).slice(0, maxItems);
}

function splitCuratedOperationList(value: string | string[] | undefined, maxItems: number): string[] {
  const raw = Array.isArray(value) ? value : (value ? [value] : []);
  return Array.from(new Set(
    raw.flatMap((item) => item.split(','))
      .map((item) => item.trim())
      .filter(Boolean)
  )).slice(0, maxItems);
}

function parseOperationStateJson(value: string | undefined): Record<string, unknown> {
  if (!value) return {};
  const parsed = JSON.parse(value) as unknown;
  if (!isOperationRecord(parsed)) {
    throw new Error('state-json must be a JSON object');
  }
  return sanitizeOperationRecord(parsed);
}

function isOperationRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function omitUndefinedRecord(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

function isoOperationDate(value: unknown): string | undefined {
  if (!value) return undefined;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return undefined;
}

function compactOperationArray(value: unknown, maxItems: number): unknown[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, Math.max(0, maxItems)).map((item) => sanitizeOperationOutput(item, 1));
}

function compactOperationStringArray(value: unknown, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, Math.max(0, maxItems))
    .map((item) => sanitizeOperationString(String(item), maxLength))
    .filter(Boolean);
}

function compactOperationRecord(input: unknown, maxEntries: number): Record<string, unknown> {
  if (!isOperationRecord(input)) return {};
  const entries = Object.entries(input);
  const compacted = Object.fromEntries(
    entries
      .slice(0, Math.max(0, maxEntries))
      .map(([key, value]) => [sanitizeOperationKey(key), sanitizeOperationOutput(value, 1)])
  );
  if (entries.length > maxEntries) {
    compacted.__truncated = entries.length - maxEntries;
  }
  return compacted;
}

function sanitizeOperationRecord(input: Record<string, unknown>): Record<string, unknown> {
  return compactOperationRecord(maskSensitiveInput(input), 30);
}

function sanitizeOperationOutput(value: unknown, depth = 0, lessonBody = false): unknown {
  if (typeof value === 'string') return sanitizeOperationString(value, 1000, lessonBody);
  if (value instanceof Date) return value.toISOString();
  if (depth >= 4) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 25).map((item) => sanitizeOperationOutput(item, depth + 1, lessonBody));
  if (isOperationRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 30)
        .map(([key, item]) => [sanitizeOperationKey(key), sanitizeOperationOutput(item, depth + 1, lessonBody)])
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

function sanitizeOperationString(value: string, maxLength: number, lessonBody = false): string {
  // An agent reads a lesson body, so it goes through what mem-lesson-get does.
  const visible = lessonBody ? sanitizeRecallText(value) : value;
  const masked = maskSensitiveInput({ value: visible }).value;
  const asString = typeof masked === 'string' ? masked : String(visible);
  // Until settled (#311): every value an operation command stores ends here.
  const privacyFiltered = applyPrivacyFilterUntilSettled(asString, OPERATION_PRIVACY_CONFIG).content;
  const scrubbed = lessonBody ? maskUrlCredentials(privacyFiltered) : privacyFiltered
    .replace(/[A-Za-z]:[\\/][^\s'"`<>)]*/g, '[path]')
    .replace(/~[\\/][^\s'"`<>)]*/g, '[path]')
    .replace(/(^|[\s([{=,:;])\/(?!\/)[^\s'"`<>)]*/g, '$1[path]');
  const normalized = scrubbed.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLength - 3))}...`;
}

function formatOperationFacet(facet: MemoryFacetAssignment): Record<string, unknown> {
  return {
    id: facet.id,
    targetType: facet.targetType,
    targetId: facet.targetId,
    dimension: facet.dimension,
    value: facet.value,
    confidence: facet.confidence,
    source: facet.source,
    evidenceEventIds: compactOperationStringArray(facet.evidenceEventIds, 10, 120),
    projectHash: facet.projectHash,
    createdAt: isoOperationDate(facet.createdAt),
    updatedAt: isoOperationDate(facet.updatedAt)
  };
}

function formatOperationAction(action: MemoryAction): Record<string, unknown> {
  return {
    actionId: action.actionId,
    projectHash: action.projectHash,
    title: action.title,
    status: action.status,
    priority: action.priority,
    sourceEventIds: compactOperationStringArray(action.sourceEventIds, 10, 120),
    relatedEntityIds: compactOperationStringArray(action.relatedEntityIds, 10, 120),
    currentCheckpointId: action.currentCheckpointId,
    leaseId: action.leaseId,
    createdAt: isoOperationDate(action.createdAt),
    updatedAt: isoOperationDate(action.updatedAt)
  };
}

function formatOperationFrontierItem(item: FrontierItem): Record<string, unknown> {
  return {
    action: formatOperationAction(item.action),
    score: item.score,
    reasons: compactOperationStringArray(item.reasons, 10, 300),
    sourceRefs: compactOperationArray(item.sourceRefs, 10)
  };
}

function formatOperationCheckpoint(checkpoint: MemoryCheckpoint): Record<string, unknown> {
  return {
    checkpointId: checkpoint.checkpointId,
    projectHash: checkpoint.projectHash,
    actionId: checkpoint.actionId,
    sessionId: checkpoint.sessionId,
    title: checkpoint.title,
    summary: checkpoint.summary,
    stateJson: compactOperationRecord(checkpoint.stateJson, 8),
    sourceEventIds: compactOperationStringArray(checkpoint.sourceEventIds, 10, 120),
    createdAt: isoOperationDate(checkpoint.createdAt),
    expiresAt: isoOperationDate(checkpoint.expiresAt)
  };
}

function formatOperationLesson(lesson: {
  lessonId: string;
  projectHash?: string;
  name: string;
  trigger: string;
  steps: string[];
  confidence: number;
  sourceSessionIds: string[];
  sourceEventIds: string[];
  failureModes: string[];
  skillCandidate: boolean;
  sourceClass: 'derived' | 'curated' | 'imported';
  createdAt: Date;
  updatedAt: Date;
}): Record<string, unknown> {
  return {
    lessonId: lesson.lessonId,
    projectHash: lesson.projectHash,
    name: lesson.name,
    trigger: lesson.trigger,
    steps: compactOperationStringArray(lesson.steps, 10, 500),
    confidence: lesson.confidence,
    sourceSessionIds: compactOperationStringArray(lesson.sourceSessionIds, 10, 120),
    sourceEventIds: compactOperationStringArray(lesson.sourceEventIds, 10, 120),
    failureModes: compactOperationStringArray(lesson.failureModes, 10, 300),
    skillCandidate: lesson.skillCandidate,
    sourceClass: lesson.sourceClass,
    createdAt: isoOperationDate(lesson.createdAt),
    updatedAt: isoOperationDate(lesson.updatedAt)
  };
}

function writeOperationOutput(payload: Record<string, unknown>, options: OperationJsonOption, lessonBody = false): void {
  const safePayload = sanitizeOperationOutput(payload, 0, lessonBody) as Record<string, unknown>;
  if (options.json) {
    process.stdout.write(`${JSON.stringify(safePayload, null, 2)}\n`);
    return;
  }
  const operation = typeof safePayload.operation === 'string' ? safePayload.operation : 'memory-operation';
  const count = typeof safePayload.count === 'number' ? ` (${safePayload.count} item${safePayload.count === 1 ? '' : 's'})` : '';
  process.stdout.write(`${operation}${count}\n${JSON.stringify(safePayload, null, 2)}\n`);
}

async function runOperationCli(action: () => Promise<void>, label: string): Promise<void> {
  try {
    await action();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${label} failed: ${sanitizeOperationString(message, 500)}`);
    process.exit(1);
  }
}

const program = new Command();

program
  .name('claude-memory-layer')
  .description('Claude Code Memory Plugin CLI')
  .version(process.env.CLAUDE_MEMORY_LAYER_VERSION || '0.0.0');

program
  .command('market-context')
  .description('Fetch read-only DART/FRED/Finnhub context with structured MarketContextSnapshot bull/bear/risk/catalyst analysis')
  .option('--company <name>', 'Company name for DART fallback search and report subject')
  .option('--dart-corp-code <code>', 'Exact DART corp_code for issuer-specific filings')
  .option('--symbol <ticker>', 'Listed ticker for Finnhub company profile')
  .option('--providers <list>', 'Comma-separated providers: dart,fred,finnhub')
  .option('--fred-series <list>', 'Comma-separated FRED series IDs')
  .option('--json', 'Print structured JSON including analysis.marketSnapshot')
  .option('--no-snapshot', 'Disable MarketContextSnapshot and DART company snapshot analysis')
  .action(async (options: MarketContextCommandOptions) => {
    try {
      await runMarketContextCommand(options);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  });

// ============================================================
// Install / Uninstall Commands
// ============================================================

/**
 * Install command - register hooks with Claude Code
 */
program
  .command('install')
  .description('Install hooks into Claude Code settings')
  .option('--path <path>', 'Custom plugin path (defaults to auto-detect)')
  .option('--with-maintenance', 'Also install the opt-in periodic maintenance scheduler')
  .option('--maintenance-interval <seconds>', 'Maintenance interval in seconds', '300')
  .action(async (options) => {
    try {
      const pluginPath = options.path || getPluginPath();

      // Verify hooks exist
      const missingHooks = REQUIRED_HOOK_FILES.filter((file) =>
        !fs.existsSync(path.join(pluginPath, 'hooks', file))
      );
      if (missingHooks.length > 0) {
        console.error(`\n❌ Hook files not found at: ${pluginPath}`);
        console.error(`   Missing: ${missingHooks.join(', ')}`);
        console.error('   Make sure you have built the plugin with "npm run build"');
        process.exit(1);
      }

      const nodePath = hookNodeOrExplain(pluginPath);
      if (!nodePath) process.exit(1);

      // Load existing settings
      const settings = loadClaudeSettings();

      // Add hooks while preserving unrelated Claude Code hooks in the same categories.
      const nextSettings = mergePluginHooksIntoSettings(settings, pluginPath, nodePath);

      // Save settings
      saveClaudeSettings(nextSettings);

      let maintenanceStatus: ReturnType<typeof installMaintenanceScheduler> | null = null;
      if (options.withMaintenance === true) {
        try {
          maintenanceStatus = installMaintenanceScheduler({
            intervalSeconds: parseMaintenanceInterval(options.maintenanceInterval),
            nodePath: process.execPath,
            cliPath: getMaintenanceCliPath()
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`Claude hooks were installed, but periodic maintenance setup failed: ${detail}`);
        }
      }

      console.log('\n✅ Claude Memory Layer installed!\n');
      console.log('Hooks registered:');
      console.log('  - SessionStart: Register session -> project mapping');
      console.log('  - UserPromptSubmit: Memory retrieval on user input');
      console.log('  - PostToolUse: Store tool observations');
      console.log('  - PostToolUseFailure: Store tool calls that failed');
      console.log('  - Stop: Store assistant responses');
      console.log('  - SessionEnd: Persist session summary');
      console.log('  - PreCompact: Checkpoint the session before compaction');
      console.log('  - PreToolUse: Recall notes about a file before it is edited (off until preEditCheck is enabled)\n');
      console.log('Plugin path:', pluginPath);
      console.log('Node:', nodePath);
      if (maintenanceStatus) {
        console.log(`Maintenance: ${maintenanceStatus.active ? 'installed and active' : 'installed'}`);
      }
      console.log('\n⚠️  Restart Claude Code for changes to take effect.\n');
      console.log('Commands:');
      console.log('  claude-memory-layer dashboard  - Open web dashboard');
      console.log('  claude-memory-layer search     - Search memories');
      console.log('  claude-memory-layer stats      - View statistics');
      console.log('  claude-memory-layer uninstall  - Remove hooks\n');
    } catch (error) {
      console.error('Install failed:', error);
      process.exit(1);
    }
  });

/**
 * Uninstall command - remove hooks from Claude Code
 */
program
  .command('uninstall')
  .description('Remove hooks from Claude Code settings')
  .action(async () => {
    try {
      // Load existing settings
      const settings = loadClaudeSettings();

      if (!settings.hooks) {
        console.log('\n📋 No hooks installed.\n');
        return;
      }

      const nextSettings = removePluginHooksFromSettings(settings, getPluginPath());

      // Save settings
      saveClaudeSettings(nextSettings);

      console.log('\n✅ Claude Memory Layer uninstalled!\n');
      console.log('Hooks removed from Claude Code settings.');
      console.log('Your memory data is preserved and can be accessed with:');
      console.log('  claude-memory-layer dashboard\n');
      console.log('⚠️  Restart Claude Code for changes to take effect.\n');
    } catch (error) {
      console.error('Uninstall failed:', error);
      process.exit(1);
    }
  });

/**
 * Status command - check installation status
 */
program
  .command('status')
  .description('Check plugin installation status')
  .action(async () => {
    try {
      const settings = loadClaudeSettings();
      const pluginPath = getPluginPath();

      console.log('\n🧠 Claude Memory Layer Status\n');

      const targets = inspectPluginHookTargets(settings, pluginPath);
      const hookCheck = checkHooksInstalled(settings, pluginPath, {}, inspectEnabledPlugin(settings));
      const targetLabels = {
        missing: '❌ Not installed',
        'missing-target': '❌ Hook file missing',
        'different-target': '⚠️  Different installation',
        unverifiable: '⚠️  Target could not be verified',
        current: '✅ Installed'
      } as const;
      console.log('Hooks:');
      for (const hookName of Object.keys(PLUGIN_HOOKS)) {
        const checks = targets.filter((target) => target.hookName === hookName);
        const status = (Object.keys(targetLabels) as Array<keyof typeof targetLabels>)
          .find((candidate) => checks.some((target) => target.status === candidate))!;
        console.log(`  ${hookName}: ${targetLabels[status]}`);
      }

      // Check plugin files
      const hooksExist = REQUIRED_HOOK_FILES
        .every((file) => fs.existsSync(path.join(pluginPath, 'hooks', file)));
      console.log(`\nPlugin files: ${hooksExist ? '✅ Found' : '❌ Not found'}`);
      console.log(`  Path: ${pluginPath}`);

      // Check dashboard
      const dashboardRunning = await isServerRunning(37777);
      console.log(`\n${formatDashboardStatus(dashboardRunning, 37777)}`);

      if (hookCheck.status !== 'pass') {
        console.log(`\n${hookCheck.detail}`);
        console.log(`💡 ${hookCheck.fix}\n`);
      } else {
        console.log('\n✅ Plugin is fully installed and configured.\n');
      }
    } catch (error) {
      console.error('Status check failed:', error);
      process.exit(1);
    }
  });

/**
 * Runtime resource status command. This is read-only: it does not register the
 * CLI process or create telemetry/storage directories.
 */
program
  .command('runtime-status')
  .description('Show aggregate MCP/semantic runtime resource and model lifecycle status')
  .option('--json', 'Print aggregate runtime status as JSON for automation')
  .action((options) => {
    try {
      const report = collectRuntimeResourceReport();
      console.log(options.json
        ? formatRuntimeResourceJsonReport(report)
        : formatRuntimeResourceReport(report));
    } catch {
      console.error('Runtime status failed');
      process.exitCode = 1;
    }
  });

program
  .command('recover-install')
  .description('Preview recovery of this user-owned npm global installation from a trusted staged package')
  .option('--verify-only', 'Check this CLI, runtime and hooks in temporary storage without replacing files')
  .option('--from <package>', 'Absolute path to a separately staged global claude-memory-layer package')
  .option('--expect <version>', 'Exact version of the staged package')
  .option('--apply', 'Back up and replace this installation after isolated validation')
  .action((options: { from?: string; expect?: string; apply?: boolean; verifyOnly?: boolean }) => {
    try {
      const root = findClaudeMemoryPackage(__filename, file => fs.readFileSync(file, 'utf8'))?.packageRoot;
      if (!root) throw new Error('Cannot identify this CLI package');
      const result = recoverInstall({ ...options, root });
      console.log(JSON.stringify(result, null, 2));
      if (options.verifyOnly) return;
      console.log(result.applied
        ? 'Storage and recall verified. Restart clients and run doctor.'
        : 'Preview only. Stop clients before applying a trusted package with --from, --expect and --apply.');
    } catch (error) {
      console.error('Installation recovery failed:', error instanceof Error ? error.message : 'unknown error');
      process.exitCode = 1;
    }
  });

/**
 * Doctor command - diagnose the runtime environment, not just plugin state.
 */
program
  .command('doctor')
  .description('Diagnose the environment: Node version, native modules, embedding backend, PATH conflicts, hooks, session-end work, MCP client configs, store access')
  .option('--fix', 'Repair the managed embedding backend when its check fails and repairing is safe; other checks stay report-only')
  .option('--host', 'Test lesson approval and Codex ingestion in temporary storage and report the last project import')
  .option('--context', "Show what this project's recent Claude Code conversations carry at their first call, and the skills and MCP servers they never used")
  .option('--days <days>', `With --context: how many days back to look (default ${DEFAULT_CONTEXT_DAYS})`)
  .option('--json', 'With --context: print the report as JSON')
  .action(async (options: { fix?: boolean; host?: boolean; context?: boolean; days?: string; json?: boolean }) => {
    if (options.context) {
      try {
        const report = await buildContextReport({ projectPath: process.cwd(), days: parsePositiveIntegerOption(options.days, 'days') });
        console.log(options.json ? JSON.stringify(report, null, 2) : formatContextReport(report));
        process.exitCode = doctorExitCode(contextChecks(report));
      } catch (error) {
        console.error(`doctor --context failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
      return;
    }
    if (options.days !== undefined || options.json) {
      console.error('--days and --json go with --context');
      process.exitCode = 1;
      return;
    }
    if (options.host) {
      const entry = path.join(__dirname, '..', 'services', 'host-check.js');
      const checks = [checkHostVersions(program.version()), ...checkHostRuntimes(entry)];
      const sessionOwner = checkSessionLessonOwner();
      if (sessionOwner) checks.push(sessionOwner);
      checks.push(checkLessonHost(getProjectStoragePath(process.cwd())));
      checks.push(checkHostIngestion(readCodexHostIngestStatus(process.cwd())));
      console.log(formatDoctorReport(checks));
      process.exitCode = doctorExitCode(checks);
      return;
    }
    const pluginPath = getPluginPath();
    const packageRoot = path.dirname(pluginPath);
    const settings = loadClaudeSettings();
    const enabledPlugin = inspectEnabledPlugin(settings);
    const projectStorePath = getProjectStoragePath(process.cwd());
    let mcpServerEntry: { command: string; args: string[] } | null = null;
    try {
      mcpServerEntry = getDefaultMcpServerEntry(pluginPath);
    } catch {
      // Without a built entrypoint there is no invocation to suggest; checkPluginFiles reports the broken install.
    }

    const embeddingBackendScript = await loadEmbeddingBackendScript(packageRoot);

    const runningPackageRoot = findClaudeMemoryPackage(__filename, (p) => fs.readFileSync(p, 'utf-8'))?.packageRoot;
    const hooks = registeredHookClients(settings, pluginPath, enabledPlugin);
    const mcp = readMcpClientConfigs({ cwd: process.cwd() });
    const cliSqlite = checkSqliteBinding();
    const probes = new Map<string, HookNodeProbe>();
    const hookNodes = checkHookNodes(hooks, { onProbe: (command, result) => probes.set(command, result) });
    const versions = runningPackageRoot && checkInstallVersions({
      packageRoot: runningPackageRoot, hooks, mcp, pathEnv: process.env.PATH ?? '', cliSqlite, probes
    });
    const checks: DoctorCheckResult[] = [
      checkNodeVersion(process.version, readEnginesNodeRange(packageRoot)),
      checkPluginFiles(pluginPath),
      checkSessionEndHandlerLoads(pluginPath),
      checkPostToolUseHandlerLoads(pluginPath),
      cliSqlite,
      await checkVectorStoreModule(),
      checkHooksInstalled(settings, pluginPath, {}, enabledPlugin),
      hookNodes,
      ...(versions ? [versions] : []),
      checkSessionEndPendingJobs(listPendingSessionEndJobs()),
      checkEmbeddingBackend(packageRoot, embeddingBackendScript?.isEmbeddingBackendAvailable ?? null),
      checkSummaryProvider(gatherSummaryProviderFacts()),
      checkProviderBreaker(gatherProviderBreakerFacts()),
      checkCapturePolicy(loadCapturePolicy()),
      checkToolOutputRetention(loadToolOutputRetentionPolicy()),
      checkPathConsistency('claude-memory-layer', process.env.PATH ?? ''),
      checkPathConsistency('claude-memory-layer-mcp', process.env.PATH ?? ''),
      ...mcp.map((read) => checkMcpClientConfig(read, packageRoot, mcpServerEntry)),
      checkProjectStoreAccess(projectStorePath),
      checkRecentCapture(gatherCaptureFacts({
        projectHash: hashProjectPath(process.cwd()),
        projectPath: resolveProjectAnchorPath(process.cwd())
      }))
    ];

    const memoryRoot = path.join(os.homedir(), '.claude-code', 'memory');
    const { output, exitCode } = await runDoctor(checks, {
      fix: options.fix === true,
      repairEmbeddingBackend: (check) => repairEmbeddingBackend(check, {
        packageRoot,
        runningPackageRoot,
        script: embeddingBackendScript,
        memoryRoot,
        semanticSocketPath: process.env.CLAUDE_MEMORY_SEMANTIC_SOCKET || path.join(memoryRoot, 'semantic-daemon.sock')
      })
    });
    console.log(output);
    process.exitCode = exitCode;
  });

/**
 * Search command
 */
program
  .command('search <query>')
  .description('Search memories using semantic search')
  .option('-k, --top-k <number>', 'Number of results', '5')
  .option('-s, --min-score <number>', 'Minimum similarity score', '0.7')
  .option('--session <id>', 'Filter by session ID')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--disclosure', 'Use progressive search -> expand -> source output')
  .option('--include-shared', 'Include shared cross-project memory results')
  .option('--strategy <mode>', 'Retrieval strategy: auto, fast, or deep', 'auto')
  .action(async (query: string, options) => {
    const projectPath = options.project || process.cwd();
    const useLightweightRead = options.strategy === 'fast' && options.includeShared !== true;
    const service = useLightweightRead
      ? getLightweightMemoryServiceForProject(projectPath)
      : getMemoryServiceForProject(projectPath);

    try {
      if (options.disclosure) {
        const result = await service.searchDisclosure(query, {
          topK: parseInt(options.topK),
          minScore: parseFloat(options.minScore),
          sessionId: options.session,
          includeShared: options.includeShared === true,
          strategy: options.strategy
        });

        console.log(formatDisclosureSearch(result));
        return;
      }

      const result = await service.retrieveMemories(query, {
        topK: parseInt(options.topK),
        minScore: parseFloat(options.minScore),
        sessionId: options.session,
        includeShared: options.includeShared === true,
        strategy: options.strategy
      });

      console.log(formatPlainSearchResults(result));
    } catch (error) {
      console.error('Search failed:', error);
      process.exitCode = 1;
    } finally {
      await service.shutdown();
    }
  });

/**
 * Expand command - progressive retrieval layer 2
 */
program
  .command('expand <resultId>')
  .description('Expand a progressive retrieval result with surrounding context (records navigation telemetry)')
  .option('-w, --window-size <number>', 'Number of surrounding events on each side', '3')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .action(async (resultId: string, options) => {
    const projectPath = options.project || process.cwd();
    const service = getMemoryServiceForProject(projectPath);

    try {
      const expansion = await service.expandDisclosure(resultId, {
        windowSize: parseInt(options.windowSize),
        recordNavigation: true,
        navigationClient: 'cli'
      });

      if (!expansion) {
        console.error(`Expansion target not found: ${resultId}`);
        process.exitCode = 1;
        return;
      }

      console.log(formatDisclosureExpansion(expansion));
    } catch (error) {
      console.error('Expand failed:', error);
      process.exitCode = 1;
    } finally {
      await service.shutdown();
    }
  });

/**
 * Source command - progressive retrieval layer 3
 */
program
  .command('source <resultId>')
  .description('Show raw source details for a progressive retrieval result (records navigation telemetry)')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .action(async (resultId: string, options) => {
    const projectPath = options.project || process.cwd();
    const service = getMemoryServiceForProject(projectPath);

    try {
      const source = await service.sourceDisclosure(resultId, {
        recordNavigation: true,
        navigationClient: 'cli'
      });

      if (!source) {
        console.error(`Source not found: ${resultId}`);
        process.exitCode = 1;
        return;
      }

      console.log(formatDisclosureSource(source));
    } catch (error) {
      console.error('Source failed:', error);
      process.exitCode = 1;
    } finally {
      await service.shutdown();
    }
  });

/**
 * History command
 */
program
  .command('history')
  .description('View conversation history')
  .option('-l, --limit <number>', 'Number of events', '20')
  .option('--session <id>', 'Filter by session ID')
  .option('--type <type>', 'Filter by event type')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .action(async (options) => {
    const projectPath = options.project || process.cwd();
    const service = getMemoryServiceForProject(projectPath);

    try {
      let events;

      if (options.session) {
        events = await service.getSessionHistory(options.session);
      } else {
        events = await service.getRecentEvents(parseInt(options.limit));
      }

      if (options.type) {
        events = events.filter(e => e.eventType === options.type);
      }

      console.log('\n📜 Memory History\n');
      console.log(`Total events: ${events.length}\n`);

      for (const event of events.slice(0, parseInt(options.limit))) {
        const date = event.timestamp.toISOString();
        const icon = event.eventType === 'user_prompt' ? '👤' :
                    event.eventType === 'agent_response' ? '🤖' : '📝';

        console.log(`${icon} [${date}] ${event.eventType}`);
        console.log(`   Session: ${event.sessionId.slice(0, 8)}...`);
        console.log(`   ${event.content.slice(0, 150)}${event.content.length > 150 ? '...' : ''}`);
        console.log('');
      }

      await service.shutdown();
    } catch (error) {
      console.error('History failed:', error);
      process.exit(1);
    }
  });

/**
 * Stats command
 */
program
  .command('stats')
  .description('Read-only: view statistics without creating or migrating a store')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .action(async (options) => {
    const projectPath = options.project || process.cwd();

    try {
      // Inside the try: resolution throws for invalid/unreadable/corrupt
      // stores, and that must reach the 'Stats failed:' handler rather than
      // rejecting the action with a raw stack trace.
      const service = createReadOnlyDiagnosticsService(projectPath);
      const stats = await service.getStats();

      console.log('\n📊 Memory Statistics\n');
      console.log(`Total Events: ${stats.totalEvents}`);
      console.log(`Vector Count: ${stats.vectorCount}`);
      if (service.storeStatus === 'missing') console.log('Store Status: missing (no store initialized)');
      console.log('\nMemory Levels:');

      for (const level of stats.levelStats) {
        const bar = '█'.repeat(Math.min(20, Math.ceil(level.count / 10)));
        console.log(`  ${level.level}: ${bar} ${level.count}`);
      }

      await service.shutdown();
    } catch (error) {
      console.error('Stats failed:', error);
      process.exit(1);
    }
  });

/**
 * Health command - aggregate-only Project Health Report
 */
program
  .command('health')
  .description('Read-only: show aggregate health reports for agent productivity workflows')
  .option('--productivity', 'Print Project Health Report for agent productivity workflows')
  .option('--json', 'Print health report as JSON')
  .option('-p, --project <path>', 'Project path or 8-character project hash')
  .option('--profile <profile>', 'Agent profile: coder, reviewer, pm, support, researcher, team', 'coder')
  .option('--mode <mode>', 'Report mode: observe, preview, enforce', 'preview')
  .action(async (options: HealthCommandOptions) => {
    let service: ReturnType<typeof createReadOnlyDiagnosticsService> | undefined;

    try {
      if (options.productivity !== true) {
        throw new Error('Use --productivity to select the Project Health Report');
      }
      if (options.json !== true) {
        throw new Error('Only --json output is currently supported for productivity health');
      }

      const profile = parseProductivityHealthProfile(options.profile);
      const mode = parseProductivityHealthMode(options.mode);
      const projectPath = options.project ?? process.cwd();
      const project = resolveHealthProjectIdentity(projectPath);

      service = createReadOnlyDiagnosticsService(projectPath);
      const [stats, outbox, derivation] = await Promise.all([
        service.getStats(),
        service.getOutboxStats(),
        service.getDerivationLiveness()
      ]);
      console.log(JSON.stringify({
        ...buildProductivityHealthReport({ stats, outbox, derivation, project, profile, mode }),
        store: { status: service.storeStatus }
      }, null, 2));
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : 'Health report failed';
      console.error(message.startsWith('Invalid --') || message.startsWith('Use --') || message.startsWith('Only --')
        ? message
        : 'Health report failed');
      process.exit(1);
    } finally {
      await service?.shutdown().catch(() => undefined);
    }
  });

/**
 * Vector status command - aggregate-only vector/outbox health
 */
program
  .command('vector-status')
  .description('Read-only: show aggregate vector outbox status')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--json', 'Print aggregate vector outbox status as JSON for automation')
  .action(async (options) => {
    let service: ReturnType<typeof createReadOnlyDiagnosticsService> | undefined;

    try {
      const vectorOptions = resolveVectorStatusCommandOptions(options);
      service = createReadOnlyDiagnosticsService(vectorOptions.projectPath);
      const [stats, outbox] = await Promise.all([
        service.getStats(),
        service.getOutboxStats()
      ]);
      const physicalHealth = await service.getVectorPhysicalHealth(stats.vectorCount);
      const rendered = vectorOptions.json
        ? formatVectorStatusJsonReport({ stats, outbox, physicalHealth, storeStatus: service.storeStatus })
        : formatVectorStatusReport({ stats, outbox, physicalHealth, storeStatus: service.storeStatus });
      console.log(rendered);
    } catch (error) {
      const message = error instanceof Error && error.message.startsWith('--')
        ? error.message
        : 'Vector status failed';
      console.error(message);
      process.exit(1);
    } finally {
      await service?.shutdown().catch(() => undefined);
    }
  });

const vectorMaintenanceCmd = program
  .command('vector')
  .description('Vector index inspection and bounded maintenance');

vectorMaintenanceCmd
  .command('compact')
  .description('Preview vector compaction; requires --apply and an explicit --project to mutate')
  .option('-p, --project <path>', 'Exact project path (defaults to cwd for preview)')
  .option('--apply', 'Run bounded Lance optimization')
  .option('--json', 'Print machine-readable aggregate result')
  .action(async (options: { project?: string; apply?: boolean; json?: boolean }) => {
    try {
      if (options.apply && !options.project) throw new Error('--apply requires an explicit --project');
      const report = await runVectorCompaction({
        projectPath: options.project ?? process.cwd(),
        apply: options.apply === true
      });
      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log([
          `Vector compaction ${report.mode} (${report.projectHash})`,
          `Eligible: ${report.eligible ? 'yes' : 'no'} (${report.reasons.join(', ') || 'no policy reason'})`,
          `Logical vectors: ${report.logicalCountBefore} -> ${report.logicalCountAfter}`,
          `Physical bytes: ${report.physicalHealth.physicalBytes ?? 'unsupported'}`,
          `Optimize failures: ${report.optimize?.failures ?? 0}`,
          `Smoke check: ${report.smokeCheck}`
        ].join('\n'));
      }
      if (report.smokeCheck === 'failed' || report.smokeCheck === 'unsupported') process.exitCode = 1;
    } catch (error) {
      const message = error instanceof Error && error.message.startsWith('--')
        ? error.message
        : 'Vector compaction failed';
      console.error(message);
      process.exitCode = 1;
    }
  });

/**
 * Forget command
 */
program
  .command('forget [eventId]')
  .description('Remove memories from storage (dry-run unless --confirm)')
  .option('--session <id>', 'Forget all events from a session')
  .option('--before <date>', 'Forget events before date (YYYY-MM-DD)')
  .option('--type <eventType>', 'With --before: only this event type (e.g. tool_observation)')
  .option('--confirm', 'Apply the deletion (default is a dry-run preview)')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .action(async (eventId: string | undefined, options) => {
    const projectPath = options.project || process.cwd();
    try {
      const selection = resolveForgetSelection(eventId, options);
      const storagePath = getProjectStoragePath(projectPath);
      if (selection.kind === 'before') {
        console.log(formatForgetBeforeReport(await runForgetBefore(storagePath, selection.options)));
      } else {
        const report = await runForgetTarget(storagePath, selection.options);
        console.log(formatForgetTargetReport(report));
        // Every warning here means vectors of the forgotten data may remain.
        if (report.applied && report.warnings) process.exitCode = 1;
      }
    } catch (error) {
      console.error(`Forget failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  });

/**
 * Process command - manually process pending embeddings and bounded derivation
 */
const maintenanceCommand = program
  .command('maintenance')
  .description('Run and manage opt-in periodic maintenance for all local project stores');

maintenanceCommand
  .command('run')
  .description('Run one bounded, lock-safe maintenance cycle')
  .option('-p, --project <path>', 'Process only one project instead of scanning all stores')
  .option('--max-projects <count>', 'Maximum stores to scan per round-robin cycle')
  .option('--max-batches <count>', 'Maximum processing rounds per store (one batch per vector schema)', '4')
  .option('--min-free-gb <gb>', 'Block maintenance writes below this free disk space', '5')
  .option('--no-compaction', 'Process outbox work without vector compaction')
  .option('--json', 'Print a structured aggregate-only report')
  .option('--quiet', 'Print only failures (used by periodic schedulers)')
  .action(async (options) => {
    try {
      const maxProjects = options.maxProjects === undefined
        ? undefined
        : Number(options.maxProjects);
      const maxBatches = Number(options.maxBatches);
      const minFreeBytes = parseMaintenanceMinFreeBytes(options.minFreeGb);
      const selectionOffset = readMaintenanceLastRunStatus()?.nextSelectionOffset ?? 0;
      const report = await runMaintenanceCycle({
        projectPath: options.project,
        maxProjects,
        maxBatches,
        minFreeBytes,
        compactionEnabled: options.compaction !== false,
        selectionOffset
      });
      writeMaintenanceLastRunStatus(report);
      const requiresAttention = maintenanceRunRequiresAttention(report);
      if (options.quiet !== true) {
        console.log(options.json
          ? JSON.stringify(maintenanceAggregateReport(report))
          : formatMaintenanceRunReport(report));
      } else if (requiresAttention) {
        console.error(formatMaintenanceRunReport(report));
      }
      if (requiresAttention) process.exitCode = 1;
    } catch (error) {
      console.error('Maintenance run failed:', error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });

maintenanceCommand
  .command('install')
  .description('Install a launchd (macOS) or systemd-user (Linux) periodic job')
  .option('--interval <seconds>', 'Maintenance interval in seconds', '300')
  .action((options) => {
    try {
      const status = installMaintenanceScheduler({
        intervalSeconds: parseMaintenanceInterval(options.interval),
        nodePath: process.execPath,
        cliPath: getMaintenanceCliPath()
      });
      console.log(formatMaintenanceSchedulerStatus(status));
    } catch (error) {
      console.error('Maintenance install failed:', error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });

maintenanceCommand
  .command('status')
  .description('Check whether periodic maintenance is installed and active')
  .action(() => {
    try {
      console.log(formatMaintenanceSchedulerStatus(getMaintenanceSchedulerStatus()));
      console.log(formatMaintenanceLastRunStatus(readMaintenanceLastRunStatus()));
    } catch (error) {
      console.error('Maintenance status failed:', error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });

maintenanceCommand
  .command('uninstall')
  .description('Disable and remove only the periodic maintenance scheduler')
  .action(() => {
    try {
      const status = uninstallMaintenanceScheduler();
      console.log(formatMaintenanceSchedulerStatus(status));
      console.log('Maintenance scheduler definitions were removed; memory data was preserved.');
    } catch (error) {
      console.error('Maintenance uninstall failed:', error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });

program
  .command('process')
  .description('Process pending embeddings and run one bounded graduation pass')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--dry-run-recovery', 'Preview stale outbox recovery without mutating or processing embeddings')
  .option('--no-recover-stuck', 'Skip stale processing outbox recovery before processing')
  .option('--no-graduation', 'Skip the bounded graduation pass')
  .option('--lock-path <path>', 'Override process lock path (advanced)')
  .action(async (options) => {
    let service: ReturnType<typeof getMemoryServiceForProject> | undefined;
    let workerLock: WorkerLock | undefined;

    try {
      const processOptions = resolveProcessCommandOptions(options);

      if (processOptions.dryRunRecovery) {
        const diagnostics = createReadOnlyDiagnosticsService(processOptions.projectPath);
        try {
          const now = new Date();
          const [stats, recovery] = await Promise.all([
            diagnostics.getOutboxStats({ now }),
            diagnostics.previewOutboxRecovery({ now })
          ]);
          console.log(formatProcessRecoveryPreview({
            projectPath: processOptions.projectPath,
            stats,
            recovery
          }));
        } finally {
          await diagnostics.shutdown().catch(() => undefined);
        }
        return;
      }

      workerLock = new WorkerLock(processOptions.lockPath);
      const lockResult = workerLock.acquire();
      if (!lockResult.acquired) {
        console.log(formatProcessLockBusy({
          projectPath: processOptions.projectPath,
          lockPath: processOptions.lockPath,
          holderPid: 'holderPid' in lockResult ? lockResult.holderPid : null
        }));
        return;
      }

      service = getMemoryServiceForProject(processOptions.projectPath);
      await service.initialize();

      if (processOptions.recoverStuck) {
        const recovered = await service.recoverStuckOutboxItems();
        const recoveredCount = recovered.embedding.recoveredProcessing + recovered.embedding.retriedFailed + recovered.vector.recoveredProcessing + recovered.vector.retriedFailed;
        if (recoveredCount > 0) {
          console.log(`♻️  Recovered stuck outbox work: embedding=${recovered.embedding.recoveredProcessing}/${recovered.embedding.retriedFailed}, vector=${recovered.vector.recoveredProcessing}/${recovered.vector.retriedFailed}`);
        }
      }
      console.log('⏳ Processing pending embeddings...');
      const count = await service.processPendingEmbeddings();
      console.log(`✅ Processed ${count} embeddings`);
      if (processOptions.graduation) {
        console.log('⏳ Running bounded graduation pass...');
        const graduation = await service.forceGraduation();
        console.log(`✅ Graduation evaluated ${graduation.evaluated} memories; promoted ${graduation.graduated}`);
      }
    } catch (error) {
      console.error('Process failed:', error);
      process.exit(1);
    } finally {
      workerLock?.release();
      await service?.shutdown().catch(() => undefined);
    }
  });

/**
 * Repair command - maintenance operations for legacy memory data
 */
const repairCommand = program
  .command('repair')
  .description('Repair or quarantine legacy memory metadata');

repairCommand
  .command('client-prompts')
  .description('Preview removal of Saycode instructions and recalled memories from stored user prompts')
  .option('-p, --project <path>', 'Project path', process.cwd())
  .option('--apply', 'Save the original rows beside the project database, then update prompts and their search index')
  .action(async (options) => {
    try {
      const store = resolveExistingStore(path.resolve(options.project));
      if (store.status !== 'existing' || !store.databasePath) throw new Error('An existing project store is required');
      const result = await repairClientPrompts(store.databasePath, !!options.apply);
      if ('backup' in result) {
        const { backup, ...summary } = result;
        console.log(JSON.stringify({ ...summary, backupDirectory: path.basename(path.dirname(backup)) }));
      } else {
        console.log(JSON.stringify(result));
      }
    } catch (error) {
      console.error(formatPreviewableCommandFailure('Prompt repair failed', error));
      process.exitCode = 1;
    }
  });

repairCommand
  .command('legacy-project-scope')
  .description('Dry-run or apply project-scope repair/quarantine for legacy imported events')
  .option('-p, --project <path>', 'Project path (defaults to cwd unless --project-hash is used)')
  .option('--project-hash <hash>', 'Project storage hash for hash-only repair flows')
  .option('--apply', 'Apply metadata changes (default is dry-run)')
  .action(async (options) => {
    try {
      const projectPath = options.project !== undefined
        ? options.project
        : (!options.projectHash ? process.cwd() : undefined);
      const repairOptions = resolveLegacyProjectScopeRepairOptions({
        project: projectPath,
        projectHash: options.projectHash,
        apply: options.apply
      });
      const storagePath = projectPath
        ? getProjectStoragePath(projectPath)
        : resolveProjectStoragePath(repairOptions.projectHash!);
      const dbPath = path.join(storagePath, 'events.sqlite');
      if (repairOptions.dryRun && !fs.existsSync(dbPath)) {
        const projectHash = repairOptions.projectHash || hashProjectPath(repairOptions.projectPath!);
        console.log(formatLegacyProjectScopeRepairResult({
          dryRun: true,
          projectHash,
          scanned: 0,
          repaired: 0,
          quarantined: 0,
          alreadyScoped: 0,
          skipped: 0,
          samples: []
        }));
        return;
      }
      const store = openPreviewableStore(storagePath, repairOptions.dryRun === true);
      try {
        const result = await store.repairLegacyProjectScope(repairOptions);
        console.log(formatLegacyProjectScopeRepairResult(result));
      } finally {
        await store.close().catch(() => undefined);
      }
    } catch (error) {
      console.error(formatPreviewableCommandFailure('Repair failed', error));
      process.exit(1);
    }
  });

repairCommand
  .command('prune-tool-observation-vectors')
  .description('Delete already-embedded tool_observation vectors from LanceDB (dry-run by default)')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--apply', 'Delete vectors and remove their outbox rows (default is dry-run preview)')
  .action(async (options) => {
    try {
      const pruneOptions = resolvePruneToolObservationVectorsOptions(options);
      const storagePath = getProjectStoragePath(pruneOptions.projectPath);
      const dbPath = path.join(storagePath, 'events.sqlite');

      if (pruneOptions.dryRun && !fs.existsSync(dbPath)) {
        console.log(formatPruneToolObservationVectorsResult({
          dryRun: true,
          scanned: 0,
          vectorsDeleted: 0,
          outboxRowsRemoved: 0,
          sampleEventIds: []
        }));
        return;
      }

      const store = openPreviewableStore(storagePath, pruneOptions.dryRun);
      const vectorStore = new VectorStore(path.join(storagePath, 'vectors'));
      try {
        const result = await pruneToolObservationVectors(store, vectorStore, { dryRun: pruneOptions.dryRun });
        console.log(formatPruneToolObservationVectorsResult(result));
      } finally {
        await store.close().catch(() => undefined);
      }
    } catch (error) {
      console.error(formatPreviewableCommandFailure('Prune tool_observation vectors failed', error));
      process.exit(1);
    }
  });

repairCommand
  .command('backfill-vectors')
  .description('Give events that semantic search cannot reach a searchable vector (dry-run by default)')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--apply', 'Copy or queue the missing vectors (default is a dry-run preview)')
  .action(async (options) => {
    try {
      const backfillOptions = resolveBackfillVectorsOptions(options);
      const storagePath = getProjectStoragePath(backfillOptions.projectPath);
      const dbPath = path.join(storagePath, 'events.sqlite');

      if (!fs.existsSync(dbPath)) {
        console.log(formatBackfillVectorsResult({
          dryRun: backfillOptions.dryRun, embeddable: 0, searchable: 0, adopted: 0, queued: 0, alreadyQueued: 0
        }));
        return;
      }

      // The embedding worker appends to the same table and drains the same outbox.
      const writerLock = new WorkerLock(path.join(storagePath, 'vector-worker.lock'));
      if (!backfillOptions.dryRun) {
        const lock = writerLock.acquire();
        if (!lock.acquired) {
          console.error(`Another vector worker is running (pid ${lock.holderPid ?? 'unknown'}); try again when it has finished.`);
          process.exit(1);
        }
      }

      const store = openPreviewableStore(storagePath, backfillOptions.dryRun);
      const vectorStore = new VectorStore(path.join(storagePath, 'vectors'), { readOnly: backfillOptions.dryRun });
      try {
        const result = await backfillVectorCoverage({
          eventStore: {
            listEmbeddableEvents: () => store.getRecentEvents(Number.MAX_SAFE_INTEGER, {
              eventTypes: EventTypeSchema.options.filter((eventType) => eventType !== 'tool_observation')
            }),
            listPendingEmbeddingEventIds: () => store.listPendingEmbeddingEventIds(),
            enqueueForEmbedding: (eventId, content) => store.enqueueForEmbedding(eventId, content)
          },
          vectorStore,
          embedder: getDefaultEmbedder()
        }, { dryRun: backfillOptions.dryRun });
        console.log(formatBackfillVectorsResult(result));
      } finally {
        await disposeDefaultEmbedder().catch(() => undefined);
        await store.close().catch(() => undefined);
        writerLock.release();
      }
    } catch (error) {
      console.error(formatPreviewableCommandFailure('Backfill vectors failed', error));
      process.exit(1);
    }
  });

repairCommand
  .command('drop-spare-vectors')
  .description('Drop event_vectors_* tables search does not read, once every event is searchable (dry-run by default)')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--apply', 'Drop the tables (default is a dry-run preview; cannot be undone)')
  .action(async (options) => {
    try {
      const dropOptions = resolveDropSpareVectorsOptions(options);
      const storagePath = getProjectStoragePath(dropOptions.projectPath);
      const dbPath = path.join(storagePath, 'events.sqlite');

      if (!fs.existsSync(dbPath)) {
        console.log(formatDropSpareVectorsResult({
          dryRun: dropOptions.dryRun, embeddable: 0, searchable: 0, queued: 0, refused: null, tables: [], dropped: []
        }));
        return;
      }

      // The embedding worker writes to the same vector directory.
      const writerLock = new WorkerLock(path.join(storagePath, 'vector-worker.lock'));
      if (!dropOptions.dryRun) {
        const lock = writerLock.acquire();
        if (!lock.acquired) {
          console.error(`Another vector worker is running (pid ${lock.holderPid ?? 'unknown'}); try again when it has finished.`);
          process.exit(1);
        }
      }

      const store = openPreviewableStore(storagePath, dropOptions.dryRun);
      const vectorStore = new VectorStore(path.join(storagePath, 'vectors'), { readOnly: dropOptions.dryRun });
      try {
        const result = await dropSpareEventVectorTables({
          eventStore: {
            listEmbeddableEventIds: async () => (await store.getRecentEvents(Number.MAX_SAFE_INTEGER, {
              eventTypes: EventTypeSchema.options.filter((eventType) => eventType !== 'tool_observation')
            })).map((event) => event.id),
            listPendingEmbeddingEventIds: () => store.listPendingEmbeddingEventIds()
          },
          vectorStore
        }, { dryRun: dropOptions.dryRun });
        console.log(formatDropSpareVectorsResult(result));
      } finally {
        await store.close().catch(() => undefined);
        writerLock.release();
      }
    } catch (error) {
      console.error(formatPreviewableCommandFailure('Drop spare vectors failed', error));
      process.exit(1);
    }
  });

repairCommand
  .command('search-index')
  .description('Make the full-text index read event text instead of keeping its own copy (dry-run by default)')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--apply', 'Convert the index in short write transactions; other sessions keep writing meanwhile')
  .option('--vacuum', 'With --apply: then drop the old copies and VACUUM to shrink the file (blocks writers until done; needs free disk about the size of the store)')
  .action(async (options) => {
    try {
      const resolved = resolveSearchIndexOptions(options);
      const report = await runSearchIndexCommand(getProjectStoragePath(resolved.projectPath), resolved, {
        onProgress: (line) => console.error(line)
      });
      console.log(formatSearchIndexReport(report));
    } catch (error) {
      console.error(`Search index repair failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  });

repairCommand
  .command('supersede-session-summaries')
  .description('Keep one visible summary per session (newest LLM summary, else newest) and hide the rest (dry-run by default)')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--apply', 'Hide the other summaries (default is a dry-run preview)')
  .action(async (options) => {
    try {
      const supersedeOptions = resolveSupersedeSessionSummariesOptions(options);
      const result = await runSupersedeSessionSummaries(
        getProjectStoragePath(supersedeOptions.projectPath),
        supersedeOptions.dryRun
      );
      console.log(formatSupersedeSessionSummariesResult(result));
    } catch (error) {
      console.error(formatSupersedeSessionSummariesFailure(error));
      process.exit(1);
    }
  });

repairCommand
  .command('review-conflict <conflictId>')
  .description('Compare project observations and record a reversible local review')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--approve <sourceId>', 'Choose a linked observation')
  .option('--dismiss', 'Mark the contradiction as not actionable')
  .option('--reopen', 'Return a previously decided contradiction to the pending queue')
  .option('--expect <revision>', 'Revision shown by preview, required for writes')
  .option('--apply', 'Record the decision (default previews only)')
  .action(async (conflictId, options) => {
    const projectHash = hashProjectPath(path.resolve(options.project ?? process.cwd()));
    const existing = resolveExistingStore(projectHash);
    if (existing.status !== 'existing' || !existing.storagePath) {
      console.error('No accessible project memory store');
      process.exitCode = 1;
      return;
    }
    const apply = options.apply === true;
    const choices = [options.approve, options.dismiss, options.reopen].filter(value => value !== undefined);
    if (choices.length > 1 || (apply && (choices.length !== 1 || !options.expect))) {
      console.error('Choose one of --approve, --dismiss or --reopen. Writes require --expect from the preview.');
      process.exitCode = 1;
      return;
    }
    const store = openPreviewableStore(existing.storagePath, !apply);
    try {
      await store.initialize();
      const { content, sources, ...result } = reviewConflict(store.getDatabase(), {
        projectHash, conflictId, apply, sourceId: options.approve, expectedRevision: options.expect,
        decision: options.approve !== undefined ? 'approved' : options.dismiss ? 'dismissed' : options.reopen ? 'pending' : undefined
      });
      const preview = (value: string) => sanitizeOperationString(maskUrlCredentials(sanitizeRecallText(value)), 480);
      console.log(JSON.stringify({ ...result, preview: preview(content),
        sources: sources.map(source => ({ id: source.id, preview: preview(source.content) }))
      }, null, 2));
    } catch (error) {
      console.error(sanitizeOperationString(error instanceof Error ? error.message : 'Review failed', 300));
      process.exitCode = 1;
    } finally {
      await store.close();
    }
  });

repairCommand
  .command('supersede-event <oldId> <replacementId>')
  .description('Preview hiding explicitly replaced evidence in the local project store')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--apply', 'Hide the old event and record the replacement (default is a dry run)')
  .action(async (oldId, replacementId, options) => {
    const projectPath = path.resolve(options.project ?? process.cwd());
    const projectHash = hashProjectPath(projectPath);
    const existing = resolveExistingStore(projectHash);
    if (existing.status !== 'existing' || !existing.storagePath) {
      console.error('No accessible project memory store');
      process.exitCode = 1;
      return;
    }
    const dryRun = options.apply !== true;
    const store = openPreviewableStore(existing.storagePath, dryRun);
    try {
      await store.supersedeEvent(projectHash, oldId, replacementId, { dryRun });
      console.log(dryRun
        ? 'Dry run: both events are visible in this project. Use --apply to record the replacement.'
        : 'Recorded event replacement.');
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    } finally {
      await store.close();
    }
  });

repairCommand
  .command('superseded-event <id>')
  .description('Show a processed content preview of a superseded event and its replacement ID')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .action(async (id, options) => {
    const projectPath = path.resolve(options.project ?? process.cwd());
    const projectHash = hashProjectPath(projectPath);
    const storagePath = getProjectStoragePath(projectPath);
    const dbPath = path.join(storagePath, 'events.sqlite');
    if (!fs.existsSync(dbPath)) {
      console.error('No accessible project memory store');
      process.exitCode = 1;
      return;
    }
    const store = openPreviewableStore(storagePath, true);
    try {
      const history = await store.getSupersededEvent(projectHash, id);
      if (!history) {
        console.error('Superseded event not found in this project');
        process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify({
        id: history.event.id,
        supersededBy: history.supersededBy,
        contentPreview: sanitizeOperationString(history.event.content, 4000)
      }, null, 2));
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    } finally {
      await store.close();
    }
  });

repairCommand
  .command('backfill-trace-items')
  .description('Backfill typed retrieval trace items (event/lesson/rule/core) for legacy traces (dry-run by default)')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--apply', 'Write the typed items (default is a dry-run preview)')
  .option('--limit <count>', 'Maximum traces to process (default 1000)')
  .option('--since <iso>', 'Only traces created at or after this ISO timestamp')
  .action(async (options) => {
    try {
      const backfillOptions = resolveBackfillTraceItemsOptions(options);
      const storagePath = getProjectStoragePath(backfillOptions.projectPath);
      const dbPath = path.join(storagePath, 'events.sqlite');

      if (!fs.existsSync(dbPath)) {
        console.log(formatBackfillTraceItemsResult({
          dryRun: backfillOptions.dryRun,
          scannedTraces: 0,
          tracesWithItems: 0,
          writtenItems: 0,
          byKind: { event: 0, lesson: 0, rule: 0, core: 0, unknown: 0 },
          unresolved: 0,
          ambiguous: 0
        }));
        return;
      }

      // A dry run reads a copy of the store, so previewing the backfill cannot
      // modify anything (specs R1).
      const store = openPreviewableStore(storagePath, backfillOptions.dryRun);
      try {
        const result = await store.backfillRetrievalTraceItems({
          dryRun: backfillOptions.dryRun,
          limit: backfillOptions.limit,
          since: backfillOptions.since
        });
        console.log(formatBackfillTraceItemsResult(result));
      } finally {
        await store.close().catch(() => undefined);
      }
    } catch (error) {
      console.error(formatPreviewableCommandFailure('Backfill trace items failed', error));
      process.exit(1);
    }
  });

repairCommand
  .command('redact-credentials')
  .description('Redact credentials already stored in SQLite, the markdown mirror and vectors (dry-run by default)')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--apply', 'Write the redactions (default is a dry-run preview)')
  .action(async (options) => {
    try {
      const projectPath: string = options.project ?? process.cwd();
      const dryRun = options.apply !== true;
      const storagePath = getProjectStoragePath(projectPath);
      const dbPath = path.join(storagePath, 'events.sqlite');

      if (!fs.existsSync(dbPath)) {
        console.log(formatRedactionPlan({
          dryRun, rowChanges: [], fileChanges: [],
          affectedEventIds: [], vectorsDeleted: 0, embeddingsRequeued: 0
        }));
        return;
      }

      const store = openPreviewableStore(storagePath, dryRun);
      try {
        await store.initialize();
        const db = store.getDatabase();
        if (dryRun) {
          const { rowChanges, affectedEventIds } = planSqliteRedaction(db);
          const fileChanges = planMarkdownRedaction(storagePath, { apply: false });
          console.log(formatRedactionPlan({
            dryRun, rowChanges, fileChanges, affectedEventIds, vectorsDeleted: 0, embeddingsRequeued: 0
          }));
          return;
        }

        // Lance rows cannot be edited in place, so the stale vectors are
        // dropped and the redacted content is queued for re-embedding.
        let vectorStore: VectorStore | undefined;
        const plan = await applyCredentialRedaction(db, storagePath, {
          actor: 'cli',
          deleteEventVectors: (eventIds) =>
            (vectorStore ??= new VectorStore(path.join(storagePath, 'vectors'))).deleteEvents(eventIds)
        });
        console.log(formatRedactionPlan(plan));
        process.exitCode = credentialRedactionExitCode(plan);
      } finally {
        await store.close().catch(() => undefined);
      }
    } catch (error) {
      console.error(formatPreviewableCommandFailure('Redact credentials failed', error));
      process.exit(1);
    }
  });

/**
 * Internal command: SessionStart spawns this detached (see session-start.ts)
 * so the one-time tool_observation vector cleanup runs out-of-process,
 * isolated from the hook's own DB handles and 30s watchdog. Also safe and
 * idempotent to run manually — the flag check makes repeat invocations a
 * fast no-op once healed.
 */
repairCommand
  .command('auto-heal-tool-observation-vectors')
  .description('Internal: self-triggered one-time cleanup of already-embedded tool_observation vectors')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--lock-path <path>', 'Override auto-heal lock path (advanced)')
  .action(async (options) => {
    let store: SQLiteEventStore | undefined;
    let workerLock: WorkerLock | undefined;

    try {
      const healOptions = resolveAutoHealToolObservationVectorsOptions(options);
      const storagePath = getProjectStoragePath(healOptions.projectPath);
      const dbPath = path.join(storagePath, 'events.sqlite');

      if (!fs.existsSync(dbPath)) {
        console.log(formatAutoHealToolObservationVectorsResult({ status: 'no-store' }));
        return;
      }

      const lockPath = healOptions.lockPath ?? path.join(storagePath, 'auto-heal.lock');
      workerLock = new WorkerLock(lockPath);
      const lockResult = workerLock.acquire();
      if (!lockResult.acquired) {
        console.log(formatAutoHealToolObservationVectorsResult({ status: 'lock-busy' }));
        workerLock = undefined;
        return;
      }

      store = new SQLiteEventStore(dbPath);
      if (!(await needsToolObservationVectorAutoHeal(store))) {
        console.log(formatAutoHealToolObservationVectorsResult({ status: 'already-healed' }));
        return;
      }

      const vectorStore = new VectorStore(path.join(storagePath, 'vectors'));
      const result = await runToolObservationVectorAutoHeal(store, vectorStore);
      console.log(formatAutoHealToolObservationVectorsResult({ status: 'healed', result }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Auto-heal tool_observation vectors failed: ${message}`);
      process.exitCode = 1;
    } finally {
      if (store) await store.close().catch(() => undefined);
      if (workerLock) workerLock.release();
    }
  });

const actorsCommand = program
  .command('actors')
  .description('Inspect and repair Perspective Memory actors and session memberships');

actorsCommand
  .command('repair')
  .description('Backfill Perspective Memory actors and session actor memberships from existing events')
  .requiredOption('-p, --project <path>', 'Project path')
  .option('--session-id <id>', 'Restrict backfill to a single session')
  .option('--limit <count>', 'Maximum events to scan', '10000')
  .option('--sample-limit <count>', 'Maximum privacy-safe samples to include', '10')
  .option('--dry-run', 'Inspect without mutating actors or session memberships')
  .option('--apply', 'Apply actor and membership backfill (default is dry-run)')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    if (options.apply && options.dryRun) {
      throw new Error('actors repair accepts either --apply or --dry-run, not both');
    }
    const context = resolveOperationProject(options.project);
    const dryRun = options.apply !== true;
    const backfillOptions = {
      projectHash: context.projectHash,
      dryRun,
      sessionId: optionalOperationOption(options.sessionId),
      limit: parseOperationLimit(options.limit, 10000, 1, 100000),
      sampleLimit: parseOperationLimit(options.sampleLimit, 10, 0, 100)
    };
    const emptyPayload: PerspectiveSessionActorBackfillResult = {
      dryRun,
      projectHash: context.projectHash,
      scannedEvents: 0,
      scannedSessions: 0,
      existingActors: 0,
      actorsCreated: 0,
      actorsWouldCreate: 0,
      existingMemberships: 0,
      membershipsCreated: 0,
      membershipsWouldCreate: 0,
      samples: []
    };
    const result = dryRun
      ? await withOperationExistingDatabase(context, emptyPayload, ['events', 'memory_actors', 'session_actors'], async (db) => (
        backfillPerspectiveSessionActors(db, backfillOptions)
      ))
      : await withOperationWriteDatabase(context, async (db) => backfillPerspectiveSessionActors(db, backfillOptions));
    writeOperationOutput({ operation: 'actors-repair', ...result }, options);
  }, 'Actors repair'));

/**
 * Memory operation commands - CLI equivalents for MCP operation tools
 */
const facetCommand = program
  .command('facet')
  .description('Query and tag project-scoped memory facets');

facetCommand
  .command('query')
  .description('Query project-scoped memory facets')
  .requiredOption('-p, --project <path>', 'Project path')
  .option('--target-type <type>', 'Facet target type')
  .option('--target-id <id>', 'Facet target id')
  .option('--dimension <dimension>', 'Facet dimension')
  .option('--value <value>', 'Facet value')
  .option('--source <source>', 'Facet source')
  .option('--limit <count>', 'Maximum facets to return', '50')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    const context = resolveOperationProject(options.project);
    const query = parseFacetQuery(omitUndefinedRecord({
      projectHash: context.projectHash,
      targetType: optionalOperationOption(options.targetType),
      targetId: optionalOperationOption(options.targetId),
      dimension: optionalOperationOption(options.dimension),
      value: optionalOperationOption(options.value),
      source: optionalOperationOption(options.source),
      limit: parseOperationLimit(options.limit, 50, 1, 100)
    }));
    const emptyPayload = { operation: 'mem-facet-query', projectHash: context.projectHash, count: 0, facets: [] as unknown[] };
    const payload = await withOperationExistingDatabase(context, emptyPayload, ['memory_facets'], async (db) => {
      const facets = await new FacetRepository(db).query(query);
      return {
        operation: 'mem-facet-query',
        projectHash: context.projectHash,
        count: facets.length,
        facets: facets.map(formatOperationFacet)
      };
    });
    writeOperationOutput(payload, options);
  }, 'Facet query'));

facetCommand
  .command('tag')
  .description('Assign a project-scoped facet; dry-run unless --apply is supplied')
  .requiredOption('-p, --project <path>', 'Project path')
  .requiredOption('--target-type <type>', 'Facet target type')
  .requiredOption('--target-id <id>', 'Facet target id')
  .requiredOption('--dimension <dimension>', 'Facet dimension')
  .requiredOption('--value <value>', 'Facet value')
  .option('--confidence <number>', 'Facet confidence between 0 and 1', '1')
  .option('--source <source>', 'Facet source', 'manual')
  .option('--source-event-ids <ids>', 'Comma-separated source/evidence event ids')
  .option('--actor <actor>', 'Actor for governance audit', 'cml-cli')
  .option('--apply', 'Apply the mutation; omitted means dry-run')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    const context = resolveOperationProject(options.project);
    const input = parseFacetAssignmentInput({
      projectHash: context.projectHash,
      targetType: requiredOperationOption(options.targetType, 'targetType'),
      targetId: sanitizeOperationString(requiredOperationOption(options.targetId, 'targetId'), 120),
      dimension: sanitizeOperationString(requiredOperationOption(options.dimension, 'dimension'), 120),
      value: sanitizeOperationString(requiredOperationOption(options.value, 'value'), 240),
      confidence: parseOperationNumber(options.confidence, 1, 0, 1, 'confidence'),
      source: sanitizeOperationString(optionalOperationOption(options.source) ?? 'manual', 80),
      evidenceEventIds: splitOperationList(options.sourceEventIds, 20),
      actor: sanitizeOperationString(optionalOperationOption(options.actor) ?? 'cml-cli', 120)
    });
    if (!options.apply) {
      writeOperationOutput({ operation: 'mem-facet-tag', projectHash: context.projectHash, dryRun: true, wouldAssign: input }, options);
      return;
    }
    const facet = await withOperationWriteDatabase(context, async (db) => new FacetRepository(db).assign(input));
    writeOperationOutput({
      operation: 'mem-facet-tag',
      projectHash: context.projectHash,
      dryRun: false,
      facet: formatOperationFacet(facet)
    }, options);
  }, 'Facet tag'));

const actionCommand = program
  .command('action')
  .description('List and update project-scoped memory actions');

actionCommand
  .command('list')
  .description('List project-scoped memory actions')
  .requiredOption('-p, --project <path>', 'Project path')
  .option('--status <status>', 'Filter by action status')
  .option('--include-terminal', 'Include terminal statuses such as done/cancelled')
  .option('--limit <count>', 'Maximum actions to return', '50')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    const context = resolveOperationProject(options.project);
    const listInput = ListActionsInputSchema.parse(omitUndefinedRecord({
      projectHash: context.projectHash,
      status: optionalOperationOption(options.status),
      includeTerminal: Boolean(options.includeTerminal),
      limit: parseOperationLimit(options.limit, 50, 1, 100)
    }));
    const emptyPayload = { operation: 'mem-action-list', projectHash: context.projectHash, count: 0, actions: [] as unknown[] };
    const payload = await withOperationExistingDatabase(context, emptyPayload, ['memory_actions'], async (db) => {
      const actions = await new ActionRepository(db).list(listInput);
      return {
        operation: 'mem-action-list',
        projectHash: context.projectHash,
        count: actions.length,
        actions: actions.map(formatOperationAction)
      };
    });
    writeOperationOutput(payload, options);
  }, 'Action list'));

actionCommand
  .command('update')
  .description('Update a project-scoped memory action; dry-run unless --apply is supplied')
  .requiredOption('-p, --project <path>', 'Project path')
  .requiredOption('--action-id <id>', 'Action id to update')
  .requiredOption('--status <status>', 'Next action status')
  .option('--note <note>', 'Governance audit note')
  .option('--source-event-ids <ids>', 'Comma-separated source/evidence event ids')
  .option('--actor <actor>', 'Actor for governance audit', 'cml-cli')
  .option('--apply', 'Apply the mutation; omitted means dry-run')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    const context = resolveOperationProject(options.project);
    const sourceEventIds = splitOperationList(options.sourceEventIds, 20);
    const note = optionalOperationOption(options.note);
    const input = UpdateActionInputSchema.parse(omitUndefinedRecord({
      actionId: requiredOperationOption(options.actionId, 'actionId'),
      projectHash: context.projectHash,
      status: requiredOperationOption(options.status, 'status'),
      actor: sanitizeOperationString(optionalOperationOption(options.actor) ?? 'cml-cli', 120),
      sourceEventIds: sourceEventIds.length > 0 ? sourceEventIds : undefined,
      note: note ? sanitizeOperationString(note, 500) : undefined
    }));
    if (!options.apply) {
      writeOperationOutput({ operation: 'mem-action-update', projectHash: context.projectHash, dryRun: true, wouldUpdate: input }, options);
      return;
    }
    const action = await withOperationWriteDatabase(context, async (db) => new ActionRepository(db).update(input));
    writeOperationOutput({
      operation: 'mem-action-update',
      projectHash: context.projectHash,
      dryRun: false,
      action: formatOperationAction(action)
    }, options);
  }, 'Action update'));

program
  .command('frontier')
  .description('Rank the project-scoped operational action frontier')
  .requiredOption('-p, --project <path>', 'Project path')
  .option('--include-blocked', 'Do not penalize blocked actions')
  .option('--limit <count>', 'Maximum frontier items to return', '50')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    const context = resolveOperationProject(options.project);
    const rankInput = {
      projectHash: context.projectHash,
      includeBlocked: Boolean(options.includeBlocked),
      limit: parseOperationLimit(options.limit, 50, 1, 100)
    };
    const emptyPayload = { operation: 'mem-frontier', projectHash: context.projectHash, count: 0, frontier: [] as unknown[] };
    const payload = await withOperationExistingDatabase(
      context,
      emptyPayload,
      ['memory_actions', 'memory_action_edges', 'memory_leases', 'memory_facets'],
      async (db) => {
        const frontier = await new FrontierService(db).rank(rankInput);
        return {
          operation: 'mem-frontier',
          projectHash: context.projectHash,
          count: frontier.length,
          frontier: frontier.map(formatOperationFrontierItem)
        };
      }
    );
    writeOperationOutput(payload, options);
  }, 'Frontier'));

const checkpointCommand = program
  .command('checkpoint')
  .description('Create and list project-scoped memory checkpoints');

checkpointCommand
  .command('create')
  .description('Create an action/session checkpoint; dry-run unless --apply is supplied')
  .requiredOption('-p, --project <path>', 'Project path')
  .requiredOption('--target-type <type>', 'Checkpoint target type: action or session')
  .requiredOption('--target-id <id>', 'Checkpoint target id')
  .requiredOption('--label <label>', 'Checkpoint label')
  .option('--state-json <json>', 'Checkpoint state JSON object')
  .option('--source-event-ids <ids>', 'Comma-separated source/evidence event ids')
  .option('--actor <actor>', 'Actor for governance audit', 'cml-cli')
  .option('--apply', 'Apply the mutation; omitted means dry-run')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    const context = resolveOperationProject(options.project);
    const targetType = requiredOperationOption(options.targetType, 'targetType');
    if (targetType !== 'action' && targetType !== 'session') {
      throw new Error('targetType must be action or session');
    }
    const targetId = sanitizeOperationString(requiredOperationOption(options.targetId, 'targetId'), 120);
    const label = sanitizeOperationString(requiredOperationOption(options.label, 'label'), 240);
    const input = CreateCheckpointInputSchema.parse(omitUndefinedRecord({
      projectHash: context.projectHash,
      actionId: targetType === 'action' ? targetId : undefined,
      sessionId: targetType === 'session' ? targetId : undefined,
      title: label,
      summary: label,
      stateJson: parseOperationStateJson(options.stateJson),
      sourceEventIds: splitOperationList(options.sourceEventIds, 20),
      actor: sanitizeOperationString(optionalOperationOption(options.actor) ?? 'cml-cli', 120)
    }));
    if (!options.apply) {
      writeOperationOutput({ operation: 'mem-checkpoint-create', projectHash: context.projectHash, dryRun: true, wouldCreate: input }, options);
      return;
    }
    const checkpoint = await withOperationWriteDatabase(context, async (db) => new CheckpointRepository(db).create(input));
    writeOperationOutput({
      operation: 'mem-checkpoint-create',
      projectHash: context.projectHash,
      dryRun: false,
      checkpoint: formatOperationCheckpoint(checkpoint)
    }, options);
  }, 'Checkpoint create'));

checkpointCommand
  .command('list')
  .description('List project-scoped memory checkpoints')
  .requiredOption('-p, --project <path>', 'Project path')
  .option('--target-type <type>', 'Checkpoint target type: action or session')
  .option('--target-id <id>', 'Checkpoint target id')
  .option('--limit <count>', 'Maximum checkpoints to return', '50')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    const context = resolveOperationProject(options.project);
    const targetType = optionalOperationOption(options.targetType);
    const targetId = optionalOperationOption(options.targetId);
    const listInputDraft: Record<string, unknown> = { projectHash: context.projectHash, limit: parseOperationLimit(options.limit, 50, 1, 100) };
    if (targetType || targetId) {
      if (targetType !== 'action' && targetType !== 'session') {
        throw new Error('targetType must be action or session when targetId is provided');
      }
      if (!targetId) throw new Error('targetId is required when targetType is provided');
      if (targetType === 'action') listInputDraft.actionId = targetId;
      if (targetType === 'session') listInputDraft.sessionId = targetId;
    }
    const listInput = ListCheckpointsInputSchema.parse(listInputDraft);
    const emptyPayload = { operation: 'mem-checkpoint-list', projectHash: context.projectHash, count: 0, checkpoints: [] as unknown[] };
    const payload = await withOperationExistingDatabase(context, emptyPayload, ['memory_checkpoints'], async (db) => {
      const checkpoints = await new CheckpointRepository(db).list(listInput);
      return {
        operation: 'mem-checkpoint-list',
        projectHash: context.projectHash,
        count: checkpoints.length,
        checkpoints: checkpoints.map(formatOperationCheckpoint)
      };
    });
    writeOperationOutput(payload, options);
  }, 'Checkpoint list'));

const lessonCommand = program
  .command('lesson')
  .description('Capture and list curated project-scoped lessons');

lessonCommand
  .command('add')
  .description('Save a reviewed lesson; dry-run unless --apply is supplied')
  .requiredOption('-p, --project <path>', 'Project path')
  .requiredOption('--name <name>', 'Short stable lesson name')
  .requiredOption('--trigger <trigger>', 'When to apply this lesson')
  .requiredOption('--steps <steps>', 'Comma-separated ordered steps')
  .option('--confidence <number>', 'Confidence between 0 and 1', '1')
  .option('--source-session-ids <ids>', 'Comma-separated safe source session refs')
  .option('--source-event-ids <ids>', 'Comma-separated existing project event refs')
  .option('--failure-modes <items>', 'Comma-separated failure-mode reminders')
  .option('--no-skill-candidate', 'Do not mark this lesson as a skill/runbook candidate')
  .option('--actor <actor>', 'Actor for governance audit', 'cml-cli')
  .option('--apply', 'Persist the curated lesson; omitted means dry-run')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    const context = resolveLessonProject(options.project);
    const input = {
      projectHash: context.projectHash,
      actor: requiredOperationOption(options.actor, 'actor'),
      name: requiredOperationOption(options.name, 'name'),
      trigger: requiredOperationOption(options.trigger, 'trigger'),
      steps: splitCuratedOperationList(options.steps, 100),
      confidence: parseOperationNumber(options.confidence, 1, 0, 1, 'confidence'),
      sourceSessionIds: splitCuratedOperationList(options.sourceSessionIds, 100),
      sourceEventIds: splitCuratedOperationList(options.sourceEventIds, 100),
      failureModes: splitCuratedOperationList(options.failureModes, 100),
      skillCandidate: options.skillCandidate !== false
    };
    if (input.steps.length === 0) throw new Error('steps must contain at least one item');
    if (!options.apply) {
      writeOperationOutput({ operation: 'mem-lesson-save', projectHash: context.projectHash, dryRun: true, wouldSave: input }, options);
      return;
    }
    const lesson = await withOperationWriteDatabase(context, async (db) => new LessonService(db, { memoryProjectHash: context.memoryProjectHash }).saveCurated(input));
    writeOperationOutput({
      operation: 'mem-lesson-save',
      projectHash: context.projectHash,
      dryRun: false,
      lesson: formatOperationLesson(lesson)
    }, options);
  }, 'Lesson add'));

lessonCommand
  .command('list')
  .description('List project-scoped curated and derived lessons')
  .requiredOption('-p, --project <path>', 'Project path')
  .option('--curated-only', 'Only return explicitly curated lessons')
  .option('--limit <count>', 'Maximum lessons to return', '50')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    const context = resolveLessonProject(options.project);
    const emptyPayload = { operation: 'mem-lesson-list', projectHash: context.projectHash, count: 0, lessons: [] as unknown[] };
    const payload = await withOperationExistingDatabase(context, emptyPayload, ['memory_lessons'], async (db) => {
      const lessons = await new LessonRepository(db).list({
        projectHash: context.projectHash,
        limit: parseOperationLimit(options.limit, 50, 1, 100)
      });
      const filtered = options.curatedOnly ? lessons.filter((lesson) => lesson.sourceClass === 'curated') : lessons;
      return {
        operation: 'mem-lesson-list',
        projectHash: context.projectHash,
        count: filtered.length,
        ...describeUnassignedLessons(db, context),
        lessons: filtered.map(formatOperationLesson)
      };
    });
    writeOperationOutput(payload, options);
  }, 'Lesson list'));

lessonCommand
  .command('show <lesson>')
  .description('Print one lesson with its steps, by name or lesson id')
  .option('-p, --project <path>', 'Project path (default: current directory)')
  .action((selector: string, options) => runOperationCli(async () => {
    const context = resolveLessonProject(options.project);
    const base = { operation: 'mem-lesson-get', projectHash: context.projectHash };
    const payload = await withOperationExistingDatabase(context, { ...base, found: false }, ['memory_lessons'], async (db) => {
      const repository = new LessonRepository(db);
      const lesson = repository.getByProjectAndName(context.projectHash, selector) ?? repository.get(selector);
      if (!lesson || lesson.projectHash !== context.projectHash) return { ...base, found: false };
      // The same read permission mem-lesson-get asks for.
      const access = new CanonicalMemoryAccessService(db);
      if (access.mode !== 'legacy' && !access.check({
        projectHash: context.memoryProjectHash, canonicalType: 'lesson', canonicalId: lesson.lessonId,
        requesterActorId: resolveCanonicalMemoryActorId(undefined), permission: 'read'
      }).allowed) return { ...base, found: false };
      const { lessonId, revision, name, trigger, steps, failureModes, validation, scope, reconsiderWhen, validVersions, recallEnabled } = lesson;
      return {
        ...base, found: true,
        // The shared output limits below keep 25 items per list.
        ...([steps, failureModes, validation].some((list) => list.length > 25) ? { truncated: true } : {}),
        lesson: { lessonId, revision, name, trigger, steps, failureModes, validation, scope, reconsiderWhen, validVersions, recallEnabled }
      };
    });
    // Its steps are followed as written, so their paths and URLs stay (as in mem-lesson-get).
    writeOperationOutput(payload, { json: true }, true);
  }, 'Lesson show'));

lessonCommand
  .command('consolidate')
  .description('Replace reviewed lessons with approved runbooks (absorbed lessons are switched off, not deleted); dry-run unless --apply')
  .requiredOption('-p, --project <path>', 'Project path')
  .requiredOption('--drafts <file>', 'Approved runbook drafts JSON: {"runbooks":[{lessonId,name,trigger,steps,failureModes,validation,scope,reconsiderWhen,absorbs:[{lessonId,revision}]}]}')
  .option('--actor <actor>', 'Actor for governance audit', 'cml-cli')
  .option('--apply', 'Apply all drafts in one transaction; omitted means dry-run')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    const context = resolveLessonProject(options.project);
    const drafts = parseConsolidationDrafts(JSON.parse(fs.readFileSync(options.drafts, 'utf-8')));
    const actor = requiredOperationOption(options.actor, 'actor');
    const base = { operation: 'lesson-consolidate', projectHash: context.projectHash };
    // The preview reads the store as it is; only --apply opens it for writing (and migrates it).
    const payload = options.apply
      ? await withOperationWriteDatabase(context, async (db) => ({ ...base, dryRun: false, ...applyRunbookConsolidation(db, context.projectHash, drafts, actor) }))
      : await withOperationExistingDatabase(context, { ...base, dryRun: true, runbooks: [], problems: ['this project has no lesson store'] }, ['memory_lessons'],
        async (db) => ({ ...base, dryRun: true, ...planRunbookConsolidation(db, context.projectHash, drafts) }));
    writeOperationOutput(payload, options);
  }, 'Lesson consolidate'));

lessonCommand
  .command('revert-consolidation')
  .description('Switch a runbook\'s absorbed lessons back on and the runbook off; dry-run unless --apply')
  .requiredOption('-p, --project <path>', 'Project path')
  .requiredOption('--runbook <lessonId>', 'Runbook lesson id')
  .option('--actor <actor>', 'Actor for governance audit', 'cml-cli')
  .option('--apply', 'Apply the revert; omitted means dry-run')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    const context = resolveLessonProject(options.project);
    const runbookId = requiredOperationOption(options.runbook, 'runbook');
    const actor = requiredOperationOption(options.actor, 'actor');
    const base = { operation: 'lesson-revert-consolidation', projectHash: context.projectHash };
    const payload = options.apply
      ? await withOperationWriteDatabase(context, async (db) => ({ ...base, dryRun: false, ...revertRunbookConsolidation(db, context.projectHash, runbookId, actor) }))
      : await withOperationExistingDatabase(context, null, ['memory_lessons'], async (db) => ({ ...base, dryRun: true, ...planRunbookRevert(db, context.projectHash, runbookId) }));
    if (!payload) throw new Error(`lesson ${runbookId} is not a runbook in this project`);
    writeOperationOutput(payload, options);
  }, 'Lesson revert consolidation'));

/** Says so when the marker directory still holds lessons that this project no longer receives. */
function describeUnassignedLessons(db: SQLiteDatabase, context: { projectHash: string; memoryProjectHash: string }) {
  if (context.projectHash === context.memoryProjectHash) return {};
  const count = countLessons(db, context.memoryProjectHash);
  return count === 0 ? {} : {
    unassignedLessons: {
      count,
      note: 'The .claude-memory-root directory holds these lessons and no project below it receives them. '
        + 'List them with `lesson list -p <that directory>`, then move the ones of this project with `lesson move`.'
    }
  };
}

lessonCommand
  .command('move')
  .description('Move lessons held by the .claude-memory-root directory to the project below it that they belong to; dry-run unless --apply')
  .requiredOption('-p, --project <path>', 'Project that receives the lessons')
  .requiredOption('--lesson <selector...>', 'Lesson id or exact name to move (repeatable)')
  .option('--actor <actor>', 'Actor for governance audit', 'cml-cli')
  .option('--apply', 'Move the lessons in one transaction; omitted means dry-run')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    const context = resolveLessonProject(options.project);
    if (context.projectHash === context.memoryProjectHash) {
      throw new Error('this project is not below a .claude-memory-root directory, so there are no lessons to move to it');
    }
    const actor = requiredOperationOption(options.actor, 'actor');
    const scope = { from: context.memoryProjectHash, to: context.projectHash };
    // The preview reads the store as it is; only --apply opens it for writing (and migrates it).
    const plan = options.apply
      ? await withOperationWriteDatabase(context, async (db) => {
        const planned = planLessonMove(db, scope, options.lesson);
        applyLessonMove(db, scope, planned, actor);
        return planned;
      })
      : await withOperationExistingDatabase(context, null, ['memory_lessons'], async (db) => planLessonMove(db, scope, options.lesson));
    if (!plan) throw new Error('this project has no lesson store');
    if (plan.entries.some(({ action }) => action !== 'move')) process.exitCode = LESSON_SHARE_INCOMPLETE_EXIT_CODE;
    writeOperationOutput({
      operation: 'lesson-move',
      projectHash: context.projectHash,
      dryRun: !options.apply,
      counts: countActions(plan.entries),
      entries: plan.entries
    }, options);
  }, 'Lesson move'));

function resolveLessonShareDir(context: OperationProjectContext, dir: string | undefined): { dir: string; displayDir: string } {
  const resolved = path.resolve(context.projectPath, dir ?? DEFAULT_LESSON_SHARE_DIR);
  // Reported relative to the project so the output never carries a local absolute path.
  return { dir: resolved, displayDir: path.relative(context.projectPath, resolved) || '.' };
}

/** Exit status 2 when some entries were not applied (conflict, invalid, rejected); the rest still were. */
const LESSON_SHARE_INCOMPLETE_EXIT_CODE = 2;
function markIncompleteLessonShare(entries: ReadonlyArray<{ action: string }>): void {
  if (entries.some(({ action }) => action === 'conflict' || action === 'invalid' || action === 'rejected')) {
    process.exitCode = LESSON_SHARE_INCOMPLETE_EXIT_CODE;
  }
}

lessonCommand
  .command('export')
  .description('Write selected lessons as one JSON file each for review and git; dry-run unless --apply')
  .requiredOption('-p, --project <path>', 'Project path')
  .option('--lesson <selector...>', 'Lesson id, exact name, or shared id to export (repeatable)')
  .option('--all-curated', 'Export every recall-enabled curated or imported lesson')
  .option('--dir <path>', `Export directory, relative to the project (default ${DEFAULT_LESSON_SHARE_DIR})`)
  .option('--prune', 'Also remove unselected files that are valid lesson exports (listed as remove in the preview)')
  .option('--apply', 'Write the files; omitted means dry-run')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    const context = resolveLessonProject(options.project);
    const selectors: string[] = Array.isArray(options.lesson) ? options.lesson : [];
    if (selectors.length === 0 && !options.allCurated) throw new Error('select lessons with --lesson or --all-curated');
    const { dir, displayDir } = resolveLessonShareDir(context, options.dir);
    const plan = await withOperationExistingDatabase(context, null, ['memory_lessons'], async (db) =>
      planLessonExport(await selectLessonsForExport(db, context.projectHash, { selectors, allCurated: Boolean(options.allCurated) }), dir, { prune: Boolean(options.prune), root: context.projectPath }));
    if (!plan) throw new Error('this project has no lesson store');
    if (options.apply) applyLessonExport(plan, dir, context.projectPath);
    markIncompleteLessonShare(plan.entries);
    writeOperationOutput({
      operation: 'lesson-export',
      projectHash: context.projectHash,
      dryRun: !options.apply,
      dir: displayDir,
      counts: countActions(plan.entries),
      entries: plan.entries
    }, options);
  }, 'Lesson export'));

lessonCommand
  .command('import')
  .description('Import lesson files from an export directory as imported lessons; dry-run unless --apply')
  .requiredOption('-p, --project <path>', 'Project path')
  .option('--dir <path>', `Lesson directory, relative to the project (default ${DEFAULT_LESSON_SHARE_DIR})`)
  .option('--actor <actor>', 'Actor for governance audit', 'cml-cli')
  .option('--apply', 'Write adds and updates in one transaction; omitted means dry-run')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => runOperationCli(async () => {
    const context = resolveLessonProject(options.project);
    const actor = requiredOperationOption(options.actor, 'actor');
    const { dir, displayDir } = resolveLessonShareDir(context, options.dir);
    // The preview reads the store as it is; only --apply opens it for writing (and migrates it).
    const plan = options.apply
      ? await withOperationWriteDatabase(context, async (db) => {
        const planned = planLessonImport(db, context.projectHash, dir, context.projectPath);
        applyLessonImport(db, context.projectHash, planned, actor);
        return planned;
      })
      : await withOperationExistingDatabase(context, null, ['memory_lessons'], async (db) => planLessonImport(db, context.projectHash, dir, context.projectPath))
        ?? planLessonImport(null, context.projectHash, dir, context.projectPath);
    markIncompleteLessonShare(plan.entries);
    writeOperationOutput({
      operation: 'lesson-import',
      projectHash: context.projectHash,
      dryRun: !options.apply,
      dir: displayDir,
      counts: countActions(plan.entries),
      entries: plan.entries
    }, options);
  }, 'Lesson import'));

/**
 * Retention command - dry-run lifecycle audits for project-scoped memory
 */
const auditCommand = program
  .command('audit')
  .description('Read-only per-project memory audit (schema, aliases, denominators, coverage)')
  .option('--classify <assignments...>', 'Explicit HASH=production|test|unknown labels; default unknown')
  .option('--since <iso>', 'Window start (inclusive, ISO timestamp)')
  .option('--until <iso>', 'Window end (exclusive, ISO timestamp)')
  .option('--all-projects', 'Audit every store under the memory root (default: this project only)')
  .option('--read-only', 'Documents the contract; this command has no writing mode', true)
  .option('--format <format>', 'json | markdown (default markdown)')
  .option('-p, --project <path>', 'Project path when not using --all-projects (defaults to cwd)')
  .action((options) => {
    try {
      const resolved = resolveMemoryAuditOptions(options);
      const report = buildMemoryAuditReport({
        since: resolved.since,
        until: resolved.until,
        allProjects: resolved.allProjects,
        projectPath: resolved.projectPath,
        projectClasses: resolved.projectClasses
      });
      console.log(resolved.format === 'json'
        ? JSON.stringify(report, null, 2)
        : formatMemoryAuditMarkdown(report));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Memory audit failed: ${message}`);
      process.exit(1);
    }
  });

auditCommand
  .command('economics')
  .description('Read-only totals of follow-up requests and token flow on this machine (default: the last 14 days)')
  .option('--since <iso>', 'Window start (inclusive, ISO timestamp)')
  .option('--until <iso>', 'Window end (exclusive, ISO timestamp)')
  .option('--format <format>', 'json | markdown (default markdown)')
  .action(async function (this: Command) {
    try {
      // `audit` has these options too, so it is the one that parsed them.
      const options = this.optsWithGlobals<MemoryAuditCommandOptions>();
      if (options.project !== undefined || options.allProjects || options.classify) {
        throw new Error('audit economics covers the whole machine; it takes no --project, --all-projects or --classify');
      }
      const { since, until, format } = resolveMemoryAuditOptions(options);
      const report = await buildEconomicsReport({ since, until });
      console.log(format === 'json' ? JSON.stringify(report, null, 2) : formatEconomicsMarkdown(report));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Economics audit failed: ${message}`);
      process.exit(1);
    }
  });

auditCommand
  .command('repeats')
  .description('Instructions typed in several conversations: identical step instructions, or with --ai rules repeated in different words')
  .option('--since <iso>', 'Window start (inclusive, ISO timestamp)')
  .option('--until <iso>', 'Window end (exclusive, ISO timestamp)')
  .option('--min-conversations <n>', 'Conversations an instruction must appear in (default 3; not with --ai)')
  .option('--format <format>', 'json | markdown (default markdown)')
  .option('--ai', 'Send what you typed in --project (default: this folder), secrets masked, to your local claude and list the rules it finds')
  .option('--with-project <paths...>', 'More projects to read together with --ai')
  .option('--instructions <files...>', 'Instructions kept outside CLAUDE.md and AGENTS.md, so --ai can tell which rules you already have')
  .option('--model <model>', `Model for --ai (default ${DEFAULT_RULES_MODEL})`)
  .option('--add <numbers>', 'Add these rules of the last --ai run, such as 1,3, to the file named by --to')
  .option('--to <file>', 'Instruction file --add writes to')
  .action(async function (this: Command) {
    try {
      const options = this.optsWithGlobals<MemoryAuditCommandOptions & {
        minConversations?: string; ai?: boolean; withProject?: string[]; instructions?: string[]; model?: string; add?: string; to?: string;
      }>();
      if (options.add !== undefined) {
        if (!options.to) throw new Error('--add needs --to <file>, the instruction file to add the rules to');
        const numbers = options.add.split(',').map(Number);
        if (!numbers.every((number) => Number.isInteger(number) && number > 0)) throw new Error('--add takes rule numbers such as 1,3');
        const result = addRepeatedRules({ numbers, file: options.to.replace(/^~(?=\/)/, os.homedir()) });
        for (const rule of result.added) console.log(`Added to ${options.to}: ${rule}`);
        for (const rule of result.present) console.log(`Already in ${options.to}: ${rule}`);
        return;
      }
      if (options.ai) {
        if (options.minConversations !== undefined) throw new Error('--min-conversations does not apply to --ai, which lists what came back in two or more');
        if (options.allProjects || options.classify) {
          throw new Error('audit repeats --ai sends what you typed to a model, so name the projects with --project and --with-project');
        }
        const { since, until, format, projectPath } = resolveMemoryAuditOptions(options);
        console.error(`Reading what you typed and asking ${options.model ?? DEFAULT_RULES_MODEL}; this takes a few minutes.`);
        const report = await findRepeatedRules({
          projects: [projectPath ?? process.cwd(), ...(options.withProject ?? [])],
          since,
          until,
          instructionFiles: options.instructions,
          ask: askLocalClaude(options.model)
        });
        saveRepeatedRules(report);
        console.log(format === 'json' ? JSON.stringify(report, null, 2) : formatRepeatedRulesMarkdown(report));
        return;
      }
      if (options.withProject || options.instructions || options.model || options.to) {
        throw new Error('--with-project, --instructions and --model go with --ai, and --to goes with --add');
      }
      if (options.project !== undefined || options.allProjects || options.classify) {
        throw new Error('audit repeats covers the whole machine; it takes no --project, --all-projects or --classify');
      }
      const minConversations = options.minConversations === undefined ? undefined : Number(options.minConversations);
      if (minConversations !== undefined && (!Number.isInteger(minConversations) || minConversations < 2)) {
        throw new Error('--min-conversations must be a whole number of at least 2');
      }
      const { since, until, format } = resolveMemoryAuditOptions(options);
      const report = await buildRepeatedInstructionsReport({ since, until, minConversations });
      console.log(format === 'json' ? JSON.stringify(report, null, 2) : formatRepeatedInstructionsMarkdown(report));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Repeats audit failed: ${message}`);
      process.exit(1);
    }
  });

const retrievalCommand = program
  .command('retrieval')
  .description('Read-only retrieval ledger reports (no migration, no writes)');

retrievalCommand
  .command('selections')
  .description('Typed selection totals by memory kind; legacy traces are resolved read-only')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--since <iso>', 'Window start (inclusive, ISO timestamp)')
  .option('--until <iso>', 'Window end (exclusive, ISO timestamp)')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => {
    try {
      const projectPath: string = options.project ?? process.cwd();
      const parseBoundary = (value: string | undefined, flag: string): Date | undefined => {
        if (value === undefined) return undefined;
        const parsed = new Date(value);
        if (Number.isNaN(parsed.getTime())) throw new Error(`${flag} must be an ISO timestamp`);
        return parsed;
      };
      const since = parseBoundary(options.since, '--since');
      const until = parseBoundary(options.until, '--until');
      const storagePath = getProjectStoragePath(projectPath);
      const dbPath = path.join(storagePath, 'events.sqlite');

      const summary = fs.existsSync(dbPath)
        ? (() => {
          // Read-only snapshot: reporting must never create, migrate or write
          // to a user's store (specs R1/R5).
          const db = createSQLiteDatabase(dbPath, {
            readonly: true,
            snapshot: true,
            canonicalMemoryRoot: path.dirname(path.dirname(storagePath)),
            walMode: false
          });
          try {
            return summarizeTypedSelections(db, { since, until });
          } finally {
            sqliteClose(db);
          }
        })()
        : emptyTypedSelectionSummary();

      if (options.json) {
        console.log(JSON.stringify({ projectPath, since: since?.toISOString() ?? null, until: until?.toISOString() ?? null, summary }, null, 2));
        return;
      }
      console.log('Typed retrieval selections');
      console.log(`Window: ${since?.toISOString() ?? 'all'} .. ${until?.toISOString() ?? 'now'}`);
      for (const [kind, count] of Object.entries(summary.byKind)) {
        console.log(`  ${kind}: ${count}`);
      }
      console.log(`Total: ${summary.total}`);
      console.log(`Unresolved: ${summary.unresolved} · Ambiguous: ${summary.ambiguous}`);
      console.log(`Traces: ${summary.typedTraces} typed · ${summary.legacyResolvedTraces} legacy resolved read-only`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Retrieval selections report failed: ${message}`);
      process.exit(1);
    }
  });

retrievalCommand
  .command('reevaluate')
  .description('Bounded re-evaluation of deliveries whose adoption window has closed (dry-run by default)')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--limit <count>', 'Maximum helpfulness rows to revisit (default 200)')
  .option('--apply', 'Write the re-evaluated observations (default reports the pending count only)')
  .action(async (options) => {
    try {
      const projectPath: string = options.project ?? process.cwd();
      const limit = parsePositiveIntegerOption(options.limit, 'limit') ?? 200;
      const storagePath = getProjectStoragePath(projectPath);
      if (!fs.existsSync(path.join(storagePath, 'events.sqlite'))) {
        console.log('No store for this project; nothing to re-evaluate.');
        return;
      }
      const apply = options.apply === true;
      // A bounded, explicitly invoked job — the counterpart to the pass that
      // rides along with the conversation hook. The dry run reads a copy of the
      // store so previewing cannot write (specs R3).
      const store = openPreviewableStore(storagePath, !apply);
      try {
        if (!apply) {
          const pending = await store.countPendingBoundedUsefulness();
          console.log('Bounded usefulness re-evaluation (dry-run)');
          console.log(`Cutoff: ${pending.cutoff}`);
          console.log(`Pending rows: ${pending.pendingRows}`);
          console.log('Re-run with --apply to revisit them.');
          return;
        }
        const result = await store.reevaluateBoundedUsefulness({ limit });
        console.log('Bounded usefulness re-evaluation');
        console.log(`Cutoff: ${result.cutoff}`);
        console.log(`Window: ${result.windowMs}ms`);
        console.log(`Sessions: ${result.sessionsReevaluated} · Rows: ${result.rowsReevaluated}`);
      } finally {
        await store.close().catch(() => undefined);
      }
    } catch (error) {
      console.error(formatPreviewableCommandFailure('Retrieval reevaluate failed', error));
      process.exit(1);
    }
  });

/** operations.json `retention.toolOutput`; off when the file is absent or invalid. */
function loadToolOutputRetentionPolicy() {
  return loadMemoryOperationsConfig()?.retention.toolOutput ?? DISABLED_MEMORY_OPERATIONS_CONFIG.retention.toolOutput;
}

const retentionCommand = program
  .command('retention')
  .description('Audit retention/governance lifecycle state; trim-tool-output is the one subcommand that changes event content');

retentionCommand
  .command('trim-tool-output')
  .description('Trim old tool_observation content to its head and tail (dry-run by default)')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--all-projects', 'Every store under the memory root')
  .option('--older-than-days <days>', 'Age in days (default: operations.json retention.toolOutput.olderThanDays, 90)')
  .option('--apply', 'Trim (needs retention.toolOutput.enabled in operations.json); without it, only preview')
  .option('--json', 'Print machine-readable JSON')
  .action(async (options) => {
    try {
      const resolved = resolveToolOutputRetentionOptions(options, loadToolOutputRetentionPolicy());
      const report = await runToolOutputRetention(resolved);
      console.log(formatToolOutputRetentionReport(report, options.json === true));
      process.exitCode = toolOutputRetentionExitCode(report);
    } catch (error) {
      console.error(formatPreviewableCommandFailure('Trim tool output failed', error));
      process.exitCode = 1;
    }
  });

retentionCommand
  .command('audit')
  .description('Run a dry-run retention audit for project-scoped memories')
  .option('-p, --project <path>', 'Project path (defaults to cwd unless --project-hash is used)')
  .option('--project-hash <hash>', 'Project storage hash for hash-only audit flows')
  .option('--dry-run', 'Dry-run only; accepted for explicitness and enabled by default')
  .option('--limit <count>', 'Maximum event rows to scan', '100')
  .option('--json', 'Print machine-readable JSON')
  .action(async (options) => {
    try {
      const projectPath = options.project !== undefined
        ? options.project
        : (!options.projectHash ? process.cwd() : undefined);
      const auditOptions = resolveRetentionAuditOptions({
        project: projectPath,
        projectHash: options.projectHash,
        dryRun: true,
        limit: options.limit,
        json: options.json
      });
      const projectHash = auditOptions.projectHash ?? hashProjectPath(auditOptions.projectPath!);
      const storagePath = auditOptions.projectPath
        ? getProjectStoragePath(auditOptions.projectPath)
        : resolveProjectStoragePath(projectHash);
      const dbPath = path.join(storagePath, 'events.sqlite');

      if (!fs.existsSync(dbPath)) {
        const emptyReport = emptyRetentionAuditReport(projectHash, auditOptions.limit);
        console.log(formatRetentionAuditReport(emptyReport, { json: auditOptions.json }));
        return;
      }

      const db = createSQLiteDatabase(dbPath, {
        readonly: true,
        snapshot: true,
        canonicalMemoryRoot: path.dirname(path.dirname(storagePath)),
        walMode: false
      });
      try {
        const report = runRetentionAudit(db, {
          projectHash,
          projectPath: auditOptions.projectPath,
          dryRun: true,
          limit: auditOptions.limit
        });
        console.log(formatRetentionAuditReport(report, { json: auditOptions.json }));
      } finally {
        sqliteClose(db);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Retention audit failed: ${message}`);
      process.exit(1);
    }
  });

retentionCommand
  .command('apply-lifecycle')
  .description('Apply audited retention lifecycle marks without deleting canonical events')
  .requiredOption('-p, --project <path>', 'Exact project path')
  .requiredOption('--policy <version>', 'Retention policy version (v1)')
  .requiredOption('--actor <id>', 'Actor recorded in governance audit')
  .requiredOption('--expected-version <number>', 'Expected current lifecycle version')
  .option('--limit <count>', 'Maximum event rows to evaluate', '100')
  .option('--json', 'Print machine-readable JSON')
  .action(async (options) => {
    let workerLock: WorkerLock | undefined;
    try {
      const context = resolveOperationProject(options.project);
      const storeResolution = resolveExistingStore(context.projectPath);
      if (storeResolution.status !== 'existing' || storeResolution.databasePath !== context.dbPath) {
        throw new Error('--project must resolve to an existing valid memory store');
      }
      const expectedVersion = Number(options.expectedVersion);
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
        throw new Error('--expected-version must be a non-negative integer');
      }
      const actor = String(options.actor ?? '').trim();
      if (!actor) throw new Error('--actor is required');
      workerLock = new WorkerLock(path.join(context.storagePath, 'retention-lifecycle.lock'));
      const acquired = workerLock.acquire();
      if (!acquired.acquired) throw new Error('retention lifecycle is busy for this project');
      const memoryRoot = path.dirname(path.dirname(context.storagePath));
      if (!isOwnedStorePath(memoryRoot, context.storagePath, context.dbPath)) {
        throw new Error('retention lifecycle store changed or left canonical memory storage');
      }
      const result = await withOperationWriteDatabase(context, async (db) => applyRetentionLifecycle(db, {
        projectHash: context.projectHash,
        actor,
        policyVersion: String(options.policy),
        expectedLifecycleVersion: expectedVersion,
        limit: parseOperationLimit(options.limit, 100, 1, 10_000)
      }));
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else console.log([
        `Retention lifecycle applied: ${result.projectHash}`,
        `Version: ${result.previousLifecycleVersion} -> ${result.lifecycleVersion}`,
        `Evaluated: ${result.evaluated}`,
        `Written: ${result.written}`,
        `Unchanged: ${result.unchanged}`,
        'Canonical events deleted: 0'
      ].join('\n'));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Retention lifecycle apply failed: ${message}`);
      process.exitCode = 1;
    } finally {
      workerLock?.release();
    }
  });

const cleanupCommand = program
  .command('cleanup')
  .description('Preview or apply bounded cleanup policies for CML-owned state');

cleanupCommand
  .command('ephemeral')
  .description('Preview stale ephemeral runtime/adherence files; apply only when explicit')
  .option('--dry-run', 'Preview only (default)')
  .option('--apply', 'Remove confirmed stale ephemeral files')
  .option('--class <class>', 'runtime, adherence, or all', 'all')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => {
    try {
      if (options.apply && options.dryRun) throw new Error('--apply and --dry-run cannot be combined');
      const report = runEphemeralCleanupCommand(options);
      console.log(formatEphemeralCleanupReport(report, options.json));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Ephemeral cleanup failed: ${message}`);
      process.exitCode = 1;
    }
  });

cleanupCommand
  .command('stores')
  .description('Preview temporary or unattributed project stores; never deletes stores')
  .requiredOption('--classification <class>', 'temp or unattributed')
  .option('--dry-run', 'Preview only (always enabled)')
  .option('--apply', 'Rejected: store deletion is not available')
  .option('--json', 'Print machine-readable JSON')
  .action((options) => {
    try {
      const report = runStoreCleanupPreviewCommand(options);
      console.log(formatStoreCleanupPreviewReport(report, options.json));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Store cleanup preview failed: ${message}`);
      process.exitCode = 1;
    }
  });

/**
 * Mongo Sync command - sync local SQLite events with a shared MongoDB database (optional)
 */
const mongoSyncCommand = program
  .command('mongo-sync')
  .description('Sync events with MongoDB for multi-server collaboration (optional)')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--mongo-uri <uri>', 'MongoDB connection URI (env: CLAUDE_MEMORY_MONGO_URI)')
  .option('--mongo-db <name>', 'MongoDB database name (env: CLAUDE_MEMORY_MONGO_DB)')
  .option('--mongo-project <key>', 'Remote project key (env: CLAUDE_MEMORY_MONGO_PROJECT, default: basename(projectPath))')
  .option('--direction <dir>', 'push|pull|both', 'both')
  .option('--batch-size <n>', 'Batch size', '500')
  .option('--interval <ms>', 'Watch interval ms', '30000')
  .option('--watch', 'Run continuously')
  .option('--process-after-sync', 'Process pending embeddings after pull activity')
  .option('--process-interval <ms>', 'Minimum ms between process runs when --process-after-sync is enabled', '120000')
  .option('--process-lock-path <path>', 'Override process-after-sync lock path (advanced)')
  .option('--lessons', 'Also push approved lessons and queue lessons from other machines for host review (off by default)')
  .action(async (options) => {
    const { projectPath, uri: mongoUri, dbName: mongoDb, projectKey } = resolveMongoSyncTarget(options);
    const direction = String(options.direction || 'both').toLowerCase() as MongoSyncDirection;

    if (!mongoUri || !mongoDb) {
      console.error('\n❌ MongoDB sync is not configured.');
      console.error('   Set --mongo-uri/--mongo-db or env CLAUDE_MEMORY_MONGO_URI/CLAUDE_MEMORY_MONGO_DB.\n');
      process.exit(1);
    }

    if (!['push', 'pull', 'both'].includes(direction)) {
      console.error('\n❌ Invalid --direction. Use: push | pull | both\n');
      process.exit(1);
    }

    const batchSizeParsed = parseInt(options.batchSize, 10);
    const intervalParsed = parseInt(options.interval, 10);
    const batchSize = (Number.isFinite(batchSizeParsed) && batchSizeParsed > 0) ? batchSizeParsed : 500;
    const intervalMs = (Number.isFinite(intervalParsed) && intervalParsed > 0) ? intervalParsed : 30000;
    const processOptions = (() => {
      try {
        return resolveMongoSyncProcessOptions({
          project: projectPath,
          processAfterSync: options.processAfterSync,
          processInterval: options.processInterval,
          processLockPath: options.processLockPath
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[mongo-sync] Failed: ${message}`);
        process.exit(1);
      }
    })();

    const storagePath = getProjectStoragePath(projectPath);
    if (!fs.existsSync(storagePath)) {
      fs.mkdirSync(storagePath, { recursive: true });
    }

    const postProcessor = createMongoSyncPostProcessor(processOptions, {
      log: (message) => process.stdout.write(`${message}\n`)
    });

    const sqliteStore = new SQLiteEventStore(path.join(storagePath, 'events.sqlite'));
    const worker = new MongoSyncWorker(sqliteStore, {
      uri: mongoUri,
      dbName: mongoDb,
      projectKey,
      direction,
      batchSize,
      intervalMs,
      localProject: { hash: hashProjectPath(projectPath), path: projectPath },
      pushLockPath: path.join(storagePath, 'mongo-sync-push.lock'),
      lessons: mongoLessonSyncOptions(options, sqliteStore, hashLessonProjectPath(projectPath), hashProjectPath(projectPath))
    });

    const runOnce = async () => {
      const result = await worker.syncNow();
      process.stdout.write(`${formatMongoSyncRun(new Date().toISOString(), projectKey, result)}\n`);
      await postProcessor.afterSync({ pushed: result.pushed, pulled: result.pulled });
    };

    try {
      if (!options.watch) {
        await runOnce();
        await worker.shutdown();
        sqliteStore.close();
        return;
      }

      console.log(`[mongo-sync] Watch mode started (interval=${intervalMs}ms, project=${projectKey})`);

      const handle = setInterval(() => {
        runOnce().catch((err) => {
          console.error(`[mongo-sync] Sync failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }, intervalMs);

      const shutdown = async () => {
        clearInterval(handle);
        console.log('\n[mongo-sync] Shutting down...');
        try {
          await worker.shutdown();
        } finally {
          sqliteStore.close();
        }
        process.exit(0);
      };

      process.on('SIGINT', () => { void shutdown(); });
      process.on('SIGTERM', () => { void shutdown(); });

      // Run immediately, then keep alive
      await runOnce();
      await new Promise(() => {});
    } catch (error) {
      // The reason only: callers that keep just the tail of the output would be left with stack frames.
      console.error(`[mongo-sync] Failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  });

/**
 * Mongo sync audit - read-only per-instanceId comparison of the local store with MongoDB.
 * Takes the parent's -p/--mongo-uri/--mongo-db/--mongo-project so it checks exactly what mongo-sync syncs.
 */
mongoSyncCommand
  .command('audit')
  .description('Compare local events with MongoDB per source instance and report documents a pull missed (read-only; uses mongo-sync -p/--mongo-uri/--mongo-db/--mongo-project)')
  .option('--json', 'Output as JSON')
  .action(async function (this: Command) {
    const options = this.optsWithGlobals<RawMongoSyncTargetOptions & { json?: boolean }>();
    const outcome = await runMongoSyncAudit(options);
    console.log(formatMongoSyncAuditOutcome(outcome, options.json === true));
    process.exitCode = mongoSyncAuditExitCode(outcome);
  });

/**
 * Render import progress to terminal
 */
function renderProgress(event: ProgressEvent): void {
  switch (event.phase) {
    case 'scan':
      console.log(`  🔍 ${event.message}`);
      break;
    case 'session-start': {
      const pct = Math.round(((event.sessionIndex) / event.totalSessions) * 100);
      const sessionName = path.basename(event.filePath, '.jsonl').slice(0, 8);
      process.stdout.write(
        `\r  📄 [${event.sessionIndex + 1}/${event.totalSessions}] ${pct}% | Session ${sessionName}... `
      );
      break;
    }
    case 'session-progress': {
      process.stdout.write(
        `\r  📄 [${event.sessionIndex + 1}/...] ${event.messagesProcessed} msgs | +${event.imported} imported, ~${event.skipped} skipped `
      );
      break;
    }
    case 'session-done': {
      const imported = event.importedPrompts + event.importedResponses;
      if (imported > 0) {
        process.stdout.write(
          `\r  ✅ [${event.sessionIndex + 1}] +${event.importedPrompts} prompts, +${event.importedResponses} responses${event.skipped > 0 ? `, ~${event.skipped} skipped` : ''}     \n`
        );
      } else if (event.skipped > 0) {
        process.stdout.write(
          `\r  ⏭️  [${event.sessionIndex + 1}] All ${event.skipped} already imported                          \n`
        );
      } else {
        process.stdout.write(
          `\r  ⏭️  [${event.sessionIndex + 1}] Empty session                                              \n`
        );
      }
      break;
    }
    case 'embedding':
      process.stdout.write(
        `\r  🧠 Embeddings: ${event.processed}/${event.total} processed `
      );
      if (event.processed >= event.total) {
        process.stdout.write('\n');
      }
      break;
    case 'done':
      break;
  }
}

function printImportSummary(result: import('../../services/session-history-importer.js').ImportResult, embedCount: number): void {
  console.log('\n┌─────────────────────────────────┐');
  console.log('│       ✅ Import Complete         │');
  console.log('├─────────────────────────────────┤');
  console.log(`│  Sessions processed:  ${String(result.totalSessions).padStart(8)} │`);
  console.log(`│  Total messages:      ${String(result.totalMessages).padStart(8)} │`);
  console.log(`│  Imported prompts:    ${String(result.importedPrompts).padStart(8)} │`);
  console.log(`│  Imported responses:  ${String(result.importedResponses).padStart(8)} │`);
  console.log(`│  Skipped duplicates:  ${String(result.skippedDuplicates).padStart(8)} │`);
  console.log(`│  Embeddings queued:   ${String(embedCount).padStart(8)} │`);
  console.log('└─────────────────────────────────┘');

  if (importExitCode(result) === 1) process.exitCode = 1;

  if (result.errors.length > 0) {
    console.log(`\n⚠️  Errors (${result.errors.length}):`);
    for (const error of result.errors.slice(0, 5)) {
      console.log(`  - ${error}`);
    }
    if (result.errors.length > 5) {
      console.log(`  ... and ${result.errors.length - 5} more`);
    }
  }
}

function sanitizeSegment(input: string | undefined, fallback: string): string {
  const v = (input || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return v || fallback;
}

async function listMarkdownFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const stack = [root];

  while (stack.length > 0) {
    const dir = stack.pop()!;
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile() && e.name.endsWith('.md') && e.name !== '_index.md') out.push(full);
    }
  }

  return out.sort();
}

function deriveNamespaceCategory(sourceRoot: string, filePath: string): { namespace: string; categoryPath: string[] } {
  const rel = path.relative(sourceRoot, filePath);
  const dirSeg = path.dirname(rel).split(path.sep).filter(Boolean);

  if (dirSeg.length >= 2) {
    const namespace = sanitizeSegment(dirSeg[0], 'default');
    const categoryPath = dirSeg.slice(1).map((s) => sanitizeSegment(s, 'uncategorized'));
    return { namespace, categoryPath: categoryPath.length > 0 ? categoryPath : ['uncategorized'] };
  }

  return { namespace: 'default', categoryPath: ['uncategorized'] };
}

function extractImportEvidence(markdown: string): { confidence?: string; sources: string[] } {
  const confidenceMatch = markdown.match(/^-\s*confidence:\s*([^\n]+)/m);
  const sources = markdown
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- source:'))
    .map((line) => line.replace(/^-\s*source:\s*/i, '').trim())
    .filter(Boolean)
    .slice(0, 30);

  return {
    confidence: confidenceMatch ? confidenceMatch[1].trim() : undefined,
    sources
  };
}

/**
 * Organize-import command - import legacy markdown memories into structured mirror
 */
program
  .command('organize-import [sourceDir]')
  .description('Import existing markdown memory files, or bootstrap knowledge docs from codebase/git when markdown is missing')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--session <id>', 'Session id for imported events (default: import:organized)')
  .option('--limit <n>', 'Limit number of files to import')
  .option('--dry-run', 'Preview mapping without writing')
  .option('--bootstrap', 'Force-generate structured markdown from codebase + git history before import')
  .option('--bootstrap-if-empty', 'Auto-bootstrap when source has no markdown files (default: true)', true)
  .option('--no-bootstrap-if-empty', 'Disable auto-bootstrap when source has no markdown files')
  .option('--force-bootstrap', 'Run bootstrap even when markdown files exist')
  .option('--repo <path>', 'Repository root for bootstrap analysis (default: project path)')
  .option('--out <path>', 'Output directory for generated bootstrap markdown (default: <sourceDir>/bootstrap-kb)')
  .option('--since <range>', 'Git history range for bootstrap (default: "180 days ago")')
  .option('--max-commits <n>', 'Max commits to analyze for bootstrap (default: 1000)')
  .option('--incremental', 'Use previous bootstrap manifest as baseline for incremental updates (default: true)', true)
  .option('--no-incremental', 'Disable incremental bootstrap; regenerate full snapshot')
  .action(async (sourceDir: string | undefined, options) => {
    const projectPath = options.project || process.cwd();
    const sessionId = options.session || 'import:organized';
    const sourceRoot = path.resolve(sourceDir || options.out || projectPath);
    const repoPath = path.resolve(options.repo || projectPath);

    if (!fs.existsSync(sourceRoot)) {
      fs.mkdirSync(sourceRoot, { recursive: true });
    }

    const service = getMemoryServiceForProject(projectPath);

    try {
      let activeSourceRoot = sourceRoot;
      let importRoot = sourceRoot;
      let files = await listMarkdownFiles(importRoot);
      const hasMarkdown = files.length > 0;
      const shouldBootstrap = Boolean(options.forceBootstrap || options.bootstrap || (!hasMarkdown && options.bootstrapIfEmpty));

      if (shouldBootstrap) {
        const outDir = path.resolve(options.out || path.join(sourceRoot, 'bootstrap-kb'));
        const since = options.since || '180 days ago';
        const maxCommits = options.maxCommits ? Math.max(1, parseInt(options.maxCommits, 10)) : 1000;

        console.log('\n🧠 Bootstrapping markdown knowledge base...');
        const bootstrap = await bootstrapKnowledgeBase({
          repoPath,
          outDir,
          since,
          maxCommits,
          incremental: options.incremental
        });
        console.log(`  Repo: ${repoPath}`);
        console.log(`  Output: ${bootstrap.outDir}`);
        console.log(`  Files analyzed: ${bootstrap.fileCount}`);
        console.log(`  Commits analyzed: ${bootstrap.commitCount}`);
        console.log(`  Modules: ${bootstrap.moduleCount}`);

        activeSourceRoot = outDir;
        importRoot = outDir;
        files = await listMarkdownFiles(importRoot);
      }

      if (files.length === 0) {
        console.error('\n❌ organize-import found no markdown files to import.\n');
        process.exit(1);
      }

      const limit = options.limit ? Math.max(1, parseInt(options.limit, 10)) : files.length;
      const targets = files.slice(0, limit);

      console.log(`\n📦 organize-import`);
      console.log(`  Source: ${activeSourceRoot}`);
      console.log(`  Project: ${projectPath}`);
      console.log(`  Files: ${targets.length}${targets.length < files.length ? `/${files.length}` : ''}`);
      console.log(`  Dry-run: ${options.dryRun ? 'yes' : 'no'}\n`);

      if (!options.dryRun) {
        await service.initialize();
      }

      let imported = 0;
      let skipped = 0;

      for (const file of targets) {
        const text = await fs.promises.readFile(file, 'utf8');
        if (!text.trim()) {
          skipped += 1;
          continue;
        }

        const { namespace, categoryPath } = deriveNamespaceCategory(activeSourceRoot, file);
        const rel = path.relative(activeSourceRoot, file);
        const evidence = extractImportEvidence(text);

        if (options.dryRun) {
          console.log(`- ${rel} -> namespace=${namespace} category=${categoryPath.join('/')} confidence=${evidence.confidence || 'n/a'} sources=${evidence.sources.length}`);
          continue;
        }

        await service.storeSessionSummary(sessionId, text, {
          namespace,
          categoryPath,
          confidence: evidence.confidence,
          sources: evidence.sources,
          import: {
            sourceFile: rel,
            importedAt: new Date().toISOString(),
            bootstrap: shouldBootstrap === true
          }
        });
        imported += 1;
      }

      if (!options.dryRun) {
        const embed = await service.processPendingEmbeddings();
        await service.shutdown();
        console.log(`\n✅ Imported: ${imported}, skipped-empty: ${skipped}, embeddings: ${embed}\n`);
      } else {
        console.log(`\n✅ Dry-run complete (planned imports: ${targets.length - skipped}, skipped-empty: ${skipped})\n`);
      }
    } catch (error) {
      console.error('\n❌ organize-import failed:', error);
      process.exit(1);
    }
  });

/**
 * Import command - import existing Claude Code sessions
 */
program
  .command('import')
  .description('Import existing Claude Code conversation history')
  .option('-p, --project <path>', 'Import from specific project path')
  .option('-s, --session <file>', 'Import specific session file (JSONL)')
  .option('-a, --all', 'Import all sessions from all projects')
  .option('-l, --limit <number>', 'Limit messages per session')
  .option('--session-limit <number>', 'Limit recent matching sessions to import')
  .option('-f, --force', 'Force reimport: replace the prompts and responses earlier imports of this transcript wrote, with turn_id grouping (events from hooks, summaries, tools and lesson sources are kept; a session --limit could cut short is skipped)')
  .option('--embedding-model <name>', `Embedding model override (default: ${DEFAULT_EMBEDDING_MODEL}, or env CLAUDE_MEMORY_EMBEDDING_MODEL; fallback: ${DEFAULT_EMBEDDING_FALLBACK_MODEL} or env CLAUDE_MEMORY_EMBEDDING_FALLBACK_MODEL)`)
  .option('--lock-path <path>', 'Override vector worker lock path (advanced)')
  .option('-v, --verbose', 'Show detailed progress')
  .action(async (options) => {
    const startTime = Date.now();

    // Determine target project path for storage
    const targetProjectPath = options.project || process.cwd();

    if (options.embeddingModel) {
      process.env.CLAUDE_MEMORY_EMBEDDING_MODEL = options.embeddingModel;
    }

    let service: MemoryService | undefined;
    let workerLock: WorkerLock | undefined;

    const importOpts = {
      limit: parsePositiveIntegerOption(options.limit, 'limit'),
      sessionLimit: parsePositiveIntegerOption(options.sessionLimit, 'session-limit'),
      force: options.force,
      auditActor: 'cli',
      verbose: options.verbose,
      onProgress: renderProgress
    };

    try {
      const lockOptions = resolveImportCommandLockOptions(options);
      workerLock = new WorkerLock(lockOptions.lockPath);
      const lockResult = workerLock.acquire();
      if (!lockResult.acquired) {
        console.log(formatImportLockBusy(
          lockOptions,
          'holderPid' in lockResult ? lockResult.holderPid : null
        ));
        return;
      }

      service = lockOptions.storageScope === 'global'
        ? getDefaultMemoryService()
        : getMemoryServiceForProject(targetProjectPath);
      const importer = createSessionHistoryImporter(service);

      console.log('\n⏳ Initializing memory service...');
      await service.initialize();
      console.log(`  ✅ Ready (embedder: ${service.getEmbeddingModelName()})\n`);

      const migration = await service.ensureEmbeddingModelForImport({ autoMigrate: true });
      if (migration.changed) {
        console.log('🔁 Embedding model migration detected/required');
        console.log(`   Previous: ${migration.previousModel || 'legacy-unknown'}`);
        console.log(`   Current:  ${migration.currentModel}`);
        console.log(`   Re-queued embeddings: ${migration.enqueued}`);
        console.log('   (Import will continue and process embeddings with the new model)\n');
      }

      if (options.force) {
        console.log('🔄 Force mode: events earlier imports wrote will be replaced with turn_id grouping; other events are kept\n');
      }

      let result;

      if (options.session) {
        // Import specific session file
        console.log(`📥 Importing session: ${options.session}`);
        console.log(`   Target: ${targetProjectPath}\n`);
        result = await importer.importSessionFile(options.session, {
          ...importOpts,
          projectPath: targetProjectPath,
        });
      } else if (options.project) {
        // Import all sessions from a project
        console.log(`📥 Importing project: ${options.project}\n`);
        result = await importer.importProject(options.project, importOpts);
      } else if (options.all) {
        // Import all sessions from all projects
        console.log('📥 Importing all sessions from all projects');
        console.log('   ⚠️  Using global storage (use -p for project-specific)\n');
        console.log(`  ✅ Global service ready (embedder: ${service.getEmbeddingModelName()})`);
        result = await importer.importAll(importOpts);

        // Process embeddings
        console.log('\n🧠 Processing embeddings...');
        const embedCount = await service.processPendingEmbeddings();

        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        printImportSummary(result, embedCount);
        console.log(`\n⏱️  Completed in ${elapsed}s`);

        return;
      } else {
        // Default: import current project
        const cwd = process.cwd();
        console.log(`📥 Importing sessions for: ${cwd}\n`);
        result = await importer.importProject(cwd, {
          ...importOpts,
          projectPath: cwd,
        });
      }

      // Process embeddings
      console.log('\n🧠 Processing embeddings...');
      const embedCount = await service.processPendingEmbeddings();

      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      printImportSummary(result, embedCount);
      console.log(`\n⏱️  Completed in ${elapsed}s`);

    } catch (error) {
      console.error('\n❌ Import failed:', error);
      process.exitCode = 1;
    } finally {
      await service?.shutdown().catch(shutdownError => {
        console.error('\n⚠️  Import shutdown failed:', shutdownError);
        process.exitCode = 1;
      });
      workerLock?.release();
    }
  });

/**
 * List command - list available sessions for import
 */
program
  .command('list')
  .description('List available Claude Code sessions')
  .option('-p, --project <path>', 'Filter by project path')
  .action(async (options) => {
    const service = getDefaultMemoryService();
    const importer = createSessionHistoryImporter(service);

    try {
      const sessions = await importer.listAvailableSessions(options.project);

      console.log('\n📋 Available Sessions\n');
      console.log(`Found ${sessions.length} session(s)\n`);

      for (const session of sessions.slice(0, 20)) {
        const date = session.modifiedAt.toISOString().split('T')[0];
        const sizeKB = (session.size / 1024).toFixed(1);
        console.log(`📝 ${session.sessionId.slice(0, 16)}...`);
        console.log(`   Modified: ${date}`);
        console.log(`   Size: ${sizeKB} KB`);
        console.log(`   Path: ${session.filePath}`);
        console.log('');
      }

      if (sessions.length > 20) {
        console.log(`... and ${sessions.length - 20} more sessions`);
      }

      console.log('\nUse "claude-memory-layer import --session <path>" to import a specific session');
    } catch (error) {
      console.error('List failed:', error);
      process.exit(1);
    }
  });

// ============================================================
// Codex Validation Commands
// ============================================================

const codexCmd = program
  .command('codex')
  .description('Codex session import, validation, and lifecycle hook integration');

const codexHooksCmd = codexCmd
  .command('hooks')
  .description('Manage Codex lifecycle hooks for automatic memory loading and ingestion');

codexHooksCmd
  .command('install')
  .description('Install Codex SessionStart, UserPromptSubmit, and SessionEnd memory hooks')
  .option('--path <path>', 'Custom plugin path (defaults to auto-detect)')
  .option('--config-path <path>', 'Codex hooks config path (default: ~/.codex/hooks.json)')
  .action(async (options: { path?: string; configPath?: string }) => {
    try {
      const pluginPath = path.resolve(options.path || getPluginPath());
      const configPath = options.configPath || CODEX_HOOKS_PATH;
      const missingHooks = REQUIRED_CODEX_HOOK_FILES.filter((file) => (
        !fs.existsSync(path.join(pluginPath, 'hooks', file))
      ));
      if (missingHooks.length > 0) {
        throw new Error(`Codex hook files not found at ${pluginPath}; missing: ${missingHooks.join(', ')}`);
      }

      const nodePath = hookNodeOrExplain(pluginPath);
      if (!nodePath) {
        process.exitCode = 1;
        return;
      }

      const config = loadCodexHooksConfig(configPath);
      saveCodexHooksConfig(mergeCodexMemoryHooks(config, pluginPath, nodePath), configPath);

      console.log('\n✅ Codex automatic memory hooks installed!\n');
      console.log('  SessionStart: Load core memory and recent project memories');
      console.log('  UserPromptSubmit: Find memories that match the question and report the ones actually used');
      console.log('  SessionEnd: Import the completed Codex transcript');
      console.log(`  Config: ${configPath}`);
      console.log(`  Plugin path: ${pluginPath}`);
      console.log(`  Node: ${nodePath}`);
      console.log('\n⚠️  Restart Codex, open /hooks, and trust the new hook definitions.\n');
    } catch (error) {
      console.error('Codex hooks install failed:', error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  });

codexHooksCmd
  .command('status')
  .description('Check Codex automatic memory hook status')
  .option('--path <path>', 'Custom plugin path (defaults to auto-detect)')
  .option('--config-path <path>', 'Codex hooks config path (default: ~/.codex/hooks.json)')
  .option('-p, --project <path>', 'Project whose most recent automatic import status should be shown (default: cwd)')
  .action(async (options: { path?: string; configPath?: string; project?: string }) => {
    try {
      const pluginPath = path.resolve(options.path || getPluginPath());
      const configPath = options.configPath || CODEX_HOOKS_PATH;
      const config = loadCodexHooksConfig(configPath);
      const sessionStart = hasCodexMemoryHook(config, 'SessionStart', pluginPath);
      const userPromptSubmit = hasCodexMemoryHook(config, 'UserPromptSubmit', pluginPath);
      const sessionEnd = hasCodexMemoryHook(config, 'SessionEnd', pluginPath);
      const filesExist = REQUIRED_CODEX_HOOK_FILES.every((file) => (
        fs.existsSync(path.join(pluginPath, 'hooks', file))
      ));

      console.log('\n🧠 Codex Automatic Memory Status\n');
      console.log(`  SessionStart: ${sessionStart ? '✅ Installed' : '❌ Not installed'}`);
      console.log(`  UserPromptSubmit: ${userPromptSubmit ? '✅ Installed' : '❌ Not installed'}`);
      console.log(`  SessionEnd: ${sessionEnd ? '✅ Installed' : '❌ Not installed'}`);
      console.log(`  Hook files: ${filesExist ? '✅ Found' : '❌ Not found'}`);
      console.log(`  Config: ${configPath}`);
      const importStatus = readCodexAutoImportStatus(path.resolve(options.project || process.cwd()));
      const hostImportStatus = readCodexHostIngestStatus(path.resolve(options.project || process.cwd()));
      if (hostImportStatus) {
        const counts = hostImportStatus.status === 'success'
          ? ` · ${hostImportStatus.importedPrompts ?? 0} prompts · ${hostImportStatus.importedResponses ?? 0} responses · ${hostImportStatus.skippedDuplicates ?? 0} duplicates`
          : ` · ${hostImportStatus.reason ?? 'import_failed'}`;
        console.log(`  Last host ingestion: ${hostImportStatus.status} at ${hostImportStatus.updatedAt}${counts}`);
      } else {
        console.log('  Last host ingestion: — No recorded completed-turn import for this project');
      }
      if (importStatus) {
        const counts = importStatus.status === 'success'
          ? ` · ${importStatus.importedPrompts ?? 0} prompts · ${importStatus.importedResponses ?? 0} responses · ${importStatus.skippedDuplicates ?? 0} duplicates`
          : ` · ${importStatus.error ?? 'unknown error'}`;
        console.log(`  Last auto-import: ${importStatus.status === 'success' ? '✅' : '❌'} ${importStatus.status} at ${importStatus.updatedAt}${counts}`);
      } else {
        console.log('  Last auto-import: — No recorded run for this project');
      }
      if (sessionStart && userPromptSubmit && sessionEnd && filesExist) {
        console.log('\n✅ Automatic loading and ingestion are configured. Verify trust with /hooks in Codex.\n');
      } else {
        console.log('\n💡 Run "claude-memory-layer codex hooks install" to configure automatic memory.\n');
      }
    } catch (error) {
      console.error('Codex hooks status failed:', error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  });

codexHooksCmd
  .command('uninstall')
  .description('Remove only claude-memory-layer hooks from Codex')
  .option('--path <path>', 'Custom plugin path (defaults to auto-detect)')
  .option('--config-path <path>', 'Codex hooks config path (default: ~/.codex/hooks.json)')
  .action(async (options: { path?: string; configPath?: string }) => {
    try {
      const pluginPath = path.resolve(options.path || getPluginPath());
      const configPath = options.configPath || CODEX_HOOKS_PATH;
      if (!fs.existsSync(configPath)) {
        console.log('\n📋 No Codex memory hooks installed.\n');
        return;
      }
      const config = loadCodexHooksConfig(configPath);
      const nextConfig = removeCodexMemoryHooks(config, pluginPath);
      if (Object.keys(nextConfig).length === 0) {
        fs.unlinkSync(configPath);
      } else {
        saveCodexHooksConfig(nextConfig, configPath);
      }
      console.log('\n✅ Claude Memory Layer hooks removed from Codex.\n');
      console.log('Memory data was preserved. Restart Codex for the change to take effect.\n');
    } catch (error) {
      console.error('Codex hooks uninstall failed:', error instanceof Error ? error.message : error);
      process.exitCode = 1;
    }
  });

codexCmd
  .command('validate')
  .description('Dry-run validate Codex JSONL sessions without importing or mutating memory')
  .option('-p, --project <path>', 'Filter sessions by session_meta.payload.cwd')
  .option('--sessions-dir <path>', 'Codex sessions directory (default: ~/.codex/sessions)')
  .option('-l, --limit <number>', 'Limit number of session files to scan')
  .option('--format <format>', 'Report format: json or markdown', 'markdown')
  .option('-o, --output <path>', 'Write report to file')
  .option('--dry-run', 'Read-only validation mode (default; no imports or writes)', true)
  .option('--anonymize-projects', 'Show hashed project labels instead of raw cwd paths')
  .action(async (options: CodexValidateCommandOptions) => {
    try {
      await runCodexValidationCommand(options);
    } catch (error) {
      console.error('Codex validation failed:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

codexCmd
  .command('replay')
  .description('Alias for read-only Codex validation/replay report')
  .option('-p, --project <path>', 'Filter sessions by session_meta.payload.cwd')
  .option('--sessions-dir <path>', 'Codex sessions directory (default: ~/.codex/sessions)')
  .option('-l, --limit <number>', 'Limit number of session files to scan')
  .option('--format <format>', 'Report format: json or markdown', 'markdown')
  .option('-o, --output <path>', 'Write report to file')
  .option('--dry-run', 'Read-only validation mode (default; no imports or writes)', true)
  .option('--anonymize-projects', 'Show hashed project labels instead of raw cwd paths')
  .action(async (options: CodexValidateCommandOptions) => {
    try {
      await runCodexValidationCommand(options);
    } catch (error) {
      console.error('Codex replay failed:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

codexCmd
  .command('import')
  .description('Explicitly import Codex JSONL sessions into claude-memory-layer memory (mutates memory)')
  .option('-p, --project <path>', 'Import sessions whose session_meta.payload.cwd matches this project (default: cwd)')
  .option('-s, --session <file>', 'Import one Codex session JSONL file')
  .option('-a, --all', 'Import all Codex sessions into global memory unless --project is supplied')
  .option('--sessions-dir <path>', 'Codex sessions directory (default: ~/.codex/sessions)')
  .option('-l, --limit <number>', 'Limit memories imported across selected matching sessions')
  .option('--session-limit <number>', 'Limit recent matching sessions to import')
  .option('-f, --force', 'Replace the prompts and responses earlier imports of each session wrote (events from hooks, summaries, tools and lesson sources are kept; a session --limit could cut short is skipped)')
  .option('-v, --verbose', 'Show detailed progress')
  .option('--lock-path <path>', 'Override vector worker lock path (advanced)')
  .option('--no-process-embeddings', 'Skip processing pending embeddings after import')
  .action(async (options) => {
    const startTime = Date.now();
    let workerLock: WorkerLock | undefined;
    try {
      const lockOptions = resolveImportCommandLockOptions(options);
      workerLock = new WorkerLock(lockOptions.lockPath);
      const lockResult = workerLock.acquire();
      if (!lockResult.acquired) {
        console.log(formatImportLockBusy(
          lockOptions,
          'holderPid' in lockResult ? lockResult.holderPid : null
        ));
        return;
      }

      if (options.all && !options.project && !options.session) {
        console.log('\n📥 Importing all Codex sessions into global memory');
        console.log('   ⚠️  Use --project to keep memory scoped to one project.\n');
      } else {
        console.log(`\n📥 Importing Codex sessions for: ${options.project || process.cwd()}\n`);
      }

      const outcome = await runCodexImportOnce(options, {
        cwd: () => process.cwd(),
        getDefaultMemoryService,
        getMemoryServiceForProject,
        createImporter: createCodexSessionHistoryImporter,
        onProgress: renderProgress
      });

      printImportSummary(outcome.result, outcome.embedCount);
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      console.log(`\n⏱️  Codex import completed in ${elapsed}s (${outcome.mode}, ${outcome.storageScope} storage)`);
    } catch (error) {
      console.error('Codex import failed:', error instanceof Error ? error.message : error);
      process.exitCode = 1;
    } finally {
      workerLock?.release();
    }
  });

// ============================================================
// Hermes Validation Commands
// ============================================================

const hermesCmd = program
  .command('hermes')
  .description('Read-only Hermes SessionDB scan/replay validation and explicit import');

hermesCmd
  .command('validate')
  .description('Dry-run validate Hermes ~/.hermes/state.db sessions without importing or mutating memory')
  .option('-p, --project <path>', 'Filter sessions by project path in Hermes session context')
  .option('--state-db <path>', 'Hermes state database path (default: ~/.hermes/state.db)')
  .option('-l, --limit <number>', 'Limit number of matching sessions to scan')
  .option('--format <format>', 'Report format: json or markdown', 'markdown')
  .option('-o, --output <path>', 'Write report to file')
  .option('--dry-run', 'Read-only validation mode (default; no imports or writes)', true)
  .action(async (options: HermesValidateCommandOptions) => {
    try {
      await runHermesValidationCommand(options);
    } catch (error) {
      console.error('Hermes validation failed:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

hermesCmd
  .command('replay')
  .description('Alias for read-only Hermes SessionDB validation/replay report')
  .option('-p, --project <path>', 'Filter sessions by project path in Hermes session context')
  .option('--state-db <path>', 'Hermes state database path (default: ~/.hermes/state.db)')
  .option('-l, --limit <number>', 'Limit number of matching sessions to scan')
  .option('--format <format>', 'Report format: json or markdown', 'markdown')
  .option('-o, --output <path>', 'Write report to file')
  .option('--dry-run', 'Read-only validation mode (default; no imports or writes)', true)
  .action(async (options: HermesValidateCommandOptions) => {
    try {
      await runHermesValidationCommand(options);
    } catch (error) {
      console.error('Hermes replay failed:', error instanceof Error ? error.message : error);
      process.exit(1);
    }
  });

hermesCmd
  .command('import')
  .description('Explicitly import Hermes SessionDB sessions into claude-memory-layer memory (mutates memory)')
  .option('-p, --project <path>', 'Import sessions whose Hermes context matches this project (default: cwd)')
  .option('-s, --session <id>', 'Import one Hermes session id')
  .option('-a, --all', 'Import all Hermes sessions into global memory unless --project is supplied')
  .option('--state-db <path>', 'Hermes state database path (default: ~/.hermes/state.db)')
  .option('-l, --limit <number>', 'Limit messages imported per selected Hermes session')
  .option('--session-limit <number>', 'Limit recent matching sessions to import')
  .option('-f, --force', 'Replace the prompts and responses earlier imports of each session wrote (events from hooks, summaries, tools and lesson sources are kept; a session --limit could cut short is skipped)')
  .option('-v, --verbose', 'Show detailed progress')
  .option('--lock-path <path>', 'Override vector worker lock path (advanced)')
  .option('--no-process-embeddings', 'Skip processing pending embeddings after import')
  .action(async (options) => {
    const startTime = Date.now();
    let workerLock: WorkerLock | undefined;
    try {
      const lockOptions = resolveImportCommandLockOptions(options);
      workerLock = new WorkerLock(lockOptions.lockPath);
      const lockResult = workerLock.acquire();
      if (!lockResult.acquired) {
        console.log(formatImportLockBusy(
          lockOptions,
          'holderPid' in lockResult ? lockResult.holderPid : null
        ));
        return;
      }

      if (options.all && !options.project && !options.session) {
        console.log('\n📥 Importing all Hermes sessions into global memory');
        console.log('   ⚠️  Use --project to keep memory scoped to one project.\n');
      } else {
        console.log(`\n📥 Importing Hermes sessions for: ${options.project || process.cwd()}\n`);
      }

      const outcome = await runHermesImportOnce(options, {
        cwd: () => process.cwd(),
        getDefaultMemoryService,
        getMemoryServiceForProject,
        createImporter: createHermesSessionHistoryImporter,
        onProgress: renderProgress
      });

      printImportSummary(outcome.result, outcome.embedCount);
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      console.log(`\n⏱️  Hermes import completed in ${elapsed}s (${outcome.mode}, ${outcome.storageScope} storage)`);
    } catch (error) {
      console.error('Hermes import failed:', error instanceof Error ? error.message : error);
      process.exitCode = 1;
    } finally {
      workerLock?.release();
    }
  });

// ============================================================
// Endless Mode Commands
// ============================================================

/**
 * Endless Mode parent command
 */
const endlessCmd = program
  .command('endless')
  .description('Manage Endless Mode (biomimetic continuous memory)');

/**
 * Enable Endless Mode
 */
endlessCmd
  .command('enable')
  .description('Enable Endless Mode')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .action(async (options) => {
    const projectPath = options.project || process.cwd();
    const service = getMemoryServiceForProject(projectPath);

    try {
      await service.initialize();
      await service.setMode('endless');

      console.log('\n♾️  Endless Mode Enabled\n');
      console.log('Your conversations will now be continuously integrated');
      console.log('across session boundaries.\n');
      console.log('Features:');
      console.log('  - Working Set: Recent context kept active');
      console.log('  - Consolidation: Automatic memory integration');
      console.log('  - Continuity: Seamless context transitions\n');
      console.log('Use "claude-memory-layer endless status" to view current state');

      await service.shutdown();
    } catch (error) {
      console.error('Enable failed:', error);
      process.exit(1);
    }
  });

/**
 * Disable Endless Mode
 */
endlessCmd
  .command('disable')
  .description('Disable Endless Mode (return to Session Mode)')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .action(async (options) => {
    const projectPath = options.project || process.cwd();
    const service = getMemoryServiceForProject(projectPath);

    try {
      await service.initialize();
      await service.setMode('session');

      console.log('\n📋 Session Mode Enabled\n');
      console.log('Returned to traditional session-based memory.');
      console.log('Existing Endless Mode data is preserved for future use.');

      await service.shutdown();
    } catch (error) {
      console.error('Disable failed:', error);
      process.exit(1);
    }
  });

/**
 * Endless Mode Status
 */
endlessCmd
  .command('status')
  .description('Read-only: show Endless Mode status without starting its workers')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .action(async (options) => {
    const projectPath = options.project || process.cwd();
    const service = createReadOnlyDiagnosticsService(projectPath);

    try {
      await service.initialize();
      const status = await service.getEndlessModeStatus();

      const modeIcon = status.mode === 'endless' ? '♾️' : '📋';
      const modeName = status.mode === 'endless' ? 'Endless Mode' : 'Session Mode';

      console.log(`\n${modeIcon} ${modeName}\n`);
      if (service.storeStatus === 'missing') console.log('Store Status: missing (no store initialized)\n');

      if (status.mode === 'endless') {
        // Continuity score bar
        const continuityBars = '█'.repeat(Math.round(status.continuityScore * 10));
        const continuityEmpty = '░'.repeat(10 - Math.round(status.continuityScore * 10));

        console.log('📊 Status:');
        console.log(`   Working Set: ${status.workingSetSize} events`);
        console.log(`   Continuity:  [${continuityBars}${continuityEmpty}] ${(status.continuityScore * 100).toFixed(0)}%`);
        console.log(`   Consolidated: ${status.consolidatedCount} memories`);

        if (status.lastConsolidation) {
          const ago = Math.round((Date.now() - status.lastConsolidation.getTime()) / 60000);
          console.log(`   Last Consolidation: ${ago} minutes ago`);
        } else {
          console.log('   Last Consolidation: Never');
        }
      } else {
        console.log('Endless Mode is disabled.');
        console.log('Use "claude-memory-layer endless enable" to activate.');
      }

      await service.shutdown();
    } catch (error) {
      console.error('Status failed:', error);
      process.exit(1);
    }
  });

/**
 * Consolidate command - manually trigger consolidation
 */
endlessCmd
  .command('consolidate')
  .description('Manually trigger memory consolidation')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .action(async (options) => {
    const projectPath = options.project || process.cwd();
    const service = getMemoryServiceForProject(projectPath);

    try {
      await service.initialize();

      if (!service.isEndlessModeActive()) {
        console.log('\n⚠️  Endless Mode is not active');
        console.log('Use "claude-memory-layer endless enable" first');
        process.exit(1);
      }

      console.log('\n⏳ Running memory consolidation...');
      const count = await service.forceConsolidation();

      if (count > 0) {
        console.log(`\n✅ Consolidated ${count} memory group(s)`);
      } else {
        console.log('\n📋 No memories to consolidate');
        console.log('(Working set may not have enough events yet)');
      }

      await service.shutdown();
    } catch (error) {
      console.error('Consolidation failed:', error);
      process.exit(1);
    }
  });

/**
 * Working Set command - view current working set
 */
endlessCmd
  .command('working-set')
  .alias('ws')
  .description('View current working set')
  .option('-l, --limit <number>', 'Number of events to show', '10')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .action(async (options) => {
    const projectPath = options.project || process.cwd();
    const service = getMemoryServiceForProject(projectPath);

    try {
      await service.initialize();

      if (!service.isEndlessModeActive()) {
        console.log('\n⚠️  Endless Mode is not active');
        console.log('Use "claude-memory-layer endless enable" first');
        process.exit(1);
      }

      const workingSet = await service.getWorkingSet();

      if (!workingSet || workingSet.recentEvents.length === 0) {
        console.log('\n📋 Working Set is empty');
        console.log('Events will be added as you interact with Claude');
        process.exit(0);
      }

      console.log('\n🧠 Working Set\n');
      console.log(`Total events: ${workingSet.recentEvents.length}`);
      console.log(`Continuity score: ${(workingSet.continuityScore * 100).toFixed(0)}%`);
      console.log(`Last activity: ${workingSet.lastActivity.toISOString()}\n`);

      const limit = parseInt(options.limit);
      const events = workingSet.recentEvents.slice(0, limit);

      for (const event of events) {
        const icon = event.eventType === 'user_prompt' ? '👤' :
                    event.eventType === 'agent_response' ? '🤖' :
                    event.eventType === 'tool_observation' ? '🔧' : '📝';
        const time = event.timestamp.toLocaleTimeString();
        const preview = event.content.slice(0, 80) + (event.content.length > 80 ? '...' : '');

        console.log(`${icon} [${time}] ${event.eventType}${memoryOriginLabelSuffix(eventOrigin(event))}`);
        console.log(`   ${preview}`);
        console.log('');
      }

      if (workingSet.recentEvents.length > limit) {
        console.log(`... and ${workingSet.recentEvents.length - limit} more events`);
      }

      await service.shutdown();
    } catch (error) {
      console.error('Working set failed:', error);
      process.exit(1);
    }
  });

/**
 * Consolidated memories command
 */
endlessCmd
  .command('memories')
  .description('View consolidated memories')
  .option('-l, --limit <number>', 'Number of memories to show', '10')
  .option('-q, --query <text>', 'Search consolidated memories')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .action(async (options) => {
    const projectPath = options.project || process.cwd();
    const service = getMemoryServiceForProject(projectPath);

    try {
      await service.initialize();

      let memories;

      if (options.query) {
        memories = await service.searchConsolidated(options.query, {
          topK: parseInt(options.limit)
        });
        console.log(`\n🔍 Searching for: "${options.query}"\n`);
      } else {
        memories = await service.getConsolidatedMemories(parseInt(options.limit));
        console.log('\n💾 Consolidated Memories\n');
      }

      if (memories.length === 0) {
        console.log('No consolidated memories found.');
        if (!service.isEndlessModeActive()) {
          console.log('Enable Endless Mode to start consolidating memories.');
        }
        process.exit(0);
      }

      console.log(`Showing ${memories.length} memory(ies)\n`);

      for (const memory of memories) {
        const date = memory.createdAt.toISOString().split('T')[0];
        const confidenceBars = '█'.repeat(Math.round(memory.confidence * 5));

        console.log(`📚 ${memory.topics.slice(0, 3).join(', ')}`);
        console.log(`   Created: ${date}`);
        console.log(`   Confidence: [${confidenceBars}] ${(memory.confidence * 100).toFixed(0)}%`);
        console.log(`   Sources: ${memory.sourceEvents.length} events`);
        console.log(`   Access count: ${memory.accessCount}`);
        console.log(`   Summary: ${memory.summary.slice(0, 200)}${memory.summary.length > 200 ? '...' : ''}`);
        console.log('');
      }

      await service.shutdown();
    } catch (error) {
      console.error('Memories failed:', error);
      process.exit(1);
    }
  });

/**
 * MCP command - configure Claude Desktop MCP integration
 */
const mcpCmd = program
  .command('mcp')
  .description('Manage MCP Desktop integration');

mcpCmd
  .command('install')
  .description('Install claude-memory-layer MCP server into Claude Desktop config')
  .option('-c, --config-path <path>', 'Claude Desktop config path')
  .option('-n, --server-name <name>', 'MCP server name', 'claude-memory-layer')
  .option('--command <command>', 'MCP server command (default: this node + absolute path to this install\'s MCP entrypoint)')
  .option('--arg <arg...>', 'Arguments for the MCP server command')
  .option('--dry-run', 'Print the updated config without writing it')
  .action((options: { configPath?: string; serverName: string; command?: string; arg?: string[]; dryRun?: boolean }) => {
    try {
      const { configPath, config } = installMcpServer({
        configPath: options.configPath,
        serverName: options.serverName,
        command: options.command,
        args: options.arg ?? [],
        pluginPath: getPluginPath(),
        dryRun: options.dryRun ?? false
      });

      if (options.dryRun) {
        console.log(JSON.stringify(config, null, 2));
        console.log(`\nDry run only. No changes written to ${configPath}`);
        return;
      }

      console.log(`\n✅ Installed MCP server '${options.serverName}' into Claude Desktop config.`);
      console.log(`   Config: ${configPath}`);
      const entry = config.mcpServers?.[options.serverName];
      console.log(`   Command: ${[entry?.command, ...(entry?.args ?? [])].join(' ')}`);
      console.log('   Restart Claude Desktop to load the new MCP server.\n');
    } catch (error) {
      console.error('MCP install failed:', error);
      process.exit(1);
    }
  });

/**
 * Project identity commands are diagnostics only.  They never move, merge, or
 * delete existing project stores; applying canonical write routing requires a
 * separately reviewed migration command.
 */
const projectCmd = program
  .command('project')
  .description('Inspect project storage identity and safe alias candidates');

projectCmd
  .command('identity')
  .description('Inspect canonical repository identity')
  .command('scan')
  .description('Read-only scan for root/worktree/subdirectory alias candidates')
  .option('-p, --project <path>', 'Project path (defaults to cwd)')
  .option('--dry-run', 'Required acknowledgement that this command does not modify storage')
  .option('--json', 'Print a machine-readable aggregate report')
  .action((options: { project?: string; dryRun?: boolean; json?: boolean }) => {
    try {
      const identity = resolveCanonicalRepoIdentity(options.project ?? process.cwd());
      const stores = scanCanonicalProjectStores(identity.canonicalId);
      const report = {
        schemaVersion: 'project-identity-scan-v1',
        mode: 'dry-run',
        canonicalId: identity.canonicalId,
        kind: identity.kind,
        isWorktree: identity.isWorktree,
        memoryRootMarkerPath: identity.memoryRootMarkerPath,
        candidateLegacyProjectHashes: identity.candidateLegacyProjectHashes,
        scannedStoreCount: stores.scannedStoreCount,
        candidateLegacyStoreCount: stores.matchingStoreCount,
        unreadableStoreCount: stores.unreadableStoreCount,
        writeRouting: identity.writeRouting,
        note: 'No project stores were moved, merged, deleted, or re-routed.'
      };
      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log(`Canonical identity: ${report.canonicalId}`);
      console.log(`Resolver: ${report.kind}`);
      console.log(`Worktree: ${report.isWorktree ? 'yes' : 'no'}`);
      console.log(`Memory root marker: ${report.memoryRootMarkerPath ?? 'no'}`);
      console.log(`Legacy hash candidates: ${report.candidateLegacyProjectHashes.join(', ')}`);
      console.log(`Legacy store candidates: ${report.candidateLegacyStoreCount} (scanned ${report.scannedStoreCount})`);
      console.log('Dry run only. No project stores were moved, merged, deleted, or re-routed.');
    } catch {
      console.error('Project identity scan failed');
      process.exit(1);
    }
  });

projectCmd
  .command('scope-audit')
  .description('Read-only aggregate audit for recent cross-store session routing')
  .option('--days <days>', 'Recent time window in days', '7')
  .option('--windows', 'Report the standard 1, 7, 14, and 30 day windows')
  .option('--group-by <mode>', 'Optional aggregate grouping: project')
  .option('--json', 'Print a machine-readable aggregate report')
  .action((options: { days?: string; windows?: boolean; groupBy?: string; json?: boolean }) => {
    try {
      if (options.groupBy && options.groupBy !== 'project') {
        throw new Error('--group-by must be project');
      }
      const groupByProject = options.groupBy === 'project';
      if (options.windows) {
        const report = auditProjectScopeWindows({ groupByProject });
        console.log(options.json
          ? JSON.stringify(report, null, 2)
          : report.windows.map(formatProjectScopeAudit).join('\n\n'));
        return;
      }
      const report = auditProjectScope({ days: parseProjectScopeAuditDays(options.days), groupByProject });
      console.log(options.json ? JSON.stringify(report, null, 2) : formatProjectScopeAudit(report));
    } catch (error) {
      const message = error instanceof Error && error.message.startsWith('--')
        ? error.message
        : 'Project scope audit failed';
      console.error(message);
      process.exitCode = 1;
    }
  });

projectCmd
  .command('bootstrap-health')
  .description('Read-only project identity, store, hook, MCP, and bootstrap instruction checks')
  .option('--project <path>', 'Absolute or relative project path', process.cwd())
  .option('--json', 'Print machine-readable checks with stable IDs')
  .action((options: { project: string; json?: boolean }) => {
    try {
      const report = inspectProjectBootstrapHealth({ projectPath: options.project });
      console.log(options.json ? JSON.stringify(report, null, 2) : formatProjectBootstrapHealth(report));
    } catch {
      console.error('Project bootstrap health check failed');
      process.exitCode = 1;
    }
  });

/**
 * Dashboard command - start web dashboard
 */
program
  .command('dashboard')
  .description('Open memory dashboard in browser')
  .option('-p, --port <port>', 'Server port', '37777')
  .option('--bind <host>', 'Bind host: localhost (default) or 0.0.0.0')
  .option('--host <host>', 'Alias for --bind <host>')
  .option('--password <password>', 'Require this password before serving the dashboard')
  .option('--no-open', 'Do not auto-open browser')
  .action(async (options) => {
    const dashboard = resolveDashboardCommandOptions(options);
    const { port, host, password, dashboardUrl } = dashboard;

    try {
      // Check if server is already running
      const running = await isServerRunning(port);
      if (running) {
        console.log(`\n🧠 Dashboard already running at ${dashboardUrl}\n`);
        if (options.open) {
          openBrowser(dashboardUrl);
        }
        return;
      }

      // Start the server
      console.log('\n🧠 Starting Code Memory Dashboard...\n');
      startServer({ port, host, password });

      // Open browser
      if (options.open) {
        setTimeout(() => {
          openBrowser(dashboardUrl);
        }, 500);
      }

      console.log(`\n📊 Dashboard: ${dashboardUrl}`);
      console.log(`🔌 Bind: ${host}`);
      console.log(`🔐 Password: ${password ? 'enabled' : 'disabled'}`);
      if (host === '0.0.0.0' && !password) {
        console.log('⚠️  Bound to 0.0.0.0 without --password; anyone on the reachable network who uses an allowed host name (localhost or DASHBOARD_ALLOWED_HOSTS) can access it.');
      }
      console.log('Press Ctrl+C to stop the server\n');

      // Handle graceful shutdown
      const shutdown = () => {
        console.log('\n\n👋 Shutting down dashboard...');
        stopServer();
        process.exit(0);
      };

      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);

      // Keep process alive
      await new Promise(() => {});
    } catch (error) {
      console.error('Dashboard failed:', error);
      process.exit(1);
    }
  });

/**
 * Open URL in default browser
 */
function openBrowser(url: string): void {
  const platform = process.platform;
  let command: string;

  if (platform === 'darwin') {
    command = `open "${url}"`;
  } else if (platform === 'win32') {
    command = `start "" "${url}"`;
  } else {
    command = `xdg-open "${url}"`;
  }

  exec(command, (error) => {
    if (error) {
      console.log(`\n⚠️  Could not open browser automatically.`);
      console.log(`   Please open ${url} manually.\n`);
    }
  });
}

program.parse();
