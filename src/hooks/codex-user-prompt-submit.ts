#!/usr/bin/env node
/** Codex prompt-time retrieval. */
import { runHook } from '../adapters/claude/hooks/hook-runtime.js';
import { formatClaudeContextHookOutput, tagRecalledMemory } from '../adapters/claude/hooks/hook-output.js';
import { reportRecallDiagnostic } from '../adapters/claude/hooks/recall-diagnostics.js';
import { nativeRecallOwnedByHost } from '../services/recall-host-contract.js';

/**
 * Claude gets 300 characters and can open the rest with the memory tools.
 * Codex usually has no such tools, so what it is given is all it can use.
 */
const PREVIEW_CHARS = 1_000;

void runHook({
  name: 'codex-user-prompt-submit',
  recallEvent: 'UserPromptSubmit',
  fallbackOutput: '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit"}}'
}, async () => {
  if (nativeRecallOwnedByHost()) {
    reportRecallDiagnostic({ event: 'UserPromptSubmit', stage: 'complete', outcome: 'delegated', contextChars: 0 });
    return formatClaudeContextHookOutput('UserPromptSubmit', '');
  }
  const { main } = await import('../adapters/claude/hooks/user-prompt-submit.js');
  const hostWorker = process.env.CLAUDE_MEMORY_RECALL_OWNER === 'host-worker';
  return tagRecalledMemory(await main({ previewChars: PREVIEW_CHARS, persistPrompt: false, deliveryClient: hostWorker ? 'codex-host' : 'codex-hook', ...(hostWorker ? { maintenance: false, allowDaemonStart: false } : {}) }));
});
