import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vm from 'node:vm';

const mocks = vi.hoisted(() => {
  const service = {
    initialize: vi.fn(),
    shutdown: vi.fn(),
    getRecentEvents: vi.fn(),
    getEventsAfter: vi.fn(),
    getHelpfulnessStats: vi.fn(),
    getRecentRetrievalTraces: vi.fn(),
    getRetrievalTraceStats: vi.fn(),
    getUsefulnessHistory: vi.fn(),
    getUsefulnessAggregateV2: vi.fn(),
  };

  return {
    service,
    getServiceFromQuery: vi.fn(() => service),
    getLightweightServiceFromQuery: vi.fn(() => service),
  };
});

vi.mock('../../src/apps/server/api/utils.js', () => ({
  getServiceFromQuery: mocks.getServiceFromQuery,
  getDiagnosticsServiceFromQuery: mocks.getLightweightServiceFromQuery,
  getLightweightServiceFromQuery: mocks.getLightweightServiceFromQuery,
}));

vi.mock('../../src/services/memory-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/memory-service.js')>();
  return {
    ...actual,
    getMemoryServiceForProject: vi.fn(() => mocks.service),
  };
});

const { statsRouter } = await import('../../src/server/api/stats.js');

function createApp() {
  const app = new Hono();
  app.route('/api/stats', statsRouter);
  return app;
}

function event(id: string, eventType: string, timestamp: string, metadata: Record<string, unknown> = {}) {
  return {
    id,
    eventType,
    sessionId: `session-${id}`,
    timestamp: new Date(timestamp),
    content: `${eventType} ${id}`,
    metadata,
  };
}

class TestElement {
  innerHTML = '';
  textContent = '';
  className = '';
  style: Record<string, string> = {};
  classList = { add() {}, remove() {}, toggle() {} };
}

function loadOverviewWithElements(elements: Record<string, TestElement>, files = ['state.js', 'views.js', 'overview.js']) {
  const dashboardDir = join(process.cwd(), 'src/apps/dashboard/assets/js');
  const source = files
    .map(file => readFileSync(join(dashboardDir, file), 'utf-8'))
    .join('\n');
  const context = {
    console,
    URL,
    ApexCharts: function () { return { render() {}, destroy() {} }; },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    window: { location: { origin: 'http://localhost:37777' } },
    document: {
      addEventListener() {},
      getElementById(id: string) { return elements[id] ?? null; },
      querySelectorAll() { return []; },
      querySelector() { return null; },
    },
  };

  const usefulnessHooks = files.includes('usefulness.js')
    ? ', renderUsefulnessHistory, updateOverviewUsefulnessStrip, updateRetrievalTelemetryUI, applyUsefulnessWindowResponse'
    : '';
  vm.runInNewContext(
    `${source}\n;globalThis.__dashboardTestHooks = { state, updateMemoryUsefulnessUI, updateRetrievalTraceUI, updateKpiCardsUI, updateOverviewActivityUI${usefulnessHooks} };`,
    context
  );
  return (context as unknown as { __dashboardTestHooks: {
    state: Record<string, any>;
    updateMemoryUsefulnessUI: () => void;
    updateRetrievalTraceUI: () => void;
    updateKpiCardsUI: () => void;
    updateOverviewActivityUI: () => void;
    renderUsefulnessHistory: () => void;
    updateOverviewUsefulnessStrip: () => void;
    updateRetrievalTelemetryUI: () => void;
    applyUsefulnessWindowResponse: (payload: Record<string, unknown> | null) => void;
  }}).__dashboardTestHooks;
}

describe('dashboard memory usefulness stats', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-08T12:00:00.000Z'));
    mocks.service.initialize.mockReset().mockResolvedValue(undefined);
    mocks.service.shutdown.mockReset().mockResolvedValue(undefined);
    // /usefulness now fetches only the window via getEventsAfter, so the store
    // (here mocked) already excludes out-of-window events like the old prompt.
    mocks.service.getRecentEvents.mockReset().mockResolvedValue([]);
    mocks.service.getEventsAfter.mockReset().mockResolvedValue([
      event('p1', 'user_prompt', '2026-05-08T10:00:00.000Z', { adherence: { checked: true, reason: 'memory_context' } }),
      event('p2', 'user_prompt', '2026-05-08T11:00:00.000Z', { adherence: { checked: false, reason: 'simple_task' } }),
      event('p3', 'user_prompt', '2026-05-07T11:00:00.000Z'),
    ]);
    mocks.service.getHelpfulnessStats.mockReset().mockResolvedValue({
      avgScore: 0.8,
      totalEvaluated: 4,
      totalRetrievals: 5,
      helpful: 3,
      neutral: 1,
      unhelpful: 0,
      contentEvaluated: 3,
      avgContentOverlap: 0.6,
      groundedCount: 2,
    });
    mocks.service.getRecentRetrievalTraces.mockReset().mockResolvedValue([
      {
        traceId: 't1',
        rawQueryText: '응 다음 단계 진행',
        queryText: 'Previous user: implement retrieval\nCurrent user: 응 다음 단계 진행',
        queryRewriteKind: 'follow-up-context',
        candidateCount: 5,
        selectedCount: 2,
        candidateEventIds: [],
        selectedEventIds: [],
        candidateDetails: [],
        selectedDetails: [],
        fallbackTrace: [],
        createdAt: new Date('2026-05-08T10:10:00.000Z')
      },
      {
        traceId: 't2',
        rawQueryText: 'self contained query',
        queryText: 'self contained query',
        queryRewriteKind: 'none',
        candidateCount: 3,
        selectedCount: 0,
        candidateEventIds: [],
        selectedEventIds: [],
        candidateDetails: [],
        selectedDetails: [],
        fallbackTrace: [],
        createdAt: new Date('2026-05-07T10:10:00.000Z')
      },
      { traceId: 'old-trace', rawQueryText: 'old', queryText: 'old', queryRewriteKind: 'none', candidateCount: 10, selectedCount: 10, candidateEventIds: [], selectedEventIds: [], candidateDetails: [], selectedDetails: [], fallbackTrace: [], createdAt: new Date('2026-04-01T00:00:00.000Z') },
    ]);
    mocks.service.getRetrievalTraceStats.mockReset().mockResolvedValue({
      totalQueries: 2,
      avgCandidateCount: 4,
      avgSelectedCount: 1,
      selectionRate: 0.25,
      rewrittenQueries: 1,
      rewriteRate: 0.5,
      rewrittenQueriesWithSelection: 1,
      rawQueriesWithSelection: 0,
      rewrittenSelectionRate: 1,
      rawSelectionRate: 0,
      avgSelectedCountForRewrittenQueries: 2,
      avgSelectedCountForRawQueries: 0,
    });
    mocks.service.getUsefulnessAggregateV2.mockReset().mockResolvedValue({
      eligible: 4,
      selected: 4,
      delivered: 3,
      evidenceEvaluated: 2,
      evidenceGrounded: 1,
      referencesEligible: 1,
      referencesNavigated: 1,
      taskOutcomesEvaluated: 1,
      taskOutcomesSuccessful: 1,
      explicitPositive: 0,
      explicitNegative: 0,
      unknown: 8,
      unknownByDimension: { delivery: 1, adoption: 1, taskOutcome: 3, reaskOutcome: 0, explicitFeedback: 4 },
      rates: {
        selectionYield: { numerator: 4, denominator: 4, unknown: 0, value: 1 },
        deliveryRate: { numerator: 3, denominator: 3, unknown: 1, value: 1 },
        evidenceGrounding: { numerator: 1, denominator: 2, unknown: 0, value: 0.5 },
        referenceNavigation: { numerator: 1, denominator: 1, unknown: 0, value: 1 },
        taskSuccess: { numerator: 1, denominator: 1, unknown: 3, value: 1 },
        explicitPositive: { numerator: 0, denominator: 0, unknown: 4, value: null }
      },
      sampleState: 'insufficient_sample',
      minimumSample: 20,
      evaluatorVersion: 'v2',
      excludesSessionStart: true,
      window: { since: '2026-05-01T12:00:00.000Z', until: null }
    });
    mocks.getServiceFromQuery.mockClear();
    mocks.getLightweightServiceFromQuery.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns a numeric usefulness summary from helpfulness, adherence, and retrieval traces', async () => {
    const res = await createApp().request('/api/stats/usefulness?window=7d&project=abc12345');

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.window).toBe('7d');
    expect(body.usefulnessV2).toMatchObject({ evaluatorVersion: 'v2', sampleState: 'insufficient_sample' });
    expect(body.score).toEqual({ value: 64, label: 'good', confidence: 1 });
    expect(body.generatedAt).toBe('2026-05-08T12:00:00.000Z');
    expect(body.metrics).toMatchObject({
      avgHelpfulnessScore: 0.8,
      contentGroundingRate: 0.6,
      groundedRecallRate: 0.6667,
      usefulRecallRate: 0.75,
      memoryHitRate: 0.3333,
      retrievalUsageRate: 0.6667,
      queryYieldRate: 0.5,
      evaluationCoverage: 0.8,
      retrievalsPerPrompt: 0.6667,
      avgCandidatesPerQuery: 4,
      avgSelectedPerQuery: 1,
      selectionRate: 0.25,
      queryRewriteRate: 0.5,
      rewrittenQueryYieldRate: 1,
      rawQueryYieldRate: 0,
      avgSelectedPerRewrittenQuery: 2,
      avgSelectedPerRawQuery: 0,
    });
    expect(body.counts).toMatchObject({
      promptCount: 3,
      memoryCheckedPrompts: 1,
      retrievalQueries: 2,
      queriesWithSelected: 1,
      rewrittenQueries: 1,
      rawQueries: 1,
      rewrittenQueriesWithSelected: 1,
      rawQueriesWithSelected: 0,
      helpful: 3,
      neutral: 1,
      unhelpful: 0,
      totalEvaluated: 4,
      totalRetrievals: 5,
      contentEvaluated: 3,
      groundedCount: 2,
    });
    expect(body.components.map((c: any) => c.key)).toEqual([
      'avgHelpfulnessScore',
      'contentGroundingRate',
      'usefulRecallRate',
      'memoryHitRate',
      'retrievalUsageRate',
      'queryYieldRate',
    ]);
    expect(body.diagnostics.map((d: any) => d.key)).toEqual([
      'low-memory-hit-rate',
      'low-query-yield-rate',
    ]);
    expect(body.diagnostics[0]).toMatchObject({
      severity: 'warn',
      metric: 'memoryHitRate',
      value: 0.3333,
      target: 0.5,
    });
    expect(body.diagnostics[0].detail).toContain('1 of 3 prompts');
    expect(body.diagnostics[0].action).toContain('adherence triggers');
    expect(body.limits).toEqual({
      eventsLimit: 3,
      tracesLimit: 5000,
      eventWindowTruncated: false,
      traceWindowTruncated: false,
    });
    expect(JSON.stringify(body)).not.toContain('user_prompt p1');
    expect(JSON.stringify(body)).not.toContain('Previous user: implement retrieval');
    expect(JSON.stringify(body)).not.toContain('응 다음 단계 진행');
    expect(JSON.stringify(body)).not.toContain('self contained query');
    expect(mocks.service.getHelpfulnessStats).toHaveBeenCalledWith(new Date('2026-05-01T12:00:00.000Z'));
    expect(mocks.getLightweightServiceFromQuery).toHaveBeenCalledTimes(1);
    expect(mocks.getServiceFromQuery).not.toHaveBeenCalled();
    expect(mocks.service.shutdown).toHaveBeenCalledTimes(1);
  });

  it('leaves short follow-ups, which are not searched on purpose, out of the memory check rate', async () => {
    mocks.service.getEventsAfter.mockResolvedValue([
      event('p1', 'user_prompt', '2026-05-08T10:00:00.000Z', { adherence: { checked: true, reason: 'first-turn' } }),
      event('p2', 'user_prompt', '2026-05-08T11:00:00.000Z', { adherence: { checked: false, reason: 'short-follow-up' } }),
    ]);

    const body = await (await createApp().request('/api/stats/usefulness?window=7d&project=abc12345')).json();

    expect(body.metrics.memoryHitRate).toBe(1);
    expect(body.counts.promptCount).toBe(1);
  });

  it('distinguishes no telemetry from available telemetry with a zero score', async () => {
    mocks.service.getHelpfulnessStats.mockResolvedValue({
      avgScore: 0,
      totalEvaluated: 0,
      totalRetrievals: 0,
      helpful: 0,
      neutral: 0,
      unhelpful: 0,
    });

    mocks.service.getEventsAfter.mockResolvedValue([event('p-zero', 'user_prompt', '2026-05-08T10:00:00.000Z')]);
    mocks.service.getRecentRetrievalTraces.mockResolvedValue([]);
    const zeroRes = await createApp().request('/api/stats/usefulness?window=24h');
    const zeroBody = await zeroRes.json();
    expect(zeroBody.score).toEqual({ value: null, label: 'unknown', confidence: 0.3, status: 'insufficient-data' });

    mocks.service.getEventsAfter.mockResolvedValue([]);
    mocks.service.getRecentRetrievalTraces.mockResolvedValue([]);
    const emptyRes = await createApp().request('/api/stats/usefulness?window=24h');
    const emptyBody = await emptyRes.json();
    expect(emptyBody.score).toEqual({ value: null, label: 'unknown', confidence: 0, status: 'insufficient-data' });
  });

  it('returns per-question evidence history without rewritten query text', async () => {
    mocks.service.getUsefulnessHistory.mockReset().mockResolvedValue([
      {
        traceId: 'trace-1',
        kind: 'query',
        sessionId: 's1',
        question: 'how do I deploy this project?',
        queryText: 'PRIVATE_REWRITTEN_QUERY_SHOULD_NOT_LEAK',
        strategy: 'hybrid',
        confidence: 'high',
        candidateCount: 3,
        selectedCount: 1,
        createdAt: new Date('2026-05-08T10:10:00.000Z'),
        memories: [
          {
            eventId: 'mem-1',
            eventType: 'agent_response',
            summary: 'The deploy port is 37777…',
            retrievalScore: 0.9,
            helpfulnessScore: 0.82,
            contentOverlapScore: 0.7,
            evidence: [
              {
                memorySnippet: 'The deploy port is 37777',
                responseSnippet: 'the deploy port is 37777',
                responseEventId: 'resp-1',
                similarity: 1,
                matchType: 'exact'
              }
            ],
            measuredAt: '2026-05-08 10:20:00',
            source: 'user_prompt'
          }
        ]
      }
    ]);

    const res = await createApp().request('/api/stats/usefulness-history?limit=10');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]).toMatchObject({
      traceId: 'trace-1',
      kind: 'query',
      question: 'how do I deploy this project?',
      selectedCount: 1,
    });
    expect(body.entries[0]).not.toHaveProperty('queryText');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_REWRITTEN_QUERY_SHOULD_NOT_LEAK');
    expect(body.entries[0].memories[0]).toMatchObject({
      eventId: 'mem-1',
      helpfulnessScore: 0.82,
      contentOverlapScore: 0.7,
    });
    expect(body.entries[0].memories[0].evidence[0].matchType).toBe('exact');
    expect(mocks.service.getUsefulnessHistory).toHaveBeenCalledWith({
      limit: 10,
      offset: 0,
      sessionId: undefined,
      withSelectionsOnly: false,
    });
  });

  it('keeps the v1 usefulness response available when additive v2 aggregation fails', async () => {
    mocks.service.getUsefulnessAggregateV2.mockRejectedValueOnce(new Error('v2 table unavailable'));

    const res = await createApp().request('/api/stats/usefulness?window=7d&project=abc12345');
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.score).toEqual({ value: 64, label: 'good', confidence: 1 });
    expect(body.usefulnessV2).toMatchObject({
      eligible: 0,
      selected: 0,
      sampleState: 'insufficient_sample',
      minimumSample: 20,
      // Default evaluator is the delivery-evidence generation; v2 rows assumed
      // delivery and are reported separately.
      evaluatorVersion: 'v3'
    });
    expect(body.usefulnessV2.window.since).toBe('2026-05-01T12:00:00.000Z');
  });

  it('returns a generic error when usefulness calculation fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.service.getEventsAfter.mockRejectedValue(new Error('/Users/example/private-store failed'));

    const res = await createApp().request('/api/stats/usefulness?window=7d');
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body).toEqual({ error: 'Unable to calculate memory usefulness statistics' });
    expect(JSON.stringify(body)).not.toContain('/Users/example/private-store');
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('exposes only validated context pack counts, keeping missing measurements distinct from zero', async () => {
    const cases = [0, 1, 2, 3, -1, 1.5, '1', undefined, 1];
    mocks.service.getRecentRetrievalTraces.mockReset().mockResolvedValue(cases.map((returnedCount, i) => ({
      traceId: String(i), createdAt: new Date(), selectedCount: 2,
      triggerType: i === cases.length - 1 ? 'search' : 'context_pack',
      outcomeDiagnostics: { contextPackDelivery: { returnedCount, secret: 'PRIVATE_EXTRA' }, raw: 'PRIVATE_EXTRA' }
    })));
    const response = await createApp().request('/api/stats/retrieval-traces');
    const body = await response.json();
    expect(body.traces.map((t: { returnedCount: unknown }) => t.returnedCount))
      .toEqual([0, 1, 2, null, null, null, null, null, null]);
    expect(JSON.stringify(body)).not.toContain('PRIVATE_EXTRA');
  });

  it('does not serialize raw query text and normalizes rewrite kind in retrieval trace API', async () => {
    mocks.service.getRecentRetrievalTraces.mockReset().mockResolvedValue([
      {
        traceId: 'trace-private',
        rawQueryText: 'PRIVATE_RAW_PROMPT_SHOULD_NOT_LEAK',
        queryText: 'PRIVATE_EFFECTIVE_QUERY_SHOULD_NOT_LEAK',
        queryRewriteKind: ' surprise-kind ',
        strategy: 'PRIVATE_TRACE_STRATEGY_LABEL_SHOULD_NOT_LEAK',
        candidateCount: 1,
        selectedCount: 0,
        candidateEventIds: ['candidate-1'],
        selectedEventIds: [],
        candidateDetails: [],
        selectedDetails: [],
        fallbackTrace: [],
        createdAt: new Date('2026-05-08T10:10:00.000Z')
      },
      {
        traceId: 'trace-rewritten',
        rawQueryText: 'PRIVATE_REWRITE_RAW_SHOULD_NOT_LEAK',
        queryText: 'PRIVATE_REWRITE_EFFECTIVE_QUERY_SHOULD_NOT_LEAK',
        queryRewriteKind: ' INTENT-REWRITE ',
        strategy: 'deep',
        candidateCount: 2,
        selectedCount: 1,
        candidateEventIds: ['candidate-2', 'candidate-3'],
        selectedEventIds: ['candidate-2'],
        candidateDetails: [],
        selectedDetails: [],
        fallbackTrace: [],
        createdAt: new Date('2026-05-08T10:20:00.000Z')
      }
    ]);

    const res = await createApp().request('/api/stats/retrieval-traces?limit=10');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.traces[0]).toMatchObject({
      traceId: 'trace-private',
      queryRewriteKind: 'none',
      rewritten: false,
      strategy: 'unknown',
    });
    expect(body.traces[1]).toMatchObject({
      traceId: 'trace-rewritten',
      queryRewriteKind: 'intent-rewrite',
      rewritten: true,
    });
    expect(body.traces[0]).not.toHaveProperty('rawQueryText');
    expect(body.traces[0]).not.toHaveProperty('queryText');
    expect(body.traces[1]).not.toHaveProperty('rawQueryText');
    expect(body.traces[1]).not.toHaveProperty('queryText');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_RAW_PROMPT_SHOULD_NOT_LEAK');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_EFFECTIVE_QUERY_SHOULD_NOT_LEAK');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_REWRITE_RAW_SHOULD_NOT_LEAK');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_REWRITE_EFFECTIVE_QUERY_SHOULD_NOT_LEAK');
  });


  it('returns aggregate retrieval strategy breakdown without raw query text', async () => {
    mocks.service.getRetrievalTraceStats.mockReset().mockResolvedValue({
      totalQueries: 3,
      avgCandidateCount: 2,
      avgSelectedCount: 0.67,
      selectionRate: 0.3333,
      rewrittenQueries: 2,
      rewriteRate: 0.6667,
      rewrittenQueriesWithSelection: 2,
      rawQueriesWithSelection: 0,
      rewrittenSelectionRate: 1,
      rawSelectionRate: 0,
      avgSelectedCountForRewrittenQueries: 1,
      avgSelectedCountForRawQueries: 0,
      strategyBreakdown: [
        {
          strategy: 'mcp-context-pack',
          totalQueries: 2,
          queriesWithSelection: 1,
          rewrittenQueries: 1,
          rewriteRate: 0.5,
          totalCandidateCount: 5,
          totalSelectedCount: 1,
          avgCandidateCount: 2.5,
          avgSelectedCount: 0.5,
          selectionRate: 0.2,
          queryYieldRate: 0.5,
          rawQueryText: 'PRIVATE_STRATEGY_QUERY_SHOULD_NOT_LEAK'
        },
        {
          strategy: 'session-start-hook',
          totalQueries: 1,
          queriesWithSelection: 1,
          rewrittenQueries: 1,
          rewriteRate: 1,
          totalCandidateCount: 1,
          totalSelectedCount: 1,
          avgCandidateCount: 1,
          avgSelectedCount: 1,
          selectionRate: 1,
          queryYieldRate: 1,
          queryText: 'PRIVATE_STRATEGY_EFFECTIVE_QUERY_SHOULD_NOT_LEAK'
        },
        {
          strategy: 'PRIVATE_STRATEGY_LABEL_SHOULD_NOT_LEAK',
          totalQueries: 1,
          queriesWithSelection: 1,
          rewrittenQueries: 0,
          rewriteRate: 0,
          totalCandidateCount: 2,
          totalSelectedCount: 1,
          avgCandidateCount: 2,
          avgSelectedCount: 1,
          selectionRate: 0.5,
          queryYieldRate: 1
        },
        {
          strategy: 'PRIVATE_SECOND_STRATEGY_LABEL_SHOULD_NOT_LEAK',
          totalQueries: 2,
          queriesWithSelection: 1,
          rewrittenQueries: 1,
          rewriteRate: 0.5,
          totalCandidateCount: 3,
          totalSelectedCount: 1,
          avgCandidateCount: 1.5,
          avgSelectedCount: 0.5,
          selectionRate: 0.3333,
          queryYieldRate: 0.5
        }
      ]
    });

    const res = await createApp().request('/api/stats/retrieval-traces?limit=10');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.stats.strategyBreakdown).toEqual([
      expect.objectContaining({ strategy: 'mcp-context-pack', totalQueries: 2, totalCandidateCount: 5, totalSelectedCount: 1, queryYieldRate: 0.5 }),
      expect.objectContaining({ strategy: 'session-start-hook', totalQueries: 1, totalCandidateCount: 1, totalSelectedCount: 1, queryYieldRate: 1 }),
      expect.objectContaining({ strategy: 'unknown', totalQueries: 3, queriesWithSelection: 2, rewrittenQueries: 1, totalCandidateCount: 5, totalSelectedCount: 2 })
    ]);
    const unknownStrategy = body.stats.strategyBreakdown.find((row: any) => row.strategy === 'unknown');
    expect(unknownStrategy.avgCandidateCount).toBeCloseTo(5 / 3, 4);
    expect(unknownStrategy.avgSelectedCount).toBeCloseTo(2 / 3, 4);
    expect(unknownStrategy.rewriteRate).toBeCloseTo(1 / 3, 4);
    expect(unknownStrategy.selectionRate).toBeCloseTo(2 / 5, 4);
    expect(unknownStrategy.queryYieldRate).toBeCloseTo(2 / 3, 4);
    expect(body.stats.strategyBreakdown[0]).not.toHaveProperty('rawQueryText');
    expect(body.stats.strategyBreakdown[1]).not.toHaveProperty('queryText');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_STRATEGY_QUERY_SHOULD_NOT_LEAK');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_STRATEGY_EFFECTIVE_QUERY_SHOULD_NOT_LEAK');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_STRATEGY_LABEL_SHOULD_NOT_LEAK');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_SECOND_STRATEGY_LABEL_SHOULD_NOT_LEAK');
  });

  it('returns a privacy-safe bad retrieval review queue with prioritized failure reasons', async () => {
    mocks.service.getRecentRetrievalTraces.mockReset().mockResolvedValue([
      {
        traceId: 'trace-rewrite-empty',
        rawQueryText: 'PRIVATE_REWRITE_RAW_SHOULD_NOT_LEAK',
        queryText: 'PRIVATE_REWRITE_EFFECTIVE_QUERY_SHOULD_NOT_LEAK',
        queryRewriteKind: 'follow-up-context',
        strategy: 'hybrid',
        candidateCount: 4,
        selectedCount: 0,
        candidateEventIds: ['candidate-a', 'candidate-b'],
        selectedEventIds: [],
        candidateDetails: [{ eventId: 'candidate-a', score: 0.8, semanticScore: 0.7, lexicalScore: 0.1, recencyScore: 0.2 }],
        selectedDetails: [],
        fallbackTrace: [],
        createdAt: new Date('2026-05-08T10:30:00.000Z')
      },
      {
        traceId: 'trace-empty-candidates',
        rawQueryText: 'PRIVATE_EMPTY_RAW_SHOULD_NOT_LEAK',
        queryText: 'PRIVATE_EMPTY_EFFECTIVE_QUERY_SHOULD_NOT_LEAK',
        queryRewriteKind: 'none',
        strategy: 'auto',
        candidateCount: 0,
        selectedCount: 0,
        candidateEventIds: [],
        selectedEventIds: [],
        candidateDetails: [],
        selectedDetails: [],
        fallbackTrace: [],
        createdAt: new Date('2026-05-08T10:20:00.000Z')
      },
      {
        traceId: 'trace-healthy',
        rawQueryText: 'PRIVATE_HEALTHY_RAW_SHOULD_NOT_LEAK',
        queryText: 'PRIVATE_HEALTHY_EFFECTIVE_QUERY_SHOULD_NOT_LEAK',
        queryRewriteKind: 'intent-rewrite',
        strategy: 'deep',
        candidateCount: 5,
        selectedCount: 2,
        candidateEventIds: ['candidate-ok'],
        selectedEventIds: ['candidate-ok'],
        candidateDetails: [],
        selectedDetails: [],
        fallbackTrace: [],
        createdAt: new Date('2026-05-08T10:10:00.000Z')
      }
    ]);

    const res = await createApp().request('/api/stats/retrieval-review-queue?limit=2');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.summary).toMatchObject({
      totalTraces: 3,
      reviewItems: 2,
      candidateNoSelection: 0,
      emptyCandidateSet: 1,
      rewrittenNoSelection: 1,
    });
    expect(body.items).toHaveLength(2);
    expect(body.items[0]).toMatchObject({
      traceId: 'trace-rewrite-empty',
      reason: 'rewritten-query-no-selection',
      severity: 'warn',
      queryRewriteKind: 'follow-up-context',
      candidateCount: 4,
      selectedCount: 0,
      rewritten: true,
    });
    expect(body.items[0].title).toContain('Rewritten query selected no memories');
    expect(body.items[0].action).toContain('rerank');
    expect(body.items[1]).toMatchObject({
      traceId: 'trace-empty-candidates',
      reason: 'empty-candidate-set',
      severity: 'info',
      queryRewriteKind: 'none',
      candidateCount: 0,
      selectedCount: 0,
      rewritten: false,
    });
    expect(body.items[0]).not.toHaveProperty('rawQueryText');
    expect(body.items[0]).not.toHaveProperty('queryText');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_REWRITE_RAW_SHOULD_NOT_LEAK');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_REWRITE_EFFECTIVE_QUERY_SHOULD_NOT_LEAK');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_EMPTY_RAW_SHOULD_NOT_LEAK');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_EMPTY_EFFECTIVE_QUERY_SHOULD_NOT_LEAK');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_HEALTHY_RAW_SHOULD_NOT_LEAK');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_HEALTHY_EFFECTIVE_QUERY_SHOULD_NOT_LEAK');
  });

  it('returns a generic error when the retrieval review queue fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.service.getRecentRetrievalTraces.mockReset().mockRejectedValue(new Error('/Users/private/retrieval-store PRIVATE_EXCEPTION_SHOULD_NOT_LEAK'));

    const res = await createApp().request('/api/stats/retrieval-review-queue?limit=2');
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body).toMatchObject({
      summary: {
        totalTraces: 0,
        reviewItems: 0,
        returnedItems: 0,
        candidateNoSelection: 0,
        emptyCandidateSet: 0,
        rewrittenNoSelection: 0,
        lowSelectionRate: 0,
      },
      items: [],
      error: 'Unable to build retrieval review queue',
    });
    expect(JSON.stringify(body)).not.toContain('/Users/private/retrieval-store');
    expect(JSON.stringify(body)).not.toContain('PRIVATE_EXCEPTION_SHOULD_NOT_LEAK');
    expect(errorSpy).toHaveBeenCalled();
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain('/Users/private/retrieval-store');
    expect(logged).not.toContain('PRIVATE_EXCEPTION_SHOULD_NOT_LEAK');
    errorSpy.mockRestore();
  });

  it('renders a privacy-safe retrieval review queue in the overview dashboard', () => {
    const elements = {
      'retrieval-trace-summary': new TestElement(),
      'retrieval-trace-list': new TestElement(),
      'retrieval-review-summary': new TestElement(),
      'retrieval-review-list': new TestElement(),
    };
    const hooks = loadOverviewWithElements(elements);
    hooks.state.retrievalTraces = {
      stats: { totalQueries: 2, avgCandidateCount: 4, avgSelectedCount: 1, selectionRate: 0.25, rewriteRate: 0.5 },
      traces: [],
    };
    hooks.state.retrievalReviewQueue = {
      summary: { reviewItems: 1, rewrittenNoSelection: 1, candidateNoSelection: 1, emptyCandidateSet: 0 },
      items: [
        {
          traceId: 'trace-rewrite-empty',
          reason: 'rewritten-query-no-selection',
          severity: 'warn',
          title: 'Rewritten query selected no memories',
          detail: '4 candidates were found but no memory was selected.',
          action: 'Review rerank thresholds.',
          queryRewriteKind: 'follow-up-context',
          candidateCount: 4,
          selectedCount: 0,
          strategy: 'PRIVATE_UI_REVIEW_STRATEGY_LABEL_SHOULD_NOT_LEAK',
          createdAt: '2026-05-08T10:30:00.000Z',
          rawQueryText: 'PRIVATE_UI_RAW_SHOULD_NOT_LEAK',
          queryText: 'PRIVATE_UI_EFFECTIVE_QUERY_SHOULD_NOT_LEAK',
        }
      ],
    };

    hooks.updateRetrievalTraceUI();

    expect(elements['retrieval-review-summary'].innerHTML).toContain('<strong>1</strong> review items');
    expect(elements['retrieval-review-summary'].innerHTML).toContain('rewritten no-selection');
    expect(elements['retrieval-review-list'].innerHTML).toContain('trace-rewrite');
    expect(elements['retrieval-review-list'].innerHTML).toContain('Rewritten query selected no memories');
    expect(elements['retrieval-review-list'].innerHTML).toContain('Review rerank thresholds');
    expect(elements['retrieval-review-list'].innerHTML).toContain('strategy=unknown');
    expect(elements['retrieval-review-list'].innerHTML).not.toContain('PRIVATE_UI_REVIEW_STRATEGY_LABEL_SHOULD_NOT_LEAK');
    expect(elements['retrieval-review-list'].innerHTML).not.toContain('PRIVATE_UI_RAW_SHOULD_NOT_LEAK');
    expect(elements['retrieval-review-list'].innerHTML).not.toContain('PRIVATE_UI_EFFECTIVE_QUERY_SHOULD_NOT_LEAK');
  });


  it('renders retrieval strategy breakdown including context-pack usage in the overview dashboard', () => {
    const elements = {
      'retrieval-trace-summary': new TestElement(),
      'retrieval-trace-list': new TestElement(),
      'retrieval-review-summary': new TestElement(),
      'retrieval-review-list': new TestElement(),
    };
    const hooks = loadOverviewWithElements(elements);
    hooks.state.retrievalTraces = {
      stats: {
        totalQueries: 3,
        avgCandidateCount: 2,
        avgSelectedCount: 0.67,
        selectionRate: 0.3333,
        rewriteRate: 0.6667,
        strategyBreakdown: [
          { strategy: 'mcp-context-pack', totalQueries: 2, queriesWithSelection: 1, totalCandidateCount: 5, totalSelectedCount: 1, queryYieldRate: 0.5, selectionRate: 0.2 },
          { strategy: 'session-start-hook', totalQueries: 1, queriesWithSelection: 1, totalCandidateCount: 1, totalSelectedCount: 1, queryYieldRate: 1, selectionRate: 1 },
          { strategy: 'PRIVATE_STRATEGY_LABEL_SHOULD_NOT_LEAK', totalQueries: 1, queriesWithSelection: 1, totalCandidateCount: 2, totalSelectedCount: 1, queryYieldRate: 1, selectionRate: 0.5 }
        ]
      },
      traces: [
        {
          traceId: 'trace-ui-private-strategy',
          strategy: 'PRIVATE_UI_TRACE_STRATEGY_LABEL_SHOULD_NOT_LEAK',
          confidence: 'high',
          candidateCount: 2,
          selectedCount: 1,
          queryRewriteKind: 'none',
          selectedEventIds: ['selected-ui-event'],
          candidateEventIds: ['candidate-ui-event'],
          rawQueryText: 'PRIVATE_UI_TRACE_RAW_SHOULD_NOT_LEAK',
          queryText: 'PRIVATE_UI_TRACE_EFFECTIVE_SHOULD_NOT_LEAK',
          createdAt: '2026-05-08T10:31:00.000Z',
        }
      ],
    };
    hooks.state.retrievalReviewQueue = {
      summary: { reviewItems: 0, rewrittenNoSelection: 0, candidateNoSelection: 0, emptyCandidateSet: 0 },
      items: [],
    };

    hooks.updateRetrievalTraceUI();

    expect(elements['retrieval-trace-summary'].innerHTML).toContain('mcp-context-pack');
    expect(elements['retrieval-trace-summary'].innerHTML).toContain('2 queries');
    expect(elements['retrieval-trace-summary'].innerHTML).toContain('50.0% yield');
    expect(elements['retrieval-trace-summary'].innerHTML).toContain('session-start-hook');
    expect(elements['retrieval-trace-summary'].innerHTML).toContain('100.0% yield');
    expect(elements['retrieval-trace-summary'].innerHTML).toContain('unknown');
    expect(elements['retrieval-trace-summary'].innerHTML).not.toContain('PRIVATE_STRATEGY_LABEL_SHOULD_NOT_LEAK');
    expect(elements['retrieval-trace-list'].innerHTML).toContain('strategy=unknown');
    expect(elements['retrieval-trace-list'].innerHTML).not.toContain('PRIVATE_UI_TRACE_STRATEGY_LABEL_SHOULD_NOT_LEAK');
    expect(elements['retrieval-trace-list'].innerHTML).not.toContain('PRIVATE_UI_TRACE_RAW_SHOULD_NOT_LEAK');
    expect(elements['retrieval-trace-list'].innerHTML).not.toContain('PRIVATE_UI_TRACE_EFFECTIVE_SHOULD_NOT_LEAK');
  });

  it('renders a generic retrieval review queue error state without leaking error text', () => {
    const elements = {
      'retrieval-trace-summary': new TestElement(),
      'retrieval-trace-list': new TestElement(),
      'retrieval-review-summary': new TestElement(),
      'retrieval-review-list': new TestElement(),
    };
    const hooks = loadOverviewWithElements(elements);
    hooks.state.retrievalTraces = {
      stats: { totalQueries: 1, avgCandidateCount: 0, avgSelectedCount: 0, selectionRate: 0, rewriteRate: 0 },
      traces: [],
    };
    hooks.state.retrievalReviewQueue = {
      error: '/Users/private/retrieval-store PRIVATE_DASHBOARD_ERROR_SHOULD_NOT_LEAK',
      summary: { reviewItems: 0, rewrittenNoSelection: 0, candidateNoSelection: 0, emptyCandidateSet: 0 },
      items: [],
    };

    hooks.updateRetrievalTraceUI();

    expect(elements['retrieval-review-summary'].innerHTML).toContain('temporarily unavailable');
    expect(elements['retrieval-review-list'].innerHTML).toContain('Unable to load bad retrieval cases');
    expect(elements['retrieval-review-summary'].innerHTML).not.toContain('/Users/private/retrieval-store');
    expect(elements['retrieval-review-list'].innerHTML).not.toContain('PRIVATE_DASHBOARD_ERROR_SHOULD_NOT_LEAK');
  });

  it('renders the evidence history with question, grounding, and answer snippets', () => {
    const elements = {
      'usefulness-history-list': new TestElement(),
    };
    const hooks = loadOverviewWithElements(elements, ['state.js', 'views.js', 'overview.js', 'usefulness.js']);

    hooks.state.usefulnessHistory = [
      {
        traceId: 'trace-1',
        kind: 'query',
        sessionId: 'session-abcdef123456',
        question: 'how do I deploy this project?',
        strategy: 'hybrid',
        confidence: 'high',
        candidateCount: 3,
        selectedCount: 1,
        createdAt: '2026-05-08T10:10:00.000Z',
        memories: [
          {
            eventId: 'mem-1',
            eventType: 'agent_response',
            summary: 'The deploy port is 37777…',
            retrievalScore: 0.9,
            helpfulnessScore: 0.82,
            contentOverlapScore: 0.7,
            evidence: [
              {
                memorySnippet: 'The deploy port is 37777',
                responseSnippet: 'the deploy port is 37777 <script>alert(1)</script>',
                responseEventId: 'resp-1',
                similarity: 1,
                matchType: 'exact'
              }
            ],
            measuredAt: '2026-05-08 10:20:00',
            source: 'user_prompt'
          }
        ]
      },
      {
        traceId: 'trace-untracked',
        kind: 'query',
        sessionId: 'session-2',
        question: 'untracked automatic query',
        strategy: 'auto',
        confidence: 'high',
        candidateCount: 4,
        selectedCount: 2,
        createdAt: '2026-05-08T09:00:00.000Z',
        memories: []
      }
    ];

    hooks.renderUsefulnessHistory();

    const html = elements['usefulness-history-list'].innerHTML;
    expect(html).toContain('how do I deploy this project?');
    expect(html).toContain('1 used in answer');
    expect(html).toContain('grounding 70%');
    expect(html).toContain('82%');
    expect(html).toContain('The deploy port is 37777');
    // Evidence snippets must be HTML-escaped.
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    // Selected-but-untracked traces explain themselves instead of claiming nothing was injected.
    expect(html).toContain('2 memories were selected, but per-memory tracking is unavailable');
  });

  it('renders evidence grounding and reference navigation with separate denominators', () => {
    const elements = { 'retrieval-telemetry-summary': new TestElement() };
    const hooks = loadOverviewWithElements(elements, ['state.js', 'views.js', 'overview.js', 'usefulness.js']);
    hooks.state.retrievalTelemetry = {
      deliveries: {
        byPresentation: [
          { presentationMode: 'evidence', deliveredItemCount: 8 },
          { presentationMode: 'reference', deliveredItemCount: 5 },
          { presentationMode: 'core', deliveredItemCount: 2 }
        ]
      },
      evidenceGrounding: { evaluatedDeliveries: 8, groundedDeliveries: 4, groundingRate: 0.5 },
      referenceNavigation: { eligibleTraces: 4, navigatedTraces: 3, navigationRate: 0.75, ambiguousOpenCount: 1 }
    };

    hooks.updateRetrievalTelemetryUI();

    const html = elements['retrieval-telemetry-summary'].innerHTML;
    expect(html).toContain('8</strong> evidence items');
    expect(html).toContain('50.0%</strong> grounded (4/8)');
    expect(html).toContain('5</strong> reference items');
    expect(html).toContain('75.0%</strong> navigated (3/4 traces)');
    expect(html).toContain('2</strong> core items');
    expect(html).toContain('1 ambiguous opens');
  });

  it('does not label reference delivery unhelpful from missing content overlap', () => {
    const elements = { 'usefulness-history-list': new TestElement() };
    const hooks = loadOverviewWithElements(elements, ['state.js', 'views.js', 'overview.js', 'usefulness.js']);
    hooks.state.usefulnessHistory = [{
      traceId: 'reference-trace',
      kind: 'session_start',
      sessionId: 'session-reference',
      question: 'Session start',
      presentationMode: 'reference',
      selectedCount: 1,
      createdAt: '2026-05-08T10:10:00.000Z',
      memories: [{
        eventId: 'memory-reference',
        summary: 'A navigation hint',
        helpfulnessScore: 0.5,
        contentOverlapScore: null,
        presentationMode: 'reference',
        evidence: []
      }]
    }];

    hooks.renderUsefulnessHistory();

    const html = elements['usefulness-history-list'].innerHTML;
    expect(html).toContain('reference navigation measured separately');
    expect(html).toContain('>reference</span>');
    expect(html).not.toContain('not reused in answer');
    expect(html).not.toContain('grounding 0%');
  });

  it('renders v2 funnel denominators and n/a for unmeasured outcomes', () => {
    const elements = { 'retrieval-telemetry-summary': new TestElement() };
    const hooks = loadOverviewWithElements(elements, ['state.js', 'views.js', 'overview.js', 'usefulness.js']);
    hooks.state.retrievalTelemetry = null;
    hooks.state.memoryUsefulness = {
      usefulnessV2: {
        evaluatorVersion: 'v2',
        sampleState: 'insufficient_sample',
        rates: {
          selectionYield: { numerator: 3, denominator: 4, unknown: 0, value: 0.75 },
          deliveryRate: { numerator: 2, denominator: 3, unknown: 1, value: 0.6667 },
          evidenceGrounding: { numerator: 1, denominator: 2, unknown: 1, value: 0.5 },
          referenceNavigation: { numerator: 0, denominator: 0, unknown: 2, value: null },
          taskSuccess: { numerator: 0, denominator: 0, unknown: 4, value: null },
          explicitPositive: { numerator: 0, denominator: 0, unknown: 4, value: null }
        }
      }
    };

    hooks.updateRetrievalTelemetryUI();
    const html = elements['retrieval-telemetry-summary'].innerHTML;
    expect(html).toContain('75.0% (3/4, 0 unknown)');
    expect(html).toContain('Evidence grounding');
    expect(html).toContain('n/a (0 measured, 2 unknown)');
    expect(html).toContain('Task success</strong> n/a');
    expect(html).toContain('Evaluator v2 · insufficient sample');
    expect(html).not.toContain('Task success</strong> 0.0%');
  });

  it('reports session_start and tool-triggered evidence beside the prompt metric, never inside it', () => {
    const elements = { 'retrieval-telemetry-summary': new TestElement() };
    const hooks = loadOverviewWithElements(elements, ['state.js', 'views.js', 'overview.js', 'usefulness.js']);
    hooks.state.retrievalTelemetry = null;
    hooks.state.memoryUsefulness = {
      usefulnessV2: {
        evaluatorVersion: 'v3',
        sampleState: 'sufficient',
        evidenceGroundingScope: 'evidence/user_prompt',
        // Headline: prompt-triggered evidence only.
        evidenceEvaluated: 10,
        evidenceGrounded: 2,
        // Every non-session_start trigger, i.e. prompt + explicit search.
        evidenceAllTriggers: { evaluated: 14, grounded: 3, unknown: 1 },
        rates: {
          selectionYield: { numerator: 3, denominator: 4, unknown: 0, value: 0.75 },
          deliveryRate: { numerator: 2, denominator: 3, unknown: 1, value: 0.6667 },
          evidenceGrounding: { numerator: 2, denominator: 10, unknown: 1, value: 0.2 },
          referenceNavigation: { numerator: 0, denominator: 0, unknown: 0, value: null },
          taskSuccess: { numerator: 0, denominator: 0, unknown: 0, value: null },
          explicitPositive: { numerator: 0, denominator: 0, unknown: 0, value: null }
        }
      },
      usefulnessAllTriggers: {
        // Same population plus session_start.
        evidenceAllTriggers: { evaluated: 20, grounded: 4, unknown: 3 }
      }
    };

    hooks.updateRetrievalTelemetryUI();
    const html = elements['retrieval-telemetry-summary'].innerHTML;
    expect(html).toContain('Evidence grounding (evidence/user_prompt)');
    expect(html).toContain('20.0% (2/10, 1 unknown)');
    // session_start: 20 - 14 evaluated, 4 - 3 grounded.
    expect(html).toContain('session_start (separate)</strong> 16.7% grounded (1/6)');
    // explicit search / context pack: 14 - 10 evaluated, 3 - 2 grounded.
    expect(html).toContain('other triggers (search / context pack)</strong> 25.0% grounded (1/4)');
  });

  it('refreshes the v2 funnel when the usefulness window response changes', () => {
    const elements = {
      'retrieval-telemetry-summary': new TestElement(),
      'memory-usefulness-score': new TestElement(),
      'memory-usefulness-label': new TestElement(),
      'memory-usefulness-confidence': new TestElement(),
      'memory-usefulness-components': new TestElement(),
      'memory-usefulness-diagnostics': new TestElement()
    };
    const hooks = loadOverviewWithElements(elements, ['state.js', 'views.js', 'overview.js', 'usefulness.js']);
    hooks.state.retrievalTelemetry = null;

    hooks.applyUsefulnessWindowResponse({
      window: '30d',
      score: { value: null, label: 'unknown', confidence: 0, status: 'insufficient-data' },
      components: [],
      diagnostics: [],
      usefulnessV2: {
        evaluatorVersion: 'v2',
        sampleState: 'sufficient',
        rates: {
          selectionYield: { numerator: 9, denominator: 10, unknown: 0, value: 0.9 },
          deliveryRate: { numerator: 8, denominator: 9, unknown: 1, value: 0.8889 },
          evidenceGrounding: { numerator: 6, denominator: 8, unknown: 1, value: 0.75 },
          referenceNavigation: { numerator: 0, denominator: 0, unknown: 0, value: null },
          taskSuccess: { numerator: 0, denominator: 0, unknown: 0, value: null },
          explicitPositive: { numerator: 0, denominator: 0, unknown: 0, value: null }
        }
      }
    });

    const html = elements['retrieval-telemetry-summary'].innerHTML;
    expect(html).toContain('90.0% (9/10, 0 unknown)');
    expect(html).toContain('Evaluator v2 · sufficient sample');
  });

  it('renders the overview usefulness strip from the usefulness payload', () => {
    const elements = {
      'overview-usefulness-score': new TestElement(),
      'overview-usefulness-note': new TestElement(),
      'overview-usefulness-metrics': new TestElement(),
    };
    const hooks = loadOverviewWithElements(elements, ['state.js', 'views.js', 'overview.js', 'usefulness.js']);

    hooks.state.memoryUsefulness = {
      window: '7d',
      score: { value: 71.5, label: 'good', confidence: 0.9 },
      metrics: { avgHelpfulnessScore: 0.8, contentGroundingRate: 0.55, memoryHitRate: 0.6 },
      counts: { retrievalQueries: 42 },
      diagnostics: [],
    };

    hooks.updateOverviewUsefulnessStrip();

    expect(elements['overview-usefulness-score'].textContent).toBe('71.5');
    expect(elements['overview-usefulness-score'].className).toContain('score-good');
    expect(elements['overview-usefulness-metrics'].innerHTML).toContain('55%');
    expect(elements['overview-usefulness-metrics'].innerHTML).toContain('42');
    expect(elements['overview-usefulness-note'].textContent).toContain('good');
  });

  it('renders insufficient outcome evidence without a misleading numeric score', () => {
    const elements = {
      'overview-usefulness-score': new TestElement(),
      'overview-usefulness-note': new TestElement(),
      'overview-usefulness-metrics': new TestElement(),
    };
    const hooks = loadOverviewWithElements(elements, ['state.js', 'views.js', 'overview.js', 'usefulness.js']);

    hooks.state.memoryUsefulness = {
      window: '7d',
      score: { value: null, label: 'unknown', confidence: 0.4, status: 'insufficient-data' },
      metrics: { memoryHitRate: 1, retrievalUsageRate: 1 },
      counts: { retrievalQueries: 4, totalEvaluated: 0 },
      diagnostics: [],
    };

    hooks.updateOverviewUsefulnessStrip();

    expect(elements['overview-usefulness-score'].textContent).toBe('-');
    expect(elements['overview-usefulness-score'].className).toContain('score-unknown');
    expect(elements['overview-usefulness-note'].textContent).toContain('Insufficient outcome evidence');
    expect(elements['overview-usefulness-metrics'].innerHTML).toContain('<strong>n/a</strong> helpfulness');
    expect(elements['overview-usefulness-metrics'].innerHTML).toContain('<strong>n/a</strong> grounding');
  });

  it('renders unevaluated Useful Recall KPI as unavailable instead of zero percent', () => {
    const elements = {
      'kpi-useful-recall': new TestElement(),
      'kpi-useful-recall-delta': new TestElement(),
      'kpi-completion-turns': new TestElement(),
      'kpi-rework-rate': new TestElement(),
      'kpi-failure-rate': new TestElement(),
      'kpi-completion-turns-delta': new TestElement(),
      'kpi-rework-rate-delta': new TestElement(),
      'kpi-failure-rate-delta': new TestElement(),
      'kpi-alerts': new TestElement(),
    };
    const hooks = loadOverviewWithElements(elements);
    hooks.state.kpi = {
      metrics: { usefulRecallRate: 0, avgCompletionTurns: 1, reworkRate: 0, postChangeFailureRate: 0 },
      deltas: { usefulRecallRate: null, avgCompletionTurns: 0, reworkRate: 0, postChangeFailureRate: 0 },
      availability: { usefulRecallRate: { currentAvailable: false, previousAvailable: false } },
      alerts: [],
    };

    hooks.updateKpiCardsUI();

    expect(elements['kpi-useful-recall'].textContent).toBe('-');
    expect(elements['kpi-useful-recall-delta'].textContent).toBe('No evaluated recalls');
    expect(elements['kpi-alerts'].innerHTML).toContain('No KPI alerts');
  });

  it('explains when only the prior Useful Recall window lacks evaluations', () => {
    const elements = {
      'kpi-useful-recall': new TestElement(),
      'kpi-useful-recall-delta': new TestElement(),
      'kpi-completion-turns': new TestElement(),
      'kpi-rework-rate': new TestElement(),
      'kpi-failure-rate': new TestElement(),
      'kpi-completion-turns-delta': new TestElement(),
      'kpi-rework-rate-delta': new TestElement(),
      'kpi-failure-rate-delta': new TestElement(),
      'kpi-alerts': new TestElement(),
    };
    const hooks = loadOverviewWithElements(elements);
    hooks.state.kpi = {
      metrics: { usefulRecallRate: 0.75, avgCompletionTurns: 1, reworkRate: 0, postChangeFailureRate: 0 },
      deltas: { usefulRecallRate: null, avgCompletionTurns: 0, reworkRate: 0, postChangeFailureRate: 0 },
      availability: { usefulRecallRate: { currentAvailable: true, previousAvailable: false } },
      alerts: [],
    };

    hooks.updateKpiCardsUI();

    expect(elements['kpi-useful-recall'].textContent).toBe('75.0%');
    expect(elements['kpi-useful-recall-delta'].textContent).toBe('No prior-window evaluations');
  });

  it('renders recent questions, memory impact, and useful memories on the overview', () => {
    const elements = {
      'overview-recent-questions': new TestElement(),
      'overview-memory-impact': new TestElement(),
      'overview-useful-memories': new TestElement(),
    };
    const hooks = loadOverviewWithElements(elements);

    hooks.state.overviewRecentPrompts = [
      {
        id: 'prompt-1',
        sessionId: 'session-1',
        timestamp: '2026-05-08T10:00:00.000Z',
        preview: 'How do I deploy <script>alert(1)</script>?',
      },
    ];
    hooks.state.overviewUsefulnessEntries = [
      {
        sessionId: 'session-1',
        question: 'How do I deploy?',
        createdAt: '2026-05-08T10:00:00.000Z',
        selectedCount: 1,
        memories: [
          { eventId: 'memory-1', summary: 'Use port 37777', helpfulnessScore: 0.82, contentOverlapScore: 0.7 },
        ],
      },
      {
        sessionId: 'session-2',
        question: 'What changed?',
        createdAt: '2026-05-08T09:00:00.000Z',
        selectedCount: 0,
        memories: [],
      },
    ];
    hooks.state.helpfulness = {
      topMemories: [
        { eventId: 'memory-1', summary: 'Use port 37777', helpfulnessScore: 0.82, accessCount: 4 },
      ],
    };

    hooks.updateOverviewActivityUI();

    const questionsHtml = elements['overview-recent-questions'].innerHTML;
    expect(questionsHtml).toContain('How do I deploy');
    expect(questionsHtml).not.toContain('<script>alert(1)</script>');
    expect(questionsHtml).toContain('jumpToSession');

    const impactHtml = elements['overview-memory-impact'].innerHTML;
    expect(impactHtml).toContain('1 used in answer');
    expect(impactHtml).toContain('82% helpful');
    expect(impactHtml).toContain('1 without memory');
    expect(impactHtml).toContain('no memory selected');
    expect(impactHtml).not.toContain('0 injected · 0 used in answer · evaluation pending');
    expect(impactHtml).toContain('openDetailModalByEvent');

    const usefulHtml = elements['overview-useful-memories'].innerHTML;
    expect(usefulHtml).toContain('Use port 37777');
    expect(usefulHtml).toContain('82% helpful');
    expect(usefulHtml).toContain('4 uses');
    expect(usefulHtml).toContain('openDetailModalByEvent');
  });

  it('renders the usefulness score and component percentages in the overview dashboard', () => {
    const elements = {
      'memory-usefulness-score': new TestElement(),
      'memory-usefulness-summary': new TestElement(),
      'memory-usefulness-breakdown': new TestElement(),
      'memory-usefulness-diagnostics': new TestElement(),
    };
    const hooks = loadOverviewWithElements(elements);

    hooks.state.memoryUsefulness = {
      score: { value: 64.4, label: 'good', confidence: 1 },
      metrics: { usefulRecallRate: 0.75, memoryHitRate: 0.3333, retrievalUsageRate: 0.6667, queryYieldRate: 0.5 },
      counts: { retrievalQueries: 2, promptCount: 3, totalEvaluated: 4, rewrittenQueries: 1, rewrittenQueriesWithSelected: 1 },
      components: [
        { key: 'usefulRecallRate', label: 'Useful recall rate', value: 0.75, available: true },
        { key: 'memoryHitRate', label: 'Memory hit rate', value: 0.3333, available: true },
        { key: 'retrievalUsageRate', label: 'Retrieval usage rate', value: 0.6667, available: true },
      ],
      diagnostics: [
        {
          key: 'low-memory-hit-rate',
          severity: 'warn',
          title: 'Memory checks are missing many prompts',
          detail: 'Only 1 of 3 prompts had an adherence check in this window.',
          action: 'Broaden adherence triggers for continuation, write-intent, and project-specific prompts.',
        },
      ],
    };

    hooks.updateMemoryUsefulnessUI();

    expect(elements['memory-usefulness-score'].textContent).toBe('64.4');
    expect(elements['memory-usefulness-summary'].innerHTML).toContain('good');
    expect(elements['memory-usefulness-summary'].innerHTML).toContain('<strong>2</strong> queries');
    expect(elements['memory-usefulness-summary'].innerHTML).toContain('<strong>1</strong> rewritten');
    expect(elements['memory-usefulness-summary'].innerHTML).toContain('<strong>3</strong> prompts');
    expect(elements['memory-usefulness-breakdown'].innerHTML).toContain('Useful recall rate');
    expect(elements['memory-usefulness-breakdown'].innerHTML).toContain('75.0%');
    expect(elements['memory-usefulness-diagnostics'].innerHTML).toContain('Top improvement actions');
    expect(elements['memory-usefulness-diagnostics'].innerHTML).toContain('Memory checks are missing many prompts');
    expect(elements['memory-usefulness-diagnostics'].innerHTML).toContain('Broaden adherence triggers');
  });
});
