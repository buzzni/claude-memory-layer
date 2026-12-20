import { randomUUID } from 'node:crypto';
import { mkdtempSync, lstatSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { makeCanonicalKey, makeDedupeKey } from './canonical-key.js';
import {
  isCodexSessionScaffold, normalizeUserPrompt, PROMPT_SCAFFOLD_KINDS, promptClassifierMetadata, redactPromptForStorage,
  type PromptScaffoldKind
} from './prompt-normalizer.js';
import { createSQLiteDatabase, type SQLiteDatabase } from './sqlite-wrapper.js';

interface PromptRow { id: string; session_id: string; content: string; metadata: string | null }

// Retain event IDs and historical dedupe aliases so citations and older importers still work.
function scan(db: SQLiteDatabase, apply: boolean) {
  const result = { examined: 0, eligible: 0, skipped: 0, clientOnly: 0, updated: 0, removedCharacters: 0 };
  const page = db.prepare(`SELECT rowid AS cursor, id, session_id, content, metadata FROM events
    WHERE event_type = 'user_prompt' AND rowid > ? AND instr(content, 'saycode:client-turn-prompt:') > 0
    ORDER BY rowid LIMIT 100`);
  function* candidates() {
    let cursor = 0;
    for (;;) {
      const rows = page.all(cursor) as (PromptRow & { cursor: number })[];
      if (!rows.length) return;
      yield* rows;
      cursor = rows[rows.length - 1].cursor;
    }
  }
  for (const row of candidates()) {
    result.examined++;
    const normalized = normalizeUserPrompt(row.content);
    if (normalized.kind === 'scaffold_only' && normalized.removedScaffolds.includes('client_turn_prompt')) {
      result.clientOnly++;
      result.skipped++;
      continue;
    }
    const storedText = normalized.kind === 'user' ? redactPromptForStorage(normalized.requestText) : '';
    let metadata: unknown;
    try { metadata = JSON.parse(row.metadata ?? '{}'); } catch { result.skipped++; continue; }
    if (!normalized.removedScaffolds.includes('client_turn_prompt') || !storedText.trim()
      || isCodexSessionScaffold(normalized.requestText)
      || storedText.includes('saycode:client-turn-prompt:') || !metadata || typeof metadata !== 'object'
      || Array.isArray(metadata) || 'quarantine' in metadata
      || db.prepare("SELECT 1 FROM embedding_outbox WHERE event_id=? AND status='processing'").get(row.id)
      || db.prepare("SELECT 1 FROM vector_outbox WHERE item_kind='event' AND item_id=? AND status='processing'").get(row.id)) {
      result.skipped++;
      continue;
    }
    result.eligible++;
    result.removedCharacters += row.content.length - storedText.length;
    if (!apply) continue;
    // An earlier classifier may already have removed part of the prefix.
    // Retain that history without carrying arbitrary text into classifier metadata.
    const previous = 'promptClassifier' in metadata ? metadata.promptClassifier : null;
    if (previous && typeof previous === 'object' && 'removed' in previous && Array.isArray(previous.removed)) {
      const known = previous.removed.filter((value): value is PromptScaffoldKind => PROMPT_SCAFFOLD_KINDS.includes(value));
      normalized.removedScaffolds = [...new Set([...known, ...normalized.removedScaffolds])];
    }
    const key = makeDedupeKey(storedText, row.session_id, 'user_prompt');
    db.prepare('INSERT OR IGNORE INTO event_dedup(dedupe_key,event_id) VALUES (?,?)').run(key, row.id);
    // Identical requests with different wrappers may converge. Keep both historical
    // turns and let only the first own the unique normalized key.
    const owner = db.prepare('SELECT 1 FROM event_dedup WHERE dedupe_key=? AND event_id=?').get(key, row.id);
    db.prepare('UPDATE events SET content=?,canonical_key=?,dedupe_key=?,metadata=? WHERE id=?')
      .run(storedText, makeCanonicalKey(storedText), owner ? key : null,
        JSON.stringify({ ...metadata, ...promptClassifierMetadata(normalized) }), row.id);
    if (!db.prepare('SELECT 1 FROM events_fts f JOIN events e ON e.rowid=f.rowid WHERE e.id=? AND f.event_id=e.id AND f.content=?').get(row.id, storedText)) {
      throw new Error('Prompt search index verification failed');
    }
    const queued = db.prepare(`UPDATE embedding_outbox SET content=?,status='pending',retry_count=0,
      error_message=NULL,processed_at=NULL WHERE event_id=?`).run(storedText, row.id);
    if (!queued.changes) db.prepare(`INSERT INTO embedding_outbox(id,event_id,content,status,retry_count)
      VALUES (?,?,?,'pending',0)`).run(randomUUID(), row.id, storedText);
    db.prepare(`UPDATE vector_outbox SET status='pending',retry_count=0,error=NULL,updated_at=?
      WHERE item_kind='event' AND item_id=?`).run(new Date().toISOString(), row.id);
    result.updated++;
  }
  return result;
}

export async function repairClientPrompts(file: string, apply = false) {
  if (!lstatSync(file).isFile()) throw new Error('Expected an existing project database');
  const db = createSQLiteDatabase(file, { readonly: !apply, snapshot: !apply, walMode: false });
  try {
    const version = db.pragma('data_version', { simple: true });
    const preview = scan(db, false);
    if (!apply || !preview.eligible) return { dryRun: !apply, ...preview };
    // SQLite's online backup includes committed WAL pages. Never overwrite an older backup.
    const directory = mkdtempSync(join(dirname(file), 'before-prompt-repair-'));
    const backup = join(directory, 'snapshot.sqlite');
    try {
      await db.backup(backup);
      const copy = createSQLiteDatabase(backup, { readonly: true });
      try {
        if (copy.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('Invalid prompt backup');
      } finally { copy.close(); }
      return db.transaction(() => {
        if (version !== db.pragma('data_version', { simple: true })) throw new Error('Project changed during backup. Retry when idle.');
        return { dryRun: false, backup, ...scan(db, true) };
      }).immediate();
    } catch (error) {
      // Remove only this attempt's private snapshot after a failed preflight
      // or rollback. Keep it if SQLite could not finish the rollback.
      if (db.open && !db.inTransaction) rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  } finally { db.close(); }
}
