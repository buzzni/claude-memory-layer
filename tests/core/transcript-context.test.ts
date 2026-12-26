import { describe, expect, it } from 'vitest';

import { mcpServerKey, TranscriptContext } from '../../src/core/transcript-context.js';

const START = Date.parse('2026-12-10T00:00:00.000Z');
const WINDOW = { since: START, until: START + 24 * 60 * 60_000 };
const OWN_TOOLS = ['mem-search', 'mem-details', 'mem-lesson-list'];

const at = (minute: number) => new Date(START + minute * 60_000).toISOString();
const row = (sessionId: string, minute: number, value: Record<string, unknown>) =>
  JSON.stringify({ sessionId, cwd: '/repo', timestamp: at(minute), ...value });
const attachment = (sessionId: string, minute: number, value: Record<string, unknown>) => row(sessionId, minute, { type: 'attachment', attachment: value });
const prompt = (sessionId: string, minute: number, text: string) => row(sessionId, minute, { type: 'user', message: { role: 'user', content: text } });
const tool = (name: string, input: Record<string, unknown> = {}) => ({ type: 'tool_use', id: `t-${name}`, name, input });

function call(sessionId: string, minute: number, id: string, context: { input?: number; write?: number; read?: number }, content: unknown[] = [], model = 'claude-opus') {
  return row(sessionId, minute, {
    type: 'assistant',
    message: {
      id,
      model,
      content,
      usage: {
        input_tokens: context.input ?? 0,
        cache_creation_input_tokens: context.write ?? 0,
        cache_read_input_tokens: context.read ?? 0,
        output_tokens: 10
      }
    }
  });
}

/** A conversation's start as Claude Code writes it: hook output, the listings, the instruction files, then the request. */
function start(sessionId: string, minute: number, sizes: { skills?: number; instructions?: number; tools?: string[]; mcp?: Record<string, number>; agents?: number; hook?: number; request?: number; skills_?: string[] }) {
  const text = (chars: number) => 'x'.repeat(chars);
  return [
    attachment(sessionId, minute, { type: 'hook_additional_context', hookEvent: 'SessionStart', content: [text(sizes.hook ?? 0)] }),
    attachment(sessionId, minute, { type: 'environment', snapshot: { platform: 'darwin' } }),
    attachment(sessionId, minute, {
      type: 'deferred_tools_delta',
      addedNames: sizes.tools ?? [],
      addedLines: sizes.tools ?? []
    }),
    attachment(sessionId, minute, { type: 'agent_listing_delta', addedLines: [text(sizes.agents ?? 0)] }),
    attachment(sessionId, minute, {
      type: 'mcp_instructions_delta',
      addedNames: Object.keys(sizes.mcp ?? {}),
      addedBlocks: Object.values(sizes.mcp ?? {}).map(text)
    }),
    attachment(sessionId, minute, { type: 'skill_listing', content: text(sizes.skills ?? 0), names: sizes.skills_ ?? [], skillCount: (sizes.skills_ ?? []).length }),
    attachment(sessionId, minute, { type: 'instructions', files: [{ path: '', type: 'Project', content: text(sizes.instructions ?? 0) }] }),
    attachment(sessionId, minute, { type: 'prompt_snapshot', systemPrompt: [text(100_000)] }),
    prompt(sessionId, minute, text(sizes.request ?? 0))
  ];
}

async function report(...transcripts: Array<{ sessionId: string; lines: string[]; subagent?: boolean }>) {
  const context = new TranscriptContext(WINDOW, OWN_TOOLS);
  for (const { sessionId, lines, subagent } of transcripts) await context.readTranscript(lines, { sessionId, subagent: subagent ?? false });
  return context.report();
}

describe('TranscriptContext', () => {
  it('splits the first call into the parts its attachments carry, the rest being the call less those parts', async () => {
    // 3.2 characters a token: 3,200 characters are 1,000 tokens.
    const lines = [
      ...start('s1', 1, { skills: 3200, instructions: 6400, tools: ['mcp__docs__read'.padEnd(320, 'x')], mcp: { docs: 1600 }, agents: 320, hook: 640, request: 32 }),
      call('s1', 2, 'm1', { input: 10, write: 20_000, read: 10_000 }),
      // Attachments after the first call are not part of it.
      attachment('s1', 3, { type: 'skill_listing', content: 'x'.repeat(32_000), names: [] }),
      call('s1', 4, 'm2', { read: 50_000 })
    ];
    const result = await report({ sessionId: 's1', lines });

    expect(result.conversations).toBe(1);
    expect(result.measured).toBe(1);
    expect(result.firstCallContext).toEqual({ p50: 30_010, p90: 30_010 });
    expect(result.startParts).toEqual({
      skills: 1000, instructionFiles: 2000, toolNames: 100, mcpInstructions: 500, agents: 100, hookText: 200, requests: 10,
      rest: 30_010 - 3910
    });
  });

  it('takes the median of each part over conversations, leaving out resumed copies and calls Claude Code wrote itself', async () => {
    const conversation = (sessionId: string, skills: number, context: number) => ({
      sessionId,
      lines: [
        ...start(sessionId, 1, { skills }),
        call(sessionId, 1, `${sessionId}-synthetic`, { input: 0 }, [], '<synthetic>'),
        call(sessionId, 2, `${sessionId}-m1`, { write: context })
      ]
    });
    const resumed = {
      sessionId: 'resumed',
      lines: [prompt('earlier', 0, 'copied history'), call('earlier', 0, 'old', { write: 500_000 }), ...start('resumed', 1, { skills: 32_000 }), call('resumed', 2, 'r1', { write: 900_000 })]
    };
    const result = await report(conversation('a', 3200, 10_000), conversation('b', 6400, 20_000), conversation('c', 9600, 30_000), resumed);

    expect(result.conversations).toBe(4);
    expect(result.measured).toBe(3);
    expect(result.firstCallContext?.p50).toBe(20_000);
    expect(result.startParts?.skills).toBe(2000);
    expect(result.startParts?.rest).toBe(18_000);
  });

  it('counts only conversations whose first call is in the window', async () => {
    const result = await report(
      { sessionId: 'old', lines: [...start('old', -60, { skills_: ['pdf'] }), call('old', -60, 'o1', { write: 100 }), call('old', 10, 'o2', { write: 100 })] },
      { sessionId: 'new', lines: [...start('new', 10, { skills_: ['docx'] }), call('new', 10, 'n1', { write: 100 })] }
    );

    expect(result.conversations).toBe(1);
    expect(result.skills.offered).toEqual(['docx']);
  });

  it('names the skills and MCP servers offered and never used, counting what subagents used for their conversation', async () => {
    const main = [
      ...start('s1', 1, {
        skills_: ['pdf', 'docx', 'review:code'],
        tools: ['WebFetch', 'mcp__claude_ai_Notes__search', 'mcp__slack__send', 'mcp__memory__mem-search', 'mcp__memory__mem-details'],
        mcp: { 'claude.ai Notes': 10, github: 10 }
      }),
      call('s1', 2, 'm1', { write: 100 }, [tool('Skill', { skill: 'pdf', args: '' }), tool('mcp__memory__mem-search', { query: 'q' })]),
      attachment('s1', 3, { type: 'invoked_skills', skills: [{ name: 'review:code', path: '', content: '' }] })
    ];
    const subagent = [call('s1', 4, 'a1', { write: 100 }, [tool('mcp__slack__send')])];
    const result = await report({ sessionId: 's1', lines: subagent, subagent: true }, { sessionId: 's1', lines: main });

    expect(result.skills).toEqual({ offered: ['docx', 'pdf', 'review:code'], used: ['pdf', 'review:code'], unused: ['docx'] });
    expect(result.mcpServers).toEqual({
      offered: ['claude_ai_Notes', 'github', 'memory', 'slack'],
      used: ['memory', 'slack'],
      unused: ['claude_ai_Notes', 'github']
    });
    expect(result.ownMcpTools).toEqual({ defined: 3, offered: ['mem-details', 'mem-search'], called: ['mem-search'] });
  });

  it('keeps no text: a report holds only sizes and names', async () => {
    const result = await report({
      sessionId: 's1',
      lines: [...start('s1', 1, { skills_: ['pdf'] }), prompt('s1', 1, 'SECRET-REQUEST-TEXT'), call('s1', 2, 'm1', { write: 100 })]
    });
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });

  it('turns a server name into the prefix its tools carry', () => {
    expect(mcpServerKey('claude.ai Claude Docs')).toBe('claude_ai_Claude_Docs');
    expect(mcpServerKey('claude-memory-layer')).toBe('claude-memory-layer');
  });
});
