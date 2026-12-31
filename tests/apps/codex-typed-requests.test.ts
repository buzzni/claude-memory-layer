import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readCodexTypedRequests } from '../../src/apps/cli/codex-typed-requests.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cml-codex-typed-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const user = (text: string, minute: number) => ({
  timestamp: new Date(Date.UTC(2026, 11, 11, 3, minute)).toISOString(), type: 'response_item',
  payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }
});

function session(source: unknown, rows: unknown[]): string {
  const file = join(dir, 'rollout-1.jsonl');
  writeFileSync(file, [{ type: 'session_meta', payload: { id: 'codex-1', cwd: '/work/app', source } }, ...rows]
    .map((row) => JSON.stringify(row)).join('\n') + '\n{"cut off');
  return file;
}

describe('requests typed in Codex', () => {
  it('returns what the person typed, without the setup messages and answers around it', () => {
    const file = session('vscode', [
      user('# AGENTS.md instructions for /work/app\n<INSTRUCTIONS>\nbe kind\n</INSTRUCTIONS>', 0),
      user('<environment_context>\n  <cwd>/work/app</cwd>\n</environment_context>', 0),
      user('fix the parser', 1),
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'the "user" asked' }] } },
      user('review it before the PR', 2)
    ]);

    expect(readCodexTypedRequests(file)).toEqual({
      sessionId: 'codex-1',
      cwd: '/work/app',
      requests: [
        { at: Date.UTC(2026, 11, 11, 3, 1), text: 'fix the parser' },
        { at: Date.UTC(2026, 11, 11, 3, 2), text: 'review it before the PR' }
      ]
    });
  });

  it.each([['a program (`codex exec`)', 'exec'], ['another agent', { subagent: 'review' }]])('leaves out a conversation started by %s', (_label, source) => {
    expect(readCodexTypedRequests(session(source, [user('review this diff', 1)]))).toBeNull();
  });
});
