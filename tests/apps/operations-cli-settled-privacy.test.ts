// @load-sensitive: loads the whole CLI module graph in-process (about 5s cold) to run
// the registered checkpoint command; under parallel load that nears the unit timeout.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import Database from 'better-sqlite3';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getProjectStoragePath } from '../../src/core/registry/project-path.js';

/**
 * #311: a value an operation command stores is filtered until nothing changes.
 * This one takes three passes: masking the token gives `api_key` the word
 * boundary its rule needs, that match takes the code fence, and the fence no
 * longer hides the private section. Run in this process (no CLI process, no
 * embedding model).
 */
const THREE_PASSES = `see ghp_${'a1'.repeat(18)}api_key: \`\`\` <private>secret-orchid</private>\`\`\``;

let home = '';

// Commander 12 keeps option values across parses, so the CLI is loaded afresh
// and the program caught at the module's own program.parse().
async function runCli(...args: string[]): Promise<void> {
  vi.resetModules();
  const parse = vi.spyOn(Command.prototype, 'parse').mockImplementationOnce(function (this: Command) {
    return this;
  });
  let program: Command;
  try {
    await import('../../src/apps/cli/index.js');
    program = parse.mock.contexts[0] as Command;
  } finally {
    parse.mockRestore();
  }
  await program.parseAsync(args, { from: 'user' });
}

describe('operation commands store settled text (#311)', () => {
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), 'cml-operations-cli-settle-'));
    vi.stubEnv('HOME', home);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('stores a checkpoint label without the private section three passes uncover', async () => {
    const project = path.join(home, 'work', 'app');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runCli(
      'checkpoint', 'create', '--project', project, '--target-type', 'session', '--target-id', 'session-settle',
      '--label', THREE_PASSES, '--apply', '--json'
    );

    expect(error).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);
    const db = new Database(path.join(getProjectStoragePath(project), 'events.sqlite'), { readonly: true });
    try {
      const row = db.prepare('SELECT title, summary FROM memory_checkpoints WHERE session_id = ?').get('session-settle') as Record<string, string>;
      expect(row).toBeDefined();
      for (const stored of [row.title, row.summary]) {
        expect(stored).not.toContain('secret-orchid');
        expect(stored).not.toContain('<private>');
      }
    } finally {
      db.close();
    }
  });
});
