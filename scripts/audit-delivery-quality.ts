#!/usr/bin/env tsx
/**
 * Real-use delivery quality for the current project (follow-up 10).
 *
 *   tsx scripts/audit-delivery-quality.ts [projectPath]   # default: cwd
 *
 * Reads a snapshot of this project's store, never the live file. Counts only
 * traces of this project that no evaluation run wrote, grouped by trigger,
 * client and runtime version. Each trace is counted once. Outcome signals come
 * from the current (v3) evaluator only. Output is aggregate JSON: no text,
 * paths, ids or error messages. A delivered or grounded memory is not evidence
 * that it helped the answer.
 */
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createSQLiteReadSnapshot } from '../src/core/sqlite-read-snapshot.js';
import { createSQLiteDatabase, sqliteAll, sqliteClose, type SQLiteDatabase } from '../src/core/sqlite-wrapper.js';
import { getProjectStoragePath, hashProjectPath } from '../src/core/registry/project-path.js';
import { usefulnessRowKeySql } from '../src/core/memory-ref.js';
import { CURRENT_USEFULNESS_EVALUATOR_VERSION, RETRIEVAL_TRIGGER_TYPES, RETRIEVAL_PRESENTATION_MODES } from '../src/core/retrieval-telemetry.js';

const CLIENTS = ['claude-hook', 'codex-hook', 'codex-host', 'mcp', 'hermes', 'cli', 'dashboard', 'disclosure'];
const SEMVER = /^v?\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const REQUIRED_TRACE_COLUMNS = ['trace_id', 'project_hash', 'selected_count', 'trigger_type', 'delivery_client'];

type Adoption = 'grounded' | 'navigated' | 'not_observed' | 'unknown';

interface Group {
  mode: string;
  trigger: string;
  client: string;
  version: string;
  firstDayUtc: string | null;
  lastDayUtc: string | null;
  traces: number;
  tracesWithSelection: number;
  outcome: {
    pending: number;
    measured: number;
    notMeasured: number;
    observed: number;
    grounded: number;
    navigated: number;
    notObserved: number;
    unknown: number;
    observedRate: { grounded: number | null; navigated: number | null };
    delivery: { delivered: number; failed: number; unknown: number };
  };
  contextPackDelivery: { measured: number; notMeasured: number; returnedAny: number; returnedItems: number };
}

export type DeliveryQualityReport =
  | { state: 'no_store' | 'no_traces' | 'unsupported_schema' | 'unreadable'; evaluatorVersion: string }
  | {
    state: 'ok';
    evaluatorVersion: string;
    included: number;
    excluded: { evaluationRuns: number; otherProjects: number };
    groups: Group[];
  };

const label = (value: unknown, allowed: readonly string[]) =>
  typeof value === 'string' && allowed.includes(value) ? value : value == null || value === '' ? 'unknown' : 'other';
const versionLabel = (value: unknown) =>
  typeof value !== 'string' || value === '' ? 'unknown' : SEMVER.test(value) ? value.replace(/^v/, '') : 'other';
const ratio = (numerator: number, denominator: number) =>
  denominator > 0 ? Math.round((numerator / denominator) * 10_000) / 10_000 : null;

function columns(db: SQLiteDatabase, table: string): Set<string> {
  return new Set(sqliteAll<{ name: string }>(db, `PRAGMA table_info(${table})`).map((row) => row.name));
}

export function auditDeliveryQuality(projectPath: string = process.cwd()): DeliveryQualityReport {
  const evaluatorVersion = CURRENT_USEFULNESS_EVALUATOR_VERSION;
  const storagePath = getProjectStoragePath(projectPath);
  const databasePath = path.join(storagePath, 'events.sqlite');
  if (!existsSync(databasePath)) return { state: 'no_store', evaluatorVersion };
  try {
    const snapshot = createSQLiteReadSnapshot(databasePath, { canonicalMemoryRoot: storagePath });
    try {
      const db = createSQLiteDatabase(snapshot.databasePath, { readonly: true });
      try {
        return readReport(db, hashProjectPath(projectPath), evaluatorVersion);
      } finally {
        sqliteClose(db);
      }
    } finally {
      snapshot.cleanup();
    }
  } catch {
    return { state: 'unreadable', evaluatorVersion };
  }
}

function readReport(db: SQLiteDatabase, projectHash: string, evaluatorVersion: string): DeliveryQualityReport {
  const traceColumns = columns(db, 'retrieval_traces');
  if (traceColumns.size === 0) return { state: 'no_traces', evaluatorVersion };
  if (!REQUIRED_TRACE_COLUMNS.every((name) => traceColumns.has(name))) return { state: 'unsupported_schema', evaluatorVersion };
  const hasEvalRun = traceColumns.has('evaluation_run_id');
  const traces = sqliteAll<Record<string, unknown>>(db,
    `SELECT trace_id, project_hash, selected_count, trigger_type, delivery_client,
            ${traceColumns.has('presentation_mode') ? 'presentation_mode' : 'NULL'} AS mode,
            ${traceColumns.has('created_at') ? 'date(created_at)' : 'NULL'} AS day,
            ${traceColumns.has('runtime_version') ? 'runtime_version' : 'NULL'} AS runtime_version,
            ${hasEvalRun ? `evaluation_run_id IS NOT NULL AND evaluation_run_id != ''` : '0'} AS is_eval,
            ${traceColumns.has('retrieval_diagnostics_json')
    ? `CASE WHEN json_valid(retrieval_diagnostics_json)
         THEN json_extract(retrieval_diagnostics_json, '$.contextPackDelivery.returnedCount') END`
    : 'NULL'} AS returned_count
     FROM retrieval_traces`);
  if (traces.length === 0) return { state: 'no_traces', evaluatorVersion };

  const outcomes = readOutcomes(db, evaluatorVersion);
  const excluded = { evaluationRuns: 0, otherProjects: 0 };
  const groups = new Map<string, Group>();
  let included = 0;
  for (const trace of traces) {
    if (Number(trace.is_eval) === 1) { excluded.evaluationRuns += 1; continue; }
    if (trace.project_hash !== projectHash) { excluded.otherProjects += 1; continue; }
    included += 1;
    const trigger = label(trace.trigger_type, RETRIEVAL_TRIGGER_TYPES);
    const client = label(trace.delivery_client, CLIENTS);
    const version = versionLabel(trace.runtime_version);
    const mode = label(trace.mode, RETRIEVAL_PRESENTATION_MODES);
    const key = `${mode}\u0000${trigger}\u0000${client}\u0000${version}`;
    let group = groups.get(key);
    if (!group) {
      group = emptyGroup(mode, trigger, client, version);
      groups.set(key, group);
    }
    if (typeof trace.day === 'string') {
      if (!group.firstDayUtc || trace.day < group.firstDayUtc) group.firstDayUtc = trace.day;
      if (!group.lastDayUtc || trace.day > group.lastDayUtc) group.lastDayUtc = trace.day;
    }
    group.traces += 1;
    const selected = Number(trace.selected_count) > 0;
    if (selected) group.tracesWithSelection += 1;

    const outcome = outcomes.get(String(trace.trace_id));
    if (outcome) {
      group.outcome.measured += 1;
      if (outcome.pending) group.outcome.pending += 1;
      else if (outcome.adoption === 'grounded') group.outcome.grounded += 1;
      else if (outcome.adoption === 'navigated') group.outcome.navigated += 1;
      else if (outcome.adoption === 'not_observed') group.outcome.notObserved += 1;
      else group.outcome.unknown += 1;
      group.outcome.delivery[outcome.delivery] += 1;
    } else if (selected) {
      group.outcome.notMeasured += 1;
    }

    const returned = trace.returned_count;
    if (trigger === 'context_pack' && typeof returned === 'number' && Number.isSafeInteger(returned) && returned >= 0) {
      group.contextPackDelivery.measured += 1;
      group.contextPackDelivery.returnedItems += returned;
      if (returned > 0) group.contextPackDelivery.returnedAny += 1;
    } else if (trigger === 'context_pack') {
      group.contextPackDelivery.notMeasured += 1;
    }
  }

  for (const group of groups.values()) {
    const o = group.outcome;
    o.observed = o.grounded + o.navigated + o.notObserved;
    o.observedRate = {
      grounded: group.mode === 'evidence' ? ratio(o.grounded, o.observed) : null,
      navigated: group.mode === 'reference' ? ratio(o.navigated, o.observed) : null
    };
  }
  return {
    state: 'ok',
    evaluatorVersion,
    included,
    excluded,
    groups: [...groups.values()].sort((a, b) => b.traces - a.traces
      || `${a.trigger}${a.client}${a.version}`.localeCompare(`${b.trigger}${b.client}${b.version}`))
  };
}

/** One outcome per trace: the strongest observed adoption and delivery across its memories. */
function readOutcomes(db: SQLiteDatabase, evaluatorVersion: string) {
  const result = new Map<string, { pending: boolean; adoption: Adoption; delivery: 'delivered' | 'failed' | 'unknown' }>();
  const observationColumns = columns(db, 'memory_usefulness_observations_v2');
  if (!['trace_id', 'adoption', 'delivered', 'evaluator_version'].every((name) => observationColumns.has(name))) return result;
  const kindFilter = observationColumns.has('observation_kind') ? ` AND o.observation_kind = 'outcome'` : '';
  const rank: Record<Adoption, number> = { grounded: 3, navigated: 2, not_observed: 1, unknown: 0 };
  // Mirror boundedReevaluationFromWhereSql. Even after the window expires,
  // an early evaluation is provisional until a new evaluation covers it.
  const helpful = columns(db, 'memory_helpfulness');
  const canCheck = ['event_id', 'evaluation_cutoff', 'evaluation_window_ms'].every(k => observationColumns.has(k))
    && ['trace_id', 'event_id', 'created_at', 'memory_kind', 'memory_project_id'].every(k => helpful.has(k));
  const anchor = helpful.has('delivered_at') ? 'COALESCE(mh.delivered_at, mh.created_at)' : 'mh.created_at';
  const join = canCheck ? `LEFT JOIN memory_helpfulness mh ON mh.trace_id = o.trace_id
    AND o.event_id = ${usefulnessRowKeySql('mh')}` : '';
  const complete = canCheck ? `julianday(o.evaluation_cutoff) >= julianday(${anchor})
    + ((o.evaluation_window_ms - 1) / 86400000.0)` : 'NULL';
  for (const row of sqliteAll<{ trace_id: string; adoption: string; delivered: number | null; complete: number | null }>(db,
    `SELECT o.trace_id, o.adoption, o.delivered, ${complete} AS complete
     FROM memory_usefulness_observations_v2 o ${join}
     WHERE o.evaluator_version = ?${kindFilter}`, [evaluatorVersion])) {
    const pending = row.complete !== 1;
    const adoption: Adoption = Object.hasOwn(rank, row.adoption) ? row.adoption as Adoption : 'unknown';
    const delivery = row.delivered === 1 ? 'delivered' : row.delivered === 0 ? 'failed' : 'unknown';
    const current = result.get(row.trace_id);
    if (!current) {
      result.set(row.trace_id, { adoption, delivery, pending });
      continue;
    }
    current.pending ||= pending;
    if (rank[adoption] > rank[current.adoption]) current.adoption = adoption;
    if (delivery === 'delivered' || (delivery === 'failed' && current.delivery === 'unknown')) current.delivery = delivery;
  }
  return result;
}

function emptyGroup(mode: string, trigger: string, client: string, version: string): Group {
  return {
    mode,
    trigger,
    client,
    version,
    firstDayUtc: null,
    lastDayUtc: null,
    traces: 0,
    tracesWithSelection: 0,
    outcome: {
      pending: 0,
      measured: 0,
      notMeasured: 0,
      observed: 0,
      grounded: 0,
      navigated: 0,
      notObserved: 0,
      unknown: 0,
      observedRate: { grounded: null, navigated: null },
      delivery: { delivered: 0, failed: 0, unknown: 0 }
    },
    contextPackDelivery: { measured: 0, notMeasured: 0, returnedAny: 0, returnedItems: 0 }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const report = auditDeliveryQuality(path.resolve(process.argv[2] ?? process.cwd()));
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.state === 'unreadable') process.exitCode = 1;
}
