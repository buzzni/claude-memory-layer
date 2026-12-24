import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import type { MemoryEvent } from '../../src/core/types.js';
import type { VectorStore } from '../../src/core/vector-store.js';
import {
  buildFixtureStore,
  DEFAULT_REPLAY_ARMS,
  formatReplayReport,
  RANKING_REPLAY_ARMS,
  runHookGroundingReplay,
  timeBoundEventStore,
  timeBoundVectorStore,
  type HookReplayFixture,
  type ReplayReport
} from '../../src/adapters/claude/hooks/hook-grounding-replay.js';

/**
 * Fixture mode of the hook-path grounding replay (#119): a synthetic store is
 * materialized as real SQLite/FTS5 and replayed through selectHookInjection
 * under each flag arm, without an embedder.
 */

const FIXTURE_PATH = path.join(__dirname, '../../benchmarks/replay/hook-grounding-fixture-v1.json');
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as HookReplayFixture;

const roots: string[] = [];
let storagePath: string;
let ids: Map<string, string>;
let report: ReplayReport;
let storeFingerprintBefore: string;

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cml-hook-replay-'));
  roots.push(dir);
  return dir;
}

/**
 * Content hash of the database plus every WAL byte. A read-only connection to a
 * WAL-mode database may create an empty -wal and a -shm index; neither holds data.
 */
function fingerprint(dir: string): string {
  const database = createHash('sha256').update(readFileSync(path.join(dir, 'events.sqlite'))).digest('hex');
  const walBytes = readdirSync(dir)
    .filter((name) => name.endsWith('-wal'))
    .reduce((sum, name) => sum + statSync(path.join(dir, name)).size, 0);
  return `${database}:${walBytes}`;
}

function injectedIds(arm: string, traceId: string): string[] {
  const result = report.arms.find((entry) => entry.arm === arm)!.results.find((entry) => entry.traceId === traceId)!;
  return result.injections.map((injection) => injection.id);
}

function query(arm: string, traceId: string): string {
  return report.arms.find((entry) => entry.arm === arm)!.results.find((entry) => entry.traceId === traceId)!.retrievalQuery;
}

beforeAll(async () => {
  process.env.HOME = tempDir();
  storagePath = tempDir();
  ids = await buildFixtureStore(fixture, storagePath);
  storeFingerprintBefore = fingerprint(storagePath);
  report = await runHookGroundingReplay({
    storagePath,
    projectHash: fixture.projectHash,
    semantic: 'off',
    storeLabel: fixture.name
  });
}, 60_000);

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('hook-path grounding replay (fixture mode)', () => {
  it('never injects the same memory twice in one prompt (#139)', () => {
    // Episode expansion re-added an answer the lanes had already merged; trace-r6 did so under the absolute FTS arm.
    for (const arm of report.arms) {
      for (const result of arm.results) {
        const injected = result.injections.map((injection) => injection.id);
        expect({ arm: arm.arm, traceId: result.traceId, injected })
          .toEqual({ arm: arm.arm, traceId: result.traceId, injected: [...new Set(injected)] });
      }
    }
  });

  it('replays every hook trace under each flag arm', () => {
    expect(report.turns).toBe(fixture.traces.length);
    expect(report.arms.map((arm) => arm.arm)).toEqual(DEFAULT_REPLAY_ARMS.map((arm) => arm.name));
    for (const arm of report.arms) expect(arm.results).toHaveLength(fixture.traces.length);
  });

  it('rebuilds the recorded retrieval query from the stored prompt, adherence, and previous turn', () => {
    expect(report.queryReproducedRate).toBe(1);
    expect(query('current', 'trace-r2')).toMatch(/^Previous user: How do I publish a release/);
  });

  it('keeps the previous human turn snippet across a reply to an automated notification', () => {
    expect(query('current', 'trace-r2')).toContain('Previous assistant: Push the version tag');
    expect(query('current', 'trace-r2')).not.toContain('nightly cache warmup');
  });

  it('infers the turn of a prompt too short to be stored from the previous stored turn', () => {
    expect(report.adherenceReconstructedTurns).toBe(1);
    expect(query('current', 'trace-r2b')).toMatch(/^Previous user: Why does the vector outbox drain stall/);
  });

  it('leaves out a past search for a short follow-up, which the hook no longer searches for', async () => {
    const dir = tempDir();
    const searched = fixture.traces.find((trace) => trace.traceId === 'trace-r2b')!;
    await buildFixtureStore({
      ...fixture,
      traces: [...fixture.traces, { ...searched, traceId: 'trace-short', createdAt: '2026-10-01 10:08:00', rawQueryText: 'continue' }]
    }, dir);
    const replayed = async (limit?: number) => (await runHookGroundingReplay({
      storagePath: dir, projectHash: fixture.projectHash, semantic: 'off', arms: [DEFAULT_REPLAY_ARMS[0]], limit
    })).arms[0].results.map((result) => result.traceId);

    expect(await replayed()).toEqual(fixture.traces.map((trace) => trace.traceId));
    expect(await replayed(fixture.traces.length)).toEqual(fixture.traces.map((trace) => trace.traceId));
  }, 60_000);

  it('never lets a lane see an answer written after the trace', () => {
    // Written in another session, so only the time bound can hide it at r5.
    const laterAnswer = ids.get('parallel-ledger-answer')!;
    for (const arm of report.arms) {
      expect(injectedIds(arm.arm, 'trace-r5')).not.toContain(laterAnswer);
      // Once it exists, the same answer is recalled for the follow-up question.
      expect(injectedIds(arm.arm, 'trace-r6')).toContain(laterAnswer);
    }
  });

  it('does not inject an answer back into the session that wrote it', () => {
    for (const arm of report.arms) {
      expect(injectedIds(arm.arm, 'trace-r6')).not.toContain(ids.get('r5-answer'));
    }
  });

  it('scores injections with the evaluator overlap against the later responses', () => {
    const current = report.arms[0].results.find((result) => result.traceId === 'trace-r1')!;
    expect(current.injections.map((injection) => injection.id)).toEqual([ids.get('past-release-answer')]);
    expect(current.injections[0].overlap).toBeGreaterThanOrEqual(0.3);
  });

  it('applies the query sanitizer only in its arms, on long prompts', () => {
    expect(query('current', 'trace-r3')).toBe(fixture.traces.find((trace) => trace.traceId === 'trace-r3')!.rawQueryText);
    expect(query('query-sanitizer (#125)', 'trace-r3'))
      .toBe('Why did SessionStart grounding fall after PR #55 and what did PR #57 change?');
    expect(query('query-sanitizer (#125)', 'trace-r1')).toBe(query('current', 'trace-r1'));
  });

  it('applies the absolute FTS score only in its arms', () => {
    const fts = report.arms.find((arm) => arm.arm === 'fts-absolute (#121)')!;
    expect(fts.queryChangedVsCurrent).toBe(0);
    expect(fts.selectionChangedVsCurrent).toBeGreaterThan(0);
  });

  it('restores the experiment flags after the run', async () => {
    process.env.CLAUDE_MEMORY_FTS_ABSOLUTE_SCORE_EXPERIMENT = 'false';
    delete process.env.CLAUDE_MEMORY_RETRIEVAL_QUERY_SANITIZER_EXPERIMENT;
    try {
      const unlabeled = await runHookGroundingReplay({ storagePath, projectHash: fixture.projectHash, semantic: 'off', limit: 1 });
      expect(unlabeled.storeLabel).toBe('store copy');
      expect(process.env.CLAUDE_MEMORY_FTS_ABSOLUTE_SCORE_EXPERIMENT).toBe('false');
      expect('CLAUDE_MEMORY_RETRIEVAL_QUERY_SANITIZER_EXPERIMENT' in process.env).toBe(false);
    } finally {
      delete process.env.CLAUDE_MEMORY_FTS_ABSOLUTE_SCORE_EXPERIMENT;
    }
  });

  it('only reads the store', () => {
    expect(fingerprint(storagePath)).toBe(storeFingerprintBefore);
  });

  it('reports aggregates with the counterfactual bias stated, and no content or ids', async () => {
    const markdown = formatReplayReport(report);
    // The structured report carries the same caveats, so JSON output states them too.
    expect(report.caveats.some((note) => note.startsWith('**Counterfactual bias.**'))).toBe(true);
    expect(markdown).toContain('**Counterfactual bias.**');
    expect(markdown).toContain('## Historically uninjected turns');
    for (const id of ids.values()) expect(markdown).not.toContain(id);
    for (const event of fixture.events) expect(markdown).not.toContain(event.content.split('\n')[0]);
    await expect(markdown).toMatchFileSnapshot('__snapshots__/hook-grounding-replay-fixture.md');
  });
});

describe('lesson time bound', () => {
  it('drops a lesson saved after the prompt and keeps it once it predates the prompt', async () => {
    const run = async (createdAt: string) => {
      const dir = tempDir();
      await buildFixtureStore({
        ...fixture,
        lessons: fixture.lessons!.map((lesson) => ({ ...lesson, createdAt }))
      }, dir);
      const result = await runHookGroundingReplay({
        storagePath: dir,
        projectHash: fixture.projectHash,
        semantic: 'off',
        arms: [DEFAULT_REPLAY_ARMS[0]],
        limit: 1
      });
      return result.arms[0].results[0].injections.map((injection) => injection.id);
    };

    const lessonId = fixture.lessons![0].lessonId;
    expect(await run('2026-10-01T10:02:00.000Z')).not.toContain(lessonId);
    expect(await run('2026-09-30T00:00:00.000Z')).toContain(lessonId);
  }, 60_000);
});

describe('ranking arms (T12)', () => {
  const rankingRun = async (reranker?: (query: string, docs: string[]) => Promise<number[]>) => runHookGroundingReplay({
    storagePath,
    projectHash: fixture.projectHash,
    semantic: 'off',
    arms: [DEFAULT_REPLAY_ARMS[0], ...RANKING_REPLAY_ARMS],
    reranker
  });

  it('reproduces the current selection when a ranking arm keeps the hook order', async () => {
    const check = await rankingRun(async (_query, docs) => docs.map(() => 0));
    expect(check.arms[1].arm).toBe('hook order');
    expect(check.arms[1].results.map((result) => result.injections)).toEqual(check.arms[0].results.map((result) => result.injections));
    expect(check.arms[1].selectionChangedVsCurrent).toBe(0);
  }, 60_000);

  it('reranks only turns with a budget, with the hook query, and times each call', async () => {
    const calls: Array<{ query: string; docs: number }> = [];
    // Prefer the last candidate: the opposite of the RRF order.
    const ranking = await rankingRun(async (query, docs) => {
      calls.push({ query, docs: docs.length });
      return docs.map((_, index) => index);
    });
    const [current, , rrf, reranked] = ranking.arms;
    for (const arm of [rrf, reranked]) {
      for (const result of arm.results) {
        const ids = result.injections.map((injection) => injection.id);
        expect(new Set(ids).size).toBe(ids.length);
      }
    }
    expect(calls.length).toBeGreaterThan(0);
    const queries = new Set(current.results.map((result) => result.retrievalQuery));
    for (const call of calls) expect(queries.has(call.query)).toBe(true);
    expect(reranked.rerankMs?.n).toBe(calls.length);
    expect(rrf.rerankMs).toBeUndefined();
    expect(formatReplayReport(ranking)).toContain('## Cross-encoder time per turn (ms)');
  }, 60_000);

  it('matches the rrf arm when the reranker keeps the RRF order', async () => {
    const ranking = await rankingRun(async (_query, docs) => docs.map((_, index) => -index));
    const ids = (arm: number) => ranking.arms[arm].results.map((result) => result.injections.map((injection) => injection.id));
    expect(ids(3)).toEqual(ids(2));
  }, 60_000);

  it('refuses the cross-encoder arm without a reranker', async () => {
    await expect(rankingRun()).rejects.toThrow(/needs a reranker/);
  }, 60_000);
});

describe('time-bound stores', () => {
  const asOf = new Date('2026-10-01T10:00:00.000Z');
  const at = (iso: string) => ({ timestamp: iso });

  it('over-fetches vector search by the later-event count and keeps the earlier hits in order', async () => {
    const search = vi.fn().mockResolvedValue([
      at('2026-10-01T11:00:00.000Z'),
      at('2026-09-01T00:00:00.000Z'),
      at('2026-10-01T10:00:00.000Z'),
      at('2026-09-02T00:00:00.000Z'),
      at('2026-09-03T00:00:00.000Z')
    ]);
    const bounded = timeBoundVectorStore({ search } as unknown as VectorStore, asOf, 3);
    const results = await bounded.search([0.1], { limit: 2, minScore: 0.5 });
    expect(search).toHaveBeenCalledWith([0.1], { limit: 5, minScore: 0.5 });
    expect(results.map((result) => result.timestamp)).toEqual(['2026-09-01T00:00:00.000Z', '2026-09-02T00:00:00.000Z']);
  });

  it('hides later events from recency, point, session, and keyword reads', async () => {
    const event = (id: string, iso: string) => ({ id, timestamp: new Date(iso) }) as MemoryEvent;
    const later = event('later', '2026-10-01T10:00:01.000Z');
    const earlier = event('earlier', '2026-09-30T00:00:00.000Z');
    const store = {
      getRecentEvents: vi.fn().mockResolvedValue([later, earlier]),
      getEvent: vi.fn(async (id: string) => (id === 'later' ? later : earlier)),
      getSessionEvents: vi.fn().mockResolvedValue([earlier, later]),
      keywordSearch: vi.fn().mockResolvedValue([{ event: later, rank: -9 }, { event: earlier, rank: -3 }])
    };
    const bounded = timeBoundEventStore(store as never, asOf, 1) as unknown as typeof store;

    expect(await bounded.getRecentEvents(1)).toEqual([earlier]);
    expect(store.getRecentEvents).toHaveBeenCalledWith(2, undefined);
    expect(await bounded.getEvent('later')).toBeNull();
    expect(await bounded.getSessionEvents('s')).toEqual([earlier]);
    expect(await bounded.keywordSearch('q', 1)).toEqual([{ event: earlier, rank: -3 }]);
    expect(store.keywordSearch).toHaveBeenCalledWith('q', 2, undefined);
  });

  it('keeps the session scope of a turn read (#207)', async () => {
    const earlier = { id: 'earlier', timestamp: new Date('2026-09-30T00:00:00.000Z') } as MemoryEvent;
    const store = { getEventsByTurn: vi.fn().mockResolvedValue([earlier]) };
    const bounded = timeBoundEventStore(store as never, asOf, 1) as unknown as typeof store;

    await bounded.getEventsByTurn('turn-1', { sessionId: 'session-a' });

    expect(store.getEventsByTurn).toHaveBeenCalledWith('turn-1', { sessionId: 'session-a' });
  });
});

describe('source-trust fixture', () => {
  const trustFixture = JSON.parse(readFileSync(
    path.join(__dirname, '../../benchmarks/replay/hook-grounding-source-trust-v1.json'), 'utf8'
  )) as HookReplayFixture;

  it('shows what the filter removes: tool output next to an answer, a graduated tool row and an unknown-origin row', async () => {
    const dir = tempDir();
    const trustIds = await buildFixtureStore(trustFixture, dir);
    const keyById = new Map([...trustIds].map(([key, id]) => [id, key]));
    const trustReport = await runHookGroundingReplay({
      storagePath: dir,
      projectHash: trustFixture.projectHash,
      semantic: 'off',
      arms: [DEFAULT_REPLAY_ARMS[0], DEFAULT_REPLAY_ARMS.find((arm) => arm.excludeUntrustedOrigins)!]
    });
    const injected = (armIndex: number) => Object.fromEntries(trustReport.arms[armIndex].results.map((result) => [
      result.traceId,
      result.injections.map((injection) => `${keyById.get(injection.id)}:${injection.origin}`).sort()
    ]));

    expect(injected(0)).toEqual({
      'trace-a': ['a-answer:assistant', 'a-tool:tool'],
      'trace-b': ['b-unknown:unknown'],
      'trace-c': ['c-answer:assistant', 'c-tool:tool'],
      'trace-d': ['d-answer:assistant']
    });
    // Not a subset story only: trace-b loses its injection; nothing trusted replaces it.
    expect(injected(1)).toEqual({
      'trace-a': ['a-answer:assistant'],
      'trace-b': [],
      'trace-c': ['c-answer:assistant'],
      'trace-d': ['d-answer:assistant']
    });
    // The tool row whose metadata claims agent_response never reaches an injection.
    for (const arm of trustReport.arms) {
      for (const result of arm.results) {
        expect(result.injections.map((injection) => keyById.get(injection.id))).not.toContain('d-forged');
      }
    }
  }, 60_000);
});

