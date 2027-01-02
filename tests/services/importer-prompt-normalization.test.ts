import Database = require('better-sqlite3');
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DISABLED_SHARED_STORE_CONFIG, MemoryService } from '../../src/services/memory-service.js';
import { SessionHistoryImporter } from '../../src/services/session-history-importer.js';
import { createCodexSessionHistoryImporter } from '../../src/services/codex-session-history-importer.js';
import { createHermesSessionHistoryImporter } from '../../src/services/hermes-session-history-importer.js';
import { redactPromptForStorage } from '../../src/core/prompt-normalizer.js';
import { truncateOutput } from '../../src/core/privacy/index.js';
import { truncateAgentResponse } from '../../src/services/turn-buffering.js';

/**
 * specs/memory-usage-followup-2026-10-03 R1: every importer applies the same
 * normalizer -> privacy policy as the native hook, opens a turn for automated
 * notifications without storing them, and recognizes legacy raw/redacted rows.
 */

const TOKEN = 'stg_import0123456789abcdefghijklmn';
const WRAPPER = `If this turn corrects an earlier mistake or verifies recovery from a failure, you may propose one reusable project lesson before finishing. Use mcp__happy__propose_lesson with token="${TOKEN}" and proposal containing name. Do not perform extra work just to generate a lesson.`;
const TITLE = 'Based on this message, call functions.happy__change_title once to generate a concise chat session title. The title locks after it is first set, so do not call this function again.';
const NOTIFICATION = '<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n<summary>Agent finished</summary>\n</task-notification>';
const REQUEST = '배포 워크플로우를 고쳐줘 password=hunter2-fixture';
const STORED_REQUEST = redactPromptForStorage(REQUEST);
const LONG_REPLY = (label: string) => `${label}: ${'the release workflow now runs from the tag push and the manual publish path is removed. '.repeat(3)}`;

const dirs: string[] = [];
const services: MemoryService[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cml-import-normalize-'));
  dirs.push(dir);
  return dir;
}
function realService(): MemoryService {
  const service = new MemoryService({
    storagePath: tempDir(),
    sharedStoreConfig: DISABLED_SHARED_STORE_CONFIG,
    lightweightMode: true
  });
  services.push(service);
  return service;
}
function writeJsonl(filePath: string, records: unknown[]): void {
  writeFileSync(filePath, records.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8');
}

afterEach(async () => {
  for (const service of services.splice(0)) await service.shutdown().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function claudeRecords() {
  const user = (content: string) => ({ type: 'user', timestamp: '2026-10-01T00:00:00.000Z', message: { role: 'user', content } });
  const assistant = (text: string) => ({ type: 'assistant', timestamp: '2026-10-01T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  return [
    user(`${WRAPPER}\n\n${REQUEST}\n\n${TITLE}`),
    assistant(LONG_REPLY('first answer')),
    user(NOTIFICATION),
    assistant(LONG_REPLY('notification reply')),
    user(`${WRAPPER}\n\n${TITLE}`)
  ];
}

async function sessionEvents(service: MemoryService, sessionId: string) {
  const events = await service.getSessionHistory(sessionId);
  return {
    prompts: events.filter((event) => event.eventType === 'user_prompt'),
    responses: events.filter((event) => event.eventType === 'agent_response')
  };
}

/** Imports one user prompt through the given importer, as its own session. */
async function importPrompt(service: MemoryService, source: 'claude' | 'codex' | 'hermes', sessionId: string, raw: string): Promise<void> {
  const dir = tempDir();
  if (source === 'claude') {
    const file = join(dir, `${sessionId}.jsonl`);
    writeJsonl(file, [{ type: 'user', message: { role: 'user', content: raw } }]);
    await new SessionHistoryImporter(service).importSessionFile(file);
  } else if (source === 'codex') {
    const file = join(dir, `rollout-${sessionId}.jsonl`);
    writeJsonl(file, [
      { type: 'session_meta', payload: { id: sessionId, cwd: dir } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: raw }] } }
    ]);
    await createCodexSessionHistoryImporter(service, { sessionsDir: dir }).importSessionFile(file);
  } else {
    const stateDbPath = join(dir, 'state.db');
    const db = new Database(stateDbPath);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, user_id TEXT, model TEXT, system_prompt TEXT,
        started_at REAL, ended_at REAL, title TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_name TEXT, timestamp REAL);
    `);
    db.prepare(`INSERT INTO sessions VALUES (?, 'cli', NULL, NULL, NULL, 1779000000, NULL, NULL)`).run(sessionId);
    db.prepare(`INSERT INTO messages VALUES (1, ?, 'user', ?, NULL, 1779000001)`).run(sessionId, raw);
    db.close();
    await createHermesSessionHistoryImporter(service, { stateDbPath }).importSession(sessionId);
  }
}

describe('importer prompt normalization', () => {
  it.each([
    ['claude', 'legacy'], ['codex', 'legacy'], ['hermes', 'legacy'],
    ['claude', 'normalized'], ['codex', 'normalized'], ['hermes', 'normalized']
  ] as const)('%s: an assistant copy of the %s prompt does not suppress the actual user prompt', async (source, copyForm) => {
    const service = realService();
    const sessionId = 'role-collision';
    const memorySessionId = source === 'hermes' ? `hermes:${sessionId}` : sessionId;
    const request = '메모리 조회 로직의 오류를 검토하고 고쳐줘';
    const raw = `${WRAPPER}\n\n${request}`;
    await service.storeAgentResponse(memorySessionId, copyForm === 'legacy' ? redactPromptForStorage(raw) : request, { turnId: 'earlier-answer' });

    await importPrompt(service, source, sessionId, raw);

    expect((await sessionEvents(service, memorySessionId)).prompts.map((event) => event.content)).toEqual([request]);
  });

  // #269: the text after an unclosed tag is masked now, but a row stored
  // before keeps it. Re-importing must recognize that row, not add the masked copy.
  const UNCLOSED_REQUEST = 'Explain approval api_key=fake-key-abcdef <private>codename-orchid';
  const STORED_BEFORE_MASKING = 'Explain approval [REDACTED] <private>codename-orchid';

  it.each(['claude', 'codex', 'hermes'] as const)('%s: a prompt stored before unclosed tags were masked is not imported again', async (source) => {
    const service = realService();
    const memorySessionId = source === 'hermes' ? 'hermes:pre-masking' : 'pre-masking';
    await service.storeUserPrompt(memorySessionId, STORED_BEFORE_MASKING, { turnId: 'old-turn' });

    await importPrompt(service, source, 'pre-masking', `${WRAPPER}\n\n${UNCLOSED_REQUEST}`);

    expect((await sessionEvents(service, memorySessionId)).prompts.map((event) => event.content)).toEqual([STORED_BEFORE_MASKING]);
  });

  it.each([
    ['an earlier import', { importedFrom: 'earlier-import.jsonl' }],
    ['the Stop hook', {}]
  ] as const)('Claude: a response %s stored before unclosed tags were masked is not imported again', async (_writer, provenance) => {
    const service = realService();
    const file = join(tempDir(), 'pre-masking-response.jsonl');
    const reply = `${LONG_REPLY('answer')} api_key=fake-key-abcdef <private>codename-orchid`;
    const storedBefore = `${LONG_REPLY('answer')} [REDACTED] <private>codename-orchid`;
    writeJsonl(file, [
      { type: 'user', timestamp: '2026-10-01T00:00:00.000Z', message: { role: 'user', content: REQUEST } },
      { type: 'assistant', timestamp: '2026-10-01T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } }
    ]);
    await service.storeAgentResponse('pre-masking-response', storedBefore, { turnId: 'old-turn', ...provenance });

    await new SessionHistoryImporter(service).importSessionFile(file);

    expect((await sessionEvents(service, 'pre-masking-response')).responses.map((event) => event.content)).toEqual([storedBefore]);
  });

  // #295: before #288 a nested section ended at its first closing tag, so a
  // row stored then keeps the text up to the outer closing tag.
  const NESTED_REQUEST = 'Explain approval api_key=fake-key-abcdef <private>outer <private>inner</private> tail-orchid</private> done';
  const STORED_BEFORE_NESTING = 'Explain approval [REDACTED] [PRIVATE]\ntail-orchid</private> done';

  it.each(['claude', 'codex', 'hermes'] as const)('%s: a prompt with nested tags stored before #288 is not imported again', async (source) => {
    const service = realService();
    const memorySessionId = source === 'hermes' ? 'hermes:pre-nesting' : 'pre-nesting';
    await service.storeUserPrompt(memorySessionId, STORED_BEFORE_NESTING, { turnId: 'old-turn' });

    await importPrompt(service, source, 'pre-nesting', `${WRAPPER}\n\n${NESTED_REQUEST}`);

    expect((await sessionEvents(service, memorySessionId)).prompts.map((event) => event.content)).toEqual([STORED_BEFORE_NESTING]);
  });

  it('Claude: a response with nested tags stored before #288 is not imported again', async () => {
    const service = realService();
    const file = join(tempDir(), 'pre-nesting-response.jsonl');
    const reply = `${LONG_REPLY('answer')} ${NESTED_REQUEST}`;
    const storedBefore = `${LONG_REPLY('answer')} ${STORED_BEFORE_NESTING}`;
    writeJsonl(file, [
      { type: 'user', timestamp: '2026-10-01T00:00:00.000Z', message: { role: 'user', content: REQUEST } },
      { type: 'assistant', timestamp: '2026-10-01T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } }
    ]);
    await service.storeAgentResponse('pre-nesting-response', storedBefore, { turnId: 'old-turn' });

    await new SessionHistoryImporter(service).importSessionFile(file);

    expect((await sessionEvents(service, 'pre-nesting-response')).responses.map((event) => event.content)).toEqual([storedBefore]);
  });

  // The form stored before #288 is only compared, within the session and the
  // role; what is stored is masked up to the outer closing tag.
  const STORED_NOW = 'Explain approval [REDACTED] [PRIVATE]\ndone';

  it.each([
    ['claude', 'another session'], ['codex', 'another session'], ['hermes', 'another session'],
    ['claude', 'an assistant response'], ['codex', 'an assistant response'], ['hermes', 'an assistant response']
  ] as const)('%s: a prompt with nested tags is stored masked when only %s has the form stored before #288', async (source, where) => {
    const service = realService();
    const memorySessionId = source === 'hermes' ? 'hermes:nesting-scope' : 'nesting-scope';
    if (where === 'another session') await service.storeUserPrompt(`${memorySessionId}-other`, STORED_BEFORE_NESTING, { turnId: 'old-turn' });
    else await service.storeAgentResponse(memorySessionId, STORED_BEFORE_NESTING, { turnId: 'old-turn' });

    await importPrompt(service, source, 'nesting-scope', `${WRAPPER}\n\n${NESTED_REQUEST}`);

    expect((await sessionEvents(service, memorySessionId)).prompts.map((event) => event.content)).toEqual([STORED_NOW]);
  });

  it('Claude: a response with nested tags is stored masked when only another session has the form stored before #288', async () => {
    const service = realService();
    const file = join(tempDir(), 'nesting-scope-response.jsonl');
    writeJsonl(file, [
      { type: 'user', timestamp: '2026-10-01T00:00:00.000Z', message: { role: 'user', content: REQUEST } },
      { type: 'assistant', timestamp: '2026-10-01T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: `${LONG_REPLY('answer')} ${NESTED_REQUEST}` }] } }
    ]);
    await service.storeAgentResponse('other-session', `${LONG_REPLY('answer')} ${STORED_BEFORE_NESTING}`, { turnId: 'old-turn' });

    await new SessionHistoryImporter(service).importSessionFile(file);

    expect((await sessionEvents(service, 'nesting-scope-response')).responses.map((event) => event.content)).toEqual([`${LONG_REPLY('answer')} ${STORED_NOW}`]);
  });

  // The form stored before #288 can drop text the message shows now: there the
  // credential pattern runs past the outer closing tag. Two messages that
  // differ only in that text have the same old form, so it does not prove the
  // message is already stored.
  const SWALLOWED = (suffix: string) => `Release <private>outer <private>inner</private> password=hidden</private>${suffix}`;

  it.each([
    ['claude', 'PUBLIC_NEW'], ['codex', 'PUBLIC_NEW'], ['hermes', 'PUBLIC_NEW'],
    // Text that is also part of a marker in the old form.
    ['claude', 'D'], ['codex', 'D'], ['hermes', 'D'], ['claude', 'PRIVATE'], ['codex', 'REDACTED']
  ] as const)('%s: a prompt whose old form drops the text %s it shows now is stored beside that old form', async (source, suffix) => {
    const service = realService();
    const memorySessionId = source === 'hermes' ? 'hermes:swallowed' : 'swallowed';
    // What SWALLOWED('PUBLIC_OLD') was stored as before #288.
    await service.storeUserPrompt(memorySessionId, 'Release [PRIVATE]\n[REDACTED] ', { turnId: 'old-turn' });

    await importPrompt(service, source, 'swallowed', `${WRAPPER}\n\n${SWALLOWED(suffix)}`);

    expect((await sessionEvents(service, memorySessionId)).prompts.map((event) => event.content))
      .toEqual(['Release [PRIVATE]\n[REDACTED] ', `Release [PRIVATE]\n${suffix}`]);
  });

  it('hermes: a prompt whose old form was cut in the middle, inside a marker, is stored beside that old form', async () => {
    const service = realService();
    // Hermes keeps the first and last 5,000 characters of a long prompt; the
    // cut leaves `[PRI` of a marker, which is not the text PRI.
    const prompt = (word: string) =>
      `Release <private>o <private>i</private>${'x'.repeat(4978)}<private>s</private>${'q'.repeat(100)}</private>${word} ${'y '.repeat(2499)}y`;
    // What prompt('ZZZ') was stored as before #288.
    const storedBefore = truncateOutput(
      `Release [PRIVATE]\n${'x'.repeat(4978)}[PRIVATE]\n${'q'.repeat(100)}</private>ZZZ ${'y '.repeat(2499)}y`,
      { maxLength: 10_000, maxLines: 200 }
    );
    await service.storeUserPrompt('hermes:middle-cut', storedBefore, { turnId: 'old-turn' });

    await importPrompt(service, 'hermes', 'middle-cut', prompt('PRI'));

    expect((await sessionEvents(service, 'hermes:middle-cut')).prompts.map((event) => event.content))
      .toEqual([storedBefore, `Release [PRIVATE]\nPRI ${'y '.repeat(2499)}y`]);
  });

  it('Claude: a response whose old form was cut before text it shows now is stored beside that old form', async () => {
    const service = realService();
    const file = join(tempDir(), 'cut-response.jsonl');
    const reply = (suffix: string) => `Release <private>outer <private>inner</private>${' hidden'.repeat(1600)}</private>${suffix}`;
    writeJsonl(file, [
      { type: 'user', timestamp: '2026-10-01T00:00:00.000Z', message: { role: 'user', content: REQUEST } },
      { type: 'assistant', timestamp: '2026-10-01T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: reply('PUBLIC_NEW') }] } }
    ]);
    // What reply('PUBLIC_OLD') was stored as before #288.
    const storedBefore = truncateAgentResponse(`Release [PRIVATE]\nhidden${' hidden'.repeat(1599)}</private>PUBLIC_OLD`);
    await service.storeAgentResponse('cut-response', storedBefore, { turnId: 'old-turn', importedFrom: 'earlier-import.jsonl' });

    await new SessionHistoryImporter(service).importSessionFile(file);

    expect((await sessionEvents(service, 'cut-response')).responses.map((event) => event.content))
      .toEqual([storedBefore, 'Release [PRIVATE]\nPUBLIC_NEW']);
  });

  // #311: one pass of the filter left what a second pass masks, here a
  // private section a credential match made live by taking the code fence
  // that hid it. Rows stored then hold that pass.
  const FENCED_REQUEST = 'Deploy notes api_key: ``` <private>secret-orchid</private>``` done';
  const STORED_ONE_PASS = 'Deploy notes [REDACTED] <private>secret-orchid</private>``` done';
  const STORED_SETTLED = 'Deploy notes [REDACTED] [PRIVATE]\n``` done';

  it.each(['claude', 'codex', 'hermes'] as const)('%s: a prompt is stored with what a second pass of the filter masks masked', async (source) => {
    const service = realService();
    const memorySessionId = source === 'hermes' ? 'hermes:settled' : 'settled';

    await importPrompt(service, source, 'settled', `${WRAPPER}\n\n${FENCED_REQUEST}`);

    expect((await sessionEvents(service, memorySessionId)).prompts.map((event) => event.content)).toEqual([STORED_SETTLED]);
  });

  it.each(['claude', 'codex', 'hermes'] as const)('%s: a prompt stored with one pass of the filter before #311 is not imported again', async (source) => {
    const service = realService();
    const memorySessionId = source === 'hermes' ? 'hermes:one-pass' : 'one-pass';
    await service.storeUserPrompt(memorySessionId, STORED_ONE_PASS, { turnId: 'old-turn' });

    await importPrompt(service, source, 'one-pass', `${WRAPPER}\n\n${FENCED_REQUEST}`);

    expect((await sessionEvents(service, memorySessionId)).prompts.map((event) => event.content)).toEqual([STORED_ONE_PASS]);
  });

  it('Claude: a response stored with one pass of the filter before #311 is not imported again', async () => {
    const service = realService();
    const file = join(tempDir(), 'one-pass-response.jsonl');
    writeJsonl(file, [
      { type: 'user', timestamp: '2026-10-01T00:00:00.000Z', message: { role: 'user', content: REQUEST } },
      { type: 'assistant', timestamp: '2026-10-01T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: `${LONG_REPLY('answer')} ${FENCED_REQUEST}` }] } }
    ]);
    await service.storeAgentResponse('one-pass-response', `${LONG_REPLY('answer')} ${STORED_ONE_PASS}`, { turnId: 'old-turn' });

    await new SessionHistoryImporter(service).importSessionFile(file);

    expect((await sessionEvents(service, 'one-pass-response')).responses.map((event) => event.content))
      .toEqual([`${LONG_REPLY('answer')} ${STORED_ONE_PASS}`]);
  });

  it('Claude: a response is stored with what a second pass of the filter masks masked', async () => {
    const service = realService();
    const file = join(tempDir(), 'settled-response.jsonl');
    writeJsonl(file, [
      { type: 'user', timestamp: '2026-10-01T00:00:00.000Z', message: { role: 'user', content: REQUEST } },
      { type: 'assistant', timestamp: '2026-10-01T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: `${LONG_REPLY('answer')} ${FENCED_REQUEST}` }] } }
    ]);

    await new SessionHistoryImporter(service).importSessionFile(file);

    expect((await sessionEvents(service, 'settled-response')).responses.map((event) => event.content))
      .toEqual([`${LONG_REPLY('answer')} ${STORED_SETTLED}`]);
  });

  it.each(['claude', 'codex'] as const)('%s: passes on the memories an answer names on its last line, which is cut from a long one', async (source) => {
    const service = realService();
    const store = vi.spyOn(service, 'storeAgentResponse');
    const dir = tempDir();
    const file = join(dir, source === 'claude' ? 'cited.jsonl' : 'rollout-cited.jsonl');
    // The messages of a turn are stored as one answer.
    const replies = [LONG_REPLY('answer').repeat(30), `${LONG_REPLY('conclusion').repeat(10)}\n\n📎 Recalled: [2] release workflow`];
    if (source === 'claude') {
      writeJsonl(file, [
        { type: 'user', message: { role: 'user', content: REQUEST } },
        ...replies.map((text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }))
      ]);
      await new SessionHistoryImporter(service).importSessionFile(file);
    } else {
      writeJsonl(file, [
        { type: 'session_meta', payload: { id: 'cited', cwd: dir } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: REQUEST }] } },
        ...replies.map((text) => ({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } }))
      ]);
      await createCodexSessionHistoryImporter(service, { sessionsDir: dir }).importSessionFile(file);
    }

    expect(store).toHaveBeenCalledWith('cited', expect.not.stringContaining('📎'), expect.anything(), [2]);
  });

  it('Claude: a banner-wrapped notification in an explicit subagent transcript opens a task_notification turn', async () => {
    const service = realService();
    const file = join(tempDir(), 'agent-banner.jsonl');
    const banner = '[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.';
    const flags = { isMeta: true, isSidechain: true };
    const user = (content: string, extra = {}) => ({ type: 'user', timestamp: '2026-10-01T00:00:00.000Z', message: { role: 'user', content }, ...extra });
    const assistant = (text: string) => ({ type: 'assistant', timestamp: '2026-10-01T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text }] } });
    writeJsonl(file, [
      user(REQUEST),
      assistant(LONG_REPLY('first answer')),
      user(`${banner}\n\n${NOTIFICATION}`, flags),
      assistant(LONG_REPLY('notification reply'))
    ]);

    await new SessionHistoryImporter(service).importSessionFile(file);
    const { prompts, responses } = await sessionEvents(service, 'agent-banner');
    expect(prompts).toHaveLength(1);
    const answer = responses.find((event) => event.content.startsWith('first answer'))!;
    const reply = responses.find((event) => event.content.startsWith('notification reply'))!;
    expect(reply.metadata?.turnId).not.toBe(answer.metadata?.turnId);
    expect(reply.metadata?.turnTrigger).toBe('task_notification');
  });

  it('Claude: stores the normalized redacted request, splits notification turns, and is idempotent', async () => {
    const service = realService();
    const file = join(tempDir(), 'claude-session.jsonl');
    writeJsonl(file, claudeRecords());
    const importer = new SessionHistoryImporter(service);

    const first = await importer.importSessionFile(file);
    expect(first).toMatchObject({ importedPrompts: 1, importedResponses: 2, errors: [] });
    const { prompts, responses } = await sessionEvents(service, 'claude-session');
    expect(prompts.map((event) => event.content)).toEqual([STORED_REQUEST]);
    expect(prompts[0].content).not.toContain('hunter2-fixture');
    expect(prompts[0].metadata).toMatchObject({ promptClassifier: { version: 6, kind: 'user', removed: ['lesson_proposal_wrapper', 'title_directive'] } });
    const promptTurn = prompts[0].metadata?.turnId;
    const answer = responses.find((event) => event.content.startsWith('first answer'))!;
    const notificationReply = responses.find((event) => event.content.startsWith('notification reply'))!;
    expect(answer.metadata?.turnId).toBe(promptTurn);
    expect(answer.metadata?.turnTrigger).toBeUndefined();
    expect(notificationReply.metadata?.turnId).not.toBe(promptTurn);
    expect(notificationReply.metadata?.turnTrigger).toBe('task_notification');
    expect(JSON.stringify(await service.getSessionHistory('claude-session'))).not.toContain(TOKEN);

    const second = await importer.importSessionFile(file);
    expect(second).toMatchObject({ importedPrompts: 0, importedResponses: 0 });
    expect((await sessionEvents(service, 'claude-session')).prompts).toHaveLength(1);

    // force keeps its delete-then-reimport behavior.
    const forced = await importer.importSessionFile(file, { force: true });
    expect(forced).toMatchObject({ importedPrompts: 1, importedResponses: 2 });
    expect((await sessionEvents(service, 'claude-session')).prompts).toHaveLength(1);
  });

  it('Claude: skips prompts already stored raw by older imports or redacted by the older hook', async () => {
    for (const legacyContent of [`${WRAPPER}\n\n${REQUEST}\n\n${TITLE}`, redactPromptForStorage(`${WRAPPER}\n\n${REQUEST}\n\n${TITLE}`)]) {
      const service = realService();
      const file = join(tempDir(), 'legacy-session.jsonl');
      writeJsonl(file, claudeRecords());
      await service.storeUserPrompt('legacy-session', legacyContent, { turnId: 'old-turn' });

      const result = await new SessionHistoryImporter(service).importSessionFile(file);
      expect(result.importedPrompts).toBe(0);
      expect((await sessionEvents(service, 'legacy-session')).prompts.map((event) => event.content)).toEqual([legacyContent]);
    }
  });

  it('Claude: a hook-stored normalized prompt is not duplicated by a later import', async () => {
    const service = realService();
    const file = join(tempDir(), 'hook-session.jsonl');
    writeJsonl(file, claudeRecords());
    await service.storeUserPrompt('hook-session', STORED_REQUEST, { turnId: 'hook-turn' });
    const result = await new SessionHistoryImporter(service).importSessionFile(file);
    expect(result.importedPrompts).toBe(0);
    expect((await sessionEvents(service, 'hook-session')).prompts).toHaveLength(1);
  });

  it('Codex: applies the same policy with its existing (no trivial-length) filter', async () => {
    const service = realService();
    const sessionsDir = tempDir();
    const file = join(sessionsDir, 'rollout-2026-10-01T00-00-00-codex-session.jsonl');
    const message = (role: string, text: string) => ({
      type: 'response_item', timestamp: '2026-10-01T00:00:00.000Z',
      payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] }
    });
    writeJsonl(file, [
      { type: 'session_meta', payload: { id: 'codex-session', cwd: sessionsDir } },
      message('user', `${WRAPPER}\n\n${REQUEST}`),
      message('assistant', LONG_REPLY('codex answer')),
      message('user', NOTIFICATION),
      message('assistant', LONG_REPLY('codex notification reply')),
      message('user', 'ok')
    ]);
    const importer = createCodexSessionHistoryImporter(service, { sessionsDir });

    const first = await importer.importSessionFile(file);
    expect(first.errors).toEqual([]);
    const { prompts, responses } = await sessionEvents(service, 'codex-session');
    expect(prompts.map((event) => event.content)).toEqual([STORED_REQUEST, 'ok']);
    expect(responses.find((event) => event.content.startsWith('codex notification reply'))?.metadata?.turnTrigger).toBe('task_notification');

    const second = await importer.importSessionFile(file);
    expect(second.importedPrompts).toBe(0);
  });

  describe('Codex: a message longer than the storage cap', () => {
    const CAP = 10_000;
    const credential = `ghp_${'A1b2C3d4E5'.repeat(3)}abcdef`;
    const message = (role: string, text: string) => ({
      type: 'response_item', timestamp: '2026-10-01T00:00:00.000Z',
      payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] }
    });
    async function importMessages(service: MemoryService, records: unknown[], times = 1) {
      const sessionsDir = tempDir();
      const file = join(sessionsDir, 'rollout-2026-10-01T00-00-00-long.jsonl');
      writeJsonl(file, [{ type: 'session_meta', payload: { id: 'long', cwd: sessionsDir } }, ...records]);
      const importer = createCodexSessionHistoryImporter(service, { sessionsDir });
      for (let i = 0; i < times; i++) expect((await importer.importSessionFile(file)).errors).toEqual([]);
      const { prompts, responses } = await sessionEvents(service, 'long');
      return { prompts: prompts.map((event) => event.content), responses: responses.map((event) => event.content) };
    }

    it('does not store long AGENTS.md instructions as a request', async () => {
      const setup = `# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>\n${'Follow the rule.\n'.repeat(800)}</INSTRUCTIONS>\n<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>`;
      expect(setup.length).toBeGreaterThan(CAP);

      expect((await importMessages(realService(), [message('user', setup), message('user', 'fix the build')])).prompts)
        .toEqual(['fix the build']);
    });

    it('stores the request that follows a long block of recalled memory', async () => {
      const memory = `<recalled-project-memory>\n${'- an earlier answer\n'.repeat(600)}</recalled-project-memory>`;
      expect(memory.length).toBeGreaterThan(CAP);

      expect((await importMessages(realService(), [message('user', `${memory}\n\nfix the build`)])).prompts)
        .toEqual(['fix the build']);
    });

    it('still cuts a long request, in the form earlier versions stored, and imports it once', async () => {
      const request = 'log line of a failing build\n'.repeat(500);

      expect((await importMessages(realService(), [message('user', request)], 2)).prompts)
        .toEqual([`${request.slice(0, CAP)}...[truncated]`]);
    });

    it('counts the memories cited at the end of a long answer', async () => {
      const service = realService();
      const store = vi.spyOn(service, 'storeAgentResponse');

      await importMessages(service, [message('user', 'why does it fail'), message('assistant', `${'The build log says so. '.repeat(500)}\n\n📎 Recalled: [2] build fix`)]);

      expect(store.mock.calls[0][3]).toEqual([2]);
    });

    it('imports a pasted image in text form without a long wait', async () => {
      const startedAt = performance.now();

      const { prompts } = await importMessages(realService(), [message('user', `look at this ${'iVBORw0KGgo'.repeat(10_000)}`)]);

      expect(prompts).toHaveLength(1);
      // Took minutes while the credential pattern retried at every character of a word.
      expect(performance.now() - startedAt).toBeLessThan(15_000);
    }, 120_000);

    it('masks a credential that crosses the cap in a request and in an answer', async () => {
      const text = `${'x'.repeat(CAP - 20)} ${credential} tail`;

      const stored = await importMessages(realService(), [message('user', text), message('assistant', text)]);

      expect(stored.prompts).toHaveLength(1);
      expect(stored.responses).toHaveLength(1);
      expect(JSON.stringify(stored)).not.toContain('ghp_');
    });
  });

  it('Hermes: normalizes before the trivial and privacy filters and checks legacy content', async () => {
    const dir = tempDir();
    const stateDbPath = join(dir, 'state.db');
    const projectPath = join(dir, 'project');
    const db = new Database(stateDbPath);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT, model TEXT, model_config TEXT,
        system_prompt TEXT, parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL, end_reason TEXT,
        message_count INTEGER DEFAULT 0, tool_call_count INTEGER DEFAULT 0, title TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL,
        content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL, token_count INTEGER,
        finish_reason TEXT, reasoning TEXT, reasoning_content TEXT, reasoning_details TEXT, codex_reasoning_items TEXT,
        codex_message_items TEXT);
    `);
    db.prepare(`INSERT INTO sessions (id, source, system_prompt, started_at, message_count) VALUES (?, 'cli', ?, 1779000000, 4)`)
      .run('h1', `Project Context\n${projectPath}`);
    const insert = db.prepare(`INSERT INTO messages (session_id, role, content, timestamp) VALUES ('h1', ?, ?, ?)`);
    insert.run('user', `${WRAPPER}\n\n${REQUEST}\n\n${TITLE}`, 1779000001);
    insert.run('assistant', 'answered the request with the release workflow', 1779000002);
    insert.run('user', NOTIFICATION, 1779000003);
    insert.run('assistant', 'reply to the background notification', 1779000004);
    insert.run('user', `${WRAPPER}\n\nok`, 1779000005);
    db.close();

    const memoryService = {
      startSession: vi.fn(async () => undefined),
      endSession: vi.fn(async () => undefined),
      evaluateSessionHelpfulness: vi.fn(async () => undefined),
      deleteSessionEvents: vi.fn(async () => 0),
      hasSessionUserPrompt: vi.fn(async () => false),
      storeUserPrompt: vi.fn(async (_s: string, _c: string, _m?: Record<string, unknown>) => ({ success: true, isDuplicate: false })),
      storeAgentResponse: vi.fn(async (_s: string, _c: string, _m?: Record<string, unknown>) => ({ success: true, isDuplicate: false }))
    };
    await createHermesSessionHistoryImporter(memoryService as never, { stateDbPath }).importProject(projectPath);

    expect(memoryService.storeUserPrompt).toHaveBeenCalledTimes(1);
    const [, content, metadata] = memoryService.storeUserPrompt.mock.calls[0];
    expect(content).toBe(STORED_REQUEST);
    expect(metadata).toMatchObject({ promptClassifier: { kind: 'user' }, source: 'hermes' });
    expect(memoryService.hasSessionUserPrompt).toHaveBeenCalledWith('hermes:h1', [expect.not.stringContaining('hunter2-fixture')]);
    const replies = memoryService.storeAgentResponse.mock.calls.map(([, text, meta]) => ({ text, trigger: meta?.turnTrigger }));
    expect(replies).toEqual([
      { text: 'answered the request with the release workflow', trigger: undefined },
      { text: 'reply to the background notification', trigger: 'task_notification' }
    ]);
    expect(JSON.stringify(memoryService.storeUserPrompt.mock.calls)).not.toContain(TOKEN);
  });

  it('Hermes: redacts a credential that crosses the content bound instead of storing its prefix', async () => {
    const dir = tempDir();
    const stateDbPath = join(dir, 'state.db');
    const projectPath = join(dir, 'project');
    const credential = `ghp_${'A1b2C3d4E5'.repeat(3)}abcdef`;
    expect(credential).toMatch(/^ghp_[a-zA-Z0-9]{36}$/);
    // Place the credential so the 10,000-character bound cuts it in half.
    const request = `${WRAPPER}\n\n${'배포 설정 '.repeat(1)}${'x'.repeat(10_000 - 20)} ${credential} tail`;
    const db = new Database(stateDbPath);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT, model TEXT, model_config TEXT,
        system_prompt TEXT, parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL, end_reason TEXT,
        message_count INTEGER DEFAULT 0, tool_call_count INTEGER DEFAULT 0, title TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL,
        content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL, token_count INTEGER,
        finish_reason TEXT, reasoning TEXT, reasoning_content TEXT, reasoning_details TEXT, codex_reasoning_items TEXT,
        codex_message_items TEXT);
    `);
    db.prepare(`INSERT INTO sessions (id, source, system_prompt, started_at, message_count) VALUES ('h2', 'cli', ?, 1779000000, 1)`)
      .run(`Project Context\n${projectPath}`);
    db.prepare(`INSERT INTO messages (session_id, role, content, timestamp) VALUES ('h2', 'user', ?, 1779000001)`).run(request);
    db.close();

    const memoryService = {
      startSession: vi.fn(async () => undefined),
      endSession: vi.fn(async () => undefined),
      evaluateSessionHelpfulness: vi.fn(async () => undefined),
      deleteSessionEvents: vi.fn(async () => 0),
      hasSessionUserPrompt: vi.fn(async () => false),
      storeUserPrompt: vi.fn(async (_s: string, _c: string, _m?: Record<string, unknown>) => ({ success: true, isDuplicate: false })),
      storeAgentResponse: vi.fn(async () => ({ success: true, isDuplicate: false }))
    };
    await createHermesSessionHistoryImporter(memoryService as never, { stateDbPath }).importProject(projectPath);

    expect(memoryService.storeUserPrompt).toHaveBeenCalledTimes(1);
    const stored = memoryService.storeUserPrompt.mock.calls[0][1];
    expect(stored).not.toContain('ghp_');
    expect(stored).not.toContain(credential.slice(0, 12));
    expect(stored).not.toContain(TOKEN);
  });

  it('Claude: a short reply after a notification opens a user turn without storing the short prompt', async () => {
    const service = realService();
    const file = join(tempDir(), 'claude-short.jsonl');
    const user = (content: string) => ({ type: 'user', message: { role: 'user', content } });
    const assistant = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
    writeJsonl(file, [
      user(NOTIFICATION),
      assistant(LONG_REPLY('notification reply')),
      user('ok thanks'),
      assistant(LONG_REPLY('human reply'))
    ]);
    await new SessionHistoryImporter(service).importSessionFile(file);
    const { prompts, responses } = await sessionEvents(service, 'claude-short');
    expect(prompts).toHaveLength(0);
    const automated = responses.find((event) => event.content.startsWith('notification reply'))!;
    const human = responses.find((event) => event.content.startsWith('human reply'))!;
    expect(automated.metadata?.turnTrigger).toBe('task_notification');
    expect(human.metadata?.turnTrigger).toBeUndefined();
    expect(human.metadata?.turnId).toBeDefined();
    expect(human.metadata?.turnId).not.toBe(automated.metadata?.turnId);
  });

  it('Hermes: a short reply after a notification opens a user turn without storing the short prompt', async () => {
    const dir = tempDir();
    const stateDbPath = join(dir, 'state.db');
    const projectPath = join(dir, 'project');
    const db = new Database(stateDbPath);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT, model TEXT, model_config TEXT,
        system_prompt TEXT, parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL, end_reason TEXT,
        message_count INTEGER DEFAULT 0, tool_call_count INTEGER DEFAULT 0, title TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL,
        content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL, token_count INTEGER,
        finish_reason TEXT, reasoning TEXT, reasoning_content TEXT, reasoning_details TEXT, codex_reasoning_items TEXT,
        codex_message_items TEXT);
    `);
    db.prepare(`INSERT INTO sessions (id, source, system_prompt, started_at, message_count) VALUES ('h3', 'cli', ?, 1779000000, 5)`)
      .run(`Project Context\n${projectPath}`);
    const insert = db.prepare(`INSERT INTO messages (session_id, role, content, timestamp) VALUES ('h3', ?, ?, ?)`);
    insert.run('user', `${REQUEST} 배포 순서를 정리해줘`, 1779000001);
    insert.run('assistant', 'answer to the real request', 1779000002);
    insert.run('user', NOTIFICATION, 1779000003);
    insert.run('assistant', 'reply to the notification', 1779000004);
    insert.run('user', 'ok thanks', 1779000005);
    insert.run('assistant', 'reply to the short human message', 1779000006);
    db.close();

    const memoryService = {
      startSession: vi.fn(async () => undefined),
      endSession: vi.fn(async () => undefined),
      evaluateSessionHelpfulness: vi.fn(async () => undefined),
      deleteSessionEvents: vi.fn(async () => 0),
      hasSessionUserPrompt: vi.fn(async () => false),
      storeUserPrompt: vi.fn(async (_s: string, _c: string, _m?: Record<string, unknown>) => ({ success: true, isDuplicate: false })),
      storeAgentResponse: vi.fn(async (_s: string, _c: string, _m?: Record<string, unknown>) => ({ success: true, isDuplicate: false }))
    };
    await createHermesSessionHistoryImporter(memoryService as never, { stateDbPath }).importProject(projectPath);

    expect(memoryService.storeUserPrompt).toHaveBeenCalledTimes(1);
    expect(memoryService.storeUserPrompt.mock.calls[0][1]).not.toBe('ok thanks');
    const replies = memoryService.storeAgentResponse.mock.calls.map(([, text, meta]) => ({ text, turnId: meta?.turnId, trigger: meta?.turnTrigger }));
    expect(replies.map(({ text, trigger }) => ({ text, trigger }))).toEqual([
      { text: 'answer to the real request', trigger: undefined },
      { text: 'reply to the notification', trigger: 'task_notification' },
      { text: 'reply to the short human message', trigger: undefined }
    ]);
    expect(new Set(replies.map((reply) => reply.turnId)).size).toBe(3);
  });
});

it('excludes Codex setup hidden behind a client prefix, while preserving mixed requests', async () => {
  const service = realService();
  const prefix = '<!-- saycode:client-turn-prompt:ab-123:start -->\nHost\n<!-- saycode:client-turn-prompt:ab-123:end -->';
  const setup = '<environment_context>fixture</environment_context>';
  await importPrompt(service, 'codex', 'setup-only', prefix + '\n\n' + setup);
  await importPrompt(service, 'codex', 'mixed', prefix + '\n\n' + setup + '\n\n' + REQUEST);
  expect((await sessionEvents(service, 'setup-only')).prompts).toHaveLength(0);
  expect((await sessionEvents(service, 'mixed')).prompts.map(p => p.content)).toEqual([setup + '\n\n' + STORED_REQUEST]);
});
