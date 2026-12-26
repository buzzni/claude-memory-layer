/**
 * Where the tokens of Claude Code conversations go, from their transcripts.
 *
 * Feed it transcripts one at a time; it keeps numbers and ids, never text.
 * Costs are relative: tokens weighted by the price ratio to one input token.
 * Sizes of texts are estimated from their length, so compare them with each
 * other rather than with the billed token counts.
 */

import * as path from 'node:path';

/** Price relative to an input token: cache write (5 min, 1 h), cache read, output. */
const PRICE = { input: 1, write5m: 1.25, write1h: 2, read: 0.1, output: 5 };
/** Mixed Korean, English and code. */
export const CHARS_PER_TOKEN = 3.2;
/** An image costs about as much as this many characters. */
const IMAGE_CHARS = 6000;
/** Text enters the context through a cache write, at a price between the two. */
const ENTRY_PRICE = 1.5;
/** Tool results after a compaction that count as finding the way back. */
const RESULTS_AFTER_COMPACTION = 20;

export const CARRY_SOURCES = [
  'codeExploration', 'otherToolOutput', 'startAttachments', 'otherHostText', 'hookText', 'compactionSummaries', 'prompts',
  'assistantText', 'toolCalls'
] as const;
export type CarrySource = typeof CARRY_SOURCES[number];

/** Skill, agent, tool and instruction listings: loaded before any work starts. */
const START_ATTACHMENTS = new Set([
  'skill_listing', 'instructions', 'deferred_tools_delta', 'mcp_instructions_delta', 'agent_listing_delta'
]);
const OTHER_ATTACHMENTS = new Set(['file', 'edited_text_file', 'queued_command', 'invoked_skills', 'task_status']);

/** Written by Claude Code itself when a request fails or is interrupted; no model was called. */
export const SYNTHETIC_MODEL = '<synthetic>';

const RUNS_CHECKS = /\b(?:vitest|jest|pytest|playwright|tsc|eslint|xcodebuild|gradlew|gh|glab)\b|\b(?:npm|pnpm|yarn)\b.*\b(?:test|build|lint|typecheck)\b/;
const EXPLORES = /\b(?:git|rg|grep|find|fd|ls|cat|sed|head|tail|awk|nl)\b/;
const VIEWS_FILES = /\b(?:cat|sed -n|head|tail|awk|nl|rg|grep|git show|git diff)\b/;
const FILE_IN_COMMAND = /(?<![\w=])(?:\/|\.\/|[\w@.\-[\]()]+\/)[\w@.\-/[\]()]*\.(?:tsx?|jsx?|mjs|cjs|mts|py|md|json|ya?ml|css|html|sh|sql|prisma|swift|kt|java|toml|go|rs)\b/g;
const SCRATCH_FILE = /\/(?:scratchpad|tmp)\//;

export interface Percentiles { p50: number; p90: number }

export interface TranscriptEconomicsReport {
  /** Conversations with a model call in the window; subagents are not conversations. */
  conversations: number;
  calls: { main: number; subagent: number };
  /** Tokens weighted by price, in input-token equivalents. */
  weightedTokens: { main: number; subagent: number };
  costShare: { input: number; cacheWrite: number; cacheRead: number; output: number };
  firstCallContext: Percentiles | null;
  mainCallContext: Percentiles | null;
  /** Main conversations only, except the reviewed share, which covers every agent. */
  compactions: {
    count: number;
    contextBefore: Percentiles | null;
    contextAfter: Percentiles | null;
    /** Estimated tokens of Read and Bash output in the first 20 tool results. */
    explorationAfter: Percentiles | null;
    /** Of the tokens spent viewing files, the share spent on files the same agent saw before a compaction. */
    reviewedFileShare: number | null;
  };
  /** Share of the cost of entering the context and being read again by each later call of the window. */
  carryShare: Record<CarrySource, number>;
  /** The compaction measures again, for the transcripts read with each `group`. */
  groups: Record<string, GroupCompactions>;
}

export interface GroupCompactions {
  conversations: number;
  compactions: number;
  explorationAfter: Percentiles | null;
  reviewedFileShare: number | null;
}

interface GroupTotals { conversations: number; compactions: number; explorationAfter: number[]; viewedTokens: number; reviewedTokens: number }

interface Call { input: number; write5m: number; write1h: number; read: number; output: number; subagent: boolean }
interface ToolCall { name: string; command: string; files: string[] }
interface CarriedText { source: CarrySource; tokens: number; entered: boolean; callsBefore: number }

export type Json = Record<string, unknown>;

export function record(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
}

export function blocks(content: unknown): Json[] {
  return Array.isArray(content) ? content.map(record) : [];
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function charsOf(content: unknown): number {
  if (typeof content === 'string') return content.length;
  return blocks(content).reduce((sum, block) => sum + (
    typeof block.text === 'string' ? block.text.length : block.type === 'image' ? IMAGE_CHARS : JSON.stringify(block).length
  ), 0);
}

function contextOf(call: Call): number {
  return call.input + call.write5m + call.write1h + call.read;
}

export function percentiles(values: number[]): Percentiles | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (share: number) => Math.round(sorted[Math.floor(sorted.length * share)]);
  return { p50: at(0.5), p90: at(0.9) };
}

function shares<K extends string>(totals: Record<K, number>): Record<K, number> {
  const sum = Object.values<number>(totals).reduce((a, b) => a + b, 0);
  return Object.fromEntries(Object.entries<number>(totals).map(([key, value]) => [key, sum > 0 ? value / sum : 0])) as Record<K, number>;
}

function toolCall(block: Json, cwd: string): ToolCall {
  const input = record(block.input);
  const name = String(block.name ?? '');
  const command = name === 'Bash' && typeof input.command === 'string' ? input.command : '';
  const named = name === 'Read' && typeof input.file_path === 'string'
    ? [input.file_path]
    : VIEWS_FILES.test(command) ? command.match(FILE_IN_COMMAND) ?? [] : [];
  const files = [...new Set(named.map((file) => path.resolve(cwd, file)))].filter((file) => !SCRATCH_FILE.test(file));
  return { name, command, files };
}

function outputSource(call: ToolCall | undefined): CarrySource {
  if (!call) return 'otherToolOutput';
  if (['Read', 'Grep', 'Glob'].includes(call.name)) return 'codeExploration';
  return EXPLORES.test(call.command) && !RUNS_CHECKS.test(call.command) ? 'codeExploration' : 'otherToolOutput';
}

export class TranscriptEconomics {
  private readonly calls = new Map<string, Call>();
  /** Lines and tool results already counted: a resumed conversation repeats them in a new file. */
  private readonly seen = new Set<string>();
  private readonly carry = Object.fromEntries(CARRY_SOURCES.map((source) => [source, 0])) as Record<CarrySource, number>;
  private readonly firstContexts: number[] = [];
  private readonly contextsBefore: number[] = [];
  private readonly contextsAfter: number[] = [];
  private readonly explorationAfter: number[] = [];
  private compactions = 0;
  private conversations = 0;
  private viewedTokens = 0;
  private reviewedTokens = 0;
  private readonly groups = new Map<string, GroupTotals>();

  constructor(private readonly window: { since: number; until: number }) {}

  async readTranscript(lines: AsyncIterable<string> | Iterable<string>, options: { subagent: boolean; group?: string }): Promise<void> {
    const group = options.group === undefined ? undefined : this.groupTotals(options.group);
    const ownCalls = new Set<string>();
    const tools = new Map<string, ToolCall>();
    const lastSeenIn = new Map<string, number>();
    let carried: CarriedText[] = [];
    /** Calls of this window that no other transcript has: what a resumed copy repeats is not charged twice. */
    let newCalls = 0;
    let segment = 0;
    let lastContext: number | null = null;
    let awaitingFirstCall = false;
    let active = false;
    let afterCompaction: { results: number; tokens: number } | null = null;

    const inWindow = (at: number) => at >= this.window.since && at < this.window.until;
    const add = (source: CarrySource, chars: number, entered: boolean) => {
      if (chars > 0) carried.push({ source, tokens: chars / CHARS_PER_TOKEN, entered, callsBefore: newCalls });
    };
    const closeSegment = () => {
      for (const text of carried) {
        this.carry[text.source] += text.tokens * ((text.entered ? ENTRY_PRICE : 0) + PRICE.read * (newCalls - text.callsBefore));
      }
      carried = [];
      if (afterCompaction) {
        this.explorationAfter.push(afterCompaction.tokens);
        group?.explorationAfter.push(afterCompaction.tokens);
      }
      afterCompaction = null;
    };

    for await (const line of lines) {
      let entry: Json;
      try {
        entry = record(JSON.parse(line));
      } catch {
        continue;
      }
      const at = Date.parse(String(entry.timestamp ?? ''));
      if (!Number.isFinite(at)) continue;
      const lineId = typeof entry.uuid === 'string' ? entry.uuid : '';
      const repeated = lineId !== '' && this.seen.has(lineId);
      if (lineId) this.seen.add(lineId);
      const entered = !repeated && inWindow(at);
      const cwd = typeof entry.cwd === 'string' ? entry.cwd : '/';
      const message = record(entry.message);

      if (entry.type === 'assistant' && typeof message.id === 'string' && message.model !== SYNTHETIC_MODEL) {
        const usage = record(message.usage);
        const write1h = count(record(usage.cache_creation).ephemeral_1h_input_tokens);
        const call: Call = {
          input: count(usage.input_tokens),
          write5m: Math.max(0, count(usage.cache_creation_input_tokens) - write1h),
          write1h,
          read: count(usage.cache_read_input_tokens),
          output: count(usage.output_tokens),
          subagent: options.subagent
        };
        if (!ownCalls.has(message.id)) {
          const isNew = inWindow(at) && !this.calls.has(message.id);
          if (isNew) newCalls += 1;
          if (isNew && ownCalls.size === 0 && !options.subagent) this.firstContexts.push(contextOf(call));
          if (awaitingFirstCall) this.contextsAfter.push(contextOf(call));
          awaitingFirstCall = false;
          ownCalls.add(message.id);
        }
        lastContext = contextOf(call);
        // A call is written once per content block; the last one has its full output.
        const known = this.calls.get(message.id);
        if (inWindow(at) && (!known || call.output > known.output)) this.calls.set(message.id, call);
        active ||= inWindow(at);
        for (const block of blocks(message.content)) {
          if (block.type === 'tool_use') tools.set(String(block.id), toolCall(block, cwd));
          if (block.type === 'tool_use') add('toolCalls', JSON.stringify(block.input ?? {}).length, entered);
          else if (block.type === 'text') add('assistantText', charsOf([block]), entered);
        }
      } else if (entry.type === 'user') {
        const results = blocks(message.content).filter((block) => block.type === 'tool_result');
        if (results.length === 0) {
          add(entry.isCompactSummary ? 'compactionSummaries' : entry.isMeta ? 'otherHostText' : 'prompts', charsOf(message.content), entered);
        }
        for (const result of results) {
          const call = tools.get(String(result.tool_use_id));
          const chars = charsOf(result.content);
          const tokens = chars / CHARS_PER_TOKEN;
          const resultId = `result:${String(result.tool_use_id)}`;
          const counted = this.seen.has(resultId);
          this.seen.add(resultId);
          add(outputSource(call), chars, !counted && inWindow(at));

          if (afterCompaction && afterCompaction.results < RESULTS_AFTER_COMPACTION) {
            afterCompaction.results += 1;
            if (call?.name === 'Read' || call?.name === 'Bash') afterCompaction.tokens += tokens;
          }
          if (!call || call.files.length === 0) continue;
          const reviewed = call.files.every((file) => lastSeenIn.has(file))
            && call.files.some((file) => lastSeenIn.get(file)! < segment);
          for (const file of call.files) lastSeenIn.set(file, segment);
          if (counted || !inWindow(at)) continue;
          this.viewedTokens += tokens;
          if (reviewed) this.reviewedTokens += tokens;
          if (group) {
            group.viewedTokens += tokens;
            if (reviewed) group.reviewedTokens += tokens;
          }
        }
      } else if (entry.type === 'attachment') {
        const attachment = record(entry.attachment);
        const kind = String(attachment.type);
        if (kind === 'hook_additional_context') {
          const content = attachment.content;
          add('hookText', Array.isArray(content) ? content.reduce<number>((sum, item) => sum + String(item).length, 0) : charsOf(content), entered);
        } else if (START_ATTACHMENTS.has(kind)) {
          add('startAttachments', JSON.stringify(attachment).length, entered);
        } else if (OTHER_ATTACHMENTS.has(kind)) {
          add('otherHostText', JSON.stringify(attachment).length, entered);
        }
      } else if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
        closeSegment();
        segment += 1;
        if (repeated || !inWindow(at) || options.subagent) continue;
        this.compactions += 1;
        if (group) group.compactions += 1;
        afterCompaction = { results: 0, tokens: 0 };
        awaitingFirstCall = true;
        if (lastContext !== null) this.contextsBefore.push(lastContext);
      }
    }
    closeSegment();
    if (active && !options.subagent) {
      this.conversations += 1;
      if (group) group.conversations += 1;
    }
  }

  private groupTotals(name: string): GroupTotals {
    let totals = this.groups.get(name);
    if (!totals) {
      totals = { conversations: 0, compactions: 0, explorationAfter: [], viewedTokens: 0, reviewedTokens: 0 };
      this.groups.set(name, totals);
    }
    return totals;
  }

  report(): TranscriptEconomicsReport {
    const calls = [...this.calls.values()];
    const cost = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
    const weightedTokens = { main: 0, subagent: 0 };
    for (const call of calls) {
      const cacheWrite = call.write5m * PRICE.write5m + call.write1h * PRICE.write1h;
      cost.input += call.input * PRICE.input;
      cost.cacheWrite += cacheWrite;
      cost.cacheRead += call.read * PRICE.read;
      cost.output += call.output * PRICE.output;
      weightedTokens[call.subagent ? 'subagent' : 'main'] += call.input * PRICE.input + cacheWrite + call.read * PRICE.read + call.output * PRICE.output;
    }
    const main = calls.filter((call) => !call.subagent);
    return {
      conversations: this.conversations,
      calls: { main: main.length, subagent: calls.length - main.length },
      weightedTokens: { main: Math.round(weightedTokens.main), subagent: Math.round(weightedTokens.subagent) },
      costShare: shares(cost),
      firstCallContext: percentiles(this.firstContexts),
      mainCallContext: percentiles(main.map(contextOf)),
      compactions: {
        count: this.compactions,
        contextBefore: percentiles(this.contextsBefore),
        contextAfter: percentiles(this.contextsAfter),
        explorationAfter: percentiles(this.explorationAfter),
        reviewedFileShare: this.viewedTokens > 0 ? this.reviewedTokens / this.viewedTokens : null
      },
      carryShare: shares(this.carry),
      groups: Object.fromEntries([...this.groups].map(([name, totals]) => [name, {
        conversations: totals.conversations,
        compactions: totals.compactions,
        explorationAfter: percentiles(totals.explorationAfter),
        reviewedFileShare: totals.viewedTokens > 0 ? totals.reviewedTokens / totals.viewedTokens : null
      }]))
    };
  }
}
