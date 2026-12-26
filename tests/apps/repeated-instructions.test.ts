import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { tsxArgs, tsxCommand } from '../helpers/tsx-process.js';
import { buildRepeatedInstructionsReport, formatRepeatedInstructionsMarkdown } from '../../src/apps/cli/repeated-instructions.js';

const SINCE = new Date('2026-12-10T00:00:00.000Z');
const UNTIL = new Date('2026-12-20T00:00:00.000Z');

let homeDir: string;

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), 'cml-repeats-'));
});

afterEach(() => {
  rmSync(homeDir, { recursive: true, force: true });
});

function conversation(folder: string, sessionId: string, day: number, requests: string[], entrypoint = 'cli'): void {
  const target = join(homeDir, '.claude', 'projects', folder, `${sessionId}.jsonl`);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, requests.map((text, index) => JSON.stringify({
    type: 'user', uuid: `${sessionId}-${index}`, sessionId, cwd: `/work/${folder}`, entrypoint,
    timestamp: new Date(Date.UTC(2026, 11, day, 3, index)).toISOString(),
    message: { role: 'user', content: text }
  })).join('\n') + '\n');
}

describe('repeated instructions', () => {
  it('lists the step instructions typed again in three or more conversations, with a line an agreement could hold', async () => {
    conversation('-repo-a', 's1', 11, ['build the parser for transcripts', '커밋하고 PR 올려줘', '머지해줘']);
    conversation('-repo-a', 's2', 12, ['add the capture report', '커밋하고 PR 올려줘!', '머지해줘']);
    conversation('-repo-b', 's3', 13, ['fix the flaky test', '커밋하고  pr 올려줘', '머지해줘', '커밋하고 PR 올려줘']);
    // The first request of a conversation is the work itself, not a repeated instruction.
    conversation('-repo-b', 's4', 14, ['커밋하고 PR 올려줘', 'and explain the design']);
    // Typed by a program, not a person.
    conversation('-repo-b', 's5', 14, ['summarize', '커밋하고 PR 올려줘'], 'sdk-cli');
    // Before the window.
    conversation('-repo-b', 's6', 2, ['old work', '커밋하고 PR 올려줘']);

    const report = await buildRepeatedInstructionsReport({ homeDir, since: SINCE, until: UNTIL });

    expect(report.minConversations).toBe(3);
    expect(report.repeats).toEqual([
      expect.objectContaining({ text: '커밋하고 PR 올려줘', kind: 'routine', conversations: 3, times: 4, projects: 2 }),
      expect.objectContaining({ text: '머지해줘', kind: 'needs_permission', conversations: 3, times: 3, projects: 2 })
    ]);
    expect(report.suggestions.map((suggestion) => suggestion.kind)).toEqual(['routine', 'needs_permission']);
    expect(report.suggestions[0]!.line).toMatch(/without asking/i);
    expect(report.suggestions[1]!.line).toMatch(/ask/i);

    const markdown = formatRepeatedInstructionsMarkdown(report);
    expect(markdown).toContain('커밋하고 PR 올려줘');
    expect(markdown).not.toContain('/work/');
    expect(markdown).not.toContain('s1');
  });

  it('keeps each instruction on one table row', async () => {
    for (const id of ['s1', 's2', 's3']) conversation('-repo', id, 11, ['first task here', 'ci | lint\n실패 해결해줘']);
    const markdown = formatRepeatedInstructionsMarkdown(await buildRepeatedInstructionsReport({ homeDir, since: SINCE, until: UNTIL }));
    expect(markdown).toContain('| ci \\| lint 실패 해결해줘 | routine | 3 | 3 | 1 |');
  });

  it('says so when nothing repeats often enough', async () => {
    conversation('-repo', 's1', 11, ['first task', '커밋해줘']);
    const report = await buildRepeatedInstructionsReport({ homeDir, since: SINCE, until: UNTIL });
    expect(report.repeats).toEqual([]);
    expect(formatRepeatedInstructionsMarkdown(report)).toMatch(/No instruction/);
  });

  it('runs as `audit repeats` with its own window and threshold', () => {
    for (const id of ['s1', 's2']) conversation('-repo', id, 11, ['first task here', '커밋하고 PR 올려줘']);
    const cli = (...args: string[]) => spawnSync(tsxCommand, tsxArgs(join(process.cwd(), 'src', 'apps', 'cli', 'index.ts'), 'audit', 'repeats', ...args), {
      encoding: 'utf8', env: { ...process.env, HOME: homeDir }, timeout: 60_000
    });

    const report = JSON.parse(cli('--since', '2026-12-10', '--until', '2026-12-20', '--min-conversations', '2', '--format', 'json').stdout);
    expect(report).toMatchObject({ minConversations: 2, repeats: [{ text: '커밋하고 PR 올려줘', conversations: 2 }] });
    expect(cli('--min-conversations', 'one').status).toBe(1);
    expect(cli('--project', homeDir)).toMatchObject({ status: 1, stderr: expect.stringContaining('whole machine') });
  });
});
