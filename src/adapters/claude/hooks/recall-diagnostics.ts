import type { HostCheckpoint, HostTimings } from '../../../core/retrieval-telemetry.js';
import type { ClaudeContextHookEvent } from './hook-output.js';

type RecallStage = 'input' | 'registry' | 'service' | 'retrieval' | 'complete' | 'runtime';
type RecallOutcome = 'selected' | 'empty' | 'skipped' | 'delegated' | 'error';
const ERROR_CODES = new Set([
  'EPERM', 'EACCES', 'SQLITE_CANTOPEN', 'SQLITE_READONLY', 'SQLITE_BUSY',
  'SQLITE_LOCKED', 'SQLITE_CORRUPT', 'SQLITE_NOTADB', 'invalid_input', 'timeout'
]);

/** Never serialize exceptions: their messages/stacks often contain store paths. */
export function reportRecallDiagnostic(input: {
  event: ClaudeContextHookEvent;
  stage: RecallStage;
  outcome: RecallOutcome;
  contextChars?: number;
  error?: unknown;
}): void {
  const owner = process.env.CLAUDE_MEMORY_RECALL_OWNER;
  const mode = owner === 'host' || owner === 'host-worker' ? owner : 'native';
  const code = input.error && typeof input.error === 'object' && 'code' in input.error
    ? (input.error as { code: unknown }).code : undefined;
  const errorCode = typeof code === 'string' && ERROR_CODES.has(code) ? code : 'other';
  const record = {
    version: 1,
    event: input.event,
    stage: input.stage,
    outcome: input.outcome,
    mode,
    ...(input.contextChars !== undefined ? { contextChars: input.contextChars } : {}),
    ...(input.error !== undefined ? { errorCode } : {})
  };
  try {
    console.error(`[cml-recall] ${JSON.stringify(record)}`);
  } catch {
    // Diagnostics must not interfere with the single safe stdout envelope.
  }
}

// Happy 496 terminates the whole child after 3 s. Reserve 1.3 s for launch
// overhead, local retrieval, disclosure, trace writes and stdout delivery.
export function hostSemanticBudget(configuredMs: number, elapsedMs: number): number {
  return Math.max(0, Math.min(configuredMs, 1700 - Math.ceil(elapsedMs)));
}

/**
 * No search starts this long after the process did: a running SQLite search
 * cannot be interrupted, and at 3 s everything found so far is lost. The last
 * search, the trace writes and stdout delivery get the second in between.
 */
export const HOST_SEARCH_START_LIMIT_MS = 2_000;

export function reportHostCheckpoint(timings: HostTimings, stage: HostCheckpoint | 'output'): void {
  try {
    const elapsedMs = Math.round(process.uptime() * 1000);
    if (stage !== 'output') timings[stage] = elapsedMs;
    process.stderr.write('[cml-recall-timing] ' + JSON.stringify({ stage, elapsedMs }) + '\n');
  } catch { /* Timing must not interrupt a hook. */ }
}
