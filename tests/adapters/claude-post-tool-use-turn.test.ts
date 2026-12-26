import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Claude Code does not wait for PostToolUse (it is registered `async`), so
 * the conversation can move to its next prompt while a call is still being
 * stored. Opening the store is where a hook waits, on a store another process
 * has locked, so the call's turn is read before that.
 */

const service = {
  storeToolObservation: vi.fn().mockResolvedValue({ success: true, eventId: 'ev-1' }),
  recordCaptureSkipped: vi.fn().mockResolvedValue(undefined)
};
const opening = vi.hoisted(() => ({ store: () => undefined as void }));

vi.mock('../../src/services/memory-service.js', () => ({
  getLightweightMemoryService: () => {
    opening.store();
    return service;
  }
}));

const SESSION = 'session-turn';
let home: string;

beforeEach(() => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), 'cml-post-tool-use-turn-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('CLAUDE_MEMORY_OPERATIONS_CONFIG_PATH', join(home, 'operations.json'));
  service.storeToolObservation.mockClear();
  opening.store = () => undefined;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  rmSync(home, { recursive: true, force: true });
});

describe('PostToolUse turn of a call stored in the background', () => {
  it('keeps the turn the call ran in when the next prompt starts while the store opens', async () => {
    const { writeTurnState } = await import('../../src/core/turn-state.js');
    writeTurnState(SESSION, 'turn-of-the-call', 'user');
    opening.store = () => writeTurnState(SESSION, 'turn-of-the-next-prompt', 'user');
    const { captureToolObservation } = await import('../../src/adapters/claude/hooks/post-tool-use.js');

    await captureToolObservation({
      session_id: SESSION,
      tool_name: 'Edit',
      tool_input: { file_path: join(home, '문서', '설정.ts'), old_string: 'a', new_string: 'b' },
      tool_response: { filePath: join(home, '문서', '설정.ts') }
    } as never);

    expect(service.storeToolObservation.mock.calls[0][1].metadata.turnId).toBe('turn-of-the-call');
  });
});
