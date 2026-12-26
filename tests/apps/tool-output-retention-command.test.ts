import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  formatToolOutputRetentionReport,
  resolveToolOutputRetentionOptions,
  runToolOutputRetention
} from '../../src/apps/cli/tool-output-retention-command.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import { sqliteAll } from '../../src/core/sqlite-wrapper.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const NOW = new Date('2026-12-26T00:00:00.000Z');
const OFF = { enabled: false, olderThanDays: 90 };
const ON = { enabled: true, olderThanDays: 90 };

function longOutput(tag: string): string {
  return `${tag} start ${'x'.repeat(10_000)} end`;
}

function tempHome(): { homeDir: string; memoryRoot: string } {
  const homeDir = mkdtempSync(path.join(tmpdir(), 'cml-tool-retention-cli-'));
  roots.push(homeDir);
  const memoryRoot = path.join(homeDir, '.claude-code', 'memory');
  mkdirSync(path.join(memoryRoot, 'projects'), { recursive: true });
  return { homeDir, memoryRoot };
}

async function seedStore(storagePath: string, tags: string[]): Promise<string> {
  mkdirSync(storagePath, { recursive: true });
  const dbPath = path.join(storagePath, 'events.sqlite');
  const store = new SQLiteEventStore(dbPath);
  await store.initialize();
  for (const tag of tags) {
    await store.append({
      eventType: 'tool_observation',
      sessionId: 's1',
      timestamp: new Date('2026-06-01T00:00:00.000Z'),
      content: longOutput(tag)
    });
  }
  await store.close();
  return dbPath;
}

async function contents(dbPath: string): Promise<string[]> {
  const store = new SQLiteEventStore(dbPath);
  await store.initialize();
  try {
    return sqliteAll<{ content: string }>(store.getDatabase(), 'SELECT content FROM events ORDER BY rowid')
      .map((row) => row.content);
  } finally {
    await store.close();
  }
}

describe('resolveToolOutputRetentionOptions', () => {
  it('takes the age from operations.json unless the command names one', () => {
    expect(resolveToolOutputRetentionOptions({}, { enabled: true, olderThanDays: 45 })).toMatchObject({
      apply: false, olderThanDays: 45, allProjects: false
    });
    expect(resolveToolOutputRetentionOptions({ olderThanDays: '120', apply: true, allProjects: true }, ON))
      .toMatchObject({ apply: true, olderThanDays: 120, allProjects: true });
  });

  it('rejects an age that is not a positive whole number of days', () => {
    expect(() => resolveToolOutputRetentionOptions({ olderThanDays: '0' }, ON)).toThrow('--older-than-days');
    expect(() => resolveToolOutputRetentionOptions({ olderThanDays: '1.5' }, ON)).toThrow('--older-than-days');
  });

  it('refuses --apply while retention.toolOutput is off, and --project with --all-projects', () => {
    expect(() => resolveToolOutputRetentionOptions({ apply: true }, OFF)).toThrow('retention.toolOutput');
    expect(() => resolveToolOutputRetentionOptions({ project: '/x', allProjects: true }, ON)).toThrow('--all-projects');
  });
});

describe('runToolOutputRetention', () => {
  it('previews every store without changing any, whether or not retention is on', async () => {
    const { homeDir, memoryRoot } = tempHome();
    const first = await seedStore(path.join(memoryRoot, 'projects', 'aaaaaaaa'), ['one', 'two']);
    const second = await seedStore(path.join(memoryRoot, 'projects', 'bbbbbbbb'), []);
    const global = await seedStore(memoryRoot, ['three']);
    const before = [await contents(first), await contents(second), await contents(global)];

    const report = await runToolOutputRetention(
      resolveToolOutputRetentionOptions({ allProjects: true }, OFF),
      { homeDir, now: NOW }
    );

    expect(report.apply).toBe(false);
    const byStore = Object.fromEntries(report.stores.map((store) => [store.store, store.report?.rowsTrimmed]));
    expect(byStore).toEqual({ global: 1, aaaaaaaa: 2, bbbbbbbb: 0 });
    expect([await contents(first), await contents(second), await contents(global)]).toEqual(before);

    const text = formatToolOutputRetentionReport(report);
    expect(text).toContain('DRY RUN');
    expect(text).toContain('aaaaaaaa');
    expect(text).toContain('Re-run with --apply');
  });

  it('trims the named project store when retention is on and says the file shrinks only after VACUUM', async () => {
    const { homeDir, memoryRoot } = tempHome();
    const projectPath = path.join(homeDir, 'work', 'app');
    const { hashProjectPath } = await import('../../src/core/registry/project-path.js');
    const dbPath = await seedStore(path.join(memoryRoot, 'projects', hashProjectPath(projectPath)), ['one']);

    const report = await runToolOutputRetention(
      resolveToolOutputRetentionOptions({ project: projectPath, apply: true }, ON),
      { homeDir, now: NOW }
    );

    expect(report.stores).toHaveLength(1);
    expect(report.stores[0].report?.rowsTrimmed).toBe(1);
    const [content] = await contents(dbPath);
    expect(content).toContain('one start');
    expect(content).toContain('characters trimmed by tool-output retention');
    const text = formatToolOutputRetentionReport(report);
    expect(text).toContain('APPLIED');
    expect(text).toContain('VACUUM');
  });
});
