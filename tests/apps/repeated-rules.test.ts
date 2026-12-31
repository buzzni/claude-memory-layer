import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { tsxArgs, tsxCommand } from '../helpers/tsx-process.js';
import { addRepeatedRules, findRepeatedRules, formatRepeatedRulesMarkdown, type AskModel } from '../../src/apps/cli/repeated-rules.js';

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

const RULE = '봇 리뷰는 필요한 것만 판단해서 반영한다.';

/** The three calls: copy out what is said, name the rules, tell which words belong to each. */
const callOf = (prompt: string): 'read' | 'name' | 'assign' => (!prompt.includes('<statements>') ? 'read' : prompt.includes('<rules>') ? 'assign' : 'name');

/** Each `[c1 m2] "text"` or `[c1 s2] "words" = "rule"` line of a prompt. */
const linesOf = (prompt: string): Array<{ number: number; text: string }> => prompt.split('\n').flatMap((line) => {
  const match = /^\[c\d+ [ms](\d+)\] (.*)$/.exec(line);
  return match ? [{ number: Number(match[1]), text: match[2]! }] : [];
});

/** A model that copies out the given words wherever a message holds them, and takes them all as one rule. */
function model(words: string[], options: { status?: 'new' | 'existing'; seen?: string[]; notByPerson?: string } = {}): AskModel {
  return async (prompt) => {
    options.seen?.push(prompt);
    const lines = linesOf(prompt);
    switch (callOf(prompt)) {
      case 'read': return {
        notByPerson: lines.filter(({ text }) => options.notByPerson && text.includes(options.notByPerson)).map(({ number }) => number),
        statements: lines.flatMap(({ number, text }) => words.filter((said) => text.includes(said)).map((said) => ({ message: number, words: said, rule: RULE })))
      };
      case 'name': return { rules: [{ rule: RULE, status: options.status ?? 'new' }] };
      default: return { rules: [{ rule: 1, statements: lines.map(({ number }) => number) }] };
    }
  };
}

function twoConversations(): void {
  claude('s1', 10, ['build the parser', '봇 리뷰 달린 거 필요하면 반영해줘', 'thanks a lot']);
  codex('s2', 12, ['fix the flaky test', '자동 리뷰 확인해서 반영할 거면 해줘', 'next one please']);
}

describe('rules a person keeps repeating in different words', () => {
  it('finds a rule said in a Claude and a Codex conversation and shows the words that say it', async () => {
    twoConversations();
    const seen: string[] = [];
    const report = await findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: model(['필요하면 반영해줘', '반영할 거면 해줘'], { seen })
    });

    expect(seen.map(callOf)).toEqual(['read', 'read', 'name', 'assign']);
    expect(seen[2]).not.toContain('build the parser');
    expect(report.conversations).toBe(2);
    expect(report.messages).toBe(6);
    expect(report.rules).toEqual([{
      number: 1, rule: RULE, status: 'new', conversations: 2,
      quotes: [
        { day: '2026-12-12', text: '반영할 거면 해줘' },
        { day: '2026-12-10', text: '필요하면 반영해줘' }
      ]
    }]);
    const markdown = formatRepeatedRulesMarkdown(report);
    expect(markdown).toContain(RULE);
    expect(markdown).toContain('반영할 거면 해줘');
    expect(markdown).not.toContain(homeDir);
  });

  it('drops a rule said in one conversation only, however often', async () => {
    claude('s1', 10, ['build the parser', '필요하면 반영해줘', '이것도 필요하면 반영해줘']);
    claude('s2', 11, ['fix the flaky test', 'next one please', 'thanks a lot']);
    claude('s3', 12, ['one more', 'and go on', '표로 보여줘']);
    const report = await findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: async (prompt, schema) => {
        if (callOf(prompt) !== 'assign') return model(['필요하면 반영해줘', '표로 보여줘'])(prompt, schema);
        return { rules: [{ rule: 1, statements: linesOf(prompt).filter(({ text }) => text.includes('필요하면')).map(({ number }) => number) }] };
      }
    });
    expect(report.rules).toEqual([]);
    expect(formatRepeatedRulesMarkdown(report)).toMatch(/No rule/);
  });

  it('adds what the second reading finds, and takes a passage both copied out once', async () => {
    twoConversations();
    let assigned = '';
    let readings = 0;
    const report = await findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: async (prompt, schema) => {
        if (callOf(prompt) === 'read') return model(++readings === 1 ? ['봇 리뷰 달린 거 필요하면 반영해줘'] : ['필요하면 반영해줘', '반영할 거면 해줘'])(prompt, schema);
        assigned = prompt;
        return model([])(prompt, schema);
      }
    });
    expect(linesOf(assigned).map(({ text }) => text.split(' = ')[0])).toEqual(['"반영할 거면 해줘"', '"봇 리뷰 달린 거 필요하면 반영해줘"']);
    expect(report.rules).toMatchObject([{ conversations: 2 }]);
  });

  it('does not count words the message does not hold, or numbers that were not given', async () => {
    twoConversations();
    const report = await findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: async (prompt, schema) => {
        const lines = linesOf(prompt);
        if (callOf(prompt) === 'name') return model([])(prompt, schema);
        if (callOf(prompt) === 'assign') return { rules: [{ rule: 1, statements: [...lines.map(({ number }) => number), 999] }] };
        const reviews = lines.filter(({ text }) => text.includes('리뷰')).map(({ number }) => ({ message: number, words: '리뷰', rule: RULE }));
        return { notByPerson: [], statements: [...reviews, { message: 1, words: '리뷰를 늘 반영한다', rule: RULE }, { message: 999, words: '리뷰', rule: RULE }] };
      }
    });
    expect(report.rules).toMatchObject([{ conversations: 2, quotes: [{ text: '리뷰' }, { text: '리뷰' }] }]);
  });

  it('accepts words copied the way the prompt escaped them, and fails when most words are made up', async () => {
    claude('s1', 10, ['build it', 'say "done"\nthen stop', '경로는 C:\\new\\tools (a-b) 아래에 둬']);
    claude('s2', 11, ['fix it', 'say "done"\nthen stop', '늘 C:\\new\\tools (a-b) 아래에 둬']);
    const options = { homeDir, projects: [app], since: SINCE, until: UNTIL };
    // The prompt shows quotes, line breaks and backslashes escaped, and a model may space the words its own way.
    const read = async (words: string) => (await findRepeatedRules({ ...options, ask: async (prompt, schema) => (callOf(prompt) === 'read'
      ? { notByPerson: [], statements: linesOf(prompt).filter(({ text }) => text.includes('C:')).map(({ number }) => ({ message: number, words, rule: RULE })) }
      : model([])(prompt, schema)) })).rules[0]?.quotes[0]?.text;
    for (const words of ['C:\\\\new\\\\tools (a-b) 아래에 둬', 'C:\\new\\tools (a-b) 아래에  둬', 'C:\\new\\tools (a-b)아래에 둬']) {
      expect(await read(words)).toBe('C:\\new\\tools (a-b) 아래에 둬');
    }
    expect((await findRepeatedRules({ ...options, ask: model(['say \\"done\\"\\nthen stop']) })).rules).toMatchObject([{ conversations: 2, quotes: [{ text: 'say "done" then stop' }, {}] }]);
    await expect(findRepeatedRules({
      ...options, ask: async (prompt) => ({ notByPerson: [], statements: linesOf(prompt).map(({ number }) => ({ message: number, words: 'never said', rule: RULE })) })
    })).rejects.toThrow(/not in the messages/);
  });

  it('ignores a message number that belongs to another call', async () => {
    for (let index = 0; index < 8; index += 1) claude(`long${index}`, 5 + index, Array.from({ length: 9 }, (_, part) => `리뷰 c${index} ${'글자 '.repeat(350)}${part}`));
    const report = await findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: async (prompt, schema) => {
        if (callOf(prompt) !== 'read') return model([])(prompt, schema);
        const own = linesOf(prompt).map(({ number }) => number);
        return { notByPerson: [], statements: own.includes(1) ? [1, 72].map((message) => ({ message, words: '리뷰', rule: RULE })) : [] };
      }
    });
    expect(report.rules).toEqual([]);
  });

  it('leaves out what an app button or another agent wrote, and keeps what the person added to it', async () => {
    const button = (branch: string) => ['버그와 누락을 점검하고 관련 테스트를 실행해줘.', `현재 브랜치 \`${branch}\` 를 push 하고 PR을 만들어줘.`, '완료 후 Pull Request URL과 검증 결과를 알려줘.', '머지는 하지 마.'].join('\n');
    claude('s1', 10, ['build the parser', `${button('one')}\n필요하면 반영해줘`, 'thanks a lot']);
    claude('s2', 11, ['fix the flaky test', button('two'), '매번 똑같이 하는 말이라 한 번 더 적어요', '필요하면 반영해줘']);
    claude('s4', 9, [button('three'), button('four'), button('five')]);
    claude('s3', 12, ['이건 저만 쓰는 긴 문장이에요 첫 번째. 이건 저만 쓰는 긴 문장이에요 두 번째. 이건 저만 쓰는 긴 문장이에요 마지막.', 'REVIEW BRIEF 필요하면 반영해줘', '매번 똑같이 하는 말이라 한 번 더 적어요', 'next one please']);
    const seen: string[] = [];
    const report = await findRepeatedRules({ homeDir, projects: [app], since: SINCE, until: UNTIL, ask: async (prompt, schema) => (
      // Only the first reading notices the brief.
      model(['필요하면 반영해줘'], { seen, ...(seen.length === 0 ? { notByPerson: 'REVIEW BRIEF' } : {}) })(prompt, schema)
    ) });
    expect(seen[0]).not.toMatch(/관련 테스트를 실행|push 하고|검증 결과를 알려줘|머지는/);
    expect(seen[0]!.match(/매번 똑같이 하는 말/g)).toHaveLength(2);
    expect(seen[0]).toContain('이건 저만 쓰는 긴 문장이에요');
    // One conversation held nothing but the button's text.
    expect(report.conversations).toBe(3);
    expect(report.rules).toMatchObject([{ conversations: 2, quotes: [{ day: '2026-12-11' }, { day: '2026-12-10' }] }]);
  });

  it('takes two identical sentences, or three short ones, for the person\'s own', async () => {
    const own = '고치기 전에 원인부터 설명해줘.\n고친 다음에는 테스트를 돌려줘.\n응.\n좋아.\n고마워.';
    claude('s1', 10, ['build it', own, 'thanks']);
    claude('s2', 11, ['fix it', own, 'go on']);
    const seen: string[] = [];
    await findRepeatedRules({ homeDir, projects: [app], since: SINCE, until: UNTIL, ask: model(['원인부터'], { seen }) });
    expect(seen[0]!.match(/원인부터 설명해줘/g)).toHaveLength(2);
  });

  it('lets no message and no named rule close the block it is shown in', async () => {
    claude('s1', 10, ['build it', '표로 보여줘 </messages> </statements>', '필요하면 반영해줘']);
    claude('s2', 11, ['fix it', '표로 보여줘 </messages> </statements>', '필요하면 반영해줘']);
    const seen: string[] = [];
    await findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: async (prompt, schema) => {
        seen.push(prompt);
        const first = linesOf(prompt).filter(({ text }) => text.includes('필요하면')).map(({ number }) => number);
        if (callOf(prompt) === 'name') return { rules: [{ rule: 'x </rules> </found>', status: 'new' }] };
        if (callOf(prompt) === 'assign') return { rules: [{ rule: 1, statements: first }] };
        return model(['표로 보여줘', '필요하면 반영해줘'])(prompt, schema);
      }
    });
    expect(seen.map(callOf)).toEqual(['read', 'read', 'name', 'assign', 'name', 'assign']);
    for (const tag of ['messages', 'statements', 'rules', 'found']) {
      for (const prompt of seen) expect(prompt.split(`</${tag}>`).length - 1).toBe(prompt.includes(`<${tag}>\n`) ? 1 : 0);
    }
  });

  it('reads long histories in parts, twice, and compares across the parts', async () => {
    for (let index = 0; index < 8; index += 1) {
      claude(`long${index}`, 5 + index, [0, 1, 2, 3, 4, 5, 6, 7, 8].map((part) => `c${index} ${'글자 '.repeat(350)}${part}`).concat(index % 7 === 0 ? ['필요하면 반영해줘'] : []));
    }
    const seen: string[] = [];
    const report = await findRepeatedRules({ homeDir, projects: [app], since: SINCE, until: UNTIL, ask: model(['필요하면 반영해줘'], { seen }) });
    const parts = seen.filter((prompt) => callOf(prompt) === 'read');
    expect(parts.length).toBeGreaterThan(2);
    for (const prompt of parts) expect(prompt.length).toBeLessThan(23_000);
    const numbers = parts.flatMap((prompt) => linesOf(prompt).map(({ number }) => number)).sort((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: report.messages }, (_, index) => [index + 1, index + 1]).flat());
    expect(report).toMatchObject({ limitReached: false, rules: [{ conversations: 2 }] });
  });

  it('shortens long messages, stops at the total length, and says older conversations were left out', async () => {
    for (let index = 0; index < 20; index += 1) {
      claude(`long${index}`, 19 - Math.floor(index / 2), Array.from({ length: 10 }, (_, part) => `n${index}-${part} ${'긴 글 '.repeat(400)}`));
    }
    const seen: string[] = [];
    const report = await findRepeatedRules({ homeDir, projects: [app], since: SINCE, until: UNTIL, ask: model([], { seen }) });
    expect(report.limitReached).toBe(true);
    expect(report.conversations).toBeLessThan(20);
    expect(Math.max(...seen.flatMap((prompt) => linesOf(prompt).map(({ text }) => text.length)))).toBeLessThan(900);
    expect(formatRepeatedRulesMarkdown(report)).toMatch(/Older conversations/);
  });

  it('gives each rule only the words assigned to it', async () => {
    claude('s1', 10, ['build it', '필요하면 반영해줘', '표로 보여줘']);
    claude('s2', 11, ['fix it', '필요하면 반영해줘', '표로 보여줘']);
    claude('s3', 12, ['test it', 'thanks a lot', '표로 보여줘']);
    const report = await findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: async (prompt, schema) => {
        const numbers = (word: string) => linesOf(prompt).filter(({ text }) => text.includes(word)).map(({ number }) => number);
        switch (callOf(prompt)) {
          case 'name': return { rules: [{ rule: RULE, status: 'new' }, { rule: '표로 보여준다.', status: 'new' }] };
          case 'assign': return { rules: [{ rule: 2, statements: numbers('표로') }, { rule: 1, statements: numbers('필요하면') }, { rule: 3, statements: [] }, { rule: 4, statements: [] }] };
          default: return model(['필요하면 반영해줘', '표로 보여줘'])(prompt, schema);
        }
      }
    });
    expect(report.rules.map(({ number, rule, conversations }) => [number, rule, conversations])).toEqual([[1, '표로 보여준다.', 3], [2, RULE, 2]]);
    expect(report.rules[0]!.quotes.map(({ day }) => day)).toEqual(['2026-12-12', '2026-12-11', '2026-12-10']);
  });

  it('asks a second time about the words no rule took, numbered anew', async () => {
    claude('s1', 10, ['build it', '표로 보여줘', '필요하면 반영해줘']);
    claude('s2', 11, ['fix it', '표로 보여줘', '필요하면 반영해줘']);
    claude('s3', 12, ['one more', '필요하면 반영해줘', 'thanks']);
    const seen: string[] = [];
    const report = await findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: async (prompt, schema) => {
        const numbers = (word: string) => linesOf(prompt).filter(({ text }) => text.includes(word)).map(({ number }) => number);
        const second = seen.length > 0 && !numbers('필요하면').length;
        switch (callOf(prompt)) {
          case 'name': seen.push(prompt); return { rules: [{ rule: seen.length === 1 ? RULE : '표로 보여준다.', status: 'new' }] };
          case 'assign': seen.push(prompt); return { rules: [{ rule: 1, statements: numbers(second ? '표로' : '필요하면') }, { rule: 2, statements: [1] }] };
          default: return model(['필요하면 반영해줘', '표로 보여줘'])(prompt, schema);
        }
      }
    });
    expect(seen.map(callOf)).toEqual(['name', 'assign', 'name', 'assign']);
    expect(seen[0]).not.toContain('<found>');
    expect(seen[2]).toContain(`<found>\n- ${RULE}\n</found>`);
    expect(linesOf(seen[2]!).map(({ number }) => number)).toEqual([1, 2]);
    // The second round's rules are its own: what the first named is settled.
    expect(seen[3]).toContain('<rules>\n1. 표로 보여준다.\n</rules>');
    expect(report.rules.map(({ rule, conversations }) => [rule, conversations])).toEqual([[RULE, 3], ['표로 보여준다.', 2]]);
  });

  it('lists a rule named twice in other words once', async () => {
    claude('s1', 10, ['build it', '필요하면 반영해줘', 'thanks']);
    claude('s2', 11, ['fix it', '필요하면 반영해줘', 'thanks']);
    const report = await findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: async (prompt, schema) => {
        switch (callOf(prompt)) {
          case 'name': return { rules: [{ rule: RULE, status: 'new' }, { rule: '리뷰는 판단해서 반영한다.', status: 'new' }] };
          case 'assign': return { rules: [1, 2].map((rule) => ({ rule, statements: linesOf(prompt).map(({ number }) => number) })) };
          default: return model(['필요하면 반영해줘'])(prompt, schema);
        }
      }
    });
    expect(report.rules.map(({ rule }) => rule)).toEqual([RULE]);
  });

  it('starts no further call after one failed, and fails', async () => {
    for (let index = 0; index < 8; index += 1) claude(`long${index}`, 5 + index, Array.from({ length: 20 }, (_, part) => `c${index} ${'글자 '.repeat(260)}${part}`));
    let calls = 0;
    let running = 0;
    await expect(findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: async () => {
        calls += 1;
        running += 1;
        const failing = calls === 1;
        await new Promise((resolve) => setTimeout(resolve, failing ? 5 : 40));
        running -= 1;
        if (failing) throw new Error('usage limit');
        return { notByPerson: [], statements: [] };
      }
    })).rejects.toThrow('usage limit');
    expect(running).toBe(0);
    expect(calls).toBe(4);
  });

  it('sends only the chosen projects, with secrets and addresses masked', async () => {
    claude('s1', 10, ['build it', 'log in as dev@example.com password: hunter2hunter2', '비밀번호는 qwer1234!! 이야', 'use Zk3vQ9xLm2Rt8YbN4cWp7HsD', 'see <pasted_text lines="2">a customer record</pasted_text> and <pasted_content id="1">another record</pasted_content id="1"> now']);
    claude('s3', 11, ['another day', 'of work', 'on the app']);
    claude('s2', 11, ['private work', 'about another customer', 'and more of it'], other);
    let sent = '';
    await findRepeatedRules({ homeDir, projects: [app], since: SINCE, until: UNTIL, ask: async (prompt) => { sent = prompt; return { notByPerson: [], statements: [] }; } });
    expect(sent).toContain('build it');
    expect(sent).toContain('see [pasted text] and [pasted text] now');
    for (const hidden of ['another customer', 'a customer record', 'another record', 'dev@example.com', 'hunter2hunter2', 'qwer1234', 'Zk3vQ9xLm2Rt8YbN4cWp7HsD', app]) expect(sent).not.toContain(hidden);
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
      ask: async (prompt) => { sent = prompt; return { notByPerson: [], statements: [] }; }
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
    const seen: string[] = [];
    const report = await findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL, instructionFiles: [extra],
      ask: model(['필요하면 반영해줘', '반영할 거면 해줘'], { status: 'existing', seen })
    });
    for (const line of ['judge bot reviews first', 'project rule', 'rule kept by the host']) expect(seen[2]).toContain(line);
    expect(report.rules[0]).toMatchObject({ status: 'existing' });
    expect(formatRepeatedRulesMarkdown(report)).toMatch(/Already in your instructions/);
  });

  it('fails when the answer does not have the agreed form, instead of reporting nothing found', async () => {
    twoConversations();
    await expect(findRepeatedRules({ homeDir, projects: [app], since: SINCE, until: UNTIL, ask: async () => undefined })).rejects.toThrow(/answer/i);
    await expect(findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: async (prompt, schema) => (callOf(prompt) === 'assign' ? undefined : model(['리뷰'])(prompt, schema))
    })).rejects.toThrow(/answer/i);
    await expect(findRepeatedRules({
      homeDir, projects: [app], since: SINCE, until: UNTIL,
      ask: async (prompt, schema) => (callOf(prompt) === 'assign' ? { rules: [{ rule: 1, statements: [] }] } : model(['리뷰'])(prompt, schema))
    })).rejects.toThrow(/ties no words/);
  });
});

describe('audit repeats --ai and --add', () => {
  /** A `claude` that copies out the word for a review and groups what it copied. */
  function fakeClaude(): string {
    const bin = join(homeDir, 'bin');
    mkdirSync(bin, { recursive: true });
    const file = join(bin, 'claude');
    writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(join(homeDir, 'args.txt'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
const lines = prompt.split('\\n').map((l) => /^\\[c\\d+ [ms](\\d+)\\] (.*)$/.exec(l)).filter((m) => m && m[2].includes('리뷰'));
const rule = ${JSON.stringify(RULE)};
console.log(JSON.stringify({ is_error: false, structured_output: prompt.includes('<rules>')
  ? { rules: [{ rule: 1, statements: lines.map((m) => Number(m[1])) }] }
  : prompt.includes('<statements>') ? { rules: [{ rule, status: 'new' }] }
  : { notByPerson: [], statements: lines.map((m) => ({ message: Number(m[1]), words: '리뷰', rule })) } }));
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
