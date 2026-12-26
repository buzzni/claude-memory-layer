import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { DISABLED_SHARED_STORE_CONFIG, MemoryService } from '../../../services/memory-service.js';
import { DISABLED_MEMORY_OPERATIONS_CONFIG } from '../../../services/memory-service-config.js';
import { loadMemoryOperationsConfig } from '../../../services/operations-config-loader.js';
import { getProjectStoragePath, hashProjectPath, resolveProjectAnchorPath } from '../../../core/registry/project-path.js';
import { getSessionProject } from '../../../core/registry/session-registry.js';
import { WorkerLock } from '../../../core/worker-lock.js';
import { readNumberEnv } from './hook-runtime.js';
import { AutoGraduationScheduler, isAutoGraduationEnabled } from './semantic-daemon-graduation.js';
import {
  generateLlmSessionSummary,
  getSummaryModel,
  getSummaryProviderName,
  isLlmSummaryEnabled
} from '../../llm/session-summary-llm.js';
import { CliProviderError } from '../../llm/cli-provider.js';
import { CIRCUIT_OPEN_CODE } from '../../llm/provider-circuit-breaker.js';
import {
  claimPendingSummary,
  completePendingSummary,
  pendingSummarySessionIds,
  releasePendingSummary,
  savePendingSummary
} from '../../llm/summary-pending.js';
import { disposeDefaultEmbedder, getDefaultEmbedder } from '../../../core/embedder.js';
import { eventOrigin } from '../../../core/memory-origin.js';
import {
  getRuntimeResourceTelemetry,
  markRuntimeProcessStopped,
  registerRuntimeProcess,
  type RuntimeModelReleaseReason
} from '../../../core/runtime-resource-telemetry.js';

export interface SemanticDaemonRequest {
  type?: 'retrieve' | 'graduate' | 'summarize' | 'embed';
  sessionId?: string;
  /** Retrieve only: search outside this session (the prompt hook names its own). */
  excludeSessionId?: string;
  projectPath?: string;
  prompt?: string;
  topK?: number;
  minScore?: number;
  evaluation?: boolean;
}

export interface SemanticMemory {
  type: string;
  content: string;
  id?: string;
  score?: number;
  sessionId?: string;
}

export interface SemanticDaemonResponse {
  ok: boolean;
  projectHash?: string;
  memories?: SemanticMemory[];
  /** Embed only: the prompt's vector and the model that made it. */
  embedding?: { vector: number[]; model: string; dimensions: number };
  error?: string;
}

const SOCKET_PATH = process.env.CLAUDE_MEMORY_SEMANTIC_SOCKET || path.join(
  os.homedir(),
  '.claude-code',
  'memory',
  'semantic-daemon.sock'
);

const IDLE_TIMEOUT_MS = readNumberEnv('CLAUDE_MEMORY_SEMANTIC_DAEMON_IDLE_MS', 600000, { integer: true, min: 1000 });
const autoGraduationScheduler = new AutoGraduationScheduler({
  enabled: isAutoGraduationEnabled(),
  cooldownMs: readNumberEnv('CLAUDE_MEMORY_AUTO_GRADUATION_COOLDOWN_MS', 300000, { integer: true, min: 1000 }),
  delayMs: readNumberEnv('CLAUDE_MEMORY_AUTO_GRADUATION_DELAY_MS', 50, { integer: true, min: 0 })
});
const serviceCache = new Map<string, MemoryService>();

let server: net.Server | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let shuttingDown = false;
let processHandlersInstalled = false;

/**
 * Build fingerprint of the daemon script this process actually loaded.
 *
 * A daemon is long-lived, so `npm install`/`npm run build` replaces dist/ while
 * the old code keeps serving from memory, and the client only checks whether
 * *something* is listening. A stale daemon rejects request types it does not
 * know ("invalid request"), and callers that swallow errors then lose work
 * silently — observed with the `summarize` request after adding it. The idle
 * timeout alone is not enough because every connection resets it, so a busy
 * machine can keep a stale daemon alive indefinitely.
 */
function readDaemonScriptFingerprint(): string | null {
  try {
    const scriptPath = new URL(import.meta.url).pathname;
    const stats = fs.statSync(scriptPath);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    // Unreadable script: fall back to "never stale" rather than refusing work.
    return null;
  }
}

const startupScriptFingerprint = readDaemonScriptFingerprint();

export function isDaemonBuildStale(
  current: string | null = readDaemonScriptFingerprint(),
  startup: string | null = startupScriptFingerprint
): boolean {
  if (startup === null || current === null) return false;
  return current !== startup;
}

/**
 * Set once a request fails because this Node cannot load the store's native
 * module. Such a daemon can answer nothing, and like a stale build it is kept
 * alive by the very requests it fails. It retires after answering, so the
 * next hook starts a daemon with the Node that hook runs with.
 */
let unusableRuntime = false;

export function daemonMustRetire(): boolean {
  return unusableRuntime;
}

function scheduleIdleShutdown(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
  }

  idleTimer = setTimeout(() => {
    shutdown(0, 'daemon-idle-shutdown').catch(() => {
      process.exit(0);
    });
  }, IDLE_TIMEOUT_MS);
  idleTimer.unref();
}

export function parseSemanticDaemonRequest(raw: string): SemanticDaemonRequest {
  try {
    return JSON.parse(raw) as SemanticDaemonRequest;
  } catch {
    return {};
  }
}

export function isValidSemanticDaemonRequest(
  input: SemanticDaemonRequest
): boolean {
  if (!input || typeof input !== 'object') return false;
  if (typeof input.sessionId !== 'string' || input.sessionId.length === 0) return false;
  if (input.type === 'graduate' || input.type === 'summarize') {
    return input.evaluation === undefined || typeof input.evaluation === 'boolean';
  }
  if (input.type === 'embed') {
    return typeof input.prompt === 'string' && input.prompt.length > 0;
  }
  return input.type === 'retrieve'
    && typeof input.prompt === 'string'
    && input.prompt.length > 0
    && Number.isFinite(input.topK)
    && Number.isFinite(input.minScore)
    && (input.projectPath === undefined || (typeof input.projectPath === 'string' && path.isAbsolute(input.projectPath)))
    && (input.excludeSessionId === undefined || (typeof input.excludeSessionId === 'string' && input.excludeSessionId.length > 0))
    && (input.evaluation === undefined || typeof input.evaluation === 'boolean');
}

/**
 * Retrieval options for one semantic lane request; the hook-path replay uses
 * the same ones.
 *
 * To the retriever a session id means "search this session first", and a
 * session's own events are the closest match to its next prompt. The prompt
 * hook injects only other sessions' memories, so it names its session as
 * excluded and gets the vector search outside it. A caller that excludes
 * nothing keeps the session-scoped search.
 */
export function semanticLaneRetrievalOptions(
  request: { topK: number; minScore: number; sessionId: string; excludeSessionId?: string },
  sessionFilter = true
) {
  return {
    topK: request.topK,
    minScore: request.minScore,
    ...(request.excludeSessionId !== undefined
      ? { strategy: 'deep' as const, ...(sessionFilter ? { excludeSessionId: request.excludeSessionId } : {}) }
      : (sessionFilter ? { sessionId: request.sessionId } : {})),
    intentRewrite: true,
    adaptiveRerank: true,
    projectScopeMode: 'strict' as const,
    recordTrace: false
  };
}

export function makeSemanticDaemonErrorResponse(error: unknown): SemanticDaemonResponse {
  return { ok: false, error: error instanceof Error ? error.message : 'unknown daemon error' };
}

export function isVectorSessionFilterError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  return message.includes('no field named sessionid');
}

function getServiceForSession(sessionId: string): MemoryService {
  const projectInfo = getSessionProject(sessionId);
  const key = projectInfo?.projectHash || '__global__';

  if (serviceCache.has(key)) {
    return serviceCache.get(key)!;
  }

  const service = new MemoryService({
    storagePath: projectInfo
      ? getProjectStoragePath(projectInfo.projectPath)
      : path.join(os.homedir(), '.claude-code', 'memory'),
    projectHash: projectInfo?.projectHash,
    projectPath: projectInfo?.projectPath,
    // The daemon only serves retrieval requests. Keeping it read-only prevents
    // a long-lived query process from becoming an uncoordinated Lance writer.
    readOnly: true,
    analyticsEnabled: false,
    sharedStoreConfig: DISABLED_SHARED_STORE_CONFIG
  });

  serviceCache.set(key, service);
  return service;
}

/** Explicit hook cwd takes precedence over missing or stale session metadata. */
function getServiceForProject(projectPath: string): MemoryService {
  const anchorPath = resolveProjectAnchorPath(projectPath);
  const projectHash = hashProjectPath(anchorPath);
  const cached = serviceCache.get(projectHash);
  if (cached) return cached;
  const service = new MemoryService({
    storagePath: getProjectStoragePath(anchorPath),
    projectHash,
    projectPath: anchorPath,
    readOnly: true,
    analyticsEnabled: false,
    sharedStoreConfig: DISABLED_SHARED_STORE_CONFIG
  });
  serviceCache.set(projectHash, service);
  return service;
}

async function runGraduationWithWriterLock(sessionId: string): Promise<void> {
  const projectInfo = getSessionProject(sessionId);
  const storagePath = projectInfo
    ? getProjectStoragePath(projectInfo.projectPath)
    : path.join(os.homedir(), '.claude-code', 'memory');
  const writerLock = new WorkerLock(path.join(storagePath, 'vector-worker.lock'));
  const lockResult = writerLock.acquire();
  if (!lockResult.acquired) return;

  const service = new MemoryService({
    storagePath,
    projectHash: projectInfo?.projectHash,
    projectPath: projectInfo?.projectPath,
    readOnly: false,
    embeddingOnly: true,
    analyticsEnabled: false,
    sharedStoreConfig: DISABLED_SHARED_STORE_CONFIG
  });

  try {
    await service.initialize();
    await service.forceGraduation();
  } finally {
    await service.shutdown().catch(() => undefined);
    writerLock.release();
  }
}

function getProjectKeyForSession(sessionId: string): string {
  return getSessionProject(sessionId)?.projectHash || '__global__';
}

/**
 * done: a summary was stored, or nothing is left to do (already summarized,
 * nothing durable, too few events). deferred: nothing was attempted (breaker
 * open, store busy, summaries off). failed: the attempt reached the provider
 * or the store and failed.
 */
type SummaryRunOutcome = 'done' | 'deferred' | 'failed';

/**
 * Generate the outcome-focused session summary outside the hook response path.
 *
 * The cached daemon service is read-only, so this builds a short-lived writable
 * one exactly like the graduation path does.
 */
async function runSessionSummaryWithWriterLock(sessionId: string): Promise<SummaryRunOutcome> {
  if (!isLlmSummaryEnabled()) return 'deferred';

  const projectInfo = getSessionProject(sessionId);
  const storagePath = projectInfo
    ? getProjectStoragePath(projectInfo.projectPath)
    : path.join(os.homedir(), '.claude-code', 'memory');
  const writerLock = new WorkerLock(path.join(storagePath, 'summary-worker.lock'));
  const lockResult = writerLock.acquire();
  if (!lockResult.acquired) return 'deferred';

  // The ingest service also returns false without calling the provider
  // (already summarized, too few events); only real provider attempts count.
  let providerCalled = false;
  let providerAnswered = false;
  let outcome: SummaryRunOutcome = 'failed';
  const provider = getSummaryProviderName();
  const model = getSummaryModel(process.env, provider);
  const service = new MemoryService({
    storagePath,
    projectHash: projectInfo?.projectHash,
    projectPath: projectInfo?.projectPath,
    readOnly: false,
    analyticsEnabled: false,
    sharedStoreConfig: DISABLED_SHARED_STORE_CONFIG,
    // Only the summary refresh policy from operations.json; every other
    // operations flag stays off here, as it was before the policy existed.
    operations: {
      ...DISABLED_MEMORY_OPERATIONS_CONFIG,
      sessionSummaryRefresh: loadMemoryOperationsConfig()?.sessionSummaryRefresh
        ?? DISABLED_MEMORY_OPERATIONS_CONFIG.sessionSummaryRefresh
    },
    llmSummaryGenerator: (events) => {
      providerCalled = true;
      return generateLlmSessionSummary(events);
    }
  });

  try {
    await service.initialize();
    const stored = await service.generateLlmSessionSummary(sessionId);
    outcome = 'done';
    if (providerCalled) {
      providerAnswered = true;
      getRuntimeResourceTelemetry().recordSummaryOutcome({
        provider,
        model,
        outcome: stored ? 'stored' : 'empty'
      });
    }
  } catch (error) {
    const errorCode = error instanceof CliProviderError ? error.code : undefined;
    const skipped = errorCode === CIRCUIT_OPEN_CODE;
    if (skipped) {
      // A no-op while the drain below holds this session's claim; the drain
      // puts the claimed entry back itself.
      savePendingSummary(sessionId);
      outcome = 'deferred';
    }
    if (providerCalled) {
      getRuntimeResourceTelemetry().recordSummaryOutcome({
        provider,
        model,
        outcome: skipped ? 'skipped' : 'failure',
        errorCode
      });
    }
    if (process.env.CLAUDE_MEMORY_DEBUG) {
      console.error('[semantic-daemon] session summary failed:', error);
    }
  } finally {
    await service.shutdown().catch(() => undefined);
    writerLock.release();
  }
  // After the lock is released: a kept session may belong to this store.
  if (providerAnswered) void drainPendingSummaries().catch(() => undefined);
  return outcome;
}

let drainingPendingSummaries = false;

/**
 * Summarize the sessions the open circuit breaker skipped. Runs once a
 * provider call has been answered again, one drain at a time.
 *
 * Invariant: a kept summary does not disappear before it is done (stored and
 * the store confirmed it, or nothing was left to store). The only exceptions
 * are the stated bounds: 7 days, 100 entries in the whole queue, 3 failed
 * retries. Each session is claimed before its run and then completed (done)
 * or released back (deferred, or failed and counted toward the limit). A
 * daemon that dies mid-run leaves a claim the next drain takes back.
 */
async function drainPendingSummaries(): Promise<void> {
  if (drainingPendingSummaries) return;
  drainingPendingSummaries = true;
  try {
    for (const sessionId of pendingSummarySessionIds()) {
      const claim = claimPendingSummary(sessionId);
      if (!claim) continue;
      let outcome: SummaryRunOutcome = 'failed';
      try {
        outcome = await runSessionSummaryWithWriterLock(claim.sessionId);
      } catch {
        // Counted as failed below; the entry goes back.
      }
      if (outcome === 'done') completePendingSummary(claim);
      else releasePendingSummary(claim, { failed: outcome === 'failed' });
    }
  } finally {
    drainingPendingSummaries = false;
  }
}

export async function handleSemanticDaemonRequest(raw: string): Promise<SemanticDaemonResponse> {
  const input = parseSemanticDaemonRequest(raw);
  if (!isValidSemanticDaemonRequest(input)) {
    return { ok: false, error: 'invalid request' };
  }

  try {
    const sessionId = input.sessionId!;
    if (input.type === 'summarize') {
      // Fire-and-forget: the LLM call is far slower than the Stop hook's
      // response budget, so acknowledge immediately and summarize in the
      // background. A failure leaves the session without a summary, which
      // keeps it eligible for the session-start backfill to retry.
      if (input.evaluation !== true) {
        void runSessionSummaryWithWriterLock(sessionId).catch(() => undefined);
      }
      return { ok: true, memories: [] };
    }
    if (input.type === 'embed') {
      // A query vector for a process that keeps no model of its own (the MCP
      // server). Same model the retrieve requests use; no store is opened.
      return { ok: true, embedding: await getDefaultEmbedder().embed(input.prompt!) };
    }
    if (input.type === 'graduate') {
      autoGraduationScheduler.schedule(
        getProjectKeyForSession(sessionId),
        () => runGraduationWithWriterLock(sessionId),
        { evaluation: input.evaluation === true }
      );
      return { ok: true, memories: [] };
    }

    const service = input.projectPath !== undefined
      ? getServiceForProject(input.projectPath)
      : getServiceForSession(sessionId);
    const prompt = input.prompt!;
    const laneRequest = { topK: input.topK!, minScore: input.minScore!, sessionId, excludeSessionId: input.excludeSessionId };
    let result;
    try {
      result = await service.retrieveMemories(prompt, semanticLaneRetrievalOptions(laneRequest));
    } catch (error) {
      if (!isVectorSessionFilterError(error)) {
        throw error;
      }

      // LanceDB field-case mismatch can fail sessionId filtering.
      // Retry without session filter and keep project strict scoping.
      result = await service.retrieveMemories(prompt, semanticLaneRetrievalOptions(laneRequest, false));
    }

    const memories = result.memories.filter((m) => m.event.sessionId !== input.excludeSessionId).map((m) => ({
      type: m.event.eventType,
      content: m.event.content,
      id: m.event.id,
      score: m.score,
      sessionId: m.event.sessionId,
      origin: eventOrigin(m.event)
    }));

    return {
      ok: true,
      memories,
      ...(input.projectPath !== undefined ? { projectHash: hashProjectPath(input.projectPath) } : {})
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ERR_DLOPEN_FAILED') unusableRuntime = true;
    return makeSemanticDaemonErrorResponse(error);
  }
}

function createServer(): net.Server {
  return net.createServer({ allowHalfOpen: true }, (socket) => {
    if (isDaemonBuildStale()) {
      // Drop the connection instead of answering: every client already retries
      // through ensureDaemonRunning() on a connection error, so refusing here
      // makes the retry land on a daemon running the new build. Answering with
      // an error object would instead surface as a normal failed request.
      socket.destroy();
      void shutdown(0, 'process-shutdown').catch(() => process.exit(0));
      return;
    }

    scheduleIdleShutdown();
    socket.setEncoding('utf8');

    let requestRaw = '';

    socket.on('data', (chunk) => {
      requestRaw += chunk;
      if (requestRaw.length > 1024 * 1024) {
        socket.end(JSON.stringify({ ok: false, error: 'request too large' }));
      }
    });

    socket.on('end', async () => {
      const response = await handleSemanticDaemonRequest(requestRaw);
      socket.end(JSON.stringify(response));
      if (daemonMustRetire()) {
        void shutdown(0, 'process-shutdown').catch(() => process.exit(0));
        return;
      }
      scheduleIdleShutdown();
    });

    socket.on('error', () => {
      // Ignore per-socket errors to keep daemon process alive.
    });
  });
}

async function socketInUse(p: string): Promise<boolean> {
  if (!fs.existsSync(p)) return false;
  return new Promise((resolve) => {
    let settled = false;
    const client = net.createConnection(p);
    const done = (alive: boolean) => {
      if (settled) return;
      settled = true;
      client.destroy();
      resolve(alive);
    };
    client.on('connect', () => done(true));
    client.on('error', () => done(false));
    setTimeout(() => done(false), 120).unref();
  });
}

async function listenServer(): Promise<void> {
  const socketDir = path.dirname(SOCKET_PATH);
  if (!fs.existsSync(socketDir)) {
    fs.mkdirSync(socketDir, { recursive: true });
  }

  if (await socketInUse(SOCKET_PATH)) {
    process.exit(0);
  }

  if (fs.existsSync(SOCKET_PATH)) {
    try {
      fs.unlinkSync(SOCKET_PATH);
    } catch {
      // Ignore stale socket unlink failures.
    }
  }

  server = createServer();

  await new Promise<void>((resolve, reject) => {
    if (!server) {
      reject(new Error('daemon server not initialized'));
      return;
    }

    server.once('error', reject);
    server.listen(SOCKET_PATH, () => {
      server?.off('error', reject);
      resolve();
    });
  });
}

async function shutdown(
  code: number,
  reason: RuntimeModelReleaseReason = 'process-shutdown'
): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  if (idleTimer) {
    clearTimeout(idleTimer);
  }
  idleTimer = null;

  await autoGraduationScheduler.shutdown();

  const closePromises: Promise<void>[] = [];
  for (const service of serviceCache.values()) {
    closePromises.push(service.shutdown().catch(() => undefined));
  }
  await Promise.all(closePromises);
  serviceCache.clear();
  await disposeDefaultEmbedder(reason).catch(() => undefined);

  if (server) {
    await new Promise<void>((resolve) => {
      server?.close(() => resolve());
    });
  }
  server = null;

  if (fs.existsSync(SOCKET_PATH)) {
    try {
      fs.unlinkSync(SOCKET_PATH);
    } catch {
      // Ignore socket cleanup failure.
    }
  }

  markRuntimeProcessStopped();
  process.exit(code);
}

function installProcessHandlers(): void {
  if (processHandlersInstalled) return;
  processHandlersInstalled = true;

  process.on('SIGINT', () => { shutdown(0, 'process-shutdown').catch(() => process.exit(0)); });
  process.on('SIGTERM', () => { shutdown(0, 'process-shutdown').catch(() => process.exit(0)); });
  process.on('uncaughtException', () => { shutdown(1, 'process-shutdown').catch(() => process.exit(1)); });
  process.on('unhandledRejection', () => { shutdown(1, 'process-shutdown').catch(() => process.exit(1)); });
}

export async function main(): Promise<void> {
  installProcessHandlers();
  await listenServer();
  registerRuntimeProcess('semantic-daemon');
  scheduleIdleShutdown();
}
