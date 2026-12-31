import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';

import { hashProjectPath } from '../../src/core/registry/project-path.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import { sqliteAll } from '../../src/core/sqlite-wrapper.js';
import { tsxArgs, tsxCommand } from '../helpers/tsx-process.js';

it('previews and applies a local event replacement, audits it, and exposes processed history', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cml-supersede-cli-'));
  const project = path.join(home, 'project');
  const projectHash = hashProjectPath(project);
  const memoryRoot = path.join(home, '.claude-code', 'memory');
  const storagePath = path.join(memoryRoot, 'projects', projectHash);
  const dbPath = path.join(storagePath, 'events.sqlite');
  const run = (...args: string[]) => spawnSync(tsxCommand, tsxArgs(
    'src/apps/cli/index.ts', 'repair', ...args, '--project', project
  ), { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8' });
  const openSnapshot = () => new SQLiteEventStore(dbPath, {
    readonly: true, snapshot: true, canonicalMemoryRoot: memoryRoot
  });
  const audits = (store: SQLiteEventStore) => sqliteAll(store.getDatabase(),
    'SELECT target_id, source_event_ids FROM memory_governance_audit WHERE operation = ?', ['quarantine']);

  try {
    for (const args of [
      ['supersede-event', 'old', 'new'],
      ['supersede-event', 'old', 'new', '--apply'],
      ['superseded-event', 'old']
    ]) {
      const missing = run(...args);
      expect(missing.status, missing.stderr).toBe(1);
      expect(missing.stderr).toContain('No accessible project memory store');
      expect(existsSync(memoryRoot)).toBe(false);
    }

    mkdirSync(storagePath, { recursive: true });
    const original = 'Prior decision\nSee /fixture/private/design.md for details.';
    const writer = new SQLiteEventStore(dbPath);
    let oldId: string;
    let replacementId: string;
    let foreignId: string;
    try {
      const append = async (content: string, hash = projectHash) => {
        const result = await writer.append({
          eventType: 'user_prompt',
          sessionId: 'fixture',
          timestamp: new Date('2026-01-01T00:00:00Z'),
          content,
          metadata: { scope: { project: { hash } } }
        });
        if (!result.eventId) throw new Error('Fixture append failed');
        return result.eventId;
      };
      oldId = await append(original);
      replacementId = await append('Replacement decision');
      foreignId = await append('Foreign decision', hashProjectPath(path.join(home, 'other')));
    } finally {
      await writer.close();
    }

    const filesBefore = readdirSync(storagePath);
    const bytesBefore = readFileSync(dbPath);
    for (const [older, newer, message] of [
      [oldId, oldId, 'Two distinct event IDs'],
      ['missing', replacementId, 'explicit scope'],
      [oldId, 'missing', 'explicit scope'],
      [foreignId, replacementId, 'explicit scope'],
      [oldId, foreignId, 'explicit scope']
    ]) {
      const invalid = run('supersede-event', older, newer);
      expect(invalid.status, invalid.stderr).toBe(1);
      expect(invalid.stderr).toContain(message);
    }
    const preview = run('supersede-event', oldId, replacementId);
    expect(preview.status, preview.stderr).toBe(0);
    expect(preview.stdout).toContain('Dry run');
    expect(preview.stdout).toContain('--apply');
    expect(readdirSync(storagePath)).toEqual(filesBefore);
    expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);

    const before = openSnapshot();
    try {
      expect(await before.getEvent(oldId)).toMatchObject({ content: original });
      expect(audits(before)).toEqual([]);
    } finally {
      await before.close();
    }

    const apply = run('supersede-event', oldId, replacementId, '--apply');
    expect(apply.status, apply.stderr).toBe(0);
    expect(apply.stdout).toContain('Recorded event replacement');

    const hidden = run('supersede-event', replacementId, oldId);
    expect(hidden.status, hidden.stderr).toBe(1);
    expect(hidden.stderr).toContain('Both events must be visible');

    const history = run('superseded-event', oldId);
    expect(history.status, history.stderr).toBe(0);
    expect(JSON.parse(history.stdout)).toEqual({
      id: oldId,
      supersededBy: replacementId,
      contentPreview: 'Prior decision See [path] for details.'
    });

    const after = openSnapshot();
    try {
      expect(await after.getEvent(oldId)).toBeNull();
      expect(await after.getEvent(oldId, { includeQuarantined: true })).toMatchObject({ content: original });
      expect(await after.getEvent(replacementId)).not.toBeNull();
      expect(audits(after)).toEqual([{ target_id: oldId, source_event_ids: JSON.stringify([replacementId]) }]);
    } finally {
      await after.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
