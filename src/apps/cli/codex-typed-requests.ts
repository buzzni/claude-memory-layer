/**
 * What a person typed in a Codex conversation, read from its session file.
 */

import { isCodexSessionScaffold, normalizeUserPrompt } from '../../core/prompt-normalizer.js';
import { forEachLine } from './doctor-capture.js';

export interface CodexTypedRequests {
  sessionId: string;
  cwd: string | null;
  /** Oldest first. */
  requests: Array<{ at: number; text: string }>;
}

interface CodexRow {
  timestamp?: unknown;
  type?: unknown;
  payload?: { type?: unknown; role?: unknown; content?: unknown; id?: unknown; cwd?: unknown; source?: unknown };
}

/** Null for a conversation no person typed in: `codex exec`, or one another agent started. */
export function readCodexTypedRequests(file: string): CodexTypedRequests | null {
  let conversation: CodexTypedRequests | null = null;
  let started = false;
  forEachLine(file, (line) => {
    if (started && (conversation === null || !line.includes('"user"'))) return;
    let row: CodexRow;
    try {
      row = JSON.parse(line.toString('utf8')) as CodexRow;
    } catch {
      return; // a row cut off mid-write
    }
    const payload = row.payload;
    if (!started) {
      if (row.type !== 'session_meta') return;
      started = true;
      // A string names the app; an object describes the agent that opened a sub-conversation.
      if (typeof payload?.id === 'string' && payload.source !== 'exec' && (typeof payload.source !== 'object' || payload.source === null)) {
        conversation = { sessionId: payload.id, cwd: typeof payload.cwd === 'string' ? payload.cwd : null, requests: [] };
      }
      return;
    }
    if (row.type !== 'response_item' || payload?.type !== 'message' || payload.role !== 'user' || !Array.isArray(payload.content)) return;
    const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
    if (!Number.isFinite(at)) return;
    const text = (payload.content as Array<{ text?: unknown }>)
      .map((block) => (typeof block?.text === 'string' ? block.text : ''))
      .filter((block) => block && !isCodexSessionScaffold(block))
      .join('\n');
    const prompt = normalizeUserPrompt(text);
    if (prompt.kind === 'user' && prompt.requestText.trim()) conversation!.requests.push({ at, text: prompt.requestText });
  });
  return conversation;
}
