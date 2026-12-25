import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { saycodeSQLiteEntry, createSQLiteDatabase, sqliteAll, sqliteClose, sqliteRun } from '../../src/core/sqlite-wrapper.js';
import { createSQLiteReadSnapshot } from '../../src/core/sqlite-read-snapshot.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';

describe('createSQLiteDatabase readonly semantics', () => {
  let dir: string;
  let dbPath: string;

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'cml-ro-open-'));
    dbPath = path.join(dir, 'events.sqlite');
    const db = createSQLiteDatabase(dbPath, { walMode: true });
    sqliteRun(db, 'CREATE TABLE rows (id INTEGER PRIMARY KEY, v TEXT)', []);
    sqliteRun(db, "INSERT INTO rows (v) VALUES ('first')", []);
    sqliteClose(db);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('default readonly opens the live database, not a frozen copy', () => {
    // The semantic daemon caches a readonly store for its whole lifetime and
    // must keep seeing rows written after it opened. A copy-on-open here made
    // the daemon serve permanently stale memories (v2.2.16 regression).
    const reader = createSQLiteDatabase(dbPath, { readonly: true });
    try {
      expect(sqliteAll(reader, 'SELECT v FROM rows', [])).toHaveLength(1);

      const writer = createSQLiteDatabase(dbPath, { walMode: true });
      sqliteRun(writer, "INSERT INTO rows (v) VALUES ('second')", []);
      sqliteClose(writer);

      expect(sqliteAll(reader, 'SELECT v FROM rows', [])).toHaveLength(2);
    } finally {
      sqliteClose(reader);
    }
  });

  it('snapshot readonly opens an isolated copy that later writes cannot reach', () => {
    // Diagnostics keep the copy semantics: their guarantee is that reading
    // never touches the canonical memory root, and a point-in-time view is
    // acceptable for a one-shot inspection.
    const reader = createSQLiteDatabase(dbPath, { readonly: true, snapshot: true });
    try {
      const before = sqliteAll(reader, 'SELECT v FROM rows', []).length;

      const writer = createSQLiteDatabase(dbPath, { walMode: true });
      sqliteRun(writer, "INSERT INTO rows (v) VALUES ('after-snapshot')", []);
      sqliteClose(writer);

      expect(sqliteAll(reader, 'SELECT v FROM rows', [])).toHaveLength(before);
    } finally {
      sqliteClose(reader);
    }
  });

  it('allows snapshot cleanup to be called repeatedly', () => {
    const snapshot = createSQLiteReadSnapshot(dbPath);
    expect(() => {
      snapshot.cleanup();
      snapshot.cleanup();
    }).not.toThrow();
  });

  it('allows a symlink alias to a safe external snapshot directory', () => {
    const canonicalRoot = path.join(dir, 'canonical-safe-alias');
    mkdirSync(canonicalRoot);
    const canonicalDbPath = path.join(canonicalRoot, 'events.sqlite');
    const canonicalDb = createSQLiteDatabase(canonicalDbPath);
    sqliteRun(canonicalDb, 'CREATE TABLE rows (id INTEGER PRIMARY KEY)', []);
    sqliteClose(canonicalDb);
    const snapshotParent = path.join(dir, 'external-snapshot-parent');
    const snapshotAlias = path.join(dir, 'external-snapshot-alias');
    mkdirSync(snapshotParent);
    symlinkSync(snapshotParent, snapshotAlias);

    const reader = createSQLiteDatabase(canonicalDbPath, {
      readonly: true,
      snapshot: true,
      snapshotDirectory: snapshotAlias,
      canonicalMemoryRoot: canonicalRoot
    });
    try {
      expect(sqliteAll(reader, 'SELECT * FROM rows', [])).toEqual([]);
    } finally {
      sqliteClose(reader);
    }
  });

  it('rejects snapshot directories inside canonical storage and symlinked sources', () => {
    const canonicalRoot = path.join(dir, 'canonical-memory');
    const unsafeSnapshotParent = path.join(canonicalRoot, 'tmp');
    mkdirSync(unsafeSnapshotParent, { recursive: true });
    const canonicalDbPath = path.join(canonicalRoot, 'events.sqlite');
    const canonicalDb = createSQLiteDatabase(canonicalDbPath);
    sqliteRun(canonicalDb, 'CREATE TABLE rows (id INTEGER PRIMARY KEY)', []);
    sqliteClose(canonicalDb);
    expect(() => createSQLiteDatabase(canonicalDbPath, {
      readonly: true,
      snapshot: true,
      snapshotDirectory: unsafeSnapshotParent,
      canonicalMemoryRoot: canonicalRoot
    })).toThrowError(expect.objectContaining({ code: 'SQLITE_SNAPSHOT_UNSAFE_LOCATION' }));

    const aliasRoot = path.join(dir, 'snapshot-alias');
    symlinkSync(unsafeSnapshotParent, aliasRoot);
    const aliasChild = path.join(aliasRoot, 'nested');
    mkdirSync(path.join(unsafeSnapshotParent, 'nested'));
    expect(() => createSQLiteDatabase(canonicalDbPath, {
      readonly: true,
      snapshot: true,
      snapshotDirectory: aliasChild,
      canonicalMemoryRoot: canonicalRoot
    })).toThrowError(expect.objectContaining({ code: 'SQLITE_SNAPSHOT_UNSAFE_LOCATION' }));

    const linkedPath = path.join(dir, 'linked-events.sqlite');
    symlinkSync(dbPath, linkedPath);
    expect(() => createSQLiteDatabase(linkedPath, { readonly: true, snapshot: true }))
      .toThrowError(expect.objectContaining({ code: 'SQLITE_SNAPSHOT_UNSAFE_SOURCE' }));
  });

  it('rejects a source reached through a symlinked project-store directory', () => {
    const canonicalRoot = path.join(dir, 'canonical-source-root');
    const realStore = path.join(canonicalRoot, 'real-store');
    const projectsRoot = path.join(canonicalRoot, 'projects');
    mkdirSync(realStore, { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
    const realDbPath = path.join(realStore, 'events.sqlite');
    const db = createSQLiteDatabase(realDbPath);
    sqliteRun(db, 'CREATE TABLE owned (id INTEGER PRIMARY KEY)', []);
    sqliteClose(db);
    const linkedStore = path.join(projectsRoot, 'deadbeef');
    symlinkSync(realStore, linkedStore);

    expect(() => createSQLiteDatabase(path.join(linkedStore, 'events.sqlite'), {
      readonly: true,
      snapshot: true,
      canonicalMemoryRoot: canonicalRoot
    })).toThrowError(expect.objectContaining({ code: 'SQLITE_SNAPSHOT_UNSAFE_SOURCE' }));
  });

  it('forwards snapshot safety options through SQLiteEventStore', () => {
    const canonicalRoot = path.join(dir, 'event-store-canonical');
    const unsafeSnapshotParent = path.join(canonicalRoot, 'tmp');
    mkdirSync(unsafeSnapshotParent, { recursive: true });
    const canonicalDbPath = path.join(canonicalRoot, 'events.sqlite');
    const db = createSQLiteDatabase(canonicalDbPath);
    sqliteRun(db, 'CREATE TABLE events (id TEXT PRIMARY KEY)', []);
    sqliteClose(db);

    expect(() => new SQLiteEventStore(canonicalDbPath, {
      readonly: true,
      snapshot: true,
      snapshotDirectory: unsafeSnapshotParent,
      canonicalMemoryRoot: canonicalRoot
    })).toThrowError(expect.objectContaining({ code: 'SQLITE_SNAPSHOT_UNSAFE_LOCATION' }));
  });
});

describe('createSQLiteReadSnapshot clone isolation', () => {
  it('clones (or copies) into an independent file and leaves the source untouched', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cml-snapshot-clone-'));
    try {
      const source = path.join(dir, 'events.sqlite');
      writeFileSync(source, Buffer.from('SQLite format 3\0fixture-bytes'));
      const before = readFileSync(source);
      const snapshot = createSQLiteReadSnapshot(source);
      try {
        expect(statSync(snapshot.databasePath).ino).not.toBe(statSync(source).ino);
        expect(readFileSync(snapshot.databasePath)).toEqual(before);
        writeFileSync(snapshot.databasePath, 'mutated');
        expect(readFileSync(source)).toEqual(before);
      } finally {
        snapshot.cleanup();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('createSQLiteReadSnapshot stale snapshot sweep', () => {
  // cleanup() only runs when the connection is closed. A process that exits
  // without closing (killed MCP server, crashed hook) used to leave a full
  // database copy behind for good — 29 copies, 31G in one day on one machine.
  const deadPid = (): number => spawnSync(process.execPath, ['-e', '']).pid!;

  it('removes snapshots whose owning process has exited and keeps live ones', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cml-snapshot-sweep-'));
    try {
      const source = path.join(dir, 'events.sqlite');
      writeFileSync(source, Buffer.from('SQLite format 3\0fixture-bytes'));
      const parent = path.join(dir, 'tmp');
      mkdirSync(parent);
      const orphan = path.join(parent, `cml-sqlite-read-${deadPid()}-AbC123`);
      const live = path.join(parent, `cml-sqlite-read-${process.pid}-XyZ789`);
      for (const stale of [orphan, live]) {
        mkdirSync(stale);
        writeFileSync(path.join(stale, 'events.sqlite'), 'copy');
      }

      const snapshot = createSQLiteReadSnapshot(source, { snapshotDirectory: parent });
      try {
        expect(existsSync(orphan)).toBe(false);
        expect(existsSync(live)).toBe(true);
        expect(path.basename(path.dirname(snapshot.databasePath))).toMatch(
          new RegExp(`^cml-sqlite-read-${process.pid}-`)
        );
      } finally {
        snapshot.cleanup();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sweeps one parent at most every ten minutes, since listing a crowded one is slow', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cml-snapshot-sweep-often-'));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const source = path.join(dir, 'events.sqlite');
      writeFileSync(source, Buffer.from('SQLite format 3\0fixture-bytes'));
      const parent = path.join(dir, 'tmp');
      mkdirSync(parent);
      createSQLiteReadSnapshot(source, { snapshotDirectory: parent }).cleanup();
      const orphan = path.join(parent, `cml-sqlite-read-${deadPid()}-AbC123`);
      mkdirSync(orphan);

      createSQLiteReadSnapshot(source, { snapshotDirectory: parent }).cleanup();
      expect(existsSync(orphan)).toBe(true);

      vi.setSystemTime(Date.now() + 10 * 60_000);
      createSQLiteReadSnapshot(source, { snapshotDirectory: parent }).cleanup();
      expect(existsSync(orphan)).toBe(false);
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes unowned legacy snapshots only once they are a day old', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cml-snapshot-sweep-legacy-'));
    try {
      const source = path.join(dir, 'events.sqlite');
      writeFileSync(source, Buffer.from('SQLite format 3\0fixture-bytes'));
      const parent = path.join(dir, 'tmp');
      mkdirSync(parent);
      const oldLegacy = path.join(parent, 'cml-sqlite-read-OldAbc');
      const freshLegacy = path.join(parent, 'cml-sqlite-read-NewAbc');
      const unrelated = path.join(parent, 'cml-other-OldAbc');
      for (const legacy of [oldLegacy, freshLegacy, unrelated]) mkdirSync(legacy);
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      utimesSync(oldLegacy, twoDaysAgo, twoDaysAgo);
      utimesSync(unrelated, twoDaysAgo, twoDaysAgo);

      createSQLiteReadSnapshot(source, { snapshotDirectory: parent }).cleanup();

      expect(existsSync(oldLegacy)).toBe(false);
      expect(existsSync(freshLegacy)).toBe(true);
      expect(existsSync(unrelated)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('signed Saycode SQLite driver selection', () => {
  const runtime = '/Applications/Saycode.app/Contents/Resources/node-runtime/node';
  const mismatch = Object.assign(new Error('dlopen(better_sqlite3.node): mapping process and mapped file (non-platform) have different Team IDs'), { code: 'ERR_DLOPEN_FAILED' });

  it('selects the matching JS and native package inside the running app', () => {
    expect(saycodeSQLiteEntry(mismatch, 'darwin', runtime)).toBe(
      '/Applications/Saycode.app/Contents/Resources/app.asar.unpacked/node_modules/better-sqlite3/lib/index.js'
    );
  });

  it('never redirects ordinary database errors, unrelated runtimes or ABI failures', () => {
    expect(saycodeSQLiteEntry(new Error('SQLITE_BUSY'), 'darwin', runtime)).toBeNull();
    expect(saycodeSQLiteEntry(Object.assign(new Error('wrong architecture'), { code: mismatch.code }), 'darwin', runtime)).toBeNull();
    expect(saycodeSQLiteEntry(mismatch, 'linux', runtime)).toBeNull();
    expect(saycodeSQLiteEntry(mismatch, 'darwin', '/usr/local/bin/node')).toBeNull();
    expect(saycodeSQLiteEntry(mismatch, 'darwin', runtime.replace('Saycode.app', 'Other.app'))).toBeNull();
  });
});

it('closes a newly opened connection if its WAL setup fails before the host can retry', async () => {
  const { default: Database } = await import('better-sqlite3');
  const close = vi.spyOn(Database.prototype, 'close');
  const pragma = vi.spyOn(Database.prototype, 'pragma').mockImplementationOnce(() => {
    throw Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' });
  });
  try {
    expect(() => createSQLiteDatabase(':memory:')).toThrow('locked');
    expect(close).toHaveBeenCalledOnce();
  } finally {
    close.mockRestore();
    pragma.mockRestore();
  }
});
