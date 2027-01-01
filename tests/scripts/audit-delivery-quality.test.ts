import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { tsxCommand, tsxArgs } from '../helpers/tsx-process.js';
import { auditDeliveryQuality } from '../../scripts/audit-delivery-quality.js';
import { getProjectStoragePath, hashProjectPath } from '../../src/core/registry/project-path.js';

const SECRET = 'private prompt about payroll';
let root: string;
let project: string;
let originalHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'cml-delivery-quality-'));
  project = path.join(root, 'project');
  mkdirSync(project);
  originalHome = process.env.HOME;
  process.env.HOME = path.join(root, 'home');
});

afterEach(() => {
  process.env.HOME = originalHome;
  rmSync(root, { recursive: true, force: true });
});

function storeFile(): string {
  const storage = getProjectStoragePath(project);
  mkdirSync(storage, { recursive: true });
  return path.join(storage, 'events.sqlite');
}

type Trace = [id: string, hash: string, selected: number, trigger: string, client: string,
  version: string | null, evalRun: string | null, diagnostics: string | null];

function writeStore(traces: Trace[], observations: Array<[trace: string, event: string, adoption: string, delivered: number | null, evaluator?: string]>) {
  const db = new Database(storeFile());
  db.exec(`
    CREATE TABLE retrieval_traces (
      trace_id TEXT PRIMARY KEY, project_hash TEXT, query_text TEXT NOT NULL, selected_count INTEGER,
      trigger_type TEXT, delivery_client TEXT, runtime_version TEXT, evaluation_run_id TEXT,
      retrieval_diagnostics_json TEXT);
    CREATE TABLE memory_usefulness_observations_v2 (
      trace_id TEXT, event_id TEXT, observation_kind TEXT, evaluator_version TEXT,
      adoption TEXT, delivered INTEGER);`);
  const insertTrace = db.prepare('INSERT INTO retrieval_traces VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const [id, hash, selected, trigger, client, version, evalRun, diagnostics] of traces) {
    insertTrace.run(id, hash, SECRET, selected, trigger, client, version, evalRun, diagnostics);
  }
  const insertObservation = db.prepare(`INSERT INTO memory_usefulness_observations_v2 VALUES (?, ?, 'outcome', ?, ?, ?)`);
  for (const [trace, event, adoption, delivered, evaluator = 'v3'] of observations) {
    insertObservation.run(trace, event, evaluator, adoption, delivered);
  }
  db.exec(`
    ALTER TABLE retrieval_traces ADD COLUMN presentation_mode TEXT DEFAULT 'evidence';
    ALTER TABLE memory_usefulness_observations_v2 ADD COLUMN evaluation_window_ms INTEGER DEFAULT 1800000;
    ALTER TABLE memory_usefulness_observations_v2 ADD COLUMN evaluation_cutoff TEXT DEFAULT '2027-01-01T00:30:00Z';
    CREATE TABLE memory_helpfulness AS SELECT trace_id, event_id, NULL AS memory_project_id,
      'event' AS memory_kind, '2027-01-01T00:00:00Z' AS created_at FROM memory_usefulness_observations_v2;
    UPDATE memory_usefulness_observations_v2 SET event_id = json_array(NULL, 'event', event_id);`);
  db.close();
}

describe('audit-delivery-quality', () => {
  it('reports a missing store instead of zero counts', () => {
    expect(auditDeliveryQuality(project)).toEqual({ state: 'no_store', evaluatorVersion: 'v3' });
  });

  it('counts each real trace once and keeps unmeasured, unknown and observed apart', () => {
    const hash = hashProjectPath(project);
    const pack = JSON.stringify({ contextPackDelivery: { returnedCount: 2 } });
    writeStore([
      ['t1', hash, 2, 'user_prompt', 'claude-hook', '2.9.0', null, null],
      ['t2', hash, 1, 'user_prompt', 'claude-hook', '2.9.0', null, null],
      ['t3', hash, 1, 'user_prompt', 'claude-hook', '2.9.0', null, null],
      ['t4', hash, 0, 'user_prompt', 'claude-hook', '2.9.0', null, null],
      ['t5', hash, 1, 'user_prompt', 'claude-hook', '2.9.0', null, null],
      ['c1', hash, 0, 'context_pack', 'mcp', '2.9.0', null, pack],
      ['c2', hash, 0, 'context_pack', 'mcp', '2.9.0', null, null],
      ['x1', hash, 0, '/secret/trigger', '/secret/client', '/Users/me', null, null],
      ['e1', hash, 1, 'user_prompt', 'claude-hook', '2.9.0', 'bench-run', null],
      ['o1', 'ffffffff', 1, 'user_prompt', 'claude-hook', '2.9.0', null, null]
    ], [
      ['t1', 'm1', 'grounded', 1],
      ['t1', 'm2', 'not_observed', 1],
      ['t1', 'm3', 'navigated', 1, 'v2'],
      ['t2', 'm1', 'not_observed', null],
      ['t3', 'm1', 'unknown', 0],
      ['e1', 'm1', 'grounded', 1],
      ['o1', 'm1', 'grounded', 1]
    ]);

    const report = auditDeliveryQuality(project);
    expect(report.state).toBe('ok');
    if (report.state !== 'ok') return;
    expect(report.included).toBe(8);
    expect(report.excluded).toEqual({ evaluationRuns: 1, otherProjects: 1 });

    const prompt = report.groups.find((g) => g.trigger === 'user_prompt')!;
    expect(prompt).toMatchObject({ client: 'claude-hook', version: '2.9.0', traces: 5, tracesWithSelection: 4 });
    expect(prompt.outcome).toEqual({
      pending: 0, measured: 3, notMeasured: 1, observed: 2, grounded: 1, navigated: 0, notObserved: 1, unknown: 1,
      observedRate: { grounded: 0.5, navigated: null },
      delivery: { delivered: 1, failed: 1, unknown: 1 }
    });

    const packGroup = report.groups.find((g) => g.trigger === 'context_pack')!;
    expect(packGroup.contextPackDelivery).toEqual({ measured: 1, notMeasured: 1, returnedAny: 1, returnedItems: 2 });
    expect(packGroup.outcome.observedRate).toEqual({ grounded: null, navigated: null });

    expect(report.groups.find((g) => g.trigger === 'other')).toMatchObject({ client: 'other', version: 'other' });

    const output = JSON.stringify(report);
    for (const leaked of [SECRET, hash, 'ffffffff', 'bench-run', 'secret', 'Users', project, 't1', 'm1']) {
      expect(output).not.toContain(leaked);
    }
  });

  it('separates reference navigation from grounding and excludes early evaluations', () => {
    const hash = hashProjectPath(project);
    writeStore([
      ['a', hash, 1, 'session_start', 'claude-hook', '2.9.0', null, null],
      ['b', hash, 1, 'session_start', 'claude-hook', '2.9.0', null, null],
      ['c', hash, 1, 'session_start', 'claude-hook', '2.9.0', null, null]
    ], [['a', 'm1', 'grounded', 1], ['b', 'm2', 'navigated', 1], ['c', 'm3', 'not_observed', 1]]);
    const db = new Database(storeFile());
    db.exec(`UPDATE retrieval_traces SET presentation_mode = 'reference' WHERE trace_id = 'b';
      UPDATE memory_usefulness_observations_v2 SET evaluation_cutoff = '2027-01-01T00:10:00Z' WHERE trace_id = 'c'`);
    db.close();
    expect(auditDeliveryQuality(project)).toMatchObject({ groups: [
      { mode: 'evidence', outcome: { pending: 1, observed: 1, observedRate: { grounded: 1, navigated: null } } },
      { mode: 'reference', outcome: { pending: 0, observed: 1, observedRate: { grounded: null, navigated: 1 } } }
    ] });
  });

  it('keeps the observation dates and denominators separate across runtime versions', () => {
    const hash = hashProjectPath(project);
    writeStore([
      ['a', hash, 1, 'session_start', 'claude-hook', '2.8.1', null, null],
      ['b', hash, 1, 'session_start', 'claude-hook', '2.9.0', null, null]
    ], [['a', 'm1', 'grounded', 1]]);
    const db = new Database(storeFile());
    db.exec(`ALTER TABLE retrieval_traces ADD COLUMN created_at TEXT;
      UPDATE retrieval_traces SET created_at = '2027-01-01T01:00:00+09:00' WHERE trace_id = 'a'`);
    db.close();
    const report = auditDeliveryQuality(project);
    expect(report).toMatchObject({ groups: [
      { version: '2.8.1', firstDayUtc: '2026-12-31', lastDayUtc: '2026-12-31', outcome: { observed: 1 } },
      { version: '2.9.0', firstDayUtc: null, lastDayUtc: null, outcome: { notMeasured: 1 } }
    ] });
  });

  it('distinguishes a store without traces and an unreadable store without exposing errors', () => {
    const file = storeFile();
    new Database(file).close();
    expect(auditDeliveryQuality(project).state).toBe('no_traces');
    writeFileSync(file, 'not a database');
    expect(auditDeliveryQuality(project)).toEqual({ state: 'unreadable', evaluatorVersion: 'v3' });
  });

  it('runs as a CLI and never writes beside the live store', () => {
    writeStore([['t1', hashProjectPath(project), 1, 'user_prompt', 'codex-hook', '2.9.0', null, null]], []);
    const result = spawnSync(tsxCommand, tsxArgs(path.resolve('scripts/audit-delivery-quality.ts')), {
      cwd: project, env: { ...process.env }, encoding: 'utf8'
    });
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.groups[0]).toMatchObject({ client: 'codex-hook', traces: 1, outcome: { notMeasured: 1 } });
    const storage = getProjectStoragePath(project);
    expect(readdirSync(storage)).toEqual(['events.sqlite']);
  });
});
