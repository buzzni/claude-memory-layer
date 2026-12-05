import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProjectStoragePath } from '../../src/core/registry/project-path.js';
import { handleToolCall } from '../../src/extensions/mcp/handlers.js';

/**
 * #311: a value an operation tool stores is filtered until nothing changes.
 * This one takes three passes: masking the token gives `api_key` the word
 * boundary its rule needs, that match takes the code fence, and the fence no
 * longer hides the private section. The tool masked credentials, then ran
 * the filter once, and stored the section in the clear.
 */
const THREE_PASSES = `see ghp_${'a1'.repeat(18)}api_key: \`\`\` <private>secret-orchid</private>\`\`\``;

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('MCP operation tools store settled text (#311)', () => {
  it('stores a checkpoint label and state without the private section three passes uncover', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cml-operation-settle-'));
    roots.push(root);
    const home = join(root, 'home');
    mkdirSync(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('CLAUDE_MEMORY_ASSET_PERMISSION_MODE', 'legacy');
    const projectPath = join(root, 'project');

    const result = await handleToolCall('mem-checkpoint-create', {
      projectPath,
      targetType: 'session',
      targetId: 'session-settle',
      label: THREE_PASSES,
      state: { note: THREE_PASSES },
      actor: 'tester'
    });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);

    const db = new Database(join(getProjectStoragePath(projectPath), 'events.sqlite'), { readonly: true });
    try {
      const row = db.prepare('SELECT title, summary, state_json FROM memory_checkpoints WHERE session_id = ?').get('session-settle') as Record<string, string>;
      expect(row).toBeDefined();
      for (const stored of [row.title, row.summary, row.state_json]) {
        expect(stored).not.toContain('secret-orchid');
        expect(stored).not.toContain('<private>');
      }
    } finally {
      db.close();
    }
  });
});
