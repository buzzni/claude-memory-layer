import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { buildEconomicsReport, formatEconomicsMarkdown } from '../../src/apps/cli/economics-report.js';
import { CoreMemoryBlockRepository } from '../../src/core/operations/core-memory-block-repository.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import { sessionExperimentArm } from '../../src/core/session-experiment.js';
import { hashProjectPath } from '../../src/core/registry/project-path.js';
import { tsxArgs, tsxCommand } from '../helpers/tsx-process.js';

const SINCE = new Date('2026-12-10T00:00:00.000Z');
const UNTIL = new Date('2026-12-20T00:00:00.000Z');

let homeDir: string;

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), 'cml-economics-'));
});

afterEach(() => {
  rmSync(homeDir, { recursive: true, force: true });
});

async function seedStore(storeHash: string, prompts: Array<[session: string, day: number, text: string]>, workAgreement?: string): Promise<void> {
  const dir = join(homeDir, '.claude-code', 'memory', 'projects', storeHash);
  mkdirSync(dir, { recursive: true });
  const store = new SQLiteEventStore(join(dir, 'events.sqlite'));
  await store.initialize();
  let second = 0;
  for (const [sessionId, day, content] of prompts) {
    await store.append({
      eventType: 'user_prompt', sessionId, content, metadata: {},
      timestamp: new Date(Date.UTC(2026, 11, day, 3, 0, second++))
    });
  }
  if (workAgreement !== undefined) {
    await new CoreMemoryBlockRepository(store.getDatabase()).upsert({ projectHash: storeHash, blockKey: 'user', content: workAgreement });
  }
  await store.close();
}

function writeTranscript(file: string, day: number, messageId: string): void {
  const target = join(homeDir, '.claude', 'projects', file);
  mkdirSync(dirname(target), { recursive: true });
  const at = new Date(Date.UTC(2026, 11, day, 3));
  writeFileSync(target, `${JSON.stringify({
    type: 'assistant', uuid: messageId, timestamp: at.toISOString(), cwd: '/private/project',
    message: { id: messageId, usage: { input_tokens: 1000 }, content: [{ type: 'text', text: 'private answer' }] }
  })}\n`);
  utimesSync(target, at, at);
}

describe('economics report', () => {
  it('splits follow-ups by kind for each project and says which have a work agreement', async () => {
    await seedStore('aaaaaaaa', [
      ['s1', 11, 'private first request'],
      ['s1', 11, '코드 리뷰 후에 PR 올려줘'],
      ['s1', 11, 'dev에 배포해줘'],
      ['s1', 11, '응'],
      ['s2', 12, 'Another first request'],
      ['s2', 21, 'after the window']
    ], 'Finish with a review and a PR.');
    await seedStore('bbbbbbbb', [
      ['s3', 5, 'before the window'],
      ['s3', 11, '충돌 해결해줘'],
      ['s3', 11, '<task-notification>\n<task-id>x</task-id>\n</task-notification>']
    ], '');

    const report = await buildEconomicsReport({ homeDir, since: SINCE, until: UNTIL });

    expect(report.followUps.projects).toEqual([
      {
        project: 'aaaaaaaa', workAgreementSince: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), conversations: 2, followUps: 3,
        kinds: { routine: 1, needs_permission: 1, approval: 1, question: 0, other: 0 }
      },
      {
        project: 'bbbbbbbb', workAgreementSince: null, conversations: 1, followUps: 1,
        kinds: { routine: 1, needs_permission: 0, approval: 0, question: 0, other: 0 }
      }
    ]);
    expect(report.followUps.total).toEqual({
      conversations: 3, followUps: 4, kinds: { routine: 2, needs_permission: 1, approval: 1, question: 0, other: 0 }
    });
  });

  it('reads transcripts written since the window opened, subagents apart', async () => {
    writeTranscript('-project/session.jsonl', 11, 'm1');
    writeTranscript('-project/session/subagents/agent-1.jsonl', 12, 'm2');
    writeTranscript('-project/old.jsonl', 2, 'm3');

    const report = await buildEconomicsReport({ homeDir, since: SINCE, until: UNTIL });

    expect(report.transcripts).toMatchObject({ files: 2, conversations: 1, calls: { main: 1, subagent: 1 } });
  });

  it('counts a store it cannot read instead of hiding it', async () => {
    const dir = join(homeDir, '.claude-code', 'memory', 'projects', 'cccccccc');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'events.sqlite'), 'not a database');

    const report = await buildEconomicsReport({ homeDir, since: SINCE, until: UNTIL });

    expect(report.followUps).toMatchObject({ unreadableStores: 1, projects: [] });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reads on past a transcript it cannot open', async () => {
    writeTranscript('-project/locked.jsonl', 11, 'm1');
    writeTranscript('-project/session.jsonl', 11, 'm2');
    chmodSync(join(homeDir, '.claude', 'projects', '-project', 'locked.jsonl'), 0o000);

    const report = await buildEconomicsReport({ homeDir, since: SINCE, until: UNTIL });

    expect(report.transcripts).toMatchObject({ files: 2, unreadableFiles: 1, calls: { main: 1 } });
  });

  it('prints totals and no text, path or session id, even with nothing to report', async () => {
    expect(formatEconomicsMarkdown(await buildEconomicsReport({ homeDir, since: SINCE, until: UNTIL }))).toContain('# Development economics');

    await seedStore('aaaaaaaa', [['private-session', 11, 'private first request'], ['private-session', 11, '응 private follow-up']], 'private agreement');
    writeTranscript('-project/session.jsonl', 11, 'm1');
    const report = await buildEconomicsReport({ homeDir, since: SINCE, until: UNTIL });

    for (const output of [JSON.stringify(report), formatEconomicsMarkdown(report)]) {
      expect(output).toContain('aaaaaaaa');
      expect(output).not.toMatch(/private|\/project/);
      expect(output).not.toContain(homeDir);
    }
  });

  it('compares what conversations read again after a compaction, by arm of the PreCompact instructions', async () => {
    const sessions = Array.from({ length: 40 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
    const onSession = sessions.find((id) => sessionExperimentArm('precompact-guidance', id, {}) === 'on')!;
    const offSession = sessions.find((id) => sessionExperimentArm('precompact-guidance', id, {}) === 'off')!;
    const write = (sessionId: string, readChars: number) => {
      const target = join(homeDir, '.claude', 'projects', '-project', `${sessionId}.jsonl`);
      mkdirSync(dirname(target), { recursive: true });
      const at = (minute: number) => new Date(Date.UTC(2026, 11, 11, 3, minute)).toISOString();
      const lines = [
        { type: 'assistant', uuid: `${sessionId}-1`, timestamp: at(1), message: { id: `${sessionId}-m1`, usage: { input_tokens: 1000 }, content: [] } },
        { type: 'system', subtype: 'compact_boundary', uuid: `${sessionId}-2`, timestamp: at(2) },
        { type: 'assistant', uuid: `${sessionId}-3`, timestamp: at(3), message: { id: `${sessionId}-m2`, usage: { input_tokens: 500 },
          content: [{ type: 'tool_use', id: `${sessionId}-t1`, name: 'Read', input: { file_path: '/private/project/a.ts' } }] } },
        { type: 'user', uuid: `${sessionId}-4`, timestamp: at(4), message: { content: [{ type: 'tool_result', tool_use_id: `${sessionId}-t1`, content: 'x'.repeat(readChars) }] } }
      ];
      writeFileSync(target, `${lines.map((entry) => JSON.stringify({ cwd: '/private/project', ...entry })).join('\n')}\n`);
    };
    // The report estimates 3.2 characters per token.
    write(onSession, 4000);
    write(offSession, 40000);

    const report = await buildEconomicsReport({ homeDir, since: SINCE, until: UNTIL });

    expect(report.experiments['precompact-guidance']).toMatchObject({
      on: { conversations: 1, compactions: 1, explorationAfter: { p50: 1250 } },
      off: { conversations: 1, compactions: 1, explorationAfter: { p50: 12500 } }
    });
    const markdown = formatEconomicsMarkdown(report);
    expect(markdown).toContain('precompact-guidance');
    expect(markdown).not.toContain(onSession);
  });

  describe('capture and follow-ups from transcripts', () => {
    const at = (day: number, minute: number) => new Date(Date.UTC(2026, 11, day, 3, minute));

    function writeRequests(
      folder: string, sessionId: string, cwd: string, requests: Array<[day: number, minute: number, text: string]>,
      subagent = false, entrypoint = 'cli'
    ): void {
      const target = subagent
        ? join(homeDir, '.claude', 'projects', folder, sessionId, 'subagents', 'agent-1.jsonl')
        : join(homeDir, '.claude', 'projects', folder, `${sessionId}.jsonl`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, requests.map(([day, minute, text], index) => JSON.stringify({
        type: 'user', uuid: `${sessionId}-${index}`, sessionId, cwd, entrypoint, timestamp: at(day, minute).toISOString(),
        message: { role: 'user', content: text }
      })).join('\n') + '\n');
    }

    async function storeEvents(cwd: string, sessionId: string, times: Date[]): Promise<void> {
      const dir = join(homeDir, '.claude-code', 'memory', 'projects', hashProjectPath(cwd));
      mkdirSync(dir, { recursive: true });
      const store = new SQLiteEventStore(join(dir, 'events.sqlite'));
      await store.initialize();
      for (const timestamp of times) {
        await store.append({ eventType: 'agent_response', sessionId, content: `stored answer ${timestamp.toISOString()}`, metadata: {}, timestamp });
      }
      await store.close();
    }

    it('says how many typed requests the stores kept, per project and on days that kept too few', async () => {
      const repoA = join(homeDir, 'repo-a');
      const repoB = join(homeDir, 'repo-b');
      mkdirSync(repoA);
      mkdirSync(repoB);
      writeRequests('-repo-a', 'session-a', repoA, [
        [9, 0, 'private request typed before the window opened'],
        [11, 0, 'private first request in the window please'],
        [11, 10, 'private second request about the parser'],
        [13, 0, 'private third request about the tests']
      ]);
      writeRequests('-repo-b', 'session-b', repoB, [[13, 30, 'private request in a project without a store']]);
      writeRequests('-repo-a', 'session-a', repoA, [[11, 20, 'private text a subagent was given']], true);
      // A non-interactive run (`claude -p`, an SDK call) was typed by a program, not a person.
      writeRequests('-repo-a', 'session-p', repoA, [[11, 30, 'private prompt a script sent']], false, 'sdk-cli');
      // The turn of 11 03:00 and of 13 03:00 were kept, the one of 11 03:10 was not.
      await storeEvents(repoA, 'session-a', [at(9, 1), at(11, 1), at(13, 1)]);

      const report = await buildEconomicsReport({ homeDir, since: SINCE, until: UNTIL });

      expect(report.capture.total).toEqual({ typed: 4, saved: 2 });
      expect(report.capture.projects).toEqual([
        { project: hashProjectPath(repoA), typed: 3, saved: 2, store: true },
        { project: hashProjectPath(repoB), typed: 1, saved: 0, store: false }
      ]);
      expect(report.capture.lowDays).toEqual([
        { day: '2026-12-11', typed: 2, saved: 1 },
        { day: '2026-12-13', typed: 2, saved: 1 }
      ]);
      const markdown = formatEconomicsMarkdown(report);
      expect(markdown).toContain('## Capture');
      expect(markdown).toContain('2026-12-11');
      for (const output of [JSON.stringify(report), markdown]) {
        expect(output).not.toMatch(/private|repo-a|repo-b|session-a/);
      }
    });

    it('sorts follow-ups from what people typed, so turns the stores missed still count', async () => {
      const repo = join(homeDir, 'repo');
      mkdirSync(repo);
      writeRequests('-repo', 'session-1', repo, [
        [9, 0, 'write the import pipeline for transcripts'],
        [11, 0, 'commit and push it, then open a pull request'],
        [11, 5, 'why does the parser skip that row?'],
        // Too short for the prompt hook to store, but a follow-up all the same.
        [11, 9, '응 진행해']
      ]);
      writeRequests('-repo', 'session-2', repo, [[12, 0, 'start the economics report for this machine']]);
      writeRequests('-repo', 'session-3', repo, [[9, 0, 'summarize this session'], [12, 0, 'merge and deploy it now']], false, 'sdk-ts');

      const report = await buildEconomicsReport({ homeDir, since: SINCE, until: UNTIL });

      expect(report.transcriptFollowUps).toMatchObject({ conversations: 2, followUps: 3, kinds: { routine: 1, question: 1, approval: 1 } });
      expect(report.capture.total.typed).toBe(3);
      expect(formatEconomicsMarkdown(report)).toContain('| all, from transcripts |');
    });
  });

  it('runs as `audit economics` with its own window, leaving `audit` as it was', () => {
    const cli = (...args: string[]) => spawnSync(tsxCommand, tsxArgs(join(process.cwd(), 'src', 'apps', 'cli', 'index.ts'), 'audit', ...args), {
      encoding: 'utf8', env: { ...process.env, HOME: homeDir }, timeout: 60_000
    });

    const economics = cli('economics', '--since', '2026-12-10', '--until', '2026-12-20', '--format', 'json');
    expect(JSON.parse(economics.stdout).window).toEqual({ since: SINCE.toISOString(), until: UNTIL.toISOString() });
    const audit = cli('--since', '2026-12-10', '--format', 'json');
    expect(JSON.parse(audit.stdout)).toMatchObject({ schemaVersion: 'memory-audit-v1', window: { since: SINCE.toISOString() } });
    expect(cli('economics', '--since', 'soon').status).toBe(1);
    expect(cli('economics', '--project', homeDir)).toMatchObject({ status: 1, stderr: expect.stringContaining('whole machine') });
  });
});
