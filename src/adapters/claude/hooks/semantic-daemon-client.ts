import { spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { readNumberEnv } from './hook-runtime.js';
import { hashProjectPath } from '../../../core/registry/project-path.js';

interface SemanticRequest {
  sessionId: string;
  /** Search outside this session; without it the daemon searches `sessionId` first. */
  excludeSessionId?: string;
  /** Authoritative project scope supplied by the hook, independent of registration. */
  projectPath?: string;
  prompt: string;
  topK: number;
  minScore: number;
}

export interface SemanticMemory {
  type: string;
  content: string;
  id?: string;
  score?: number;
  sessionId?: string;
  /** MemoryOrigin from the stored row; unvalidated until the caller normalizes it. */
  origin?: string;
}

interface SemanticDaemonRequest {
  type: 'retrieve' | 'graduate' | 'summarize' | 'embed';
  sessionId: string;
  excludeSessionId?: string;
  projectPath?: string;
  prompt?: string;
  topK?: number;
  minScore?: number;
  evaluation?: boolean;
}

export interface DaemonEmbedding {
  vector: number[];
  model: string;
  dimensions: number;
}

interface SemanticDaemonResponse {
  ok: boolean;
  projectHash?: string;
  memories?: SemanticMemory[];
  embedding?: DaemonEmbedding;
  error?: string;
}

const DEFAULT_SOCKET_PATH = path.join(
  os.homedir(),
  '.claude-code',
  'memory',
  'semantic-daemon.sock'
);

const DAEMON_SOCKET_PATH = process.env.CLAUDE_MEMORY_SEMANTIC_SOCKET || DEFAULT_SOCKET_PATH;
const DAEMON_START_TIMEOUT_MS = readNumberEnv('CLAUDE_MEMORY_SEMANTIC_DAEMON_START_MS', 1500, { integer: true, min: 0 });

let daemonStartPromise: Promise<void> | null = null;
let daemonStartedInBackground = false;

export interface DaemonStartOptions {
  /**
   * False when the caller is a prompt hook: the prompt waits for it, and a
   * daemon that has just started loads its model on the first search, so
   * waiting for the start and then for that search costs seconds and returns
   * nothing. The daemon is still started, for the requests after this one.
   */
  waitForDaemonStart?: boolean;
}

export async function retrieveSemanticMemories(
  request: SemanticRequest,
  timeoutMs: number,
  options: { allowDaemonStart?: boolean } & DaemonStartOptions = {}
): Promise<SemanticMemory[]> {
  if (request.projectPath !== undefined && !path.isAbsolute(request.projectPath)) {
    throw new Error('invalid semantic project scope');
  }
  const payload: SemanticDaemonRequest = {
    type: 'retrieve',
    sessionId: request.sessionId,
    ...(request.excludeSessionId !== undefined ? { excludeSessionId: request.excludeSessionId } : {}),
    ...(request.projectPath !== undefined ? { projectPath: request.projectPath } : {}),
    prompt: request.prompt,
    topK: request.topK,
    minScore: request.minScore,
    evaluation: process.env.CLAUDE_MEMORY_EVAL_MODE === 'true'
  };

  try {
    return (await requestFromDaemon(payload, timeoutMs)).memories || [];
  } catch (error) {
    if (!isConnectionError(error) || options.allowDaemonStart === false) {
      throw error;
    }
    if (options.waitForDaemonStart === false) {
      startDaemonInBackground();
      throw error;
    }

    await ensureDaemonRunning();
    return (await requestFromDaemon(payload, timeoutMs)).memories || [];
  }
}

/**
 * Embed one query with the model the running daemon holds, so the caller need
 * not load it. Never starts a daemon: a caller without one keeps its lexical
 * result. An older daemon answers "invalid request" and fails the same way.
 */
export async function embedQueryWithDaemon(text: string, timeoutMs: number): Promise<DaemonEmbedding> {
  const response = await requestFromDaemon({
    type: 'embed',
    sessionId: 'mcp-query',
    prompt: text,
    evaluation: process.env.CLAUDE_MEMORY_EVAL_MODE === 'true'
  }, timeoutMs);
  const embedding = response.embedding;
  if (!embedding || !Array.isArray(embedding.vector) || typeof embedding.model !== 'string') {
    throw new Error('semantic daemon returned no embedding');
  }
  return embedding;
}

/**
 * Ask the long-lived daemon to raise the levels of the memories earlier
 * answers used. Only its acknowledgement is waited for; the graduation pass
 * itself remains outside the hook response path.
 */
export async function scheduleSemanticGraduation(
  sessionId: string,
  timeoutMs: number = 500,
  options: DaemonStartOptions = {}
): Promise<void> {
  const payload: SemanticDaemonRequest = {
    type: 'graduate',
    sessionId,
    evaluation: process.env.CLAUDE_MEMORY_EVAL_MODE === 'true'
  };

  try {
    await requestFromDaemon(payload, timeoutMs);
  } catch (error) {
    if (!isConnectionError(error)) throw error;
    if (options.waitForDaemonStart === false) {
      // The session's next prompt schedules the pass again.
      startDaemonInBackground();
      return;
    }
    await ensureDaemonRunning();
    await requestFromDaemon(payload, timeoutMs);
  }
}

/**
 * Ask the daemon to build this session's outcome-focused summary. The daemon
 * acknowledges immediately and runs the LLM call in the background, so the Stop
 * hook never waits on it.
 */
export async function scheduleSessionSummary(
  sessionId: string,
  timeoutMs: number = 500
): Promise<void> {
  const payload: SemanticDaemonRequest = {
    type: 'summarize',
    sessionId,
    evaluation: process.env.CLAUDE_MEMORY_EVAL_MODE === 'true'
  };

  try {
    await requestFromDaemon(payload, timeoutMs);
  } catch (error) {
    if (!isConnectionError(error)) throw error;
    await ensureDaemonRunning();
    await requestFromDaemon(payload, timeoutMs);
  }
}

function requestFromDaemon(
  payload: SemanticDaemonRequest,
  timeoutMs: number
): Promise<SemanticDaemonResponse> {
  const expectedProjectHash = payload.projectPath !== undefined ? hashProjectPath(payload.projectPath) : undefined;
  return new Promise((resolve, reject) => {
    const client = net.createConnection(DAEMON_SOCKET_PATH);
    client.setEncoding('utf8');

    let settled = false;
    let responseRaw = '';
    const timer = setTimeout(() => {
      const timeoutError = new Error(`semantic daemon timeout (${timeoutMs}ms)`);
      (timeoutError as NodeJS.ErrnoException).code = 'ETIMEDOUT';
      settle(timeoutError);
      client.destroy();
    }, timeoutMs);

    const settle = (error?: Error, response?: SemanticDaemonResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve(response ?? { ok: true });
      }
    };

    client.on('connect', () => {
      client.end(JSON.stringify(payload));
    });

    client.on('data', (chunk) => {
      responseRaw += chunk;
      if (responseRaw.length > 4 * 1024 * 1024) {
        settle(new Error('semantic daemon response too large'));
        client.destroy();
      }
    });

    client.on('end', () => {
      try {
        const parsed = JSON.parse(responseRaw || '{}') as SemanticDaemonResponse;
        if (!parsed.ok) {
          settle(new Error(parsed.error || 'semantic daemon error'));
          return;
        }
        // Older daemons silently ignore projectPath and route through a
        // possibly stale session registry. Reject them rather than accepting
        // another project's memories; the caller can use its scoped SQLite lane.
        if (expectedProjectHash !== undefined && parsed.projectHash !== expectedProjectHash) {
          settle(new Error('semantic project scope not confirmed'));
          return;
        }
        settle(undefined, parsed);
      } catch (error) {
        settle(error as Error);
      }
    });

    client.on('error', (error) => {
      settle(error as Error);
    });
  });
}

export async function ensureDaemonRunning(): Promise<void> {
  if (daemonStartPromise) {
    return daemonStartPromise;
  }

  daemonStartPromise = (async () => {
    if (await canConnect()) {
      return;
    }

    spawnDaemon();

    const startDeadline = Date.now() + DAEMON_START_TIMEOUT_MS;
    while (Date.now() < startDeadline) {
      if (await canConnect()) {
        return;
      }
      await sleep(60);
    }

    throw new Error(`semantic daemon start timeout (${DAEMON_START_TIMEOUT_MS}ms)`);
  })();

  try {
    await daemonStartPromise;
  } finally {
    daemonStartPromise = null;
  }
}

/** Start the daemon once per process and return without waiting for it to listen. */
function startDaemonInBackground(): void {
  if (daemonStartedInBackground || daemonStartPromise) return;
  daemonStartedInBackground = true;
  try {
    spawnDaemon();
  } catch {
    // Best-effort: the request that found no daemon has already failed.
  }
}

function spawnDaemon(): void {
  // An isolated package verification must never leave a detached worker.
  if (process.env.CML_RECOVERY_CHECK === '1') return;
  const daemonScriptPath = getDaemonScriptPath();
  if (!fs.existsSync(daemonScriptPath)) {
    throw new Error(`semantic daemon script not found: ${daemonScriptPath}`);
  }

  const daemonDir = path.dirname(DAEMON_SOCKET_PATH);
  if (!fs.existsSync(daemonDir)) {
    fs.mkdirSync(daemonDir, { recursive: true });
  }

  const child = spawn(process.execPath, [daemonScriptPath], {
    detached: true,
    stdio: 'ignore',
    env: process.env
  });
  child.unref();
}

function getDaemonScriptPath(): string {
  return path.join(path.dirname(new URL(import.meta.url).pathname), 'semantic-daemon.js');
}

function canConnect(): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const client = net.createConnection(DAEMON_SOCKET_PATH);
    const finalize = (ok: boolean) => {
      if (settled) return;
      settled = true;
      client.destroy();
      resolve(ok);
    };

    client.on('connect', () => finalize(true));
    client.on('error', () => finalize(false));
    setTimeout(() => finalize(false), 120).unref();
  });
}

function isConnectionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EPIPE' || code === 'ECONNRESET';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
