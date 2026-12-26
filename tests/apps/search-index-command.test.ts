import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  formatSearchIndexReport,
  resolveSearchIndexOptions,
  runSearchIndexCommand
} from '../../src/apps/cli/search-index-command.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

/** A project store whose full-text indexes keep their own copy of the text, as 2.5.30 left them. */
async function contentCopyStore(): Promise<string> {
  const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), 'cml-search-index-'));
  roots.push(storagePath);
  const store = new SQLiteEventStore(path.join(storagePath, 'events.sqlite'));
  await store.initialize();
  for (let i = 0; i < 300; i++) {
    await store.append({
      eventType: i % 3 === 0 ? 'agent_response' : 'tool_observation',
      sessionId: 's1',
      timestamp: new Date(Date.UTC(2026, 0, 1) + i * 1000),
      content: `rollback answer ${i} ${'lorem ipsum dolor sit amet '.repeat(40)}`
    });
  }
  store.getDatabase().exec(`
    DROP TRIGGER events_fts_insert; DROP TRIGGER events_fts_delete; DROP TRIGGER events_fts_update;
    DROP TRIGGER events_conversation_fts_insert; DROP TRIGGER events_conversation_fts_delete; DROP TRIGGER events_conversation_fts_update;
    DROP TABLE events_fts; DROP TABLE events_conversation_fts;
    CREATE VIRTUAL TABLE events_fts USING fts5(content, event_id UNINDEXED, tokenize='porter unicode61');
    CREATE VIRTUAL TABLE events_conversation_fts USING fts5(content, event_id UNINDEXED, tokenize='porter unicode61');
    INSERT INTO events_fts(rowid, content, event_id) SELECT rowid, content, id FROM events;
    INSERT INTO events_conversation_fts(rowid, content, event_id)
    SELECT rowid, content, id FROM events WHERE event_type != 'tool_observation';
  `);
  await store.vacuum();
  await store.close();
  return storagePath;
}

describe('repair search-index options', () => {
  it('previews by default, and vacuums only with --apply', () => {
    expect(resolveSearchIndexOptions({}, '/repo/app')).toEqual({ projectPath: '/repo/app', apply: false, vacuum: false });
    expect(resolveSearchIndexOptions({ project: '/repo/b', apply: true, vacuum: true }))
      .toEqual({ projectPath: '/repo/b', apply: true, vacuum: true });
    expect(() => resolveSearchIndexOptions({ vacuum: true })).toThrow('--vacuum requires --apply');
    expect(() => resolveSearchIndexOptions({ project: '' })).toThrow('--project must not be empty');
  });
});

describe('repair search-index', () => {
  it('previews an old store without changing it', async () => {
    const storagePath = await contentCopyStore();
    const sizeBefore = fs.statSync(path.join(storagePath, 'events.sqlite')).size;

    const report = await runSearchIndexCommand(storagePath, { apply: false, vacuum: false });

    expect(report).toMatchObject({ store: 'existing', layoutBefore: 'content-copy', layoutAfter: 'content-copy', events: 300 });
    expect(report.reclaimableBytes).toBeGreaterThan(300 * 1000);
    expect(report.conversion).toBeUndefined();
    expect(fs.statSync(path.join(storagePath, 'events.sqlite')).size).toBe(sizeBefore);
    expect(formatSearchIndexReport(report)).toContain('Re-run with --apply');
  });

  it('converts with --apply, and shrinks the file with --vacuum', async () => {
    const storagePath = await contentCopyStore();
    const progress: string[] = [];

    const converted = await runSearchIndexCommand(storagePath, { apply: true, vacuum: false }, { onProgress: (line) => progress.push(line) });
    expect(converted).toMatchObject({ layoutBefore: 'content-copy', layoutAfter: 'external-content', conversion: { converted: true, rows: 300 } });
    expect(converted.vacuum).toBeUndefined();
    expect(formatSearchIndexReport(converted)).toContain('--vacuum');

    const vacuumed = await runSearchIndexCommand(storagePath, { apply: true, vacuum: true });
    expect(vacuumed).toMatchObject({ layoutBefore: 'external-content', conversion: { converted: false } });
    expect(vacuumed.vacuum!.fileBytesAfter).toBeLessThan(vacuumed.vacuum!.fileBytesBefore * 0.75);
    expect(vacuumed.reclaimableBytes).toBe(0);

    const store = new SQLiteEventStore(path.join(storagePath, 'events.sqlite'));
    try {
      expect((await store.keywordSearch('rollback answer 3', 3)).map((row) => row.event.content.slice(0, 17))).toContain('rollback answer 3');
    } finally {
      await store.close();
    }
  });

  it('refuses to vacuum without free disk about the size of the store, before changing anything', async () => {
    const storagePath = await contentCopyStore();

    await expect(runSearchIndexCommand(storagePath, { apply: true, vacuum: true }, { freeDiskBytes: () => 1024 }))
      .rejects.toThrow(/free disk/);

    expect((await runSearchIndexCommand(storagePath, { apply: false, vacuum: false })).layoutAfter).toBe('content-copy');
  });

  it('says so when the project has no store', async () => {
    const storagePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cml-search-index-')), 'missing');
    roots.push(path.dirname(storagePath));

    const report = await runSearchIndexCommand(storagePath, { apply: true, vacuum: false });

    expect(report).toEqual({ store: 'missing', apply: true });
    expect(fs.existsSync(storagePath)).toBe(false);
    expect(formatSearchIndexReport(report)).toContain('No project store');
  });
});
