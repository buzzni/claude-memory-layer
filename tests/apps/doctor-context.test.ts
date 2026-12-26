import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildContextReport, contextChecks, formatContextReport, type ContextReport } from '../../src/apps/cli/doctor-context.js';
import { hashProjectPath } from '../../src/core/registry/project-path.js';

const NOW = new Date('2026-12-26T00:00:00.000Z');
const REPO = '/work/repo';

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

function makeHome(registered: Record<string, string> = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'cml-doctor-context-'));
  homes.push(home);
  const memory = path.join(home, '.claude-code', 'memory');
  mkdirSync(memory, { recursive: true });
  writeFileSync(path.join(memory, 'session-registry.json'), JSON.stringify({
    version: 2,
    sessions: Object.fromEntries(Object.entries(registered).map(([id, projectPath]) => [id, {
      projectPath, projectHash: hashProjectPath(projectPath), registeredAt: '2026-12-20T00:00:00.000Z'
    }]))
  }));
  return home;
}

/** A conversation that started in `cwd`, offered `skill` and called it when `used`. */
function conversation(sessionId: string, cwd: string, skill: string, used = false) {
  const row = (value: Record<string, unknown>) => JSON.stringify({ sessionId, cwd, timestamp: '2026-12-25T00:00:00.000Z', ...value });
  return [
    JSON.stringify({ type: 'queue-operation', sessionId }),
    row({ type: 'attachment', attachment: { type: 'skill_listing', content: 'x'.repeat(3200), names: [skill] } }),
    row({ type: 'user', message: { role: 'user', content: 'a request that must not be printed' } }),
    row({
      type: 'assistant',
      message: {
        id: `${sessionId}-m1`,
        model: 'claude-opus',
        content: used ? [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill } }] : [],
        usage: { input_tokens: 0, cache_creation_input_tokens: 40_000, cache_read_input_tokens: 0 }
      }
    })
  ];
}

function writeTranscript(home: string, folder: string, name: string, lines: string[], modifiedAt = NOW) {
  const file = path.join(home, '.claude', 'projects', folder, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.join('\n') + '\n');
  utimesSync(file, modifiedAt, modifiedAt);
}

const build = (home: string, roots = [REPO]) => buildContextReport({ projectPath: REPO, homeDir: home, until: NOW, roots, ownMcpTools: ['mem-search'] });

describe('buildContextReport', () => {
  it('reads the conversations of the checkout, its worktrees and folders inside it, and those registered for the project', async () => {
    const home = makeHome({ registered: REPO });
    writeTranscript(home, '-work-repo', 'main.jsonl', conversation('main', REPO, 'in-checkout'));
    writeTranscript(home, '-work-repo--claude-worktrees-a', 'nested.jsonl', conversation('nested', `${REPO}/.claude/worktrees/a`, 'in-nested-worktree'));
    writeTranscript(home, '-work-repo-wt', 'outside.jsonl', conversation('outside', '/work/repo-wt', 'in-worktree'));
    writeTranscript(home, '-work-repo-old', 'sibling.jsonl', conversation('sibling', '/work/repo-old', 'in-sibling'));
    writeTranscript(home, '-gone-worktree', 'registered.jsonl', conversation('registered', '/gone/worktree', 'in-registered'));
    writeTranscript(home, '-elsewhere', 'other.jsonl', conversation('other', '/elsewhere', 'in-other'));
    writeTranscript(home, '-work-repo', 'stale.jsonl', conversation('stale', REPO, 'in-stale'), new Date('2026-11-01T00:00:00.000Z'));

    const report = await build(home, [REPO, '/work/repo-wt']);

    expect(report.conversations).toBe(4);
    expect(report.skills.offered).toEqual(['in-checkout', 'in-nested-worktree', 'in-registered', 'in-worktree']);
    expect(report.window).toEqual({ since: '2026-12-12T00:00:00.000Z', until: NOW.toISOString(), days: 14 });
  });

  it("counts what a conversation's subagents used for it", async () => {
    const home = makeHome();
    writeTranscript(home, '-work-repo', 'main.jsonl', conversation('main', REPO, 'review'));
    writeTranscript(home, '-work-repo', path.join('main', 'subagents', 'agent-1.jsonl'), conversation('main', REPO, 'review', true).slice(-1));

    const report = await build(home);

    expect(report.transcripts).toEqual({ files: 2, unreadableFiles: 0 });
    expect(report.conversations).toBe(1);
    expect(report.skills.unused).toEqual([]);
  });
});

describe('contextChecks', () => {
  const report = (overrides: Partial<ContextReport> = {}): ContextReport => ({
    schemaVersion: 'doctor-context-v1',
    window: { since: '2026-12-12T00:00:00.000Z', until: NOW.toISOString(), days: 14 },
    transcripts: { files: 3, unreadableFiles: 0 },
    conversations: 3,
    measured: 2,
    firstCallContext: { p50: 78_000, p90: 90_000 },
    startParts: { skills: 8500, instructionFiles: 12_000, toolNames: 6400, mcpInstructions: 4300, agents: 900, hookText: 700, requests: 300, rest: 51_000 },
    skills: { offered: ['docx', 'pdf'], used: ['pdf'], unused: ['docx'] },
    mcpServers: { offered: ['github'], used: ['github'], unused: [] },
    ownMcpTools: { defined: 44, offered: ['mem-details', 'mem-search'], called: ['mem-search'] },
    ...overrides
  });

  it('reports the parts of the first call, what was never used, and how many of its own tools were called', () => {
    const checks = contextChecks(report());

    expect(checks.map((check) => [check.name, check.status])).toEqual([
      ['start-context', 'pass'], ['unused-skills', 'warn'], ['unused-mcp', 'pass'], ['cml-mcp-tools', 'pass']
    ]);
    expect(checks[0].detail).toBe('the first call carries 78.0k tokens (median of 2 of the 3 conversations of this project in the last 14 days): '
      + 'skill listing 8.5k, instruction files 12.0k, tool names 6.4k, MCP instructions 4.3k, agent listing 0.9k, hook text 0.7k, requests 0.3k, rest 51.0k');
    expect(checks[1].detail).toBe('1 of 2 skills offered in the 3 conversations of this project in the last 14 days was never used: docx');
    expect(checks[1].fix).toContain('Turn off');
    expect(checks[2].detail).toBe('the 1 MCP server offered in the 3 conversations of this project in the last 14 days was used');
    expect(checks[3].detail).toBe('1 of the 2 tools this package\'s MCP server offered were called in the 3 conversations of this project in the last 14 days (mem-search); this version defines 44');
  });

  it('says so when there is nothing to measure or its MCP server was not offered', () => {
    const checks = contextChecks(report({
      conversations: 0, measured: 0, firstCallContext: null, startParts: null,
      skills: { offered: [], used: [], unused: [] },
      ownMcpTools: { defined: 44, offered: [], called: [] }
    }));

    expect(checks[0]).toEqual({ name: 'start-context', status: 'pass', detail: 'no first call to measure among the 0 conversations of this project in the last 14 days' });
    expect(checks[1].detail).toBe('no skill was offered in the 0 conversations of this project in the last 14 days');
    expect(checks[3].detail).toBe("this package's MCP server offered none of its 44 tools in the 0 conversations of this project in the last 14 days");
  });

  it('prints the checks the way doctor does, with what the sizes mean', () => {
    const text = formatContextReport(report());
    expect(text).toContain('Claude Memory Layer Doctor');
    expect(text).toMatch(/start-context: +✅/);
    expect(text).toContain('"rest" is the first call less the parts named');
  });
});
