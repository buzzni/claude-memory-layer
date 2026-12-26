import { RECALLED_MEMORY_TAG, sanitizeRecallText } from '../../../core/recall-sanitizer.js';
import { safeErrorCode } from './recall-diagnostics.js';

export type ClaudeContextHookEvent = 'SessionStart' | 'UserPromptSubmit' | 'PreToolUse';

export interface ClaudeContextHookOutput {
  hookSpecificOutput: {
    hookEventName: ClaudeContextHookEvent;
    additionalContext?: string;
  };
}

/**
 * Build the JSON envelope Claude Code actually consumes for context injection.
 * Every hook that injects recalled memory (Claude and Codex) leaves through
 * here, so this is where recalled text is sanitized.
 */
export function formatClaudeContextHookOutput(
  hookEventName: ClaudeContextHookEvent,
  context: string
): string {
  const sanitized = sanitizeRecallText(context);
  const output: ClaudeContextHookOutput = {
    hookSpecificOutput: {
      hookEventName,
      ...(sanitized ? { additionalContext: sanitized } : {})
    }
  };
  return JSON.stringify(output);
}

/**
 * What SessionStart prints when it could not reach the store. The session
 * goes on, and one line says that memory is off: to the person
 * (`systemMessage`) and to the model (`additionalContext`), the only reader
 * in a host that shows no hook messages. A hook that cannot reach the store
 * fails the same way on every later event, and none of those says anything.
 *
 * Built from the error's code alone: its text names store paths.
 */
export function formatMemoryUnavailableHookOutput(
  hookEventName: ClaudeContextHookEvent,
  failure: { error: unknown; stage: 'service' | 'retrieval' },
  nodeVersion: string = process.version
): string {
  const code = safeErrorCode(failure.error);
  const notice = code === 'ERR_DLOPEN_FAILED'
    ? `claude-memory-layer: memory is off. The Node running its hooks (${nodeVersion}) cannot load its SQLite module, `
      + 'so nothing is recalled or saved until that is fixed. Run: claude-memory-layer doctor'
    : `claude-memory-layer: memory did not load for this session because its store could not be ${failure.stage === 'service' ? 'opened' : 'read'}`
      + `${code === 'other' ? '' : ` (${code})`}. Nothing was recalled, and this session is probably not being saved. `
      + 'Run: claude-memory-layer doctor';
  return JSON.stringify({ systemMessage: notice, hookSpecificOutput: { hookEventName, additionalContext: notice } });
}

/**
 * Enclose the injected context of a finished envelope in a tag.
 *
 * A host that runs Codex may send injected context and the user's request as
 * one message, which is what the transcript then holds. The tag is how the
 * importer (normalizeUserPrompt) tells the two apart; recalled text cannot
 * close it, because sanitizeRecallText has already defused the tag name inside
 * the envelope.
 */
export function tagRecalledMemory(output: string): string {
  const envelope = JSON.parse(output) as ClaudeContextHookOutput;
  const context = envelope.hookSpecificOutput.additionalContext?.trim();
  if (!context) return output;
  envelope.hookSpecificOutput.additionalContext = `<${RECALLED_MEMORY_TAG}>\n${context}\n</${RECALLED_MEMORY_TAG}>`;
  return JSON.stringify(envelope);
}

export function isHookEvaluationMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CLAUDE_MEMORY_EVAL_MODE === 'true';
}

/**
 * Delivery evidence for injected memories (specs/recent-memory-patterns R3).
 *
 * Selecting and formatting a memory is not delivering it. A hook body registers
 * a reporter while it still holds the trace context; the runtime invokes it
 * after the stdout write actually settles, so `emitted` means the bytes left
 * this process and `failed` means the write reported an error. Neither claims
 * the model read anything.
 */
export type HookDeliveryOutcome = { status: 'emitted' | 'failed'; error?: unknown };
export type HookDeliveryReporter = (outcome: HookDeliveryOutcome) => void | Promise<void>;

let pendingDeliveryReporter: HookDeliveryReporter | null = null;

export function registerHookDeliveryReporter(reporter: HookDeliveryReporter | null): void {
  pendingDeliveryReporter = reporter;
}

/** Invoke and clear the registered reporter. Safe to call when none is set. */
export async function reportHookDelivery(outcome: HookDeliveryOutcome): Promise<void> {
  const reporter = pendingDeliveryReporter;
  pendingDeliveryReporter = null;
  if (!reporter) return;
  try {
    await reporter(outcome);
  } catch {
    // Delivery telemetry must never break the hook envelope.
  }
}
