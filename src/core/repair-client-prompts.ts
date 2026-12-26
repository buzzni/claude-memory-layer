import { randomUUID } from 'node:crypto';
import { mkdtempSync, lstatSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { makeCanonicalKey, makeDedupeKey } from './canonical-key.js';
import {
  CLIENT_PROMPT_MARKERS, isCodexSessionScaffold, normalizeUserPrompt, PROMPT_SCAFFOLD_KINDS, promptClassifierMetadata, redactPromptForStorage,
  type PromptScaffoldKind
} from './prompt-normalizer.js';
import { createSQLiteDatabase, type SQLiteDatabase } from './sqlite-wrapper.js';

interface PromptRow {
  id: string; session_id: string; content: string; canonical_key: string; dedupe_key: string | null; metadata: string | null
}

/**
 * Prompts per write transaction, and the pause before the next. A session that
 * saves to the same store gives up after 5 s, and one transaction for a large
 * store took longer than that on a loaded machine.
 */
const PROMPTS_PER_WRITE = 25;
const PAUSE_BETWEEN_WRITES_MS = 200;

const emptyResult = () => ({ examined: 0, eligible: 0, skipped: 0, clientOnly: 0, updated: 0, removedCharacters: 0 });

/**
 * Whether the full-text index holds an event as its new text: every word of
 * the old and new text finds the event exactly when it is in the new text.
 * The index may read its text from `events`, so reading it back proves nothing.
 * Words are looked up unstemmed, as a search would, so both sides stem alike.
 */
function indexHoldsText(db: SQLiteDatabase, eventId: string, oldText: string, newText: string): boolean {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS temp.repair_words USING fts5(content, tokenize='unicode61');
    CREATE VIRTUAL TABLE IF NOT EXISTS temp.repair_words_vocab USING fts5vocab(temp, repair_words, row);
    CREATE VIRTUAL TABLE IF NOT EXISTS temp.repair_text USING fts5(content, tokenize='porter unicode61');
    DELETE FROM temp.repair_words;
    DELETE FROM temp.repair_text;
  `);
  db.prepare('INSERT INTO temp.repair_words(content) VALUES (?), (?)').run(oldText, newText);
  db.prepare('INSERT INTO temp.repair_text(content) VALUES (?)').run(newText);
  const inNewText = db.prepare('SELECT 1 FROM temp.repair_text WHERE repair_text MATCH ?');
  const findsEvent = db.prepare('SELECT 1 FROM events_fts f JOIN events e ON e.rowid = f.rowid WHERE events_fts MATCH ? AND e.id = ?');
  const words = db.prepare('SELECT term FROM temp.repair_words_vocab').pluck().all() as string[];
  return words.every((word) => {
    const phrase = `"${word.replaceAll('"', '""')}"`;
    return (inNewText.get(phrase) !== undefined) === (findsEvent.get(phrase, eventId) !== undefined);
  });
}

// Retain event IDs and historical dedupe aliases so citations and older importers still work.
function scan(db: SQLiteDatabase, ids: readonly string[], result: ReturnType<typeof emptyResult>, originals?: SQLiteDatabase) {
  const read = db.prepare('SELECT id, session_id, content, canonical_key, dedupe_key, metadata FROM events WHERE id = ?');
  for (const id of ids) {
    const row = read.get(id) as PromptRow | undefined;
    if (!row) continue; // Deleted since it was found.
    result.examined++;
    const normalized = normalizeUserPrompt(row.content);
    if (normalized.kind === 'scaffold_only') {
      result.clientOnly++;
      result.skipped++;
      continue;
    }
    const storedText = normalized.kind === 'user' ? redactPromptForStorage(normalized.requestText) : '';
    let metadata: unknown;
    try { metadata = JSON.parse(row.metadata ?? '{}'); } catch { result.skipped++; continue; }
    if (!normalized.removedScaffolds.length || !storedText.trim()
      || isCodexSessionScaffold(normalized.requestText)
      || CLIENT_PROMPT_MARKERS.some(marker => storedText.includes(marker)) || !metadata || typeof metadata !== 'object'
      || Array.isArray(metadata) || 'quarantine' in metadata
      || db.prepare("SELECT 1 FROM embedding_outbox WHERE event_id=? AND status='processing'").get(row.id)) {
      result.skipped++;
      continue;
    }
    result.eligible++;
    result.removedCharacters += row.content.length - storedText.length;
    if (!originals) continue;
    originals.prepare('INSERT INTO events VALUES (?,?,?,?,?)')
      .run(row.id, row.content, row.canonical_key, row.dedupe_key, row.metadata);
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
    if (!indexHoldsText(db, row.id, row.content, storedText)) {
      throw new Error('Prompt search index verification failed');
    }
    const queued = db.prepare(`UPDATE embedding_outbox SET content=?,status='pending',retry_count=0,
      error_message=NULL,processed_at=NULL WHERE event_id=?`).run(storedText, row.id);
    if (!queued.changes) db.prepare(`INSERT INTO embedding_outbox(id,event_id,content,status,retry_count)
      VALUES (?,?,?,'pending',0)`).run(randomUUID(), row.id, storedText);
    result.updated++;
  }
}

export async function repairClientPrompts(file: string, apply = false) {
  if (!lstatSync(file).isFile()) throw new Error('Expected an existing project database');
  const db = createSQLiteDatabase(file, { readonly: !apply, snapshot: !apply, walMode: false });
  try {
    const ids = db.prepare(`SELECT id FROM events WHERE event_type = 'user_prompt'
      AND (${CLIENT_PROMPT_MARKERS.map(() => 'instr(content, ?) > 0').join(' OR ')}) ORDER BY rowid`)
      .pluck().all(...CLIENT_PROMPT_MARKERS) as string[];
    const preview = emptyResult();
    scan(db, ids, preview);
    if (!apply || !preview.eligible) return { dryRun: !apply, ...preview };
    // Only the rows that change: SQLite starts a copy of the whole store over
    // each time another session saves to it. Never overwrite an older backup.
    const directory = mkdtempSync(join(dirname(file), 'before-prompt-repair-'));
    const backup = join(directory, 'snapshot.sqlite');
    const result = emptyResult();
    let repaired = 0;
    try {
      const originals = createSQLiteDatabase(backup, { walMode: false });
      try {
        originals.exec('CREATE TABLE events (id TEXT PRIMARY KEY, content TEXT, canonical_key TEXT, dedupe_key TEXT, metadata TEXT)');
        for (let next = 0; next < ids.length; next += PROMPTS_PER_WRITE) {
          if (next) await delay(PAUSE_BETWEEN_WRITES_MS);
          // The originals commit inside, so before the prompts that replace them.
          db.transaction(originals.transaction(() => {
            scan(db, ids.slice(next, next + PROMPTS_PER_WRITE), result, originals);
          })).immediate();
          repaired = result.updated;
        }
      } finally { originals.close(); }
      return { dryRun: false, backup, ...result };
    } catch (error) {
      // Keep the originals of prompts already changed, or if SQLite could not finish the rollback.
      if (repaired || db.inTransaction) {
        throw new Error(`${error instanceof Error ? error.message : String(error)}. ${repaired} prompts were already repaired; `
          + `their original text is in ${basename(directory)}`, { cause: error });
      }
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  } finally { db.close(); }
}
