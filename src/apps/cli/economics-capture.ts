/**
 * What people typed in Claude Code, read from its transcripts: how much of it
 * the memory stores kept, and how the follow-ups sort. A transcript is written
 * whatever the hooks do, so these hold when the hooks stopped storing.
 * Subagents and programs' non-interactive runs are left out.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { isProviderScratchProjectDir } from '../../adapters/llm/cli-provider.js';
import { classifyFollowUp, FOLLOW_UP_KINDS, type FollowUpKind } from '../../core/follow-up-requests.js';
import { hashProjectPath } from '../../core/registry/project-path.js';
import { storedEventTimes, typedRequests, type TypedRequest } from './doctor-capture.js';

/** A request this close to the end of the window may still be on its way into the store. */
const STILL_ARRIVING_MS = 2 * 60_000;
/**
 * A program's non-interactive run (`claude -p`, an SDK call): this package's own
 * summary calls and other tools' helpers. A person typed none of it.
 */
function typedByProgram(request: TypedRequest): boolean {
  return request.entrypoint?.startsWith('sdk-') ?? false;
}

/** Days that kept less than this share of their requests are listed. */
const LOW_DAY_SHARE = 0.9;

export interface CaptureCounts {
  typed: number;
  /** The store holds an event of the conversation from the turn the request opened. */
  saved: number;
}

export interface EconomicsCapture {
  total: CaptureCounts;
  /** `store`: the project has a store at all. */
  projects: Array<CaptureCounts & { project: string; store: boolean }>;
  /** UTC days under 90%, oldest first. */
  lowDays: Array<CaptureCounts & { day: string }>;
  /** Stores that could not be read; their requests are left out. */
  unreadableStores: number;
}

export interface TranscriptFollowUps {
  conversations: number;
  followUps: number;
  kinds: Record<FollowUpKind, number>;
}

function add(counts: CaptureCounts, saved: boolean): void {
  counts.typed += 1;
  if (saved) counts.saved += 1;
}

/**
 * Every request people typed in the given transcripts, per conversation, oldest
 * first. A conversation can have files in more than one folder; a request is
 * counted once.
 */
export function typedRequestsByConversation(files: string[]): Map<string, TypedRequest[]> {
  const conversations = new Map<string, Map<number, TypedRequest>>();
  for (const file of files) {
    if (file.split(path.sep).includes('subagents') || isProviderScratchProjectDir(path.basename(path.dirname(file)))) continue;
    const sessionId = path.basename(file, '.jsonl');
    const requests = conversations.get(sessionId) ?? new Map<number, TypedRequest>();
    for (const request of typedRequests(file, sessionId)) {
      if (!typedByProgram(request)) requests.set(request.at, request);
    }
    conversations.set(sessionId, requests);
  }
  return new Map([...conversations].map(([sessionId, requests]) => [sessionId, [...requests.values()].sort((a, b) => a.at - b.at)]));
}

export function readTypedRequests(
  files: string[],
  window: { since: Date; until: Date },
  memoryRoot: string
): { capture: EconomicsCapture; followUps: TranscriptFollowUps } {
  const since = window.since.getTime();
  const until = window.until.getTime();
  const conversations = typedRequestsByConversation(files);

  const followUps: TranscriptFollowUps = {
    conversations: 0,
    followUps: 0,
    kinds: Object.fromEntries(FOLLOW_UP_KINDS.map((kind) => [kind, 0])) as Record<FollowUpKind, number>
  };
  const hashes = new Map<string, string>();
  const byStore = new Map<string, Array<{ sessionId: string; times: number[] }>>();
  for (const [sessionId, requests] of conversations) {
    const inWindow = requests.filter((request) => request.at >= since && request.at < until);
    if (inWindow.length === 0) continue;

    followUps.conversations += 1;
    for (const request of inWindow) {
      if (request === requests[0]) continue;
      followUps.followUps += 1;
      followUps.kinds[classifyFollowUp(request.requestText)] += 1;
    }

    const cwd = inWindow.find((request) => request.cwd)?.cwd;
    if (!cwd) continue;
    let hash = hashes.get(cwd);
    if (hash === undefined) {
      hash = hashProjectPath(cwd);
      hashes.set(cwd, hash);
    }
    const sessions = byStore.get(hash) ?? [];
    // Only what the prompt hook would store can be missed; a turn still runs until the next request.
    sessions.push({ sessionId, times: requests.filter((request) => request.worthStoring).map((request) => request.at) });
    byStore.set(hash, sessions);
  }

  const total: CaptureCounts = { typed: 0, saved: 0 };
  const projects: EconomicsCapture['projects'] = [];
  const days = new Map<string, CaptureCounts>();
  let unreadableStores = 0;
  for (const [project, sessions] of byStore) {
    const dbPath = path.join(memoryRoot, 'projects', project, 'events.sqlite');
    const store = fs.existsSync(dbPath);
    let stored = new Map<string, number[]>();
    if (store) {
      try {
        stored = storedEventTimes(dbPath, memoryRoot, sessions.map((session) => session.sessionId));
      } catch {
        unreadableStores += 1;
        continue;
      }
    }
    const counts: CaptureCounts = { typed: 0, saved: 0 };
    for (const { sessionId, times } of sessions) {
      const events = stored.get(sessionId) ?? [];
      times.forEach((at, index) => {
        if (at < since || at >= until - STILL_ARRIVING_MS) return;
        const next = times[index + 1] ?? Infinity;
        const saved = events.some((event) => event >= at && event < next);
        const day = new Date(at).toISOString().slice(0, 10);
        const dayCounts = days.get(day) ?? { typed: 0, saved: 0 };
        days.set(day, dayCounts);
        for (const target of [counts, total, dayCounts]) add(target, saved);
      });
    }
    if (counts.typed > 0) projects.push({ project, ...counts, store });
  }
  projects.sort((a, b) => b.typed - a.typed || a.project.localeCompare(b.project));
  const lowDays = [...days]
    .filter(([, counts]) => counts.saved < LOW_DAY_SHARE * counts.typed)
    .map(([day, counts]) => ({ day, ...counts }))
    .sort((a, b) => a.day.localeCompare(b.day));

  return { capture: { total, projects, lowDays, unreadableStores }, followUps };
}
