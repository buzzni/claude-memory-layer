/**
 * PreCompact Hook
 * Called right before Claude Code compacts the conversation. Saves where the
 * session stood as a checkpoint; SessionStart (source "compact") re-injects it.
 *
 * Claude Code input:
 * { session_id, transcript_path, cwd, hook_event_name, trigger: 'manual' | 'auto', custom_instructions }
 *
 * Its stdout becomes instructions for the compaction summary (Claude Code
 * keeps up to 10,000 characters). In the sessions of the `precompact-guidance`
 * experiment's on arm it asks the summary to keep what the next turns need;
 * otherwise it prints nothing. Exit code 2 would block the compaction, so it
 * always fails open.
 */

import { isAbsolute } from 'path';
import { readStdin } from './hook-runtime.js';
import { saveCompactionCheckpoint } from './compaction-checkpoint.js';
import { sessionExperimentArm } from '../../../core/session-experiment.js';

/** `CLAUDE_MEMORY_EXPERIMENT_PRECOMPACT_GUIDANCE=on` or `off` puts every session in one arm. */
export const PRECOMPACT_GUIDANCE_EXPERIMENT = 'precompact-guidance';

/** What work continuing after the compaction looks up again most (specs/work-continuity-2026-12-25, stage 2). */
export const PRECOMPACT_SUMMARY_GUIDANCE = [
  'In the summary, keep these, in this order:',
  '1. Remaining work and any question waiting for the user.',
  '2. Decisions made and the reason for each.',
  '3. Approaches that failed, and why.',
  '4. Commands run to verify the work, and their results.',
  '5. Files still being changed, as path:line ranges.',
  'Copy values, paths and commands exactly.'
].join('\n');

interface PreCompactInput {
  session_id: string;
  cwd: string;
  trigger?: string;
}

export async function main(): Promise<string> {
  let input: PreCompactInput;
  try {
    input = JSON.parse(await readStdin());
    if (!input || typeof input.cwd !== 'string' || !isAbsolute(input.cwd)
      || typeof input.session_id !== 'string' || !input.session_id.trim()) {
      throw new Error('invalid hook input');
    }
  } catch {
    return '';
  }

  try {
    await saveCompactionCheckpoint({
      cwd: input.cwd,
      sessionId: input.session_id,
      trigger: input.trigger === 'manual' || input.trigger === 'auto' ? input.trigger : 'unknown'
    });
  } catch (error) {
    if (process.env.CLAUDE_MEMORY_DEBUG) console.error('PreCompact hook error:', error);
  }
  return sessionExperimentArm(PRECOMPACT_GUIDANCE_EXPERIMENT, input.session_id) === 'on' ? PRECOMPACT_SUMMARY_GUIDANCE : '';
}
