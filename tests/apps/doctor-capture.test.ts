import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createSQLiteDatabase } from '../../src/core/sqlite-wrapper.js';
import {
  checkHookNodes,
  checkRecentCapture,
  gatherCaptureFacts,
  probeHookNode,
  type CaptureFacts,
  type HookNodeProbe
} from '../../src/apps/cli/doctor-capture.js';

const INSTALL = '/opt/claude-memory-layer/dist';
const hooksWith = (node: string) => ['session-start.js', 'stop.js'].map((file) => `${node} '${INSTALL}/hooks/${file}'`);
const opens = (nodeVersion = 'v22.23.1'): HookNodeProbe => ({ outcome: 'opens', nodeVersion });

describe('checkHookNodes', () => {
  it('passes when the Node the hooks name opens the store, probing each Node and install once', () => {
    const probed: string[][] = [];
    const result = checkHookNodes(
      [{ client: 'Claude Code', commands: hooksWith('/opt/homebrew/bin/node'), reinstall: 'claude-memory-layer install' }],
      { probeImpl: (runtime, target) => { probed.push([runtime, target]); return opens(); } }
    );

    expect(result).toEqual({
      name: 'hook-node',
      status: 'pass',
      detail: 'Claude Code hooks run with Node v22.23.1 (/opt/homebrew/bin/node), which opens the store'
    });
    expect(probed).toEqual([['/opt/homebrew/bin/node', `${INSTALL}/hooks/session-start.js`]]);
  });

  it('fails when that Node cannot open the store from the install the hooks target', () => {
    const result = checkHookNodes(
      [{ client: 'Claude Code', commands: hooksWith('/opt/homebrew/bin/node'), reinstall: 'claude-memory-layer install' }],
      { probeImpl: () => ({ outcome: 'fails', nodeVersion: 'v26.15.1', reason: 'was compiled against a different Node.js version' }) }
    );

    expect(result.status).toBe('fail');
    expect(result.detail).toBe('Claude Code hooks run with Node v26.15.1 (/opt/homebrew/bin/node), which cannot open the store from '
      + `${INSTALL}, so they store and recall nothing: was compiled against a different Node.js version`);
    expect(result.fix).toBe('Register them with the Node running this command: claude-memory-layer install');
  });

  it('fails when the Node the hooks name is gone, since then no hook runs at all', () => {
    const result = checkHookNodes(
      [{ client: 'Codex', commands: hooksWith('/old/node/bin/node'), reinstall: 'claude-memory-layer codex hooks install' }],
      { probeImpl: () => ({ outcome: 'missing' }) }
    );

    expect(result).toEqual({
      name: 'hook-node',
      status: 'fail',
      detail: 'Codex hooks name /old/node/bin/node, which does not exist, so none of them runs',
      fix: 'Register them with the Node running this command: claude-memory-layer codex hooks install'
    });
  });

  it('warns about hooks registered as `node`, which only this PATH can vouch for', () => {
    const result = checkHookNodes(
      [{ client: 'Claude Code', commands: hooksWith('node'), reinstall: 'claude-memory-layer install' }],
      { probeImpl: () => opens('v22.23.1'), platform: 'darwin' }
    );

    expect(result.status).toBe('warn');
    expect(result.detail).toContain('registered as "node"');
    expect(result.detail).toContain('On this PATH that is v22.23.1, which opens the store');
    expect(result.fix).toBe('Register them with the Node running this command: claude-memory-layer install');
  });

  it('fails for hooks registered as `node` when the node on this PATH cannot open the store', () => {
    const result = checkHookNodes(
      [{ client: 'Claude Code', commands: hooksWith('node'), reinstall: 'claude-memory-layer install' }],
      { probeImpl: () => ({ outcome: 'fails', nodeVersion: 'v26.15.1', reason: 'NODE_MODULE_VERSION 127' }) }
    );

    expect(result.status).toBe('fail');
    expect(result.detail).toContain('Node v26.15.1 ("node" on this PATH), which cannot open the store');
  });

  it('accepts `node` where nothing else can be registered: in the plugin, and on Windows', () => {
    const pass = {
      name: 'hook-node',
      status: 'pass',
      detail: 'Claude Code hooks run with Node v22.23.1 ("node" on this PATH), which opens the store'
    };

    expect(checkHookNodes([{ client: 'Claude Code', commands: hooksWith('node') }], { probeImpl: () => opens() })).toEqual(pass);
    expect(checkHookNodes(
      [{ client: 'Claude Code', commands: hooksWith('node'), reinstall: 'claude-memory-layer install' }],
      { probeImpl: () => opens(), platform: 'win32' }
    )).toEqual(pass);
  });

  it('says to reinstall the package when a failing registration is not one it can write again', () => {
    const result = checkHookNodes([{ client: 'Claude Code plugin', commands: hooksWith('node') }], {
      probeImpl: () => ({ outcome: 'fails', nodeVersion: 'v26.15.1', reason: 'NODE_MODULE_VERSION 127' })
    });

    expect(result.status).toBe('fail');
    expect(result.fix).toBe('Reinstall the package with that Node: npm install -g claude-memory-layer@latest');
  });

  it('keeps the worst result when clients differ, and names each', () => {
    const result = checkHookNodes([
      { client: 'Claude Code', commands: hooksWith('/good/node'), reinstall: 'claude-memory-layer install' },
      { client: 'Codex', commands: hooksWith('/bad/node'), reinstall: 'claude-memory-layer codex hooks install' }
    ], { probeImpl: (runtime) => (runtime === '/good/node' ? opens() : { outcome: 'missing' }) });

    expect(result.status).toBe('fail');
    expect(result.detail).toContain('Claude Code hooks run with Node v22.23.1 (/good/node), which opens the store');
    expect(result.detail).toContain('Codex hooks name /bad/node, which does not exist');
    expect(result.fix).toContain('claude-memory-layer codex hooks install');
  });

  it('leaves commands it cannot read to the hooks check, and passes when there is nothing to probe', () => {
    const probeImpl = () => { throw new Error('must not probe'); };

    expect(checkHookNodes([{ client: 'Claude Code', commands: [`env X=1 node '${INSTALL}/hooks/stop.js'`] }], { probeImpl }))
      .toEqual({ name: 'hook-node', status: 'pass', detail: 'no registered hook command to check' });
    expect(checkHookNodes([], { probeImpl }).status).toBe('pass');
  });
});

describe('probeHookNode', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  /** An install whose core bundle opens the store, or throws the way a wrong Node does. */
  function makeInstall(coreSource: string): string {
    const root = mkdtempSync(path.join(tmpdir(), 'cml-hook-node-'));
    roots.push(root);
    mkdirSync(path.join(root, 'dist', 'hooks'), { recursive: true });
    mkdirSync(path.join(root, 'dist', 'core'), { recursive: true });
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(path.join(root, 'dist', 'core', 'index.js'), coreSource);
    writeFileSync(path.join(root, 'dist', 'hooks', 'session-start.js'), '');
    return path.join(root, 'dist', 'hooks', 'session-start.js');
  }

  it('reports the Node version when the install opens SQLite the way its hooks do', () => {
    const target = makeInstall('export function createSQLiteDatabase() { return { close() {} }; }\n');

    expect(probeHookNode(process.execPath, target)).toEqual({ outcome: 'opens', nodeVersion: process.version });
  });

  it('reports why when the open throws, on one line', () => {
    const target = makeInstall("export function createSQLiteDatabase() { throw new Error('The module was compiled\\nagainst a different Node.js version'); }\n");

    expect(probeHookNode(process.execPath, target)).toEqual({
      outcome: 'fails',
      nodeVersion: process.version,
      reason: 'The module was compiled against a different Node.js version'
    });
  });

  it('reports a Node that is not there', () => {
    expect(probeHookNode('/nonexistent/cml-test/node', makeInstall(''))).toEqual({ outcome: 'missing' });
  });
});

describe('checkRecentCapture', () => {
  const now = new Date('2026-12-26T01:00:00.000Z');
  const facts = (requests: Array<[sessionId: string, at: string, saved: boolean]>, storeUnreadable = false): CaptureFacts => ({
    storeUnreadable,
    projectPath: '/repo with space',
    requests: requests.map(([sessionId, at, saved]) => ({ sessionId, at: new Date(at), saved }))
  });

  it('passes when every recent request left something in the store', () => {
    expect(checkRecentCapture(facts([
      ['a', '2026-12-24T10:00:00.000Z', true], ['a', '2026-12-24T11:00:00.000Z', true], ['b', '2026-12-25T09:00:00.000Z', true]
    ]), now)).toEqual({
      name: 'capture',
      status: 'pass',
      detail: "all 3 requests typed in this project's Claude Code conversations in the last 7 days left something in the store"
    });
  });

  it('fails when the latest requests left nothing, with since when and how many', () => {
    const result = checkRecentCapture(facts([
      ['a', '2026-12-24T10:00:00.000Z', true],
      ['a', '2026-12-25T02:10:00.000Z', false],
      ['b', '2026-12-25T23:48:23.000Z', false]
    ]), now);

    expect(result).toEqual({
      name: 'capture',
      status: 'fail',
      detail: "nothing typed in this project's Claude Code conversations since 2026-12-25T02:10:00.000Z is in the store (2 requests)",
      fix: 'See hook-node, sqlite and hooks above. Once they pass, new requests are saved; '
        + "bring in the lost ones with: claude-memory-layer import --project '/repo with space'"
    });
  });

  it('fails for a single request when it is all there is to go by', () => {
    const result = checkRecentCapture(facts([['a', '2026-12-25T02:10:00.000Z', false]]), now);

    expect(result.status).toBe('fail');
    expect(result.detail).toContain('since 2026-12-25T02:10:00.000Z is in the store (1 request)');
  });

  it('warns about an earlier gap once later requests are saved again, and says how to bring it in', () => {
    const result = checkRecentCapture(facts([
      ['a', '2026-12-24T10:00:00.000Z', true],
      ['a', '2026-12-25T02:10:00.000Z', false],
      ['b', '2026-12-25T03:00:00.000Z', false],
      ['a', '2026-12-26T00:20:10.000Z', true]
    ]), now);

    expect(result).toEqual({
      name: 'capture',
      status: 'warn',
      detail: "2 of 4 requests typed in this project's Claude Code conversations in the last 7 days left nothing in the store "
        + '(2 conversations, 2026-12-25T02:10:00.000Z to 2026-12-25T03:00:00.000Z); the latest request was saved',
      fix: "Bring them in from the transcripts: claude-memory-layer import --project '/repo with space'"
    });
  });

  it('warns, without failing, when the latest request is the only one of the lost that is recent', () => {
    const result = checkRecentCapture(facts([
      ['a', '2026-12-24T10:00:00.000Z', false],
      ['a', '2026-12-24T11:00:00.000Z', true],
      ['b', '2026-12-25T23:48:23.000Z', false]
    ]), now);

    expect(result.status).toBe('warn');
    expect(result.detail).toBe("2 of 3 requests typed in this project's Claude Code conversations in the last 7 days left nothing in the store "
      + '(2 conversations, 2026-12-24T10:00:00.000Z to 2026-12-25T23:48:23.000Z); the latest one is among them');
  });

  it('passes over one request that left nothing among saved ones, which a single slow or stopped turn explains', () => {
    const earlier = checkRecentCapture(facts([
      ['a', '2026-12-24T10:00:00.000Z', true], ['a', '2026-12-25T02:10:00.000Z', false], ['a', '2026-12-25T03:00:00.000Z', true]
    ]), now);
    const latest = checkRecentCapture(facts([
      ['a', '2026-12-24T10:00:00.000Z', true], ['a', '2026-12-25T02:10:00.000Z', true], ['a', '2026-12-25T03:00:00.000Z', false]
    ]), now);

    for (const result of [earlier, latest]) {
      expect(result.status).toBe('pass');
      expect(result.detail).toBe("2 of 3 requests typed in this project's Claude Code conversations in the last 7 days left something in the store");
    }
  });

  it('does not judge a request typed in the last two minutes, which may still be on its way into the store', () => {
    const result = checkRecentCapture(facts([
      ['a', '2026-12-24T10:00:00.000Z', true], ['a', '2026-12-26T00:58:30.000Z', false], ['a', '2026-12-26T00:59:50.000Z', false]
    ]), now);

    expect(result.status).toBe('pass');
    expect(result.detail).toContain('the 1 request typed');
  });

  it('says so when the store could not be read, instead of passing or failing', () => {
    expect(checkRecentCapture(facts([['a', '2026-12-25T02:10:00.000Z', false]], true), now)).toEqual({
      name: 'capture',
      status: 'warn',
      detail: 'could not read the project store to compare it with the conversations; see sqlite and project-store'
    });
  });

  it('passes with nothing to compare', () => {
    expect(checkRecentCapture(facts([]), now)).toEqual({
      name: 'capture',
      status: 'pass',
      detail: "no request typed in this project's Claude Code conversations in the last 7 days to compare the store with"
    });
  });
});

describe('gatherCaptureFacts', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  const HASH = 'abcd1234';
  const now = new Date('2026-12-26T01:00:00.000Z');

  function makeHome(sessions: Record<string, { projectHash: string }>) {
    // The store is read through a copy, which refuses a path that runs through a link (macOS /var).
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'cml-capture-facts-')));
    roots.push(home);
    const memory = path.join(home, '.claude-code', 'memory');
    mkdirSync(path.join(memory, 'projects', HASH), { recursive: true });
    writeFileSync(path.join(memory, 'session-registry.json'), JSON.stringify({
      version: 2,
      sessions: Object.fromEntries(Object.entries(sessions).map(([id, entry]) => [id, {
        projectPath: '/repo', registeredAt: '2026-12-20T00:00:00.000Z', ...entry
      }]))
    }));
    const storePath = path.join(memory, 'projects', HASH);
    const projects = path.join(home, '.claude', 'projects');
    const gather = () => gatherCaptureFacts({ projectHash: HASH, projectPath: '/repo', homeDir: home, now });
    return { home, storePath, projects, gather };
  }

  function storeEvents(storePath: string, events: Array<[sessionId: string, timestamp: string, originalTimestamp?: string]>) {
    const db = createSQLiteDatabase(path.join(storePath, 'events.sqlite'));
    db.exec('CREATE TABLE events (id TEXT, session_id TEXT, event_type TEXT, timestamp TEXT, metadata TEXT)');
    for (const [index, [sessionId, timestamp, originalTimestamp]] of events.entries()) {
      db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?)')
        .run(`e${index}`, sessionId, 'tool_observation', timestamp, originalTimestamp ? JSON.stringify({ originalTimestamp }) : null);
    }
    db.close();
  }

  function writeTranscript(projects: string, dir: string, sessionId: string, rows: unknown[], modifiedAt = new Date('2026-12-26T00:00:00.000Z')) {
    mkdirSync(path.join(projects, dir), { recursive: true });
    const file = path.join(projects, dir, `${sessionId}.jsonl`);
    writeFileSync(file, rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n');
    utimesSync(file, modifiedAt, modifiedAt);
  }

  const typed = (timestamp: string, content: unknown = 'please fix the failing release workflow') =>
    ({ type: 'user', timestamp, message: { role: 'user', content } });
  const summary = (facts: CaptureFacts) => facts.requests.map((request) => [request.sessionId, request.at.toISOString(), request.saved]);

  it('marks each request by whether its conversation stored anything before the next request', () => {
    const { storePath, projects, gather } = makeHome({ 'sess-a': { projectHash: HASH }, 'sess-b': { projectHash: HASH }, other: { projectHash: 'ffff0000' } });
    storeEvents(storePath, [
      ['sess-a', '2026-12-24T14:00:02.000Z'],
      ['sess-a', '2026-12-24T14:05:00.000Z'],
      ['other', '2026-12-25T02:10:30.000Z'],
      ['sess-a', '2026-12-25T04:00:20.000Z']
    ]);
    writeTranscript(projects, '-repo', 'sess-a', [
      typed('2026-12-24T14:00:00.000Z'),
      typed('2026-12-25T02:10:00.000Z'),
      { type: 'assistant', timestamp: '2026-12-25T02:10:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
      typed('2026-12-25T03:00:00.000Z', [{ type: 'text', text: 'and now update the changelog for it' }]),
      typed('2026-12-25T04:00:00.000Z')
    ]);
    // A worktree session: another folder, the same project.
    writeTranscript(projects, '-repo--worktrees-x', 'sess-b', [typed('2026-12-25T23:48:23.000Z')]);
    writeTranscript(projects, '-elsewhere', 'other', [typed('2026-12-25T05:00:00.000Z')]);

    const facts = gather();

    expect(facts.storeUnreadable).toBe(false);
    expect(summary(facts)).toEqual([
      ['sess-a', '2026-12-24T14:00:00.000Z', true],
      ['sess-a', '2026-12-25T02:10:00.000Z', false],
      ['sess-a', '2026-12-25T03:00:00.000Z', false],
      ['sess-a', '2026-12-25T04:00:00.000Z', true],
      ['sess-b', '2026-12-25T23:48:23.000Z', false]
    ]);
  });

  it('counts a turn that an import brought in later, by the time it happened', () => {
    const { storePath, projects, gather } = makeHome({ 'sess-a': { projectHash: HASH } });
    storeEvents(storePath, [['sess-a', '2026-12-26T00:30:00.000Z', '2026-12-25T02:10:00.000Z']]);
    writeTranscript(projects, '-repo', 'sess-a', [typed('2026-12-25T02:10:00.000Z'), typed('2026-12-25T03:00:00.000Z')]);

    expect(summary(gather())).toEqual([
      ['sess-a', '2026-12-25T02:10:00.000Z', true],
      ['sess-a', '2026-12-25T03:00:00.000Z', false]
    ]);
  });

  it('counts only what a person typed and a hook would store', () => {
    const { storePath, projects, gather } = makeHome({ 'sess-a': { projectHash: HASH } });
    storeEvents(storePath, []);
    writeTranscript(projects, '-repo', 'sess-a', [
      typed('2026-12-25T01:00:00.000Z', [{ type: 'tool_result', tool_use_id: 't1', content: 'a long enough tool output line' }]),
      typed('2026-12-25T01:01:00.000Z', '<system-reminder>a reminder the harness injected into the conversation</system-reminder>'),
      typed('2026-12-25T01:01:30.000Z', 'If this turn corrects an earlier mistake or verifies recovery from a failure, you may propose one reusable project lesson before finishing. Do not perform extra work just to generate a lesson.'),
      { ...typed('2026-12-25T01:02:00.000Z'), isSidechain: true },
      { ...typed('2026-12-25T01:03:00.000Z'), isMeta: true },
      { ...typed('2026-12-25T01:04:00.000Z'), isCompactSummary: true },
      // History a resumed session copied in belongs to the session it was typed in.
      { ...typed('2026-12-25T01:04:30.000Z'), sessionId: 'earlier-session' },
      typed('2026-12-25T01:05:00.000Z', 'ok'),
      typed('2026-12-25T01:06:00.000Z', '/compact'),
      '{broken json',
      { ...typed('2026-12-25T01:07:00.000Z'), sessionId: 'sess-a' }
    ]);

    expect(summary(gather())).toEqual([['sess-a', '2026-12-25T01:07:00.000Z', false]]);
  });

  it('leaves out conversations last written more than seven days ago, without reading them', () => {
    const { storePath, projects, gather } = makeHome({ old: { projectHash: HASH }, recent: { projectHash: HASH } });
    storeEvents(storePath, []);
    // The row is newer than the file's last write: only a file that was read would show it.
    writeTranscript(projects, '-repo', 'old', [typed('2026-12-25T02:10:00.000Z')], new Date('2026-12-18T00:00:00.000Z'));
    writeTranscript(projects, '-repo', 'recent', [typed('2026-12-25T03:00:00.000Z')]);

    expect(summary(gather())).toEqual([['recent', '2026-12-25T03:00:00.000Z', false]]);
  });

  it('reports every request as not saved when the project has no store yet', () => {
    const { projects, gather } = makeHome({ 'sess-a': { projectHash: HASH } });
    writeTranscript(projects, '-repo', 'sess-a', [typed('2026-12-25T02:10:00.000Z')]);

    const facts = gather();

    expect(facts.storeUnreadable).toBe(false);
    expect(summary(facts)).toEqual([['sess-a', '2026-12-25T02:10:00.000Z', false]]);
  });

  it('reports a store it cannot read as unreadable rather than empty', () => {
    const { storePath, projects, gather } = makeHome({ 'sess-a': { projectHash: HASH } });
    writeFileSync(path.join(storePath, 'events.sqlite'), 'not a database');
    writeTranscript(projects, '-repo', 'sess-a', [typed('2026-12-25T02:10:00.000Z')]);

    expect(gather().storeUnreadable).toBe(true);
  });

  it('never creates a store, a registry or a projects folder while looking', () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'cml-capture-empty-')));
    roots.push(home);

    expect(gatherCaptureFacts({ projectHash: HASH, projectPath: '/repo', homeDir: home, now }))
      .toEqual({ storeUnreadable: false, requests: [], projectPath: '/repo' });
    expect(existsSync(path.join(home, '.claude-code'))).toBe(false);
    expect(existsSync(path.join(home, '.claude'))).toBe(false);
  });
});
