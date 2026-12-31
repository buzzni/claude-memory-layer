import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { tsxArgs, tsxCommand } from '../helpers/tsx-process.js';
import { addRepeatedRules, findRepeatedRules, formatRepeatedRulesMarkdown } from '../../src/apps/cli/repeated-rules.js';

const SINCE = new Date('2026-12-01T00:00:00.000Z');
const UNTIL = new Date('2026-12-20T00:00:00.000Z');

let homeDir: string;
let app: string;
let other: string;

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), 'cml-rules-'));
  app = join(homeDir, 'work', 'app');
  other = join(homeDir, 'work', 'other');
  mkdirSync(app, { recursive: true });
  mkdirSync(other, { recursive: true });
});
afterEach(() => { rmSync(homeDir, { recursive: true, force: true }); });

function claude(sessionId: string, day: number, texts: string[], cwd = app): void {
  const target = join(homeDir, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, texts.map((text, index) => JSON.stringify({
    type: 'user', uuid: `${sessionId}-${index}`, sessionId, cwd, entrypoint: 'cli',
    timestamp: new Date(Date.UTC(2026, 11, day, 3, index)).toISOString(), message: { role: 'user', content: text }
  })).join('\n') + '\n');
  utimesSync(target, new Date(Date.UTC(2026, 11, day, 4)), new Date(Date.UTC(2026, 11, day, 4)));
}

function codex(sessionId: string, day: number, texts: string[], cwd = app): void {
  const target = join(homeDir, '.codex', 'sessions', '2026', '12', String(day), `rollout-${sessionId}.jsonl`);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, [
    { type: 'session_meta', payload: { id: sessionId, cwd, source: 'vscode' } },
    ...texts.map((text, index) => ({
      timestamp: new Date(Date.UTC(2026, 11, day, 3, index)).toISOString(), type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }
    }))
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  utimesSync(target, new Date(Date.UTC(2026, 11, day, 4)), new Date(Date.UTC(2026, 11, day, 4)));
}

/** The number the prompt gave the message with this text. */
const numberOf = (prompt: string, text: string): number => {
  const line = prompt.split('\n').find((candidate) => candidate.includes(text));
  if (!line) throw new Error(`not sent: ${text}`);
  return Number(/^\[c\d+ m(\d+)\]/.exec(line)![1]);
};

function twoConversations(): void {
  claude('s1', 10, ['build the parser', '봇 리뷰 달린 거 필요하면 반영해줘', 'thanks a lot']);
  codex('s2', 12, ['fix the flaky test', '자동 리뷰 확인해서 반영할 거면 해줘', 'next one please']);
}

const RULE = '봇 리뷰는 필요한 것만 판단해서 반영한다.';

describe('rules a person keeps repeating in different words', () => {
  it('finds a rule said in a Claude and a Codex conversation and counts the messages the second look confirms', async () => {
    twoConversations();
    const prompts: string[] = [];
    const report = await findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: async (prompt) => {
        prompts.push(prompt);
        const counting = prompt.includes('<rules>');
        const first = numberOf(prompt, '봇 리뷰 달린');
        const second = numberOf(prompt, '자동 리뷰 확인');
        return !counting
          ? { rules: [{ rule: RULE, status: 'new', messages: [first] }] }
          : { rules: [{ rule: 1, messages: [first, second, second, 999] }] };
      }
    });

    expect(prompts.map((prompt) => prompt.includes('<rules>'))).toEqual([false, false, true]);
    expect(report.conversations).toBe(2);
    expect(report.messages).toBe(6);
    expect(report.rules).toEqual([{
      number: 1, rule: RULE, status: 'new', conversations: 2,
      quotes: [
        { day: '2026-12-10', text: '봇 리뷰 달린 거 필요하면 반영해줘' },
        { day: '2026-12-12', text: '자동 리뷰 확인해서 반영할 거면 해줘' }
      ]
    }]);
    const markdown = formatRepeatedRulesMarkdown(report);
    expect(markdown).toContain(RULE);
    expect(markdown).toContain('자동 리뷰 확인해서');
    expect(markdown).not.toContain(homeDir);
  });

  it('drops a rule the second look finds in one conversation only', async () => {
    twoConversations();
    const report = await findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: async (prompt) => {
        const messages = [numberOf(prompt, '봇 리뷰 달린'), numberOf(prompt, 'thanks a lot')];
        return !prompt.includes('<rules>') ? { rules: [{ rule: RULE, status: 'new', messages }] } : { rules: [{ rule: 1, messages }] };
      }
    });
    expect(report.rules).toEqual([]);
    expect(formatRepeatedRulesMarkdown(report)).toMatch(/No rule/);
  });

  it('joins what two searches found: one entry for the same rule in other words, one each for different rules', async () => {
    twoConversations();
    let searches = 0;
    const report = await findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: async (prompt) => {
        if (!prompt.includes('<rules>')) {
          searches += 1;
          return { rules: searches === 1
            ? [{ rule: RULE, status: 'new', messages: [] }]
            : [{ rule: '자동 리뷰는 판단해서 반영한다.', status: 'new', messages: [] }, { rule: 'Be brief.', status: 'new', messages: [] }] };
        }
        const bot = [numberOf(prompt, '봇 리뷰 달린'), numberOf(prompt, '자동 리뷰 확인')];
        return { rules: [{ rule: 1, messages: bot }, { rule: 2, messages: bot }, { rule: 3, messages: [numberOf(prompt, 'thanks a lot'), numberOf(prompt, 'next one please')] }] };
      }
    });
    expect(report.rules.map(({ number, rule }) => [number, rule])).toEqual([[1, RULE], [2, 'Be brief.']]);
  });

  it('sends only the chosen projects, with secrets and addresses masked', async () => {
    claude('s1', 10, ['build it', 'log in as dev@example.com password: hunter2hunter2', '비밀번호는 qwer1234!! 이야', 'use Zk3vQ9xLm2Rt8YbN4cWp7HsD']);
    claude('s3', 11, ['another day', 'of work', 'on the app']);
    claude('s2', 11, ['private work', 'about another customer', 'and more of it'], other);
    let sent = '';
    await findRepeatedRules({ homeDir, projects: [app], since: SINCE, until: UNTIL, ask: async (prompt) => { sent = prompt; return { rules: [] }; } });
    expect(sent).toContain('build it');
    for (const hidden of ['another customer', 'dev@example.com', 'hunter2hunter2', 'qwer1234', 'Zk3vQ9xLm2Rt8YbN4cWp7HsD', app]) expect(sent).not.toContain(hidden);
  });

  it('counts a copied conversation once and leaves out short ones, old ones and host notices', async () => {
    codex('s1', 10, ['fix the import', 'run it yourself', 'and again']);
    codex('s2', 11, ['fix the import', 'run it yourself', 'then something new']);
    codex('s6', 11, ['a different task', 'done by the person', 'in full']);
    codex('s3', 12, ['review this handed-over diff']);
    claude('s4', 13, ['one request', 'a second one', 'a third one', '[Request interrupted by user]', '<command-name>/clear</command-name>']);
    claude('s5', 2, ['a', 'b', 'c'].map((text) => `old ${text}`));
    let sent = '';
    const report = await findRepeatedRules({
      homeDir, projects: [app], since: new Date('2026-12-05T00:00:00Z'), until: new Date('2026-12-14T00:00:00Z'),
      ask: async (prompt) => { sent = prompt; return { rules: [] }; }
    });
    expect(report.conversations).toBe(3);
    expect(sent).toContain('then something new');
    for (const left of ['handed-over', 'interrupted', 'command-name', 'old a']) expect(sent).not.toContain(left);
  });

  it('asks nothing when there is no conversation to compare', async () => {
    const report = await findRepeatedRules({ homeDir, projects: [app], since: SINCE, until: UNTIL, ask: async () => { throw new Error('asked'); } });
    expect(report).toMatchObject({ conversations: 0, rules: [] });
  });

  it('tells the model the instructions already in force and marks a rule that is repeated anyway', async () => {
    twoConversations();
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    writeFileSync(join(homeDir, '.claude', 'CLAUDE.md'), '- judge bot reviews first\n');
    writeFileSync(join(app, 'AGENTS.md'), '- project rule\n');
    const extra = join(homeDir, 'host-rules.md');
    writeFileSync(extra, '- rule kept by the host\n');
    let first = '';
    const report = await findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL, instructionFiles: [extra],
      ask: async (prompt) => {
        first ||= prompt;
        const messages = [numberOf(prompt, '봇 리뷰 달린'), numberOf(prompt, '자동 리뷰 확인')];
        return prompt === first ? { rules: [{ rule: RULE, status: 'existing', messages }] } : { rules: [{ rule: 1, messages }] };
      }
    });
    for (const line of ['judge bot reviews first', 'project rule', 'rule kept by the host']) expect(first).toContain(line);
    expect(report.rules[0]).toMatchObject({ status: 'existing' });
    expect(formatRepeatedRulesMarkdown(report)).toMatch(/Already in your instructions/);
  });

  it('fails when the answer does not have the agreed form, instead of reporting nothing found', async () => {
    twoConversations();
    await expect(findRepeatedRules({ homeDir, projects: [app], since: SINCE, until: UNTIL, ask: async () => undefined })).rejects.toThrow(/answer/i);
  });
});

describe('audit repeats --ai and --add', () => {
  /** A `claude` that answers both looks from the message numbers it is given. */
  function fakeClaude(): string {
    const bin = join(homeDir, 'bin');
    mkdirSync(bin, { recursive: true });
    const file = join(bin, 'claude');
    writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(join(homeDir, 'args.txt'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
const messages = prompt.split('\\n').filter((l) => /^\\[c\\d+ m\\d+\\]/.test(l) && l.includes('리뷰')).map((l) => Number(/ m(\\d+)\\]/.exec(l)[1]));
const first = !prompt.includes('<rules>');
const rule = first ? { rule: ${JSON.stringify(RULE)}, status: 'new', messages } : { rule: 1, messages };
console.log(JSON.stringify({ is_error: false, structured_output: { rules: [rule] } }));
`);
    chmodSync(file, 0o755);
    return bin;
  }
  const cli = (...args: string[]) => spawnSync(tsxCommand, tsxArgs(join(process.cwd(), 'src', 'apps', 'cli', 'index.ts'), 'audit', 'repeats', ...args), {
    encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, HOME: homeDir, PATH: `${join(homeDir, 'bin')}${delimiter}${process.env.PATH}` }
  });

  it('shows the rules, then adds only the chosen one to the named file, once', () => {
    twoConversations();
    fakeClaude();
    const found = cli('--ai', '--project', app, '--since', '2026-12-01', '--until', '2026-12-20');
    expect(found.stderr).toMatch(/few minutes/);
    expect(found.stdout).toContain(`1. ${RULE}`);
    const args = JSON.parse(readFileSync(join(homeDir, 'args.txt'), 'utf8').split('\n')[0]!) as string[];
    expect(args).toEqual(expect.arrayContaining(['--no-session-persistence', '--json-schema', '--strict-mcp-config']));
    expect(args[args.indexOf('--tools') + 1]).toBe('');

    const target = join(homeDir, '.codex', 'AGENTS.md');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '- first rule');
    expect(cli('--add', '1', '--to', target)).toMatchObject({ status: 0, stdout: expect.stringContaining(RULE) });
    expect(readFileSync(target, 'utf8')).toBe(`- first rule\n- ${RULE}\n`);
    expect(cli('--add', '1', '--to', target).stdout).toMatch(/already/i);
    expect(readFileSync(target, 'utf8')).toBe(`- first rule\n- ${RULE}\n`);
  }, 120_000);

  it('refuses unclear requests', () => {
    expect(cli('--add', '1')).toMatchObject({ status: 1, stderr: expect.stringContaining('--to') });
    expect(cli('--add', '1', '--to', join(homeDir, 'x.md'))).toMatchObject({ status: 1, stderr: expect.stringContaining('--ai') });
    expect(cli('--ai', '--min-conversations', '4')).toMatchObject({ status: 1, stderr: expect.stringContaining('--min-conversations') });
    expect(cli('--with-project', other)).toMatchObject({ status: 1, stderr: expect.stringContaining('--ai') });
    expect(cli('--ai', '--all-projects')).toMatchObject({ status: 1, stderr: expect.stringContaining('--project') });
  }, 120_000);

  it('adds nothing when one of the numbers is unknown, and keeps the found rules private to the person', async () => {
    twoConversations();
    fakeClaude();
    expect(cli('--ai', '--project', app, '--since', '2026-12-01', '--until', '2026-12-20').status).toBe(0);
    const saved = join(homeDir, '.claude-code', 'memory', 'repeated-rules.json');
    expect(statSync(saved).mode & 0o777).toBe(0o600);
    expect(readFileSync(saved, 'utf8')).not.toContain('자동 리뷰 확인해서');
    const target = join(homeDir, 'rules.md');
    expect(() => addRepeatedRules({ homeDir, numbers: [1, 7], file: target })).toThrow(/7/);
    expect(existsSync(target)).toBe(false);
  }, 120_000);
});
