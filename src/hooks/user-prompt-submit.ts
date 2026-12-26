#!/usr/bin/env node
/**
 * Compatibility entrypoint for the Claude user-prompt-submit hook.
 *
 * Implementation lives in the Claude adapter layer so core stays platform-agnostic.
 */
import { main } from '../adapters/claude/hooks/user-prompt-submit.js';
import { runHook } from '../adapters/claude/hooks/hook-runtime.js';

void runHook(
  { name: 'user-prompt-submit', recallEvent: 'UserPromptSubmit', fallbackOutput: '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit"}}' },
  // The prompt has waited since the process was started, not since main().
  () => main({ startupMs: process.uptime() * 1000 })
);
