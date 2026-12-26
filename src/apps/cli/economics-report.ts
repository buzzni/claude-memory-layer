/**
 * Where development time and tokens go on this machine: `audit economics`.
 *
 * Reads Claude Code transcripts for token flow and every memory store for what
 * people typed back. Read-only, totals only: no text, path or session id.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';

import { classifyFollowUp, FOLLOW_UP_KINDS, type FollowUpKind } from '../../core/follow-up-requests.js';
import { normalizeUserPrompt } from '../../core/prompt-normalizer.js';
import { sessionExperimentArm, type ExperimentArm } from '../../core/session-experiment.js';
import { createSQLiteDatabase, sqliteAll, sqliteClose, sqliteGet, type SQLiteDatabase } from '../../core/sqlite-wrapper.js';
import { TranscriptEconomics, type GroupCompactions, type Percentiles, type TranscriptEconomicsReport } from '../../core/transcript-economics.js';
import { PRECOMPACT_GUIDANCE_EXPERIMENT } from '../../adapters/claude/hooks/pre-compact.js';
import { discoverMemoryStores } from './memory-audit-report.js';
import { readTypedRequests, type EconomicsCapture, type TranscriptFollowUps } from './economics-capture.js';

export const ECONOMICS_SCHEMA_VERSION = 'economics-v1';
const DEFAULT_WINDOW_DAYS = 14;

interface FollowUpCounts {
  /** Conversations with a request in the window. */
  conversations: number;
  /** Requests after a conversation's first one. */
  followUps: number;
  kinds: Record<FollowUpKind, number>;
}

/** On/off experiments whose effect shows in transcripts, judged by the arm each conversation's session id falls in. */
const TRANSCRIPT_EXPERIMENTS = [PRECOMPACT_GUIDANCE_EXPERIMENT] as const;

export interface EconomicsReport {
  schemaVersion: typeof ECONOMICS_SCHEMA_VERSION;
  window: { since: string; until: string };
  transcripts: Omit<TranscriptEconomicsReport, 'groups'> & { files: number; unreadableFiles: number };
  /** Compaction measures per arm. A window that starts before an experiment shipped mixes in its unchanged sessions. */
  experiments: Record<string, Record<ExperimentArm, GroupCompactions>>;
  followUps: {
    /** Stores, or the folder that holds them. */
    unreadableStores: number;
    total: FollowUpCounts;
    /** `workAgreementSince`: when the project got the `user` core block its sessions start with. */
    projects: Array<FollowUpCounts & { project: string; workAgreementSince: string | null }>;
  };
  /** The same split from the requests in Claude Code transcripts: no Codex, but no turn a hook missed is lost. */
  transcriptFollowUps: TranscriptFollowUps;
  /** Of the requests typed in Claude Code, how many the memory stores kept. */
  capture: EconomicsCapture;
}

function noKinds(): Record<FollowUpKind, number> {
  return Object.fromEntries(FOLLOW_UP_KINDS.map((kind) => [kind, 0])) as Record<FollowUpKind, number>;
}

/** Stores and transcripts only gain rows, so one last written before the window has nothing in it. */
function writtenSince(file: string, since: Date): boolean {
  return (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= since.getTime();
}

export function transcriptFiles(homeDir: string, since: Date): string[] {
  const root = path.join(homeDir, '.claude', 'projects');
  if (!fs.existsSync(root)) return [];
  return (fs.readdirSync(root, { recursive: true }) as string[])
    .filter((file) => file.endsWith('.jsonl'))
    .map((file) => path.join(root, file))
    .filter((file) => writtenSince(file, since));
}

/** The conversation a transcript belongs to: its file name, or for a subagent the folder of its conversation. */
function conversationIdOf(file: string): { sessionId: string; subagent: boolean } {
  const parts = file.split(path.sep);
  const subagentsAt = parts.lastIndexOf('subagents');
  return subagentsAt > 0
    ? { sessionId: parts[subagentsAt - 1]!, subagent: true }
    : { sessionId: path.basename(file, '.jsonl'), subagent: false };
}

async function readTranscripts(files: string[], since: Date, until: Date): Promise<Pick<EconomicsReport, 'transcripts' | 'experiments'>> {
  const economics = new TranscriptEconomics({ since: since.getTime(), until: until.getTime() });
  let unreadableFiles = 0;
  for (const file of files) {
    const { sessionId, subagent } = conversationIdOf(file);
    // One experiment is judged at a time (specs/work-continuity-2026-12-25), so the group is its arm.
    const group = `${TRANSCRIPT_EXPERIMENTS[0]}:${sessionExperimentArm(TRANSCRIPT_EXPERIMENTS[0], sessionId, {})}`;
    try {
      const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
      await economics.readTranscript(lines, { subagent, group });
    } catch {
      unreadableFiles += 1;
    }
  }
  const { groups, ...report } = economics.report();
  const none: GroupCompactions = { conversations: 0, compactions: 0, explorationAfter: null, reviewedFileShare: null };
  const experiments = Object.fromEntries(TRANSCRIPT_EXPERIMENTS.map((experiment) => [experiment, {
    on: groups[`${experiment}:on`] ?? none,
    off: groups[`${experiment}:off`] ?? none
  }]));
  return { transcripts: { files: files.length, unreadableFiles, ...report }, experiments };
}

function readFollowUps(db: SQLiteDatabase, since: Date, until: Date): FollowUpCounts {
  const started = new Set(sqliteAll<{ session_id: string }>(
    db,
    `SELECT DISTINCT session_id FROM events WHERE event_type = 'user_prompt' AND timestamp < ?`,
    [since.toISOString()]
  ).map((row) => row.session_id));
  const conversations = new Set<string>();
  const kinds = noKinds();
  let followUps = 0;
  for (const row of sqliteAll<{ session_id: string; content: string }>(
    db,
    `SELECT session_id, content FROM events
     WHERE event_type = 'user_prompt' AND timestamp >= ? AND timestamp < ?
     ORDER BY timestamp, rowid`,
    [since.toISOString(), until.toISOString()]
  )) {
    const { requestText } = normalizeUserPrompt(row.content);
    if (!requestText) continue;
    conversations.add(row.session_id);
    if (!started.has(row.session_id)) {
      started.add(row.session_id);
      continue;
    }
    followUps += 1;
    kinds[classifyFollowUp(requestText)] += 1;
  }
  return { conversations: conversations.size, followUps, kinds };
}

function workAgreementSince(db: SQLiteDatabase): string | null {
  const exists = sqliteGet(db, `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'core_memory_blocks'`);
  if (!exists) return null;
  return sqliteGet<{ created_at: string }>(
    db,
    `SELECT created_at FROM core_memory_blocks WHERE block_key = 'user' AND trim(content) <> '' ORDER BY created_at LIMIT 1`
  )?.created_at ?? null;
}

export async function buildEconomicsReport(options: { homeDir?: string; since?: Date; until?: Date } = {}): Promise<EconomicsReport> {
  const homeDir = options.homeDir ?? os.homedir();
  const until = options.until ?? new Date();
  const since = options.since ?? new Date(until.getTime() - DEFAULT_WINDOW_DAYS * 24 * 60 * 60_000);
  const memoryRoot = path.join(homeDir, '.claude-code', 'memory');

  const projects: EconomicsReport['followUps']['projects'] = [];
  const total: FollowUpCounts = { conversations: 0, followUps: 0, kinds: noKinds() };
  const discovered = discoverMemoryStores(memoryRoot);
  let unreadableStores = discovered.unreadableRoots;
  // One machine can hold thousands of stores, and opening one takes a snapshot of it.
  const stores = discovered.stores
    .filter(({ dbPath }) => writtenSince(dbPath, since) || writtenSince(`${dbPath}-wal`, since));
  for (const { storeHash, dbPath } of stores) {
    let db: SQLiteDatabase | undefined;
    try {
      db = createSQLiteDatabase(dbPath, { readonly: true, snapshot: true, canonicalMemoryRoot: memoryRoot, walMode: false });
      const counts = readFollowUps(db, since, until);
      if (counts.conversations === 0) continue;
      projects.push({ project: storeHash, workAgreementSince: workAgreementSince(db), ...counts });
      total.conversations += counts.conversations;
      total.followUps += counts.followUps;
      for (const kind of FOLLOW_UP_KINDS) total.kinds[kind] += counts.kinds[kind];
    } catch {
      unreadableStores += 1;
    } finally {
      if (db) sqliteClose(db);
    }
  }
  projects.sort((a, b) => b.followUps - a.followUps || a.project.localeCompare(b.project));

  const files = transcriptFiles(homeDir, since);
  const typed = readTypedRequests(files, { since, until }, memoryRoot);
  return {
    schemaVersion: ECONOMICS_SCHEMA_VERSION,
    window: { since: since.toISOString(), until: until.toISOString() },
    ...await readTranscripts(files, since, until),
    followUps: { unreadableStores, total, projects },
    transcriptFollowUps: typed.followUps,
    capture: typed.capture
  };
}

function percent(part: number, whole = 1): string {
  return whole > 0 ? `${(100 * part / whole).toFixed(1)}%` : '-';
}

function tokens(value: Percentiles | null): string {
  return value ? `${Math.round(value.p50 / 1000)}k / ${Math.round(value.p90 / 1000)}k` : '-';
}

function captureRow(label: string, counts: { typed: number; saved: number }, store = ''): string {
  return `| ${label} | ${store} | ${counts.typed} | ${counts.saved} | ${percent(counts.saved, counts.typed)} |`;
}

function followUpRow(label: string, counts: FollowUpCounts, agreement: string): string {
  const perConversation = counts.conversations > 0 ? (counts.followUps / counts.conversations).toFixed(1) : '-';
  return `| ${[label, agreement, counts.conversations, counts.followUps, perConversation,
    ...FOLLOW_UP_KINDS.map((kind) => percent(counts.kinds[kind], counts.followUps))].join(' | ')} |`;
}

export function formatEconomicsMarkdown(report: EconomicsReport): string {
  const { transcripts, followUps, capture } = report;
  const { compactions, costShare, carryShare, weightedTokens, calls } = transcripts;
  const sources = Object.entries(carryShare).sort(([, a], [, b]) => b - a);
  return [
    '# Development economics (read-only)',
    '',
    `Window: ${report.window.since} .. ${report.window.until}`,
    '',
    '## Follow-up requests',
    '',
    'Requests after the first one of a conversation, sorted by wording. `routine` is review, commit, push, pull request, conflict or CI work;'
      + ' `needs_permission` also asks to merge, deploy or release. `approval` finds under half of the approvals.',
    '',
    `| Project | Work agreement since | Conversations | Follow-ups | Per conversation | ${FOLLOW_UP_KINDS.join(' | ')} |`,
    `|---|---|${'---:|'.repeat(3 + FOLLOW_UP_KINDS.length)}`,
    followUpRow('all', followUps.total, ''),
    followUpRow('all, from transcripts', report.transcriptFollowUps, ''),
    ...followUps.projects.map((project) => followUpRow(project.project, project, project.workAgreementSince ?? 'none')),
    ...(followUps.unreadableStores > 0 ? ['', `${followUps.unreadableStores} store(s) or store folder(s) could not be read and are left out.`] : []),
    '',
    '`all, from transcripts` counts Claude Code only, but also the turns the hooks did not store. Compare it with `all` before trusting a change.',
    '',
    '## Capture',
    '',
    'Requests typed in Claude Code (from its transcripts) whose turn the memory store kept: the prompt, a tool call or the answer.',
    '',
    '| Project | Store | Typed | Kept | Share |',
    '|---|---|---:|---:|---:|',
    captureRow('all', capture.total),
    ...capture.projects.map((project) => captureRow(project.project, project, project.store ? 'yes' : 'none')),
    ...(capture.lowDays.length > 0
      ? ['', 'Days (UTC) that kept under 90%:', '', '| Day | Store | Typed | Kept | Share |', '|---|---|---:|---:|---:|',
        ...capture.lowDays.map((day) => captureRow(day.day, day))]
      : []),
    ...(capture.unreadableStores > 0 ? ['', `${capture.unreadableStores} store(s) could not be read; their requests are left out.`] : []),
    '',
    '## Token flow (Claude Code transcripts)',
    '',
    `${transcripts.files} transcripts, ${transcripts.conversations} conversations, ${calls.main} main and ${calls.subagent} subagent calls.`
      + ' Costs are in input-token equivalents.',
    ...(transcripts.unreadableFiles > 0 ? ['', `${transcripts.unreadableFiles} transcript(s) could not be read.`] : []),
    '',
    '| Measure | Value |',
    '|---|---:|',
    `| Cost per main call | ${calls.main > 0 ? `${(weightedTokens.main / calls.main / 1000).toFixed(1)}k` : '-'} |`,
    `| Cost of writing / re-reading context | ${percent(costShare.cacheWrite)} / ${percent(costShare.cacheRead)} |`,
    `| Cost of output | ${percent(costShare.output)} |`,
    `| Context at the first call (p50 / p90) | ${tokens(transcripts.firstCallContext)} |`,
    `| Context per main call (p50 / p90) | ${tokens(transcripts.mainCallContext)} |`,
    `| Compactions | ${compactions.count} |`,
    `| Context before a compaction (p50 / p90) | ${tokens(compactions.contextBefore)} |`,
    `| Context after a compaction (p50 / p90) | ${tokens(compactions.contextAfter)} |`,
    `| Read and Bash output in the first 20 results after one (p50 / p90) | ${tokens(compactions.explorationAfter)} |`,
    `| File-view tokens spent on files seen before a compaction | ${compactions.reviewedFileShare === null ? '-' : percent(compactions.reviewedFileShare)} |`,
    '',
    '| What the context carries | Share of its cost (estimated) |',
    '|---|---:|',
    ...sources.map(([source, share]) => `| ${source} | ${percent(share)} |`),
    '',
    '## Experiments',
    '',
    'Each conversation is in one arm, chosen from its session id. Compare windows that start after the experiment shipped.',
    '',
    '| Experiment | Arm | Conversations | Compactions | Read and Bash output in the first 20 results after one (p50 / p90) | File-view tokens on files seen before a compaction |',
    '|---|---|---:|---:|---:|---:|',
    ...Object.entries(report.experiments).flatMap(([experiment, arms]) => (['on', 'off'] as const).map((arm) =>
      `| ${experiment} | ${arm} | ${arms[arm].conversations} | ${arms[arm].compactions} | ${tokens(arms[arm].explorationAfter)} | `
      + `${arms[arm].reviewedFileShare === null ? '-' : percent(arms[arm].reviewedFileShare)} |`))
  ].join('\n');
}
