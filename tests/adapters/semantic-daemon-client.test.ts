import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

/**
 * What a caller waits for when no semantic daemon is running. A daemon that
 * has just started loads its model on the first search, so a prompt that waits
 * for the start (1.5 s) and then for that search (2 s) gets nothing back for
 * it: 5.3 s on one machine, against 0.5 s for the other searches alone.
 */

const child = vi.hoisted(() => ({ spawn: vi.fn(() => ({ unref: () => undefined })) }));

vi.mock('child_process', () => ({ spawn: child.spawn }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  // The daemon script is a build output; the source tree has only its .ts.
  return { ...actual, existsSync: (file: string) => String(file).endsWith('semantic-daemon.js') || actual.existsSync(file) };
});

const roots: string[] = [];
const request = { sessionId: 'session-client', projectPath: '/repo/앱', prompt: '배포 승인 절차', topK: 5, minScore: 0.4 };

async function loadClient() {
  return import('../../src/adapters/claude/hooks/semantic-daemon-client.js');
}

beforeEach(() => {
  const root = mkdtempSync(path.join(tmpdir(), 'cml-daemon-'));
  roots.push(root);
  // Nothing listens here, as when the daemon went idle and exited.
  vi.stubEnv('CLAUDE_MEMORY_SEMANTIC_SOCKET', path.join(root, 'd.sock'));
  vi.stubEnv('CLAUDE_MEMORY_SEMANTIC_DAEMON_START_MS', '80');
  child.spawn.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('semantic daemon client without a running daemon', () => {
  it('waits for the daemon it starts when the caller can wait', async () => {
    const { retrieveSemanticMemories } = await loadClient();

    await expect(retrieveSemanticMemories(request, 200)).rejects.toThrow('semantic daemon start timeout (80ms)');

    expect(child.spawn).toHaveBeenCalledTimes(1);
  });

  it('starts the daemon for later requests and reports this one unanswered when the caller cannot wait', async () => {
    const { retrieveSemanticMemories } = await loadClient();

    await expect(retrieveSemanticMemories(request, 200, { waitForDaemonStart: false })).rejects.toMatchObject({ code: 'ENOENT' });

    expect(child.spawn).toHaveBeenCalledTimes(1);
    expect(child.spawn.mock.calls[0][2]).toMatchObject({ detached: true, stdio: 'ignore' });
  });

  it('starts no daemon when the caller may not', async () => {
    const { retrieveSemanticMemories } = await loadClient();

    await expect(retrieveSemanticMemories(request, 200, { allowDaemonStart: false, waitForDaemonStart: false }))
      .rejects.toMatchObject({ code: 'ENOENT' });

    expect(child.spawn).not.toHaveBeenCalled();
  });

  it('starts one daemon for a hook that asks twice', async () => {
    const { retrieveSemanticMemories, scheduleSemanticGraduation } = await loadClient();

    await expect(retrieveSemanticMemories(request, 200, { waitForDaemonStart: false })).rejects.toMatchObject({ code: 'ENOENT' });
    await scheduleSemanticGraduation('session-client', 200, { waitForDaemonStart: false });

    expect(child.spawn).toHaveBeenCalledTimes(1);
  });

  it('leaves the graduation pass to a later prompt instead of waiting for the daemon', async () => {
    const { scheduleSemanticGraduation } = await loadClient();

    await expect(scheduleSemanticGraduation('session-client', 200, { waitForDaemonStart: false })).resolves.toBeUndefined();

    expect(child.spawn).toHaveBeenCalledTimes(1);
  });
});
