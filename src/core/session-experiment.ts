/**
 * On/off experiments split by conversation.
 *
 * A behavior change is turned on for half of the sessions, chosen from the
 * session id, so a report can compare the two halves over the same days. The
 * arm is a pure function of the id: nothing is stored, and a report recomputes
 * it from a transcript's file name.
 */

import { createHash } from 'node:crypto';

export type ExperimentArm = 'on' | 'off';

/** `CLAUDE_MEMORY_EXPERIMENT_<NAME>` set to `on` or `off` puts every session in that arm. */
export function experimentOverrideVariable(experiment: string): string {
  return `CLAUDE_MEMORY_EXPERIMENT_${experiment.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

export function sessionExperimentArm(
  experiment: string,
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): ExperimentArm {
  const setting = (env[experimentOverrideVariable(experiment)] ?? '').trim().toLowerCase();
  if (setting === 'on' || setting === 'off') return setting;
  return createHash('sha256').update(`${experiment}:${sessionId}`).digest()[0]! % 2 === 0 ? 'on' : 'off';
}
