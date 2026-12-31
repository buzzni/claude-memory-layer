import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { hashProjectPath } from '../../src/core/registry/project-path.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import { sqliteAll, sqliteRun } from '../../src/core/sqlite-wrapper.js';
import { reviewConflict } from '../../src/core/operations/conflict-review.js';
import { statsRouter } from '../../src/apps/server/api/stats.js';
import { tsxArgs, tsxCommand } from '../helpers/tsx-process.js';

it('reviews only live linked sources, keeps decisions reversible and never publishes previews to the dashboard', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cml-conflicts-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  const project = join(home, 'project');
  const projectHash = hashProjectPath(project);
  const conflictId = randomUUID();
  const store = new SQLiteEventStore(join(home, '.claude-code', 'memory', 'projects', projectHash, 'events.sqlite'));
  const cli = (...args: string[]) => spawnSync(tsxCommand, tsxArgs(
    'src/apps/cli/index.ts', 'repair', 'review-conflict', conflictId, '--project', project, ...args
  ), { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  const queue = async (filter: string) => {
    const response = await statsRouter.request(`/perspective?project=${projectHash}&contradictionReview=${filter}`);
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(JSON.stringify(payload)).not.toContain('SOURCE_TEXT');
    return payload.contradictions;
  };
  try {
    await store.initialize();
    const db = store.getDatabase();
    const linked = randomUUID();
    const other = randomUUID();
    const foreign = randomUUID();
    const removed = randomUUID();
    const unrelated = randomUUID();
    const ids = [linked, other, foreign, removed, unrelated, conflictId];
    for (const id of ids) {
      sqliteRun(db, `INSERT INTO perspective_observations
        (observation_id, project_hash, observer_actor_id, observed_actor_id, level, content, confidence,
        source_observation_ids_json, created_by, content_hash, source_hash, created_at, updated_at, deleted_at)
        VALUES (?, ?, ?, 'user', ?, ?, 0.9, ?, 'rule', ?, 'hash', '2026-01-01', '2026-01-01', ?)`,
      [id, id === foreign ? 'foreign' : projectHash, id === other ? 'other' : 'observer',
        id === conflictId ? 'contradiction' : 'explicit',
        id === linked ? 'SOURCE_TEXT <private>HIDDEN</private> /tmp/secret.txt' : 'claim',
        JSON.stringify(id === conflictId ? [linked, foreign, removed, other] : []), id, id === removed ? '2026-01-02' : null]);
    }
    const audits = () => sqliteAll(db, "SELECT * FROM memory_governance_audit WHERE operation = 'perspective_review'");
    const input = { projectHash, conflictId, apply: true, expectedRevision: 'initial' };
    for (const sourceId of [foreign, removed, other, unrelated, conflictId]) {
      expect(() => reviewConflict(db, { ...input, decision: 'approved', sourceId })).toThrow(/visible linked/);
    }
    expect(() => reviewConflict(db, { ...input, projectHash: 'foreign', decision: 'dismissed' })).toThrow(/not found/);
    const preview = cli('--approve', linked);
    expect(preview.status, preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({ applied: false, revision: 'initial', sources: [{ id: linked }] });
    expect(preview.stdout).toContain('SOURCE_TEXT');
    expect(preview.stdout).not.toMatch(/HIDDEN|secret.txt/);
    expect(cli('--apply', '--dismiss').status).toBe(1);
    expect(audits()).toHaveLength(0);
    expect((await queue('pending')).matching).toBe(1);
    const applied = cli('--approve', linked, '--apply', '--expect', 'initial');
    expect(applied.status, applied.stderr).toBe(0);
    const revision = JSON.parse(applied.stdout).revision;
    expect((await queue('pending')).matching).toBe(0);
    const resolved = await queue('resolved');
    expect(resolved.items[0].reviewStatus).toBe('approved');
    expect(JSON.stringify(resolved)).not.toContain(linked);
    expect(() => reviewConflict(db, { ...input, decision: 'dismissed' })).toThrow(/changed/);
    expect(() => reviewConflict(db, { ...input, decision: 'dismissed', expectedRevision: revision })).toThrow(/Reopen/);
    const reopen = reviewConflict(db, { ...input, decision: 'pending', expectedRevision: revision });
    const dismissed = reviewConflict(db, { ...input, decision: 'dismissed', expectedRevision: reopen.revision });
    expect((await queue('resolved')).items[0].reviewStatus).toBe('dismissed');
    const retry = reviewConflict(db, { ...input, decision: 'pending', expectedRevision: dismissed.revision });
    reviewConflict(db, { ...input, decision: 'approved', sourceId: linked, expectedRevision: retry.revision });
    sqliteRun(db, "UPDATE perspective_observations SET deleted_at='2026-01-03' WHERE observation_id=?", [linked]);
    expect((await queue('pending')).items[0].reviewStatus).toBe('pending');
    expect(audits()).toHaveLength(5);
    expect(JSON.stringify(audits())).not.toContain('SOURCE_TEXT');
  } finally {
    await store.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);
