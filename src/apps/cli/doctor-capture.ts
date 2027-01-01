/**
 * Doctor checks for the question the other checks do not ask: run the way the
 * clients run them, do the hooks reach the store, and did what was typed get
 * there? Every other check runs in the doctor's own Node and can pass while
 * the hooks, started by another one, store nothing.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { isProviderScratchProjectDir } from '../../adapters/llm/cli-provider.js';
import { normalizeUserPrompt } from '../../core/prompt-normalizer.js';
import { loadSessionRegistry } from '../../core/registry/session-registry.js';
import { createSQLiteDatabase, sqliteAll, sqliteClose } from '../../core/sqlite-wrapper.js';
import { isWorthStoringPrompt } from '../../services/session-history-importer.js';
import { parseNodeHookCommand, quoteShellWord } from './claude-settings-hooks.js';
import { oneLine, type DoctorCheckResult, type DoctorStatus } from './doctor.js';

export type HookNodeProbe =
  | { outcome: 'opens'; nodeVersion: string }
  | { outcome: 'fails'; nodeVersion?: string; reason: string }
  | { outcome: 'missing' };

const PROBE_TIMEOUT_MS = 15_000;

/**
 * Runs in the Node a hook command names. It opens SQLite through the install's
 * own core bundle, which is the way a hook opens it, including the fallback
 * for a host that signs its runtime. An install without that bundle gets the
 * module itself.
 */
const PROBE_SCRIPT = `
const { existsSync } = require('node:fs');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const [core, hook] = process.argv.slice(1);
(async () => {
  if (existsSync(core)) {
    const { createSQLiteDatabase } = await import(pathToFileURL(core).href);
    createSQLiteDatabase(':memory:', { walMode: false }).close();
  } else {
    const Database = createRequire(hook)('better-sqlite3');
    new Database(':memory:').close();
  }
})().then(
  () => console.log(JSON.stringify({ ok: true, version: process.version })),
  (error) => console.log(JSON.stringify({ ok: false, version: process.version, reason: String((error && error.message) || error) }))
);
`;

/** Whether `runtime`, the Node of a registered hook command, opens SQLite from the install that holds `target`. */
export function probeHookNode(runtime: string, target: string): HookNodeProbe {
  const core = path.join(path.dirname(target), '..', 'core', 'index.js');
  const run = spawnSync(runtime, ['-e', PROBE_SCRIPT, core, target], {
    encoding: 'utf8',
    timeout: PROBE_TIMEOUT_MS,
    windowsHide: true
  });
  if ((run.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { outcome: 'missing' };

  try {
    const answer = JSON.parse((run.stdout ?? '').trim().split('\n').pop() ?? '') as { ok?: boolean; version?: string; reason?: string };
    if (answer.ok && answer.version) return { outcome: 'opens', nodeVersion: answer.version };
    return { outcome: 'fails', nodeVersion: answer.version, reason: oneLine(answer.reason ?? 'no reason given') };
  } catch {
    const said = oneLine(run.stderr ?? '');
    return { outcome: 'fails', reason: run.error ? oneLine(run.error.message) : said || `it exited with code ${run.status}` };
  }
}

export interface HookClient {
  /** Who starts the hooks, as the report names it. */
  client: string;
  /** Its registered hook commands. One that is not a plain `<node> <file>` is the hooks check's to report. */
  commands: readonly string[];
  /** The command that registers them again with a named Node. Absent when only `node` can be registered. */
  reinstall?: string;
}

interface HookNodeFinding {
  status: DoctorStatus;
  detail: string;
  fix?: string;
}

function judgeHookNode(
  { client, reinstall }: HookClient,
  runtime: string,
  install: string,
  probe: HookNodeProbe,
  platform: NodeJS.Platform
): HookNodeFinding {
  const named = path.isAbsolute(runtime);
  const where = named ? runtime : '"node" on this PATH';
  const register = reinstall ? { fix: `Register them with the Node running this command: ${reinstall}` } : {};

  if (probe.outcome === 'missing') {
    return {
      status: 'fail',
      detail: named
        ? `${client} hooks name ${runtime}, which does not exist, so none of them runs`
        : `${client} hooks run "node", and this PATH has none, so none of them runs`,
      ...register
    };
  }
  if (probe.outcome === 'fails') {
    const node = probe.nodeVersion ? `Node ${probe.nodeVersion} (${where})` : where;
    return {
      status: 'fail',
      detail: `${client} hooks run with ${node}, which cannot open the store from ${install}, so they store and recall nothing: ${probe.reason}`,
      fix: register.fix ?? 'Reinstall the package with that Node: npm install -g claude-memory-layer@latest'
    };
  }
  // Windows keeps `node`: its shells do not agree on how to quote a path to an executable.
  if (!named && reinstall && platform !== 'win32') {
    return {
      status: 'warn',
      detail: `${client} hooks are registered as "node", so they run with whichever Node is first on the PATH of the program that starts them. `
        + `On this PATH that is ${probe.nodeVersion}, which opens the store`,
      ...register
    };
  }
  return { status: 'pass', detail: `${client} hooks run with Node ${probe.nodeVersion} (${where}), which opens the store` };
}

/**
 * A hook runs with the Node its command names, in the install its command
 * points at. Neither has to be the Node or the install this doctor runs with,
 * and a Node that cannot load the install's SQLite module leaves every hook
 * exiting 0 with nothing stored. So this starts each registered Node once per
 * install and has it open SQLite the way the hook does.
 */
export function checkHookNodes(
  clients: readonly HookClient[],
  deps: {
    probeImpl?: typeof probeHookNode;
    platform?: NodeJS.Platform;
    onProbe?: (command: string, result: HookNodeProbe) => void;
  } = {}
): DoctorCheckResult {
  const name = 'hook-node';
  const probe = deps.probeImpl ?? probeHookNode;
  const platform = deps.platform ?? process.platform;

  const findings: HookNodeFinding[] = [];
  for (const client of clients) {
    const probed = new Map<string, HookNodeProbe>();
    for (const command of client.commands) {
      const parsed = parseNodeHookCommand(command);
      if (!parsed) continue;
      const install = path.dirname(path.dirname(parsed.target));
      const key = `${parsed.runtime}\n${install}`;
      let result = probed.get(key);
      if (!result) {
        result = probe(parsed.runtime, parsed.target);
        probed.set(key, result);
        findings.push(judgeHookNode(client, parsed.runtime, install, result, platform));
      }
      deps.onProbe?.(command, result);
    }
  }
  if (findings.length === 0) return { name, status: 'pass', detail: 'no registered hook command to check' };

  const worst = findings.find((finding) => finding.status === 'fail')
    ?? findings.find((finding) => finding.status === 'warn')
    ?? findings[0];
  return {
    name,
    status: worst.status,
    detail: findings.map((finding) => finding.detail).join('; '),
    ...(worst.fix ? { fix: worst.fix } : {})
  };
}

const RECENT_DAYS = 7;
const MAX_CONVERSATIONS = 30;
/** A request this recent may still be on its way into the store. */
const STILL_ARRIVING_MS = 2 * 60_000;

export interface CaptureRequest {
  sessionId: string;
  at: Date;
  /** The store holds an event of this conversation from the turn the request opened. */
  saved: boolean;
}

export interface CaptureFacts {
  /** Requests typed in the project's recent Claude Code conversations, oldest first. */
  requests: CaptureRequest[];
  /** The project has a store and it could not be read, so `saved` says nothing. */
  storeUnreadable: boolean;
  projectPath: string;
}

interface TranscriptRow {
  type?: unknown;
  timestamp?: unknown;
  sessionId?: unknown;
  cwd?: unknown;
  entrypoint?: unknown;
  isMeta?: unknown;
  isSidechain?: unknown;
  isCompactSummary?: unknown;
  message?: { content?: unknown };
}

/** A request a person typed: the text without what a host wraps around it. */
export interface TypedRequest {
  at: number;
  requestText: string;
  /** Long enough for the prompt hook to store it; "ok" or "merge it" is not. */
  worthStoring: boolean;
  /** The folder the conversation stood in when it was typed. */
  cwd: string | null;
  /** How Claude Code was started: `cli`, an app, or `sdk-*` for a program's non-interactive run. */
  entrypoint: string | null;
}

/**
 * Whether a transcript row is a request typed by a person in this conversation,
 * still a request once the text a host wraps around it is removed. The same
 * rules, with `worthStoring`, decide what the prompt hook and an import store.
 */
function typedRequestOf(row: TranscriptRow, sessionId: string): TypedRequest | null {
  if (row.type !== 'user' || row.isMeta || row.isSidechain || row.isCompactSummary) return null;
  // History a resumed or forked session copied in was typed in another conversation.
  if (typeof row.sessionId === 'string' && row.sessionId !== sessionId) return null;

  const content = row.message?.content;
  const blocks = Array.isArray(content) ? content as Array<{ type?: unknown; text?: unknown }> : [];
  const text = typeof content === 'string'
    ? content
    : blocks.some((block) => block?.type === 'tool_result')
      ? ''
      : blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n');
  if (!text) return null;

  const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
  if (!Number.isFinite(at)) return null;
  const prompt = normalizeUserPrompt(text);
  if (prompt.kind !== 'user' || !prompt.requestText.trim()) return null;
  return {
    at,
    requestText: prompt.requestText,
    worthStoring: isWorthStoringPrompt(prompt.requestText),
    cwd: typeof row.cwd === 'string' ? row.cwd : null,
    entrypoint: typeof row.entrypoint === 'string' ? row.entrypoint : null
  };
}

/**
 * Each line of a file, as bytes. A transcript line can hold megabytes of tool
 * output, and most lines are not looked at further, so none is decoded here.
 */
export function forEachLine(file: string, onLine: (line: Buffer) => void): void {
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(4 << 20);
    const carried: Buffer[] = [];
    for (let read = fs.readSync(fd, chunk, 0, chunk.length, null); read > 0; read = fs.readSync(fd, chunk, 0, chunk.length, null)) {
      const data = chunk.subarray(0, read);
      let start = 0;
      for (let end = data.indexOf(0x0a); end !== -1; end = data.indexOf(0x0a, start)) {
        const rest = data.subarray(start, end);
        onLine(carried.length > 0 ? Buffer.concat([...carried.splice(0), rest]) : rest);
        start = end + 1;
      }
      // The next read reuses the chunk, so what is left of this one is copied.
      if (start < read) carried.push(Buffer.from(data.subarray(start)));
    }
    if (carried.length > 0) onLine(Buffer.concat(carried));
  } finally {
    fs.closeSync(fd);
  }
}

/** The requests typed in one conversation's transcript, oldest first. */
export function typedRequests(file: string, sessionId: string): TypedRequest[] {
  const requests: TypedRequest[] = [];
  try {
    forEachLine(file, (line) => {
      // Most of a transcript is answers and tool output; only a user row is decoded and parsed.
      if (!line.includes('"user"')) return;
      const text = line.toString('utf8');
      if (!/"type"\s*:\s*"user"/.test(text)) return;
      try {
        const request = typedRequestOf(JSON.parse(text) as TranscriptRow, sessionId);
        if (request !== null) requests.push(request);
      } catch {
        // a row cut off mid-write
      }
    });
  } catch {
    // an unreadable transcript has nothing to compare
  }
  return requests.sort((a, b) => a.at - b.at);
}

export interface TranscriptFile {
  /** The folder under ~/.claude/projects, named after the folder the conversation started in. */
  folder: string;
  sessionId: string;
  file: string;
  mtimeMs: number;
}

/**
 * Every conversation transcript written since `since`, one per file; a
 * subagent's transcript is not one. The folders the summary and lesson
 * providers run their own `claude` in are left out.
 */
export function transcriptsWrittenSince(projectsDir: string, since: number): TranscriptFile[] {
  const transcripts: TranscriptFile[] = [];
  let folders: string[] = [];
  try {
    folders = fs.readdirSync(projectsDir);
  } catch {
    // Claude Code has kept no conversation on this machine
  }
  for (const folder of folders) {
    if (isProviderScratchProjectDir(folder)) continue;
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(projectsDir, folder));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(projectsDir, folder, name);
      const mtimeMs = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      if (mtimeMs >= since) transcripts.push({ folder, sessionId: name.slice(0, -'.jsonl'.length), file, mtimeMs });
    }
  }
  return transcripts;
}

/**
 * The transcripts of the given conversations written since `since`, newest
 * first. Claude Code files a conversation under the folder it started in, and
 * a worktree is another folder of the same project, so every folder is looked
 * in rather than the project's own.
 */
function recentTranscripts(projectsDir: string, sessionIds: ReadonlySet<string>, since: number): Array<{ sessionId: string; file: string }> {
  if (sessionIds.size === 0) return [];
  const newest = new Map<string, TranscriptFile>();
  for (const transcript of transcriptsWrittenSince(projectsDir, since)) {
    if (!sessionIds.has(transcript.sessionId)) continue;
    if (transcript.mtimeMs > (newest.get(transcript.sessionId)?.mtimeMs ?? 0)) newest.set(transcript.sessionId, transcript);
  }
  return [...newest.values()]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_CONVERSATIONS)
    .map(({ sessionId, file }) => ({ sessionId, file }));
}

/** The conversations SessionStart registered for the project, which it does before it opens the store. */
export function projectSessionIds(homeDir: string, projectHash: string): Set<string> {
  return new Set(
    Object.entries(loadSessionRegistry({ homeDir }).sessions)
      .filter(([, entry]) => entry.projectHash === projectHash)
      .map(([sessionId]) => sessionId)
  );
}

/** When each stored event of the given conversations happened, per conversation, in order. */
export function storedEventTimes(dbPath: string, memoryRoot: string, sessionIds: Iterable<string>): Map<string, number[]> {
  // A copy: a diagnostic must not write beside a store that sessions are writing to.
  const db = createSQLiteDatabase(dbPath, { readonly: true, snapshot: true, canonicalMemoryRoot: memoryRoot, walMode: false });
  try {
    const hasMetadata = sqliteAll<{ name: string }>(db, 'PRAGMA table_info(events)').some((column) => column.name === 'metadata');
    // An import stores a turn after it happened and keeps the instant it did.
    const happenedAt = hasMetadata
      ? `COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END, '$.originalTimestamp'), timestamp)`
      : 'timestamp';
    const times = new Map<string, number[]>();
    for (const sessionId of sessionIds) {
      times.set(sessionId, sqliteAll<{ at: string }>(db, `SELECT ${happenedAt} AS at FROM events WHERE session_id = ?`, [sessionId])
        .map((row) => Date.parse(row.at))
        .filter((at) => Number.isFinite(at)));
    }
    return times;
  } finally {
    sqliteClose(db);
  }
}

/**
 * What this project's recent Claude Code conversations asked, and whether the
 * store kept anything of each turn. The conversations are the ones SessionStart
 * registered for the project, which it does before it opens the store.
 *
 * A request counts as saved when the store holds any event of its conversation
 * from the request up to the next one: the prompt, a tool call or the answer.
 * Looking for the prompt alone would report a turn whose prompt a slow hook
 * dropped although the rest of it was kept.
 */
export function gatherCaptureFacts(input: {
  projectHash: string;
  projectPath: string;
  homeDir?: string;
  now?: Date;
}): CaptureFacts {
  const homeDir = input.homeDir ?? os.homedir();
  const since = (input.now ?? new Date()).getTime() - RECENT_DAYS * 24 * 60 * 60_000;
  const memoryRoot = path.join(homeDir, '.claude-code', 'memory');

  const sessionIds = projectSessionIds(homeDir, input.projectHash);
  const typed = new Map<string, number[]>();
  for (const { sessionId, file } of recentTranscripts(path.join(homeDir, '.claude', 'projects'), sessionIds, since)) {
    const times = typedRequests(file, sessionId).filter((request) => request.worthStoring).map((request) => request.at);
    if (times.some((at) => at >= since)) typed.set(sessionId, times);
  }

  let stored = new Map<string, number[]>();
  let storeUnreadable = false;
  const dbPath = path.join(memoryRoot, 'projects', input.projectHash, 'events.sqlite');
  if (typed.size > 0 && fs.existsSync(dbPath)) {
    try {
      stored = storedEventTimes(dbPath, memoryRoot, typed.keys());
    } catch {
      storeUnreadable = true;
    }
  }

  const requests: CaptureRequest[] = [];
  for (const [sessionId, times] of typed) {
    const events = stored.get(sessionId) ?? [];
    times.forEach((at, index) => {
      if (at < since) return;
      const next = times[index + 1] ?? Infinity;
      requests.push({ sessionId, at: new Date(at), saved: events.some((event) => event >= at && event < next) });
    });
  }
  requests.sort((a, b) => a.at.getTime() - b.at.getTime());
  return { requests, storeUnreadable, projectPath: input.projectPath };
}

/**
 * Every hook fails open, so a store that no hook can reach looks, from each
 * session, like a project with no memories. The transcripts Claude Code keeps
 * are the only record made without the hooks; this compares them with the store.
 */
export function checkRecentCapture(facts: CaptureFacts, now: Date = new Date()): DoctorCheckResult {
  const name = 'capture';
  if (facts.storeUnreadable) {
    return { name, status: 'warn', detail: 'could not read the project store to compare it with the conversations; see sqlite and project-store' };
  }

  const typedIn = `typed in this project's Claude Code conversations`;
  const window = `in the last ${RECENT_DAYS} days`;
  const judged = facts.requests.filter((request) => request.at.getTime() <= now.getTime() - STILL_ARRIVING_MS);
  const lost = judged.filter((request) => !request.saved);
  if (judged.length === 0) {
    return { name, status: 'pass', detail: `no request ${typedIn} ${window} to compare the store with` };
  }
  if (lost.length === 0) {
    const all = judged.length === 1 ? 'the 1 request' : `all ${judged.length} requests`;
    return { name, status: 'pass', detail: `${all} ${typedIn} ${window} left something in the store` };
  }

  let latestLost = 0;
  while (latestLost < judged.length && !judged[judged.length - 1 - latestLost].saved) latestLost += 1;
  const importThem = `claude-memory-layer import --project ${quoteShellWord(facts.projectPath)}`;

  if (latestLost >= 2 || latestLost === judged.length) {
    const since = judged[judged.length - latestLost].at.toISOString();
    return {
      name,
      status: 'fail',
      detail: `nothing ${typedIn} since ${since} is in the store (${latestLost} request${latestLost === 1 ? '' : 's'})`,
      fix: `See hook-node, sqlite and hooks above. Once they pass, new requests are saved; bring in the lost ones with: ${importThem}`
    };
  }
  // One request with nothing kept among saved ones is a turn that was stopped or a hook that ran out of time.
  if (lost.length === 1) {
    return { name, status: 'pass', detail: `${judged.length - 1} of ${judged.length} requests ${typedIn} ${window} left something in the store` };
  }
  const conversations = new Set(lost.map((request) => request.sessionId)).size;
  return {
    name,
    status: 'warn',
    detail: `${lost.length} of ${judged.length} requests ${typedIn} ${window} left nothing in the store `
      + `(${conversations} conversation${conversations === 1 ? '' : 's'}, ${lost[0].at.toISOString()} to ${lost[lost.length - 1].at.toISOString()}); `
      + (latestLost === 0 ? 'the latest request was saved' : 'the latest one is among them'),
    fix: `Bring them in from the transcripts: ${importThem}`
  };
}
