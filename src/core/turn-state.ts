/**
 * Turn State Management
 *
 * Manages a per-session turn_id state file that links events within a conversation turn.
 *
 * Flow:
 * 1. UserPromptSubmit generates a new turn_id and writes it to a state file
 * 2. PostToolUse reads the current turn_id to associate tool observations with the turn
 * 3. Stop reads the turn_id to associate agent responses, then cleans up
 *
 * State file location: ~/.claude-code/memory/.turn-state-{session_id}.json
 *
 * The file is small (just a JSON with turnId + timestamp) and uses atomic writes
 * to prevent corruption from concurrent hook execution.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const TURN_STATE_DIR = path.join(os.homedir(), '.claude-code', 'memory');

/** What opened the turn; automated notifications open a turn without a stored user prompt. */
export type TurnTrigger = 'user' | 'task_notification' | 'scaffold_only';

interface TurnState {
  turnId: string;
  sessionId: string;
  createdAt: string;
  turnTrigger?: TurnTrigger;
}

/**
 * Get the state file path for a session
 */
function getStatePath(sessionId: string): string {
  return path.join(TURN_STATE_DIR, `.turn-state-${sessionId}.json`);
}

/**
 * Write a new turn state for a session.
 * Called by UserPromptSubmit hook when a new user prompt arrives.
 */
export function writeTurnState(sessionId: string, turnId: string, turnTrigger?: TurnTrigger): void {
  try {
    // Ensure directory exists
    if (!fs.existsSync(TURN_STATE_DIR)) {
      fs.mkdirSync(TURN_STATE_DIR, { recursive: true });
    }

    const state: TurnState = {
      turnId,
      sessionId,
      createdAt: new Date().toISOString(),
      ...(turnTrigger ? { turnTrigger } : {})
    };

    const filePath = getStatePath(sessionId);
    const tempPath = filePath + '.tmp';

    // Atomic write: write to temp file then rename
    fs.writeFileSync(tempPath, JSON.stringify(state));
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    // Non-critical: if we can't write turn state, events just won't be grouped
    if (process.env.CLAUDE_MEMORY_DEBUG) {
      console.error('Failed to write turn state:', error);
    }
  }
}

/**
 * Read the current turn_id for a session.
 * Called by PostToolUse and Stop hooks to associate events with the current turn.
 * Returns null if no turn state exists (events won't be grouped).
 */
export function readTurnState(sessionId: string): string | null {
  return readTurnStateDetails(sessionId)?.turnId ?? null;
}

/** Like readTurnState, plus the trigger recorded by UserPromptSubmit (absent for older state files). */
export function readTurnStateDetails(sessionId: string): { turnId: string; turnTrigger?: TurnTrigger } | null {
  try {
    const filePath = getStatePath(sessionId);

    if (!fs.existsSync(filePath)) {
      return null;
    }

    const data = fs.readFileSync(filePath, 'utf-8');
    const state: TurnState = JSON.parse(data);

    // Validate the state belongs to this session
    if (state.sessionId !== sessionId) {
      return null;
    }

    // Check staleness: if the turn state is older than 30 minutes, ignore it
    const createdAt = new Date(state.createdAt).getTime();
    const now = Date.now();
    if (now - createdAt > 30 * 60 * 1000) {
      // Stale turn state, clean up
      clearTurnState(sessionId);
      return null;
    }

    const turnTrigger = state.turnTrigger === 'user'
      || state.turnTrigger === 'task_notification'
      || state.turnTrigger === 'scaffold_only'
      ? state.turnTrigger
      : undefined;
    return { turnId: state.turnId, ...(turnTrigger ? { turnTrigger } : {}) };
  } catch (error) {
    // Non-critical: return null if we can't read
    if (process.env.CLAUDE_MEMORY_DEBUG) {
      console.error('Failed to read turn state:', error);
    }
    return null;
  }
}

/**
 * Clear the turn state for a session.
 * Called by Stop hook after processing agent responses.
 */
export function clearTurnState(sessionId: string): void {
  try {
    const filePath = getStatePath(sessionId);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch (error) {
    // Non-critical
    if (process.env.CLAUDE_MEMORY_DEBUG) {
      console.error('Failed to clear turn state:', error);
    }
  }
}

// ---------------------------------------------------------------------------
// Last Assistant Snippet State
// Persists the last ~500 chars of the assistant's response so the next
// UserPromptSubmit can enrich the retrieval query with conversation context.
// ---------------------------------------------------------------------------

const LAST_RESPONSE_SNIPPET_CHARS = 500;
const LAST_RESPONSE_MAX_AGE_MS = 2 * 60 * 60 * 1000;

interface LastResponseState {
  sessionId: string;
  snippet: string;
  createdAt: string;
}

function getLastResponsePath(sessionId: string): string {
  return path.join(TURN_STATE_DIR, `.last-response-${sessionId}.json`);
}

/** An answer from before this belongs to a session the user left. */
export function oldestUsableAnswerTime(): Date {
  return new Date(Date.now() - LAST_RESPONSE_MAX_AGE_MS);
}

/** The part of an answer the next prompt may be read with; null once it is too old. */
export function lastAssistantSnippet(text: string, answeredAt: Date): string | null {
  if (answeredAt < oldestUsableAnswerTime()) return null;
  return text.slice(0, LAST_RESPONSE_SNIPPET_CHARS) || null;
}

export function writeLastAssistantSnippet(sessionId: string, text: string): void {
  try {
    if (!fs.existsSync(TURN_STATE_DIR)) {
      fs.mkdirSync(TURN_STATE_DIR, { recursive: true });
    }
    const snippet = text.slice(0, LAST_RESPONSE_SNIPPET_CHARS);
    const state: LastResponseState = { sessionId, snippet, createdAt: new Date().toISOString() };
    const filePath = getLastResponsePath(sessionId);
    const tempPath = filePath + '.tmp';
    fs.writeFileSync(tempPath, JSON.stringify(state));
    fs.renameSync(tempPath, filePath);
  } catch {
    // non-critical
  }
}

export function readLastAssistantSnippet(sessionId: string): string | null {
  try {
    const filePath = getLastResponsePath(sessionId);
    if (!fs.existsSync(filePath)) return null;
    const state: LastResponseState = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (state.sessionId !== sessionId) return null;
    return lastAssistantSnippet(state.snippet, new Date(state.createdAt));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Pending Prompt State
// UserPromptSubmit stores the prompt only after retrieval, so that it cannot
// be retrieved as its own exact match. A hook the host kills in between never
// gets there; this file is what it leaves, and the session's next hook stores
// it. It exists only for the duration of one retrieval unless that happens.
// ---------------------------------------------------------------------------

interface PendingPromptState {
  sessionId: string;
  content: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

function getPendingPromptPath(sessionId: string): string {
  return path.join(TURN_STATE_DIR, `.pending-prompt-${sessionId}.json`);
}

/** `content` is what will be stored, so it must already be redacted. */
export function writePendingPrompt(sessionId: string, content: string, metadata: Record<string, unknown>): void {
  try {
    if (!fs.existsSync(TURN_STATE_DIR)) {
      fs.mkdirSync(TURN_STATE_DIR, { recursive: true });
    }
    const state: PendingPromptState = { sessionId, content, metadata, createdAt: new Date().toISOString() };
    const filePath = getPendingPromptPath(sessionId);
    const tempPath = filePath + '.tmp';
    fs.writeFileSync(tempPath, JSON.stringify(state));
    fs.renameSync(tempPath, filePath);
  } catch {
    // non-critical: the prompt is still stored on the normal path
  }
}

export function readPendingPrompt(
  sessionId: string
): { content: string; metadata: Record<string, unknown>; createdAt: string } | null {
  try {
    const filePath = getPendingPromptPath(sessionId);
    if (!fs.existsSync(filePath)) return null;
    const state: PendingPromptState = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (state.sessionId !== sessionId || typeof state.content !== 'string') return null;
    return { content: state.content, metadata: state.metadata ?? {}, createdAt: state.createdAt };
  } catch {
    return null;
  }
}

export function clearPendingPrompt(sessionId: string): void {
  try {
    fs.rmSync(getPendingPromptPath(sessionId), { force: true });
  } catch {
    // non-critical
  }
}

/**
 * Clean up stale turn state files (older than 1 hour).
 * Can be called periodically to prevent file accumulation.
 */
export function cleanupStaleTurnStates(): number {
  let cleaned = 0;

  try {
    if (!fs.existsSync(TURN_STATE_DIR)) return 0;

    const files = fs.readdirSync(TURN_STATE_DIR);
    const now = Date.now();

    for (const file of files) {
      if (!file.startsWith('.turn-state-') || !file.endsWith('.json')) continue;

      const filePath = path.join(TURN_STATE_DIR, file);

      try {
        const stat = fs.statSync(filePath);
        // Remove files older than 1 hour
        if (now - stat.mtimeMs > 60 * 60 * 1000) {
          fs.unlinkSync(filePath);
          cleaned++;
        }
      } catch {
        // Skip files we can't stat
      }
    }
  } catch {
    // Non-critical
  }

  return cleaned;
}
