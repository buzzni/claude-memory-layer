import { describe, expect, it } from 'vitest';

import { TranscriptEconomics } from '../../src/core/transcript-economics.js';

const START = Date.parse('2026-12-10T00:00:00.000Z');
const WINDOW = { since: START, until: START + 24 * 60 * 60_000 };

let sequence = 0;
function line(minute: number, value: Record<string, unknown>): string {
  return JSON.stringify({ uuid: `line-${++sequence}`, cwd: '/repo', timestamp: new Date(START + minute * 60_000).toISOString(), ...value });
}

interface Usage { input?: number; read?: number; write5m?: number; write1h?: number; output?: number }

function call(minute: number, id: string, usage: Usage, content: unknown[] = []): string {
  return line(minute, {
    type: 'assistant',
    message: {
      id,
      content,
      usage: {
        input_tokens: usage.input ?? 0,
        cache_read_input_tokens: usage.read ?? 0,
        cache_creation_input_tokens: (usage.write5m ?? 0) + (usage.write1h ?? 0),
        cache_creation: { ephemeral_1h_input_tokens: usage.write1h ?? 0 },
        output_tokens: usage.output ?? 0
      }
    }
  });
}

const tool = (id: string, name: string, input: Record<string, unknown>) => ({ type: 'tool_use', id, name, input });
const result = (minute: number, id: string, text: string) =>
  line(minute, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
const compaction = (minute: number) => line(minute, { type: 'system', subtype: 'compact_boundary' });

async function report(...transcripts: Array<string[] | { subagent: true; lines: string[] }>) {
  const economics = new TranscriptEconomics(WINDOW);
  for (const transcript of transcripts) {
    const lines = Array.isArray(transcript) ? transcript : transcript.lines;
    await economics.readTranscript(lines, { subagent: !Array.isArray(transcript) });
  }
  return economics.report();
}

describe('TranscriptEconomics', () => {
  it('weighs tokens by price and counts a call once, however many lines and files repeat it', async () => {
    const first = call(1, 'm1', { input: 100, write5m: 80, write1h: 100, output: 1 });
    const complete = call(1, 'm1', { input: 100, write5m: 80, write1h: 100, output: 40 });
    const second = call(2, 'm2', { read: 1000 });
    const usage = await report([first, complete, second], [complete, second], { subagent: true, lines: [call(3, 's1', { input: 100 })] });

    expect(usage.calls).toEqual({ main: 2, subagent: 1 });
    // Main: 100 + 80*1.25 + 100*2 + 1000*0.1 + 40*5 = 700; subagent: 100.
    expect(usage.weightedTokens).toEqual({ main: 700, subagent: 100 });
    expect(usage.costShare).toEqual({ input: 0.25, cacheWrite: 0.375, cacheRead: 0.125, output: 0.25 });
  });

  it('leaves out calls outside the window', async () => {
    const usage = await report([call(-5, 'old', { input: 10 }), call(5, 'new', { input: 10 }), call(24 * 60, 'late', { input: 10 })]);

    expect(usage.calls.main).toBe(1);
  });

  it('measures the context at the first call and around each compaction', async () => {
    const usage = await report([
      call(1, 'm1', { write1h: 70_000 }),
      call(2, 'm2', { read: 300_000 }),
      compaction(3),
      call(4, 'm3', { read: 20_000, write1h: 100_000 }),
      call(5, 'm4', { read: 125_000 })
    ]);

    expect(usage.firstCallContext).toEqual({ p50: 70_000, p90: 70_000 });
    expect(usage.compactions).toMatchObject({
      count: 1,
      contextBefore: { p50: 300_000, p90: 300_000 },
      contextAfter: { p50: 120_000, p90: 120_000 }
    });
  });

  it('counts what the first 20 tool results after a compaction read, and files seen before it', async () => {
    const lines = [
      call(1, 'm1', {}, [tool('t1', 'Read', { file_path: '/repo/src/a.ts' })]), result(1, 't1', 'a'.repeat(3200)),
      compaction(2),
      call(3, 'm2', {}, [tool('t2', 'Bash', { command: 'sed -n 1,20p src/a.ts' })]), result(3, 't2', 'b'.repeat(3200)),
      call(3, 'm3', {}, [tool('t3', 'Read', { file_path: '/repo/src/new.ts' })]), result(3, 't3', 'c'.repeat(3200)),
      call(3, 'm4', {}, [tool('t4', 'Edit', { file_path: '/repo/src/a.ts' })]), result(3, 't4', 'd'.repeat(3200))
    ];
    for (let i = 0; i < 20; i++) {
      lines.push(call(4, `x${i}`, {}, [tool(`x${i}`, 'Read', { file_path: `/repo/src/x${i}.ts` })]), result(4, `x${i}`, `x${i}`.padEnd(320)));
    }
    const usage = await report(lines);

    // 3 of the first 20 results are a.ts, new.ts and the edit; 17 more reads of 100 tokens follow.
    expect(usage.compactions.explorationAfter?.p50).toBe(2000 + 17 * 100);
    // 1,000 of the 5,000 tokens spent viewing files show a file seen before the compaction.
    expect(usage.compactions.reviewedFileShare).toBeCloseTo(1000 / 5000);
  });

  it('charges text for every later call that carries it, until a compaction drops it', async () => {
    const usage = await report([
      line(0, { type: 'attachment', attachment: { type: 'hook_additional_context', content: 'h'.repeat(3200) } }),
      call(1, 'm1', {}), call(2, 'm2', {}), call(3, 'm3', {}), call(4, 'm4', {}), call(5, 'm5', {}),
      compaction(6),
      line(7, { type: 'user', message: { content: 'p'.repeat(3200) } }),
      call(8, 'm6', {}), call(9, 'm7', {}), call(10, 'm8', {}), call(11, 'm9', {}), call(12, 'm10', {}),
      call(13, 'm11', {}), call(14, 'm12', {}), call(15, 'm13', {}), call(16, 'm14', {}), call(17, 'm15', {})
    ]);

    // 1,000 tokens each: written once (1.5) and read by 5 and 10 calls (0.1 each).
    expect(usage.carryShare).toMatchObject({ hookText: 2 / 4.5, prompts: 2.5 / 4.5 });
  });

  it('charges a resumed copy, and text from before the window, only for the new calls that read it', async () => {
    const prompt = line(1, { type: 'user', message: { content: 'p'.repeat(3200) } });
    const hook = line(-60, { type: 'attachment', attachment: { type: 'hook_additional_context', content: 'h'.repeat(3200) } });
    const original = [hook, call(-59, 'old', {}), prompt, call(2, 'm1', {}), call(3, 'm2', {})];
    const usage = await report(original, [...original, ...Array.from({ length: 8 }, (_, i) => call(4, `n${i}`, {}))]);

    // Per 1,000 tokens: the prompt is written once and read by 10 calls; the hook text is only read by them.
    expect(usage.carryShare.prompts).toBeCloseTo(2.5 / 3.5);
    expect(usage.carryShare.hookText).toBeCloseTo(1 / 3.5);
  });

  it('keeps compaction summaries and host text apart from what people typed', async () => {
    const usage = await report([
      line(1, { type: 'user', isCompactSummary: true, message: { content: 's'.repeat(3200) } }),
      line(1, { type: 'user', isMeta: true, message: { content: 'm'.repeat(3200) } }),
      line(1, { type: 'user', message: { content: 'p'.repeat(6400) } })
    ]);

    expect(usage.carryShare).toMatchObject({ compactionSummaries: 0.25, otherHostText: 0.25, prompts: 0.5 });
  });

  it('does not take the placeholder of a failed request for a model call', async () => {
    const placeholder = (minute: number, id: string) => line(minute, { type: 'assistant', message: { id, model: '<synthetic>', usage: {}, content: [] } });
    const usage = await report([
      placeholder(0, 'e0'), call(1, 'm1', { read: 300_000 }), placeholder(2, 'e1'), compaction(3), placeholder(4, 'e2'), call(5, 'm2', { read: 120_000 })
    ]);

    expect(usage.calls.main).toBe(2);
    expect(usage.firstCallContext?.p50).toBe(300_000);
    expect(usage.compactions).toMatchObject({ contextBefore: { p50: 300_000 }, contextAfter: { p50: 120_000 } });
  });

  it('counts reading an unchanged file again after a compaction', async () => {
    const read = (minute: number, id: string) => [
      call(minute, `m${id}`, {}, [tool(id, 'Read', { file_path: '/repo/src/a.ts' })]), result(minute, id, 'same'.repeat(800))
    ];
    const usage = await report([...read(1, 'r1'), ...read(2, 'r2'), compaction(3), ...read(4, 'r3'), ...read(5, 'r4')]);

    expect(usage.compactions.reviewedFileShare).toBe(0.25);
  });

  it('sorts tool output into exploration and the rest', async () => {
    const usage = await report([
      call(1, 'm1', {}, [
        tool('t1', 'Bash', { command: 'cd /repo && rg -n "x" src' }),
        tool('t2', 'Bash', { command: 'npx vitest run tests/a.test.ts | tail -20' })
      ]),
      result(2, 't1', 'x'.repeat(3200)),
      result(2, 't2', 'x'.repeat(3200))
    ]);

    expect(usage.carryShare.codeExploration).toBeCloseTo(usage.carryShare.otherToolOutput);
    expect(usage.carryShare.codeExploration).toBeGreaterThan(0.4);
  });

  it('skips lines it cannot parse and reports an empty window without dividing by zero', async () => {
    const usage = await report(['not json', '{"type":"assistant"}', '']);

    expect(usage).toMatchObject({ calls: { main: 0, subagent: 0 }, firstCallContext: null, compactions: { count: 0, contextBefore: null, reviewedFileShare: null } });
  });
});
