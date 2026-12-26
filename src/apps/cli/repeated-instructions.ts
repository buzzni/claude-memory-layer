/**
 * Step instructions people type again and again: `audit repeats`.
 *
 * Reads the requests typed in Claude Code transcripts and lists the short
 * follow-ups (review, commit, push, merge, approvals) typed in several
 * conversations, with a line a work agreement could hold instead. It writes
 * nothing: the agreement lives with the host, and a person decides what goes in.
 */

import * as os from 'node:os';

import { classifyFollowUp, type FollowUpKind } from '../../core/follow-up-requests.js';
import { hashProjectPath } from '../../core/registry/project-path.js';
import { typedRequestsByConversation } from './economics-capture.js';
import { transcriptFiles } from './economics-report.js';

const DEFAULT_WINDOW_DAYS = 14;
const DEFAULT_MIN_CONVERSATIONS = 3;
/** Longer requests describe work of their own. */
const MAX_CHARS = 80;
const MAX_LISTED = 20;

type StepKind = Extract<FollowUpKind, 'routine' | 'needs_permission' | 'approval'>;
const STEP_KINDS: readonly StepKind[] = ['routine', 'needs_permission', 'approval'];

/** What an agreement could say so the instruction need not be typed again. */
const AGREEMENT_LINES: Record<StepKind, string> = {
  routine: 'Run the tests, review your own change, commit, open the pull request and fix CI without asking.',
  needs_permission: 'When the work is ready, report the pull request status and ask once whether to merge, deploy or release.',
  approval: 'Go ahead with your recommendation when it stays within the goal and can be undone, and say why in one line.'
};

export interface RepeatedInstruction {
  /** The wording typed most often. */
  text: string;
  kind: StepKind;
  conversations: number;
  times: number;
  projects: number;
}

export interface RepeatedInstructionsReport {
  window: { since: string; until: string };
  minConversations: number;
  /** Most conversations first. */
  repeats: RepeatedInstruction[];
  /** One line per kind that repeats, in the order of `repeats`. */
  suggestions: Array<{ kind: StepKind; line: string }>;
}

/** The same instruction however it was punctuated, spaced or capitalized. */
function wordingKey(text: string): string {
  return text.toLowerCase().replace(/https?:\/\/\S+/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export async function buildRepeatedInstructionsReport(options: {
  homeDir?: string;
  since?: Date;
  until?: Date;
  minConversations?: number;
} = {}): Promise<RepeatedInstructionsReport> {
  const homeDir = options.homeDir ?? os.homedir();
  const until = options.until ?? new Date();
  const since = options.since ?? new Date(until.getTime() - DEFAULT_WINDOW_DAYS * 24 * 60 * 60_000);
  const minConversations = options.minConversations ?? DEFAULT_MIN_CONVERSATIONS;

  const groups = new Map<string, { kind: StepKind; wordings: Map<string, number>; sessions: Set<string>; projects: Set<string>; times: number }>();
  const hashes = new Map<string, string>();
  for (const [sessionId, requests] of typedRequestsByConversation(transcriptFiles(homeDir, since))) {
    requests.forEach((request, index) => {
      // The first request of a conversation is the work itself.
      if (index === 0 || request.at < since.getTime() || request.at >= until.getTime()) return;
      const text = request.requestText.trim();
      if (text.length > MAX_CHARS) return;
      const kind = classifyFollowUp(text);
      if (!(STEP_KINDS as readonly string[]).includes(kind)) return;
      const key = wordingKey(text);
      if (!key) return;
      const group = groups.get(key) ?? { kind: kind as StepKind, wordings: new Map(), sessions: new Set(), projects: new Set(), times: 0 };
      group.wordings.set(text, (group.wordings.get(text) ?? 0) + 1);
      group.sessions.add(sessionId);
      group.times += 1;
      if (request.cwd) {
        let hash = hashes.get(request.cwd);
        if (hash === undefined) {
          hash = hashProjectPath(request.cwd);
          hashes.set(request.cwd, hash);
        }
        group.projects.add(hash);
      }
      groups.set(key, group);
    });
  }

  const repeats = [...groups.values()]
    .filter((group) => group.sessions.size >= minConversations)
    .map((group) => ({
      text: [...group.wordings].sort((a, b) => b[1] - a[1])[0]![0],
      kind: group.kind,
      conversations: group.sessions.size,
      times: group.times,
      projects: group.projects.size
    }))
    .sort((a, b) => b.conversations - a.conversations || b.times - a.times || a.text.localeCompare(b.text))
    .slice(0, MAX_LISTED);
  const kinds = [...new Set(repeats.map((repeat) => repeat.kind))];

  return {
    window: { since: since.toISOString(), until: until.toISOString() },
    minConversations,
    repeats,
    suggestions: kinds.map((kind) => ({ kind, line: AGREEMENT_LINES[kind] }))
  };
}

export function formatRepeatedInstructionsMarkdown(report: RepeatedInstructionsReport): string {
  const lines = [
    '# Repeated instructions (read-only)',
    '',
    `Window: ${report.window.since} .. ${report.window.until}`,
    '',
    `Short follow-ups typed in Claude Code in ${report.minConversations} or more conversations. Nothing is written anywhere.`,
    ''
  ];
  if (report.repeats.length === 0) {
    return [...lines, 'No instruction was typed that often.'].join('\n');
  }
  return [
    ...lines,
    '| Instruction | Kind | Conversations | Times | Projects |',
    '|---|---|---:|---:|---:|',
    ...report.repeats.map((repeat) =>
      `| ${repeat.text.replace(/\s+/g, ' ').replace(/\|/g, '\\|')} | ${repeat.kind} | ${repeat.conversations} | ${repeat.times} | ${repeat.projects} |`),
    '',
    '## Lines a work agreement could hold',
    '',
    'Add the ones you agree with to your agent instructions, then compare `audit economics` before and after.',
    '',
    ...report.suggestions.map((suggestion) => `- (${suggestion.kind}) ${suggestion.line}`)
  ].join('\n');
}
