import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ADHERENCE_STATE_DIR = path.join(os.homedir(), '.claude-code', 'memory');

/** What the prompt hook remembers about a conversation between its prompts. */
export interface AdherenceState {
  sessionId: string;
  turnCount: number;
  lastCheckedTurn: number;
  lastPrompt: string;
  lastReason?: string;
  updatedAt: string;
  /** Content hashes of the passages still in the conversation's context, in the order they were shown. */
  shownPassages?: string[];
  /** The number of the last memory shown, over the whole conversation. */
  lastShownNumber?: number;
  /** When the conversation was last compacted. */
  lastCompactedAt?: string;
}

function getAdherenceStatePath(sessionId: string): string {
  return path.join(ADHERENCE_STATE_DIR, `.adherence-state-${sessionId}.json`);
}

export function readAdherenceState(sessionId: string): AdherenceState {
  try {
    const filePath = getAdherenceStatePath(sessionId);
    if (!fs.existsSync(filePath)) {
      return {
        sessionId,
        turnCount: 0,
        lastCheckedTurn: 0,
        lastPrompt: '',
        lastReason: 'init',
        updatedAt: new Date().toISOString()
      };
    }

    const data = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(data) as AdherenceState;
    if (parsed.sessionId !== sessionId) throw new Error('session mismatch');
    return parsed;
  } catch {
    return {
      sessionId,
      turnCount: 0,
      lastCheckedTurn: 0,
      lastPrompt: '',
      lastReason: 'init',
      updatedAt: new Date().toISOString()
    };
  }
}

export function writeAdherenceState(state: AdherenceState): void {
  try {
    if (!fs.existsSync(ADHERENCE_STATE_DIR)) {
      fs.mkdirSync(ADHERENCE_STATE_DIR, { recursive: true });
    }
    const filePath = getAdherenceStatePath(state.sessionId);
    const tempPath = filePath + '.tmp';
    fs.writeFileSync(tempPath, JSON.stringify(state));
    fs.renameSync(tempPath, filePath);
  } catch {
    // non-critical
  }
}

/** After a compaction the conversation no longer holds the memories it was shown. */
export function recordCompaction(sessionId: string): void {
  writeAdherenceState({ ...readAdherenceState(sessionId), shownPassages: [], lastCompactedAt: new Date().toISOString() });
}
