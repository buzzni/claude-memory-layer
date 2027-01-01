import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { statsRouter } from '../../src/apps/server/api/stats.js';
import { generateCitationId } from '../../src/core/citation-generator.js';
import { getProjectStoragePath, hashProjectPath } from '../../src/core/registry/project-path.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import { handleToolCall } from '../../src/extensions/mcp/handlers.js';
import { shutdownMemoryServices } from '../../src/services/memory-service.js';

// Keep retrieval and persistence real while isolating the external model/socket.
vi.mock('../../src/adapters/claude/hooks/semantic-daemon-client.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/adapters/claude/hooks/semantic-daemon-client.js')>(),
  embedQueryWithDaemon: async () => { throw new Error('Fixture has no semantic daemon'); },
  retrieveSemanticMemories: async () => []
}));

describe('MCP context-pack delivery on SQLite', () => {
  let home: string;
  let projectPath: string;
  let store: SQLiteEventStore;
  const eventIds = new Map<string, string>();
  let primaryRef: string;
  let secondaryRef: string;
  let foreignRef: string;
  const signal = 'ERROR cobalt routing 복구 결정: restore the standby route.';
  const privateText = 'synthetic-private-orchid';

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'cml-delivery-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CLAUDE_MEMORY_ASSET_PERMISSION_MODE', 'legacy');
    vi.stubEnv('CLAUDE_MEMORY_MCP_LOCAL_MODEL', 'false');
    vi.stubEnv('CLAUDE_MEMORY_MCP_READ_ONLY', '0');
    projectPath = join(home, 'routing');
    const dbPath = join(getProjectStoragePath(projectPath), 'events.sqlite');
    expect(dirname(dbPath)).toContain(home);
    store = new SQLiteEventStore(dbPath);

    async function seed(content: string, scopedPath: string, minute: number) {
      const result = await store.append({
        eventType: 'agent_response',
        sessionId: 'fixture-routing',
        timestamp: new Date(Date.UTC(2026, 11, 31, 2, minute)),
        content,
        metadata: {
          projectPath: scopedPath,
          scope: { project: { hash: hashProjectPath(scopedPath) } },
          source: 'hermes',
          contentType: 'text/x-log'
        }
      });
      expect(result.success, result.error).toBe(true);
      const ref = generateCitationId(result.eventId!);
      eventIds.set(ref, result.eventId!);
      return ref;
    }

    primaryRef = await seed([
      signal,
      `<private>${privateText}</private>`,
      ...Array.from({ length: 40 }, (_, index) => `routine probe ${index}: healthy`)
    ].join('\n'), projectPath, 2);
    secondaryRef = await seed(
      'cobalt routing 복구 rehearsal: verify the second gateway and record the recovery result.',
      projectPath, 1
    );
    // Deliberately place a matching, foreign event in the same store.
    foreignRef = await seed('cobalt routing 복구 foreign-raven: use the other project gateway.', join(home, 'other'), 3);
  });

  afterEach(async () => {
    await shutdownMemoryServices();
    store?.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  async function pack(args: Record<string, unknown> = {}) {
    const startedAt = performance.now();
    const result = await handleToolCall('mem-context-pack', {
      projectPath,
      query: 'cobalt routing 복구',
      sessionId: 'fixture-routing',
      retrievalMode: 'event',
      topK: 3,
      ...args
    });
    // Observe latency without gating on runner speed.
    console.info(`context-pack fixture latency: ${Math.round(performance.now() - startedAt)} ms`);
    const text = result.content[0]?.text ?? '';
    expect(result.isError, text).not.toBe(true);
    return text;
  }

  function expectNoScopeLeak(text: string) {
    expect(text, 'foreign project content leaked').not.toContain('foreign-raven');
    expect(text, 'foreign project citation leaked').not.toContain(foreignRef);
  }

  it('returns both scoped memories for a mixed-language query without an output limit', async () => {
    const text = await pack({ requestId: 'fixture-unbounded' });
    expectNoScopeLeak(text);
    expect(text, 'expected memory preview missing').toContain(signal);
    expect(text).toContain(`[mem:${primaryRef}]`);
    expect(text).toContain(`[mem:${secondaryRef}]`);
    expect(text).not.toContain(privateText);

    const traces = await store.getRecentRetrievalTraces();
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      selectedCount: 2,
      triggerType: 'context_pack',
      outcomeDiagnostics: { outcomeReason: 'selected', contextPackDelivery: { returnedCount: 2 } }
    });
  });

  it('hides only explicitly superseded evidence and retains its historical link', async () => {
    const older = eventIds.get(secondaryRef)!;
    const replacement = eventIds.get(primaryRef)!;
    const projectHash = hashProjectPath(projectPath);

    expect(await pack()).toContain(secondaryRef);
    for (const invalid of [older, 'missing-id', eventIds.get(foreignRef)!]) {
      await expect(store.supersedeEvent(projectHash, older, invalid)).rejects.toThrow();
    }
    expect(await store.getEvent(older)).not.toBeNull();
    await store.supersedeEvent(projectHash, older, replacement);
    await expect(store.supersedeEvent(projectHash, replacement, older)).rejects.toThrow();

    const current = await pack();
    expect(current).toContain(primaryRef);
    expect(current).not.toContain(secondaryRef);
    expect(await store.getSupersededEvent(projectHash, older)).toMatchObject({
      event: { content: expect.stringContaining('cobalt routing 복구 rehearsal') },
      supersededBy: replacement
    });
    expect(await store.getSupersededEvent(hashProjectPath(join(home, 'other')), older)).toBeNull();
  });

  it('uses only a valid dictionary from the selected project storage directory', async () => {
    const lookup = () => pack({ query: '우회로', requestId: 'fixture-alias' });
    const dictionary = join(getProjectStoragePath(projectPath), 'search-aliases.json');
    const foreignStorage = getProjectStoragePath(join(home, 'other'));
    const foreignDictionary = join(foreignStorage, 'search-aliases.json');
    const valid = JSON.stringify([['우회로', 'cobalt']]);
    mkdirSync(foreignStorage, { recursive: true });
    writeFileSync(foreignDictionary, valid);
    expect(await lookup()).not.toContain(primaryRef);

    symlinkSync(foreignDictionary, dictionary);
    expect(await lookup()).not.toContain(primaryRef);
    rmSync(dictionary);
    for (const invalid of ['{', ' '.repeat(16_385), JSON.stringify([['우회로', 'cobalt'], ['invalid alias']])]) {
      writeFileSync(dictionary, invalid);
      expect(await lookup()).not.toContain(primaryRef);
    }

    writeFileSync(dictionary, valid);
    const text = await pack({ query: '우회로', requestId: 'fixture-valid-alias' });
    expectNoScopeLeak(text);
    expect(text).toContain('- Query: 우회로');
    expect(text).toContain(primaryRef);
    const search = await handleToolCall('mem-search', { projectPath, query: '우회로' });
    expect(search.isError).not.toBe(true);
    expect(search.content[0]?.text).toContain(primaryRef);
    expectNoScopeLeak(search.content[0]?.text ?? '');
    expect((await store.getRecentRetrievalTraces()).find((trace) => trace.triggerType === 'context_pack' && trace.selectedCount > 0))
      .toMatchObject({ queryText: '우회로' });
  });

  it('keeps direct and translated results when three alias groups match', async () => {
    writeFileSync(join(getProjectStoragePath(projectPath), 'search-aliases.json'), JSON.stringify([
      ['cobalt', '우회로', 'failover'], ['routing', '경로'], ['복구', 'recovery']
    ]));
    for (const query of ['cobalt', 'cobalt 경로 recovery', '우회로 경로 recovery']) {
      const text = await pack({ query });
      expectNoScopeLeak(text);
      expect(text, query).toContain(primaryRef);
    }
  });

  // Measure useful evidence in its intended section. A timeline duplicate
  // or a link in Follow-up Lookups cannot rescue a missing search preview.
  it.each([1000, 1200, 2400])('compares search and continuation at %i characters', async (maxChars) => {
    const options = { maxChars, compression: 'safe' };
    const measure = async (task: 'search' | 'resume', query: string) => {
      const start = performance.now();
      const text = await pack({
        ...options, query, requestId: `fixture-${task}-${maxChars}`,
        // Disable external session imports only for continuation. This
        // selects the read-only snapshot path, which cannot write traces.
        ...(task === 'resume' ? { refreshLatest: false } : {})
      });
      const latencyMs = Math.round(performance.now() - start);
      expect(text.length).toBeLessThanOrEqual(maxChars);
      expectNoScopeLeak(text);
      expect(text).not.toContain(privateText);
      return { text, chars: text.length, latencyMs };
    };

    const search = await measure('search', 'cobalt routing 복구');
    const memories = search.text.split('### Relevant Memories')[1]?.split('### ')[0] ?? '';
    const evidence = [
      [secondaryRef, 'verify the second gateway and record the recovery result.'],
      [primaryRef, signal]
    ];
    const followUp = search.text.split('### Follow-up Lookups')[1] ?? '';
    for (const [ref] of evidence) expect(followUp).toContain(ref);
    const delivered = evidence.filter(([ref, preview]) =>
      memories.split('\n').some(line => line.includes(`sourceRef=mem:${ref}`) && line.includes(preview))
    ).length;
    const traces = await store.getRecentRetrievalTraces();
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      selectedCount: 2,
      outcomeDiagnostics: { contextPackDelivery: { returnedCount: delivered } }
    });
    // Floors allow later renderers to recover more evidence at smaller budgets.
    expect(delivered).toBeGreaterThanOrEqual(maxChars >= 1200 ? 2 : 1);

    const resume = await measure('resume', '이어서');
    const timeline = resume.text.split('### Recent Project Timeline')[1]?.split('### ')[0] ?? '';
    expect(timeline).toContain(`sourceRef=mem:${primaryRef}`);
    expect(timeline).toContain(signal);
    expect(await store.getRecentRetrievalTraces()).toHaveLength(1);
    if (process.env.CML_REPORT_BUDGET === '1') {
      process.stdout.write(JSON.stringify({
        maxChars,
        search: { chars: search.chars, latencyMs: search.latencyMs, delivered },
        resume: { chars: resume.chars, latencyMs: resume.latencyMs, latestSignal: timeline.includes(signal) }
      }) + '\n');
    }
  });

  it.each([['이어서', 250], ['fix it', 325]] as const)('keeps two recent session previews for "%s" in a read-only snapshot', async (query, maxTokens) => {
    const latest = 'Gateway rollback is complete. Next, verify the new routing table.';
    const saved = await store.append({
      eventType: 'agent_response',
      sessionId: 'fixture-latest',
      timestamp: new Date(Date.UTC(2026, 11, 31, 2, 4)),
      content: latest,
      metadata: { projectPath, source: 'hermes', scope: { project: { hash: hashProjectPath(projectPath) } } }
    });
    expect(saved.success).toBe(true);
    const args = { query, refreshLatest: false, compression: 'safe' };
    const wide = await pack({ ...args, maxChars: 2400 });
    const limited = await pack({ ...args, maxTokens, maxChars: 1600 });
    const timeline = (text: string) => text.split('### Recent Project Timeline')[1]?.split('### ')[0].split('- Compression telemetry:')[0].trim();
    expect(wide).toContain('### Compression Notice');
    expect(timeline(wide)).toContain(latest);
    expect(timeline(wide)).toContain(signal);
    expect(limited.length).toBeLessThanOrEqual(maxTokens * 4);
    expect(limited).toContain('Read-only retrieval:');
    expect(limited).not.toContain(privateText);
    expectNoScopeLeak(limited);
    expect(timeline(limited)).toContain(timeline(wide));
    if (query === 'fix it') {
      // The lexical match takes space before the timeline. Preserve it
      // even when a smaller budget cannot fit both sessions.
      for (const text of [limited, await pack({ ...args, maxChars: 1000 })]) {
        const [body, refs] = text.split('### Follow-up Lookups');
        expect(body.split('### Recent Project Timeline')[0]).toContain(signal);
        expect(refs).toContain(primaryRef);
      }
    }
    expect(await store.getRecentRetrievalTraces()).toHaveLength(0);
  });

  it.each(['cl100k_base', 'o200k_base'])('budgets final cited output using %s', async tokenEncoding => {
    const tokenizer = tokenEncoding === 'cl100k_base'
      ? await import('gpt-tokenizer/encoding/cl100k_base')
      : await import('gpt-tokenizer/encoding/o200k_base');
    const args = { tokenEncoding, maxTokens: 250, compression: 'safe' };
    const text = await pack(args);
    const [body, refs] = text.split('### Follow-up Lookups');
    expect(tokenizer.encode(text).length).toBeLessThanOrEqual(250);
    expect(text).toContain('context-pack truncated');
    expect(text).toContain(tokenEncoding);
    expect(refs).toContain(primaryRef);
    expect(refs).toContain(secondaryRef);
    expectNoScopeLeak(text);
    expect(text).not.toContain(privateText);
    expect(text).not.toContain('maxChars=50000');
    expect(body).toContain('verify the second gateway and record the recovery result.');
    expect(body).toContain(`sourceRef=mem:${secondaryRef}`);
    const evidence = body.split('### Relevant Memories')[1].split('### ')[0];
    expect(evidence).toContain(signal);
    expect(evidence).toContain(`sourceRef=mem:${primaryRef}`);
    expect(await store.getRecentRetrievalTraces()).toMatchObject([{
      selectedCount: 2, outcomeDiagnostics: { contextPackDelivery: { returnedCount: 2 } }
    }]);
    const readOnly = await pack({ ...args, maxChars: 1000, refreshLatest: false });
    expect(readOnly.length).toBeLessThanOrEqual(1000);
    expect(tokenizer.encode(readOnly).length).toBeLessThanOrEqual(250);
    expect(readOnly).toContain('Read-only retrieval:');
    expectNoScopeLeak(readOnly);
    expect(await store.getRecentRetrievalTraces()).toHaveLength(1);
  });

  it('recovers the first source without losing the read-only warning at 250 tokens', async () => {
    const text = await pack({ maxTokens: 250, refreshLatest: false, compression: 'safe' });
    expect(text.length).toBeLessThanOrEqual(1000);
    expectNoScopeLeak(text);
    expect(text).not.toContain(privateText);
    expect(text).toContain('Read-only retrieval:');
    const [body, followUp] = text.split('### Follow-up Lookups');
    expect(body).toContain(`sourceRef=mem:${secondaryRef}`);
    expect(body).toContain('verify the second gateway and record the recovery result.');
    expect(followUp).toContain(primaryRef);
    expect(followUp).toContain(secondaryRef);
    expect(await store.getRecentRetrievalTraces()).toHaveLength(0);
  });

  it('keeps follow-up refs but counts only complete blocks under a small budget', async () => {
    const args = { requestId: 'fixture-budgeted', maxChars: 1000, compression: 'safe' };
    await pack(args);
    const text = await pack(args);
    expectNoScopeLeak(text);
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text).toContain('Filtered previews.');
    expect(text).toContain('context-pack truncated');
    const [body, followUp] = text.split('### Follow-up Lookups');
    expect(body).toContain('verify the second gateway and record the recovery result.');
    expect(body).toContain(`[mem:${primaryRef}]`);
    expect(body).not.toContain(signal);
    expect(followUp).toContain(primaryRef);

    const traces = await store.getRecentRetrievalTraces();
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      selectedCount: 2,
      outcomeDiagnostics: { contextPackDelivery: { returnedCount: 1 } }
    });

    const response = await statsRouter.request(`/retrieval-traces?project=${encodeURIComponent(projectPath)}`);
    expect(response.status).toBe(200);
    const dashboard = await response.json();
    expect(dashboard.traces).toMatchObject([{ triggerType: 'context_pack', selectedCount: 2, returnedCount: 1 }]);
    expect(dashboard.traces[0]).not.toHaveProperty('outcomeDiagnostics');
    expect(dashboard.traces[0]).not.toHaveProperty('queryText');
  });

  it('keeps the compressed preview and a resolvable source in a read-only result', async () => {
    vi.stubEnv('CLAUDE_MEMORY_MCP_READ_ONLY', '1');
    const text = await pack({ compression: 'safe', maxChars: 2400 });
    expectNoScopeLeak(text);
    expect(text).toContain(signal);
    expect(text).toContain('source=hermes');
    expect(text).toContain(`sourceRef=mem:${primaryRef}`);
    expect(text).toContain('[compressed');
    expect(text).not.toContain(privateText);
    const source = await handleToolCall('mem-source-ref', { projectPath, ids: [primaryRef] });
    expect(source.isError, source.content[0]?.text).not.toBe(true);
    expect(source.content[0]?.text).toContain(signal);
    expect(await store.getRecentRetrievalTraces()).toHaveLength(0);
  });

  it.each(['cl100k_base', 'o200k_base'])('preserves two cited previews with long session IDs (%s)', async tokenEncoding => {
    const longSession = `fixture-long-session-${'a1b2c3d4'.repeat(24)}`;
    const query = 'vermilion-ledger-4417';
    const evidence = ['결정: rotate the cache key nightly.', '확인: keep the audit mirror read-only.'];
    const refs = [];
    for (const [index, content] of evidence.entries()) {
      const saved = await store.append({
        eventType: 'agent_response', sessionId: longSession,
        timestamp: new Date(Date.UTC(2026, 11, 31, 2, index)),
        content: `${query} ${content} <private>${privateText}</private>`,
        metadata: { projectPath, source: 'hermes', scope: { project: { hash: hashProjectPath(projectPath) } } }
      });
      if (!saved.success) throw new Error(saved.error);
      refs.push(generateCitationId(saved.eventId));
    }
    const text = await pack({ query, sessionId: longSession, tokenEncoding, maxTokens: 250, compression: 'safe' });
    const tokenizer = tokenEncoding === 'cl100k_base'
      ? await import('gpt-tokenizer/encoding/cl100k_base')
      : await import('gpt-tokenizer/encoding/o200k_base');
    expect(tokenizer.encode(text).length).toBeLessThanOrEqual(250);
    expect(text).not.toContain(privateText);
    expectNoScopeLeak(text);
    const [body, followUp] = text.split('### Follow-up Lookups');
    const blocks = body.split('### Relevant Memories')[1].split('### ')[0].split(/^\d+\. \[mem:/m).slice(1);
    expect(blocks).toHaveLength(2);
    for (const [index, ref] of refs.entries()) {
      const block = blocks.find(part => part.startsWith(ref + ']'));
      expect(block).toContain('type=agent_response origin=assistant date=2026-12-31 source=hermes');
      expect(block).toContain(`sourceRef=mem:${ref}`);
      expect(block).toContain(evidence[index]);
      expect(followUp).toContain(ref);
    }
    const readOnly = await pack({
      query, sessionId: longSession, tokenEncoding, maxTokens: 320, maxChars: 1000, compression: 'safe', refreshLatest: false
    });
    expect(readOnly).toContain('Read-only retrieval:');
    expect(readOnly.length).toBeLessThanOrEqual(1000);
    expect(tokenizer.encode(readOnly).length).toBeLessThanOrEqual(320);
    const readOnlyEvidence = readOnly.split('### Relevant Memories')[1].split('### ')[0];
    expect(readOnlyEvidence).not.toContain('score=');
    for (const [index, ref] of refs.entries()) {
      expect(readOnlyEvidence).toContain(`sourceRef=mem:${ref}`);
      expect(readOnlyEvidence).toContain(evidence[index]);
    }
    expect(readOnly).not.toContain(privateText);
    expect(await store.getRecentRetrievalTraces()).toMatchObject([{
      selectedCount: 2, outcomeDiagnostics: { contextPackDelivery: { returnedCount: 2 } }
    }]);
  });

  it.each(['cl100k_base', 'o200k_base'])('does not count a partial Korean preview (%s)', async tokenEncoding => {
    const query = 'persimmonledger';
    const saved = await store.append({
      eventType: 'agent_response', sessionId: 'fixture-routing', timestamp: new Date(),
      content: query + ' ' + '쌍둥이 ' + '뾰족뾰족 울퉁불퉁 흙빛 팥죽 곁들임 '.repeat(14),
      metadata: { projectPath, source: 'hermes', scope: { project: { hash: hashProjectPath(projectPath) } } }
    });
    if (!saved.success) throw new Error(saved.error);
    const text = await pack({ query, tokenEncoding, maxTokens: 250, compression: 'safe' });
    const [body, followUp] = text.split('### Follow-up Lookups');
    expect(body).toContain('context-pack truncated');
    const tokenizer = tokenEncoding === 'cl100k_base'
      ? await import('gpt-tokenizer/encoding/cl100k_base')
      : await import('gpt-tokenizer/encoding/o200k_base');
    expect(tokenizer.encode(text).length).toBeLessThanOrEqual(250);
    expect(body).toContain('score=');
    expect(body).toContain('session=fixture-routing');
    expect(body).toContain('쌍둥이');
    expect(followUp).toContain(generateCitationId(saved.eventId));
    expect(await store.getRecentRetrievalTraces()).toMatchObject([{
      selectedCount: 1, outcomeDiagnostics: { contextPackDelivery: { returnedCount: 0 } }
    }]);
  });
});
