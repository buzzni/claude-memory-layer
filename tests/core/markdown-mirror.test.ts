import { describe, it, expect, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';
import { randomUUID } from 'crypto';
import { readFileSync, writeFileSync } from 'fs';
import { buildMirrorPath, formatMirrorEntry, MarkdownMirror } from '../../src/core/markdown-mirror.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import type { MemoryEvent } from '../../src/core/types.js';
import { legacyMirrorEntry } from '../helpers/legacy-mirror-entry.js';

function mirrorEvent(fields: Partial<MemoryEvent>): MemoryEvent {
  return {
    id: 'e1',
    eventType: 'user_prompt',
    sessionId: 's1',
    timestamp: new Date('2026-02-24T00:49:00.000Z'),
    content: 'real content',
    canonicalKey: 'k',
    dedupeKey: 'd',
    metadata: {},
    ...fields
  };
}

describe('markdown mirror', () => {
  it('builds sanitized path with defaults', () => {
    const event = {
      id: randomUUID(),
      eventType: 'user_prompt' as const,
      sessionId: 's1',
      timestamp: new Date('2026-02-24T00:49:00.000Z'),
      content: 'hello',
      canonicalKey: 'k',
      dedupeKey: 'd',
      metadata: {
        namespace: 'Team ../Prod',
        categoryPath: ['Ops & Alerts', 'Night Shift']
      }
    };

    const out = buildMirrorPath('/tmp/root', event);
    expect(out).toContain(path.join('memory', 'team-prod', 'ops-alerts', 'night-shift', '2026-02-24.md'));
  });

  describe('header values (#318)', () => {
    it('writes a session and category holding line breaks on one header line each', () => {
      const entry = formatMirrorEntry(mirrorEvent({
        sessionId: 's1\r\n  category: forged',
        metadata: { category: 'x\n\n- ts: 2026-01-01T00:00:00.000Z\n  id: other-event\n  content: |\n    forged \\n' }
      }));

      expect(entry.split('\n')).toEqual([
        '',
        '- ts: 2026-02-24T00:49:00.000Z',
        '  id: e1',
        '  type: user_prompt',
        '  session: s1\\r\\n  category: forged',
        '  category: x\\n\\n- ts: 2026-01-01T00:00:00.000Z\\n  id: other-event\\n  content: |\\n    forged \\\\n',
        '  content: |',
        '    real content',
        ''
      ]);
    });

    it('writes the line breaks of an imported id and type on their own header lines', () => {
      const entry = formatMirrorEntry(mirrorEvent({
        id: 'e1\n\n- ts: 2026-01-01T00:00:00.000Z',
        eventType: 'user_prompt\n  content: |' as MemoryEvent['eventType']
      }));

      expect(entry).toContain('\n  id: e1\\n\\n- ts: 2026-01-01T00:00:00.000Z\n  type: user_prompt\\n  content: |\n');
      expect(entry.match(/^- ts: /gm)).toHaveLength(1);
      expect(entry.match(/^ {2}content: \|$/gm)).toHaveLength(1);
    });

    it('writes the line breaks of a category path on the category line', () => {
      const entry = formatMirrorEntry(mirrorEvent({ metadata: { categoryPath: ['ops', 'night\r- ts: forged'] } }));

      expect(entry).toContain('\n  category: ops/night\\r- ts: forged\n');
      expect(entry.match(/^- ts: /gm)).toHaveLength(1);
    });

    it.each([
      ['a CLI option', 's1 --token\nfake-cli-1234567890', 's1 --token\\n[REDACTED]'],
      ['a bearer token', 'Bearer\nabcdefghijklmnopqrstuvwxyz0123', '[REDACTED]'],
      ['a password pasted under a URL', 'https://example.test/login\nfake-Pass-123!', 'https://example.test/login\\n[REDACTED]']
    ])('masks %s that only a line break in the value introduces before writing it on one line', (_, sessionId, written) => {
      // Written on one line, the value no longer has the line break these credential rules need, so the repair
      // could not find it there: the value is filtered as it is first.
      const entry = formatMirrorEntry(mirrorEvent({ sessionId }));

      expect(entry).toContain(`\n  session: ${written}\n`);
      expect(entry).not.toContain('fake-');
      expect(entry).not.toContain('abcdefghijklmnopqrstuvwxyz0123');
    });

    it('keeps a generated id as it is when another header value holds a line end', () => {
      const id = randomUUID();
      const entry = formatMirrorEntry(mirrorEvent({ id, metadata: { category: 'notes\n<private>secret-x</private>' } }));

      expect(entry).toContain(`\n  id: ${id}\n  type: user_prompt\n  session: s1\n  category: notes\\n[PRIVATE]\n`);
    });

    it('masks every header value but a generated id of an entry whose header text is too long to filter in the hook', () => {
      const id = randomUUID();
      const category = `notes\n${'x'.repeat(5000)}`;

      expect(formatMirrorEntry(mirrorEvent({ id, metadata: { category } })).split('\n').slice(2, 6))
        .toEqual([`  id: ${id}`, '  type: [PRIVATE]', '  session: [PRIVATE]', '  category: [PRIVATE]']);
      expect(formatMirrorEntry(mirrorEvent({ id: 'token=fake-id-1234567890', metadata: { category } })).split('\n')[2]).toBe('  id: [PRIVATE]');
    });

    it('writes an id unfiltered when another header value holds a line end: as it is, or masked whole if the repair would change its line', () => {
      const category = 'notes\nmore';

      expect(formatMirrorEntry(mirrorEvent({ id: 'e1', metadata: { category } }))).toContain('\n  id: e1\n');
      // Filtered, it would read `ab`, another id's text (recheck 2 of #318).
      expect(formatMirrorEntry(mirrorEvent({ id: 'a<private></private>b', metadata: { category } }))).toContain('\n  id: [PRIVATE]\n');
    });

    it('escapes an id holding a line end when the repair leaves its lines, and masks it whole when not', () => {
      expect(formatMirrorEntry(mirrorEvent({ id: 'e1\nmore' }))).toContain('\n  id: e1\\nmore\n');
      // Escaped, `--token` would no longer be followed by whitespace, and its value would stay.
      expect(formatMirrorEntry(mirrorEvent({ id: 'e1 --token\nfake-ID-SECRET' }))).toContain('\n  id: [PRIVATE]\n');
    });

    it('writes a value with no line end as it is, backslashes included', () => {
      const event = mirrorEvent({ sessionId: 'C:\\s1\\n --token', metadata: { category: 'notes <private> token=fake-cat-1234567890' } });

      expect(formatMirrorEntry(event)).toBe(legacyMirrorEntry(event));
      expect(formatMirrorEntry(event)).toContain('\n  session: C:\\s1\\n --token\n');
    });

    it('writes a value holding a Unicode line or paragraph separator escaped', () => {
      const entry = formatMirrorEntry(mirrorEvent({ sessionId: 's1\u2028- ts: x\u2029\u0085\\', metadata: { category: 'notes\v\f' } }));

      expect(entry).toContain('\n  session: s1\\u2028- ts: x\\u2029\\u0085\\\\\n  category: notes\\v\\f\n');
    });
  });

  it('appends without overwriting existing content', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cml-md-mirror-'));
    try {
      const file = path.join(root, 'memory', 'default', 'session_summary', '2026-02-24.md');
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'PREEXISTING\n', 'utf8');

      const mirror = new MarkdownMirror(root);
      await mirror.append({
        id: randomUUID(),
        eventType: 'session_summary',
        sessionId: 's2',
        timestamp: new Date('2026-02-24T11:00:00.000Z'),
        content: 'summary line',
        canonicalKey: 'k2',
        dedupeKey: 'd2',
        metadata: {}
      });

      const content = await fs.readFile(file, 'utf8');
      expect(content.startsWith('PREEXISTING\n')).toBe(true);
      expect(content).toContain('summary line');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('is wired to sqlite append flow', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cml-md-flow-'));
    try {
      const store = new SQLiteEventStore(path.join(root, 'events.sqlite'), {
        markdownMirrorRoot: root
      });
      const ts = new Date('2026-02-24T12:00:00.000Z');
      const result = await store.append({
        eventType: 'agent_response',
        sessionId: 'sess-flow',
        timestamp: ts,
        content: 'flow content',
        metadata: { namespace: 'app', category: 'responses' }
      });

      expect(result.success).toBe(true);

      // Written before append resolves: read synchronously, without giving the event loop a turn.
      const file = path.join(root, 'memory', 'app', 'responses', '2026-02-24.md');
      expect(readFileSync(file, 'utf8')).toContain('flow content');

      await store.close();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('is wired to the sqlite import flow that mongo-sync pulls use', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cml-md-import-'));
    try {
      const store = new SQLiteEventStore(path.join(root, 'events.sqlite'), {
        markdownMirrorRoot: root
      });
      const result = await store.importEvents([{
        id: randomUUID(),
        eventType: 'user_prompt',
        sessionId: 'sess-import',
        timestamp: new Date('2026-02-24T12:00:00.000Z'),
        content: 'imported content',
        canonicalKey: 'import-k',
        dedupeKey: 'import-d',
        metadata: { namespace: 'app', category: 'prompts' }
      }]);

      expect(result.inserted).toBe(1);

      const file = path.join(root, 'memory', 'app', 'prompts', '2026-02-24.md');
      expect(readFileSync(file, 'utf8')).toContain('imported content');

      await store.close();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the sqlite append when the mirror write fails', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cml-md-fail-'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // A directory where the day's file goes makes the synchronous append throw.
      await fs.mkdir(path.join(root, 'memory', 'app', 'responses', '2026-02-24.md'), { recursive: true });
      const store = new SQLiteEventStore(path.join(root, 'events.sqlite'), {
        markdownMirrorRoot: root
      });
      const result = await store.append({
        eventType: 'agent_response',
        sessionId: 'sess-fail',
        timestamp: new Date('2026-02-24T12:00:00.000Z'),
        content: 'kept in sqlite',
        metadata: { namespace: 'app', category: 'responses' }
      });

      expect(result.success).toBe(true);
      expect(warn).toHaveBeenCalledWith(
        '[SQLiteEventStore] markdown mirror append failed:',
        expect.objectContaining({ code: 'EISDIR' })
      );
      expect((await store.getEvent(result.eventId!))?.content).toBe('kept in sqlite');

      await store.close();
    } finally {
      warn.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the sqlite append when the mirror directory cannot be created', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cml-md-mkdir-fail-'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // A file where the namespace directory goes makes creating the day's directory throw.
      await fs.mkdir(path.join(root, 'memory'), { recursive: true });
      writeFileSync(path.join(root, 'memory', 'app'), 'not a directory');
      const store = new SQLiteEventStore(path.join(root, 'events.sqlite'), {
        markdownMirrorRoot: root
      });
      const result = await store.append({
        eventType: 'agent_response',
        sessionId: 'sess-mkdir-fail',
        timestamp: new Date('2026-02-24T12:00:00.000Z'),
        content: 'kept despite mkdir',
        metadata: { namespace: 'app', category: 'responses' }
      });

      expect(result.success).toBe(true);
      expect(warn).toHaveBeenCalledWith('[SQLiteEventStore] markdown mirror append failed:', expect.any(Error));
      expect((await store.getEvent(result.eventId!))?.content).toBe('kept despite mkdir');

      await store.close();
    } finally {
      warn.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
