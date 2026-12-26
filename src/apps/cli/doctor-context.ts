/**
 * `doctor --context`: what this project's Claude Code conversations carry
 * before any work starts, and which skills and MCP servers they were offered
 * and never used.
 *
 * Reads the transcripts Claude Code keeps on this machine. Read-only, sizes
 * and names only: no text of a prompt or file, no path or session id.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';

import { hashProjectPath, resolveProjectAnchorPath } from '../../core/registry/project-path.js';
import { runGit } from '../../core/registry/git-utils.js';
import { TranscriptContext, type TranscriptContextReport } from '../../core/transcript-context.js';
import { toolDefinitions } from '../../extensions/mcp/tool-definitions.js';
import { projectSessionIds, transcriptsWrittenSince, type TranscriptFile } from './doctor-capture.js';
import { formatDoctorReport, type DoctorCheckResult } from './doctor.js';

export const CONTEXT_SCHEMA_VERSION = 'doctor-context-v1';
export const DEFAULT_CONTEXT_DAYS = 14;

export interface ContextReport extends TranscriptContextReport {
  schemaVersion: typeof CONTEXT_SCHEMA_VERSION;
  window: { since: string; until: string; days: number };
  transcripts: { files: number; unreadableFiles: number };
}

/** Claude Code's folder for a conversation started in `dir`; it shortens names of paths over 200 characters. */
function folderFor(dir: string): string {
  return dir.normalize('NFC').replace(/[^a-zA-Z0-9]/g, '-');
}

function within(dir: string, root: string): boolean {
  return dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** The checkout and every worktree git still knows of: the folders a conversation of this project can start in. */
function projectRoots(anchor: string): string[] {
  const listed = (runGit(anchor, ['worktree', 'list', '--porcelain']) ?? '')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim());
  return [...new Set([anchor, ...listed].filter(Boolean))];
}

/** The folder a transcript's conversation started in: the first `cwd` it records. */
async function startedIn(file: string): Promise<string | null> {
  const input = fs.createReadStream(file);
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      try {
        const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
        if (typeof cwd === 'string') return cwd;
      } catch {
        // a row cut off mid-write
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    lines.close();
    input.destroy();
  }
}

/**
 * This project's conversations among the transcripts: Claude Code files one
 * under the folder it started in, so the folders named after the checkout, a
 * worktree or a folder inside one are opened to see where they started. A
 * worktree that is gone can still be found through the sessions SessionStart
 * registered for the project.
 */
async function projectTranscripts(transcripts: TranscriptFile[], roots: string[], registered: ReadonlySet<string>): Promise<TranscriptFile[]> {
  const prefixes = roots.map(folderFor);
  const belongs = new Map<string, boolean>();
  const chosen: TranscriptFile[] = [];
  for (const transcript of transcripts) {
    let folderBelongs = belongs.get(transcript.folder);
    if (folderBelongs === undefined) {
      const named = prefixes.some((prefix) => transcript.folder === prefix || transcript.folder.startsWith(`${prefix}-`));
      const cwd = named ? await startedIn(transcript.file) : null;
      // A transcript that records no folder says nothing about the others in its folder.
      if (!named || cwd !== null) {
        folderBelongs = cwd !== null && roots.some((root) => within(cwd, root));
        belongs.set(transcript.folder, folderBelongs);
      }
    }
    if (folderBelongs || registered.has(transcript.sessionId)) chosen.push(transcript);
  }
  return chosen;
}

function subagentTranscripts(transcript: TranscriptFile): string[] {
  const dir = path.join(path.dirname(transcript.file), transcript.sessionId, 'subagents');
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

export async function buildContextReport(options: {
  projectPath: string;
  homeDir?: string;
  days?: number;
  until?: Date;
  /** The checkout and worktrees to look for; git is asked when absent. */
  roots?: string[];
  ownMcpTools?: readonly string[];
}): Promise<ContextReport> {
  const homeDir = options.homeDir ?? os.homedir();
  const days = options.days ?? DEFAULT_CONTEXT_DAYS;
  const until = options.until ?? new Date();
  const since = new Date(until.getTime() - days * 24 * 60 * 60_000);
  const anchor = resolveProjectAnchorPath(options.projectPath);
  const roots = options.roots ?? projectRoots(anchor);

  const transcripts = await projectTranscripts(
    transcriptsWrittenSince(path.join(homeDir, '.claude', 'projects'), since.getTime()),
    roots,
    projectSessionIds(homeDir, hashProjectPath(options.projectPath))
  );
  const context = new TranscriptContext(
    { since: since.getTime(), until: until.getTime() },
    options.ownMcpTools ?? toolDefinitions.map((tool) => tool.name)
  );
  let files = 0;
  let unreadableFiles = 0;
  for (const transcript of transcripts) {
    for (const [file, subagent] of [[transcript.file, false], ...subagentTranscripts(transcript).map((sub) => [sub, true])] as Array<[string, boolean]>) {
      files += 1;
      try {
        const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
        await context.readTranscript(lines, { sessionId: transcript.sessionId, subagent });
      } catch {
        unreadableFiles += 1;
      }
    }
  }
  return {
    schemaVersion: CONTEXT_SCHEMA_VERSION,
    window: { since: since.toISOString(), until: until.toISOString(), days },
    transcripts: { files, unreadableFiles },
    ...context.report()
  };
}

function thousands(tokens: number): string {
  return `${(tokens / 1000).toFixed(1)}k`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

const PART_LABELS: Array<[keyof NonNullable<ContextReport['startParts']>, string]> = [
  ['skills', 'skill listing'],
  ['instructionFiles', 'instruction files'],
  ['toolNames', 'tool names'],
  ['mcpInstructions', 'MCP instructions'],
  ['agents', 'agent listing'],
  ['hookText', 'hook text'],
  ['requests', 'requests'],
  ['rest', 'rest']
];

export function contextChecks(report: ContextReport): DoctorCheckResult[] {
  const conversations = `${plural(report.conversations, 'conversation')} of this project in the last ${plural(report.window.days, 'day')}`;
  const checks: DoctorCheckResult[] = [];

  if (!report.startParts || !report.firstCallContext) {
    checks.push({ name: 'start-context', status: 'pass', detail: `no first call to measure among the ${conversations}` });
  } else {
    const parts = PART_LABELS.map(([part, label]) => `${label} ${thousands(report.startParts![part])}`).join(', ');
    checks.push({
      name: 'start-context',
      status: 'pass',
      detail: `the first call carries ${thousands(report.firstCallContext.p50)} tokens (median of ${report.measured} of the ${conversations}): ${parts}`
    });
  }

  const unused = (name: string, noun: string, use: ContextReport['skills'], fix: string): DoctorCheckResult => {
    if (use.offered.length === 0) return { name, status: 'pass', detail: `no ${noun} was offered in the ${conversations}` };
    if (use.unused.length === 0) {
      const all = use.offered.length === 1 ? `the 1 ${noun} offered in the ${conversations} was` : `all ${use.offered.length} ${noun}s offered in the ${conversations} were`;
      return { name, status: 'pass', detail: `${all} used` };
    }
    return {
      name,
      status: 'warn',
      detail: `${use.unused.length} of ${plural(use.offered.length, noun)} offered in the ${conversations} ${use.unused.length === 1 ? 'was' : 'were'} never used: `
        + use.unused.join(', '),
      fix
    };
  };
  checks.push(unused('unused-skills', 'skill', report.skills,
    'Every offered skill is listed in every conversation. Turn off the ones this project does not need (their plugin, ~/.claude/skills or .claude/skills).'));
  checks.push(unused('unused-mcp', 'MCP server', report.mcpServers,
    'Every offered server adds its tool names and instructions to every conversation. Turn off the ones this project does not need (/mcp in Claude Code).'));

  const own = report.ownMcpTools;
  checks.push({
    name: 'cml-mcp-tools',
    status: 'pass',
    detail: own.offered.length === 0
      ? `this package's MCP server offered none of its ${own.defined} tools in the ${conversations}`
      : `${own.called.length} of the ${own.offered.length} tools this package's MCP server offered were called in the ${conversations}`
        + `${own.called.length > 0 ? ` (${own.called.join(', ')})` : ''}; this version defines ${own.defined}`
  });
  return checks;
}

export function formatContextReport(report: ContextReport): string {
  const unreadable = report.transcripts.unreadableFiles > 0 ? `, ${report.transcripts.unreadableFiles} could not be read` : '';
  return [
    formatDoctorReport(contextChecks(report)).trimEnd(),
    '',
    `  Window ${report.window.since} .. ${report.window.until}: ${plural(report.transcripts.files, 'transcript')} read, subagents included${unreadable}.`,
    '  Sizes are text lengths divided by 3.2, so compare them with each other. Each part is a median of its own;',
    '  they do not add up to the total. "rest" is the first call less the parts named: the system prompt, the',
    '  definitions of the tools loaded at start, the environment and git status, and any text not recognised.',
    '  A resumed conversation, whose first call carries another one\'s history, is left out of the medians.',
    ''
  ].join('\n');
}
