/**
 * What a Claude Code conversation carries before any work starts, and which of
 * the skills and MCP servers it was offered it went on to use.
 *
 * Feed it one project's transcripts; it keeps sizes and names, never text.
 * Sizes of texts are estimated from their length, so `rest`, the first-call
 * context less every part recognised, is an estimate too.
 */

import {
  blocks,
  CHARS_PER_TOKEN,
  charsOf,
  percentiles,
  record,
  SYNTHETIC_MODEL,
  type Json,
  type Percentiles
} from './transcript-economics.js';

/**
 * The parts of the first call that a transcript records as text. Everything
 * else in that call, the system prompt, the definitions of the tools that are
 * loaded, the environment and anything not recognised here, is `rest`.
 */
export const START_PARTS = ['skills', 'instructionFiles', 'toolNames', 'mcpInstructions', 'agents', 'hookText', 'requests'] as const;
export type StartPart = typeof START_PARTS[number];

export interface UseReport {
  offered: string[];
  used: string[];
  /** Offered and never used, sorted. */
  unused: string[];
}

export interface TranscriptContextReport {
  /** Conversations whose first model call is in the window. */
  conversations: number;
  /** Of those, the ones whose first call could be split: a resumed copy starts with another conversation's history. */
  measured: number;
  firstCallContext: Percentiles | null;
  /** Median estimated tokens of each part over the measured conversations; the medians do not add up to the total. */
  startParts: Record<StartPart | 'rest', number> | null;
  skills: UseReport;
  /** Named the way their tools are: `mcp__<server>__<tool>`. */
  mcpServers: UseReport;
  /** This package's own MCP tools, by name, whichever name its server was given. */
  ownMcpTools: { defined: number; offered: string[]; called: string[] };
}

interface Conversation {
  firstCall: { at: number; context: number; parts: Record<StartPart, number> } | null;
  /** Its first call carries history copied from another conversation. */
  copied: boolean;
  skillsOffered: Set<string>;
  serversOffered: Set<string>;
  /** Tool names after the server's: what the deferred tool list offered. */
  toolsOffered: Set<string>;
}

interface Use {
  skills: Set<string>;
  /** Full `mcp__<server>__<tool>` names. */
  mcpTools: Set<string>;
}

/** Claude Code names a server's tools after it with every other character made `_`. */
export function mcpServerKey(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function mcpTool(name: string): { server: string; tool: string } | null {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  return match ? { server: match[1], tool: match[2] } : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function length(values: string[]): number {
  return values.reduce((sum, value) => sum + value.length, 0);
}

function noParts(): Record<StartPart, number> {
  return Object.fromEntries(START_PARTS.map((part) => [part, 0])) as Record<StartPart, number>;
}

function median(values: number[]): number {
  return percentiles(values)?.p50 ?? 0;
}

export class TranscriptContext {
  private readonly conversations = new Map<string, Conversation>();
  /** By conversation, including its subagents, which may be read before it. */
  private readonly uses = new Map<string, Use>();

  constructor(
    private readonly window: { since: number; until: number },
    private readonly ownMcpTools: readonly string[]
  ) {}

  private useOf(sessionId: string): Use {
    let use = this.uses.get(sessionId);
    if (!use) this.uses.set(sessionId, use = { skills: new Set(), mcpTools: new Set() });
    return use;
  }

  /**
   * One transcript of conversation `sessionId`: its own, or one of its
   * subagents', which counts towards what it used and nothing else.
   */
  async readTranscript(lines: AsyncIterable<string> | Iterable<string>, options: { sessionId: string; subagent: boolean }): Promise<void> {
    const use = this.useOf(options.sessionId);
    const conversation: Conversation = {
      firstCall: null,
      copied: false,
      skillsOffered: new Set(),
      serversOffered: new Set(),
      toolsOffered: new Set()
    };
    const parts = noParts();
    const add = (part: StartPart, chars: number) => {
      if (!conversation.firstCall) parts[part] += chars;
    };

    for await (const line of lines) {
      let entry: Json;
      try {
        entry = record(JSON.parse(line));
      } catch {
        continue;
      }
      // A resumed or forked conversation starts with rows copied from another one.
      const copiedRow = !options.subagent && typeof entry.sessionId === 'string' && entry.sessionId !== options.sessionId;
      if (copiedRow) {
        if (!conversation.firstCall && (entry.type === 'user' || entry.type === 'assistant')) conversation.copied = true;
        continue;
      }
      const message = record(entry.message);

      if (entry.type === 'assistant') {
        for (const block of blocks(message.content)) {
          if (block.type !== 'tool_use') continue;
          const name = String(block.name ?? '');
          const input = record(block.input);
          const skill = typeof input.skill === 'string' ? input.skill : typeof input.command === 'string' ? input.command : '';
          if (name === 'Skill' && skill) use.skills.add(skill);
          if (mcpTool(name)) use.mcpTools.add(name);
        }
        const at = Date.parse(String(entry.timestamp ?? ''));
        if (options.subagent || conversation.firstCall || typeof message.id !== 'string' || message.model === SYNTHETIC_MODEL) continue;
        if (!Number.isFinite(at)) continue;
        const usage = record(message.usage);
        const context = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']
          .reduce((sum, key) => sum + (typeof usage[key] === 'number' ? usage[key] as number : 0), 0);
        conversation.firstCall = { at, context, parts: { ...parts } };
      } else if (entry.type === 'user') {
        if (options.subagent) continue;
        if (!blocks(message.content).some((block) => block.type === 'tool_result')) add('requests', charsOf(message.content));
      } else if (entry.type === 'attachment' && !options.subagent) {
        const attachment = record(entry.attachment);
        switch (attachment.type) {
          case 'skill_listing':
            add('skills', typeof attachment.content === 'string' ? attachment.content.length : 0);
            for (const name of strings(attachment.names)) conversation.skillsOffered.add(name);
            break;
          case 'instructions':
            add('instructionFiles', blocks(attachment.files).reduce((sum, file) => sum + charsOf(file.content) + String(file.path ?? '').length, 0));
            break;
          case 'deferred_tools_delta':
            add('toolNames', length(strings(attachment.addedLines)));
            for (const name of strings(attachment.addedNames)) {
              const tool = mcpTool(name);
              if (!tool) continue;
              conversation.serversOffered.add(tool.server);
              conversation.toolsOffered.add(tool.tool);
            }
            break;
          case 'mcp_instructions_delta':
            add('mcpInstructions', length(strings(attachment.addedBlocks)));
            for (const name of strings(attachment.addedNames)) conversation.serversOffered.add(mcpServerKey(name));
            break;
          case 'agent_listing_delta':
            add('agents', length(strings(attachment.addedLines)));
            break;
          case 'hook_additional_context': {
            const content = attachment.content;
            add('hookText', Array.isArray(content) ? length(content.map(String)) : charsOf(content));
            break;
          }
          case 'invoked_skills':
            // Put back after a compaction, or loaded by a slash command rather than the Skill tool.
            for (const skill of blocks(attachment.skills)) if (typeof skill.name === 'string') use.skills.add(skill.name);
            break;
        }
      }
    }
    if (!options.subagent) this.conversations.set(options.sessionId, conversation);
  }

  report(): TranscriptContextReport {
    const inWindow = [...this.conversations.entries()].filter(([, conversation]) =>
      conversation.firstCall && conversation.firstCall.at >= this.window.since && conversation.firstCall.at < this.window.until);
    const measured = inWindow.map(([, conversation]) => conversation).filter((conversation) => !conversation.copied && conversation.firstCall!.context > 0);

    const skills = { offered: new Set<string>(), used: new Set<string>() };
    const servers = { offered: new Set<string>(), used: new Set<string>() };
    const ownOffered = new Set<string>();
    const ownCalled = new Set<string>();
    const own = new Set(this.ownMcpTools);
    for (const [sessionId, conversation] of inWindow) {
      for (const name of conversation.skillsOffered) skills.offered.add(name);
      for (const name of conversation.serversOffered) servers.offered.add(name);
      for (const tool of conversation.toolsOffered) if (own.has(tool)) ownOffered.add(tool);
      const use = this.uses.get(sessionId);
      for (const name of use?.skills ?? []) skills.used.add(name);
      for (const name of use?.mcpTools ?? []) {
        const tool = mcpTool(name)!;
        servers.used.add(tool.server);
        if (own.has(tool.tool)) ownCalled.add(tool.tool);
      }
    }

    const tokens = (chars: number) => chars / CHARS_PER_TOKEN;
    const startParts = measured.length === 0 ? null : {
      ...Object.fromEntries(START_PARTS.map((part) => [part, median(measured.map((conversation) => tokens(conversation.firstCall!.parts[part])))])),
      rest: median(measured.map(({ firstCall }) =>
        Math.max(0, firstCall!.context - START_PARTS.reduce((sum, part) => sum + tokens(firstCall!.parts[part]), 0))))
    } as Record<StartPart | 'rest', number>;

    const useReport = ({ offered, used }: { offered: Set<string>; used: Set<string> }): UseReport => ({
      offered: [...offered].sort(),
      used: [...used].sort(),
      unused: [...offered].filter((name) => !used.has(name)).sort()
    });
    return {
      conversations: inWindow.length,
      measured: measured.length,
      firstCallContext: percentiles(measured.map((conversation) => conversation.firstCall!.context)),
      startParts,
      skills: useReport(skills),
      mcpServers: useReport(servers),
      ownMcpTools: { defined: this.ownMcpTools.length, offered: [...ownOffered].sort(), called: [...ownCalled].sort() }
    };
  }
}
