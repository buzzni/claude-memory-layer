import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encode } from 'gpt-tokenizer/encoding/o200k_base';
import { generateCitationId } from '../../src/core/citation-generator.js';
import { getProjectStoragePath, hashProjectPath } from '../../src/core/registry/project-path.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import { handleToolCall } from '../../src/extensions/mcp/handlers.js';
import { shutdownMemoryServices } from '../../src/services/memory-service.js';

vi.mock('../../src/adapters/claude/hooks/semantic-daemon-client.js', async (original) => ({
  ...await original<typeof import('../../src/adapters/claude/hooks/semantic-daemon-client.js')>(),
  embedQueryWithDaemon: async () => { throw new Error('Offline benchmark'); },
  retrieveSemanticMemories: async () => []
}));

const facts = {
  region: 'Cobalt failover 복구 절차: route traffic to the violet gateway.',
  probe: 'Cobalt failover 복구 검증: check the amber health probe before routing.',
  previous: 'Marigold storage decision: use the retired bronze cluster.',
  current: 'Marigold storage decision: use the silver cluster.',
  korean: '배포 점검표 승인 절차는 담당자 두 명의 확인을 요구한다.',
  code: 'Orchid worker retry policy: set the retry window to seven seconds.',
  distractor: 'Orchid worker retry policy: historical discussion notes.',
  foreign: 'Cobalt failover 복구 foreign-raven: switch to the black gateway.'
};
type Key = keyof typeof facts;
const cases: { name: string; query: string; expected: Key[] }[] = [
  { name: 'cross-session', query: 'cobalt failover 복구', expected: ['region', 'probe'] },
  { name: 'supersession', query: 'marigold storage decision', expected: ['current'] },
  { name: 'korean', query: '배포 점검표 승인', expected: ['korean'] },
  { name: 'distractor', query: 'orchid worker retry policy', expected: ['code'] },
  { name: 'unrelated', query: 'quasarmeridian', expected: [] }
];
const secret = 'synthetic-private-cedar';
const budgets = [250, 500];
const repeats = 2;

function score(expected: string[], selected: string[], text: string, returned: number) {
  // The trace covers complete blocks in render order, not links or the
  // timeline. Independently check the citation and answer on each preview.
  const body = text.split('### Relevant Memories')[1]?.split('### ')[0] ?? '';
  const blocks = body.split(/^\d+\. \[mem:/m).slice(1, returned + 1);
  const rank = selected.findIndex(id => expected.includes(id));
  const delivered = expected.filter(id => {
    const index = selected.indexOf(id);
    const ref = generateCitationId(id);
    const block = blocks[index];
    return block?.startsWith(ref + ']') && block.split('\n').some(line =>
      line.includes(`sourceRef=mem:${ref} `) && line.includes(answers.get(id)!));
  });
  return {
    recall: selected.filter(id => expected.includes(id)).length / expected.length,
    reciprocalRank: rank < 0 ? 0 : 1 / (rank + 1),
    delivery: delivered.length / expected.length
  };
}

const answers = new Map<string, string>();
const ids = {} as Record<Key, string>;
const mean = (values: number[]) => values.reduce((sum, n) => sum + n, 0) / values.length;
const percentile = (values: number[], p: number) =>
  [...values].sort((a, b) => a - b)[Math.ceil(p * values.length) - 1];

export const registerBenchmark = (mode: 'regression' | 'comparison') => describe('multi-session MCP delivery benchmark', () => {
  let home: string;
  let projectPath: string;
  let store: SQLiteEventStore;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'cml-multisession-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CLAUDE_MEMORY_ASSET_PERMISSION_MODE', 'legacy');
    vi.stubEnv('CLAUDE_MEMORY_MCP_LOCAL_MODEL', 'false');
    vi.stubEnv('CLAUDE_MEMORY_MCP_READ_ONLY', '0');
    projectPath = join(home, 'fixture');
    const storage = getProjectStoragePath(projectPath);
    expect(storage.startsWith(home + sep)).toBe(true);
    store = new SQLiteEventStore(join(storage, 'events.sqlite'));
    for (const key of Object.keys(facts) as Key[]) {
      const path = key === 'foreign' ? join(home, 'other') : projectPath;
      const saved = await store.append({
        eventType: 'agent_response', sessionId: `session-${key}`,
        timestamp: new Date(Date.UTC(2026, 11, 31, 3, answers.size)),
        content: facts[key] + (key === 'region' ? ` <private>${secret}</private>` : ''),
        metadata: { projectPath: path, scope: { project: { hash: hashProjectPath(path) } }, source: 'hermes' }
      });
      if (!saved.success) throw new Error(saved.error);
      ids[key] = saved.eventId!;
      answers.set(ids[key], facts[key]);
    }
    await store.supersedeEvent(hashProjectPath(projectPath), ids.previous, ids.current);
  });

  afterAll(async () => {
    await shutdownMemoryServices();
    store?.close();
    vi.unstubAllEnvs();
    if (home) rmSync(home, { recursive: true, force: true });
  });

  async function measure(item: typeof cases[number], maxTokens: number, round: number) {
    const before = new Set((await store.getRecentRetrievalTraces()).map(t => t.traceId));
    const args = {
      projectPath, query: item.query, topK: 3, maxTokens, tokenEncoding: 'o200k_base',
      compression: 'safe', requestId: `multi-${maxTokens}-${item.name}-${round}`
    };
    const start = performance.now();
    const result = await handleToolCall('mem-context-pack', args);
    const latencyMs = performance.now() - start;
    expect(result.isError).not.toBe(true);
    const content = result.content[0];
    if (content?.type !== 'text') throw new Error('Expected a text context pack');
    const text = content.text;
    const fresh = (await store.getRecentRetrievalTraces()).filter(t => !before.has(t.traceId));
    expect(fresh).toHaveLength(1);
    const [trace] = fresh;
    expect(trace.triggerType).toBe('context_pack');
    const selected = trace.selectedEventIds;
    expect(selected.length).toBeLessThanOrEqual(3);
    expect(new Set(selected).size).toBe(selected.length);
    expect(text).not.toContain(secret);
    for (const key of ['foreign', 'previous'] as const) {
      expect(selected).not.toContain(ids[key]);
      expect(text).not.toContain(generateCitationId(ids[key]));
      expect(text).not.toContain(facts[key]);
    }
    const tokens = encode(text).length;
    if (mode === 'regression') expect(tokens).toBeLessThanOrEqual(maxTokens);
    const returned = trace.outcomeDiagnostics.contextPackDelivery!.returnedCount;
    expect(returned).toBeLessThanOrEqual(selected.length);
    if (mode === 'regression') for (const id of selected) {
      expect(text.split('### Follow-up Lookups')[1]).toContain(generateCitationId(id));
    }
    if (!item.expected.length) {
      expect(trace.outcomeDiagnostics.outcomeReason).toBe('no_keyword_candidates');
      expect(selected).toHaveLength(0);
      return { name: item.name, tokens, latencyMs, quality: null };
    }
    const quality = score(item.expected.map(key => ids[key]), selected, text, returned);
    if (mode === 'regression') {
      expect(quality.recall, item.name).toBe(1);
      expect(quality.delivery, item.name).toBeGreaterThanOrEqual(maxTokens === 500 ? 1 : 0.5);
    }
    return { name: item.name, tokens, latencyMs, quality };
  }

  it('does not score a missing result, a header-only hit or a timeline duplicate as delivered', () => {
    const id = ids.current;
    const ref = generateCitationId(id);
    const preview = `[sourceRef=mem:${ref} expand=mem-source-ref] ${facts.current}`;
    const text = `### Relevant Memories\n1. [mem:${ref}]\n### Recent Project Timeline\n${preview}\n### Follow-up Lookups\n${ref}`;
    expect(score([id], [], text, 0)).toEqual({ recall: 0, reciprocalRank: 0, delivery: 0 });
    expect(score([id], [id], text, 0)).toEqual({ recall: 1, reciprocalRank: 1, delivery: 0 });
    expect(score([id], [id], text, 1).delivery).toBe(0);
    const ranked = `### Relevant Memories\n1. [mem:other]\n2. [mem:${ref}]\n${preview}`;
    expect(score([id, ids.probe], [ids.distractor, id], ranked, 2))
      .toEqual({ recall: 0.5, reciprocalRank: 0.5, delivery: 0.5 });
  });

  it.each(budgets)('measures retrieval, delivery and cost at %i tokens', async maxTokens => {
    await measure(cases[0], maxTokens, -1);
    const rows = [];
    for (let round = 0; round < repeats; round++) {
      for (const item of cases) rows.push(await measure(item, maxTokens, round));
    }
    const positives = rows.flatMap(row => row.quality ? [row.quality] : []);
    const times = rows.map(row => row.latencyMs);
    const mrr = mean(positives.map(q => q.reciprocalRank));
    if (mode === 'regression') expect(mrr).toBeGreaterThanOrEqual(0.875);
    if (process.env.npm_lifecycle_event === 'benchmark:multisession' || process.env.CML_REPORT_MULTISESSION === '1') {
      process.stdout.write(JSON.stringify({
        benchmark: 'mcp-multisession/v1', maxTokens, repeats, samples: rows.length,
        overBudget: rows.filter(row => row.tokens > maxTokens).length,
        recallAt3: mean(positives.map(q => q.recall)), mrr,
        delivery: mean(positives.map(q => q.delivery)), meanTokens: mean(rows.map(row => row.tokens)),
        p50Ms: percentile(times, 0.5), p95Ms: percentile(times, 0.95), rows
      }) + '\n');
    }
  }, 30000);
});
