import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The default MCP runtime embeds search queries through the semantic daemon
 * instead of loading the embedding model itself. These tests run the real
 * handlers against a real store under a scratch HOME. The "model" is a
 * deterministic stub that knows which word stems belong to which topic, so a
 * reworded query lands on its topic the way a real model's would; a per-text
 * component keeps every score distinct. The model-backed path gets it from
 * getDefaultEmbedder(), the daemon path from a stubbed daemon client, so both
 * paths see the same vectors and must rank the same memories.
 */

const DIMENSIONS = 384;
const MODEL = 'Xenova/multilingual-e5-small';

const TOPIC_STEMS = [
  ['sign', 'rotat', 'releas', 'tag', 'keypair'],
  ['daemon', 'socket', 'connect', 'upgrad', 'ipc', 'listener'],
  ['vitest', 'timeout', 'redact', 'flak'],
  ['lancedb', 'schema', 'vector', 'embedding', 'arrow'],
  ['mcp', 'resident', 'rss'],
  ['summar', 'circuit', 'breaker'],
  ['hook', 'latency', 'budget'],
  ['codex', 'recall', 'import']
];

function conceptVector(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const lower = text.toLowerCase();
  TOPIC_STEMS.forEach((stems, topic) => {
    if (stems.some((stem) => lower.includes(stem))) vector[topic] = 1;
  });
  let hash = 0;
  for (const ch of lower) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  vector[16 + (hash % 300)] += 0.05 + (hash % 97) / 200;
  const norm = Math.hypot(...vector) || 1;
  return vector.map((value) => value / norm);
}

const fixture = vi.hoisted(() => {
  const localEmbedder = {
    initialize: vi.fn(async () => undefined),
    isReady: () => true,
    getModelName: () => 'Xenova/multilingual-e5-small',
    dispose: vi.fn(async () => undefined),
    embed: vi.fn(),
    embedBatch: vi.fn()
  };
  return {
    localEmbedder,
    getDefaultEmbedder: vi.fn(() => localEmbedder),
    embedQueryWithDaemon: vi.fn()
  };
});

vi.mock('../../src/extensions/vector/embedder.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/extensions/vector/embedder.js')>()),
  getDefaultEmbedder: fixture.getDefaultEmbedder
}));
vi.mock('../../src/adapters/claude/hooks/semantic-daemon-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/adapters/claude/hooks/semantic-daemon-client.js')>()),
  embedQueryWithDaemon: fixture.embedQueryWithDaemon,
  // The read-only lane is not under test here; keep it from touching a socket.
  retrieveSemanticMemories: vi.fn(async () => { throw Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }); })
}));

const originalHome = process.env.HOME;
const originalLocalModel = process.env.CLAUDE_MEMORY_MCP_LOCAL_MODEL;
const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cml-mcp-daemon-search-'));
process.env.HOME = scratchHome;
const projectPath = path.join(scratchHome, 'repo');
fs.mkdirSync(projectPath, { recursive: true });

const { handleToolCall, shutdownMcpMemoryServices } = await import('../../src/extensions/mcp/handlers.js');
const { getMemoryServiceForProject } = await import('../../src/services/memory-service.js');

const TOPICS = [
  'rotate the release signing key before tagging',
  'the semantic daemon socket refuses connections after an upgrade',
  'vitest times out on the credential redaction mirror under load',
  'lancedb vector schema mismatch after changing the embedding model',
  'the mcp server keeps a large resident set after a search',
  'session summary provider circuit breaker opens on repeated failures',
  'hook latency budget for the prompt submit path',
  'codex recall import skips sessions that were already imported'
];

function citations(text: string): string[] {
  return [...text.matchAll(/\[mem:([A-Za-z0-9_-]+)\]/g)].map((match) => match[1]);
}

function textOf(result: Awaited<ReturnType<typeof handleToolCall>>): string {
  return String(result.content[0]?.text ?? '');
}

async function search(args: Record<string, unknown>, localModel: boolean): Promise<string> {
  if (localModel) process.env.CLAUDE_MEMORY_MCP_LOCAL_MODEL = 'true';
  else delete process.env.CLAUDE_MEMORY_MCP_LOCAL_MODEL;
  const result = await handleToolCall('mem-search', { projectPath, topK: 5, ...args });
  expect(result.isError).not.toBe(true);
  return textOf(result);
}

beforeAll(async () => {
  fixture.localEmbedder.embed.mockImplementation(async (text: string) => ({ vector: conceptVector(text), model: MODEL, dimensions: DIMENSIONS }));
  fixture.localEmbedder.embedBatch.mockImplementation(async (texts: string[]) => texts.map((text) => ({ vector: conceptVector(text), model: MODEL, dimensions: DIMENSIONS })));

  const seeder = getMemoryServiceForProject(projectPath);
  await seeder.initialize();
  for (let s = 0; s < 4; s++) {
    const sessionId = `seed-session-${s}`;
    await seeder.startSession(sessionId, projectPath);
    for (let i = 0; i < TOPICS.length; i++) {
      const topic = TOPICS[(s + i) % TOPICS.length];
      await seeder.storeUserPrompt(sessionId, `Why ${topic}? (${s}.${i})`);
      await seeder.storeAgentResponse(sessionId, `Answer ${s}.${i}: ${topic}.`);
    }
  }
  await seeder.processPendingEmbeddings();
}, 60_000);

afterAll(async () => {
  await shutdownMcpMemoryServices().catch(() => undefined);
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalLocalModel === undefined) delete process.env.CLAUDE_MEMORY_MCP_LOCAL_MODEL;
  else process.env.CLAUDE_MEMORY_MCP_LOCAL_MODEL = originalLocalModel;
  fs.rmSync(scratchHome, { recursive: true, force: true });
});

beforeEach(() => {
  fixture.getDefaultEmbedder.mockClear();
  fixture.localEmbedder.initialize.mockClear();
  fixture.localEmbedder.embed.mockClear();
  fixture.embedQueryWithDaemon.mockReset().mockImplementation(async (text: string) => ({
    vector: conceptVector(text), model: MODEL, dimensions: DIMENSIONS
  }));
});

// Reworded queries share no word (or stem) with any memory, so the keyword
// lane finds nothing and the retriever falls through to its vector stage; the
// literal ones it answers itself.
const QUERIES = [
  'keypair rollover',
  'ipc listener',
  'arrow layout',
  'semantic daemon socket refuses connections',
  'release signing key'
];

describe('default MCP runtime search through the semantic daemon', () => {
  it('neither builds nor initializes a local embedding model for mem-search', async () => {
    const text = await search({ query: QUERIES[0] }, false);

    expect(citations(text).length).toBeGreaterThan(0);
    expect(fixture.getDefaultEmbedder).not.toHaveBeenCalled();
    expect(fixture.localEmbedder.initialize).not.toHaveBeenCalled();
    expect(fixture.localEmbedder.embed).not.toHaveBeenCalled();
    expect(fixture.embedQueryWithDaemon).toHaveBeenCalled();
  });

  it('neither builds nor initializes a local embedding model for mem-context-pack', async () => {
    delete process.env.CLAUDE_MEMORY_MCP_LOCAL_MODEL;
    const result = await handleToolCall('mem-context-pack', { projectPath, query: QUERIES[0], topK: 3 });

    expect(result.isError).not.toBe(true);
    expect(fixture.getDefaultEmbedder).not.toHaveBeenCalled();
    expect(fixture.localEmbedder.initialize).not.toHaveBeenCalled();
  });

  it('ranks the same memories as the model-backed path when the daemon answers', async () => {
    let daemonQueries = 0;
    for (const query of QUERIES) {
      const viaModel = citations(await search({ query }, true));
      fixture.embedQueryWithDaemon.mockClear();
      const viaDaemon = citations(await search({ query }, false));
      daemonQueries += fixture.embedQueryWithDaemon.mock.calls.length;

      expect(viaDaemon, query).toEqual(viaModel);
      expect(viaDaemon.length, query).toBeGreaterThan(0);
    }
    // The comparison only means something if the vector stage actually ran.
    expect(daemonQueries).toBeGreaterThan(0);
  });

  it('keeps the lexical result with the fallback warning when no daemon answers', async () => {
    fixture.embedQueryWithDaemon.mockRejectedValue(Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }));

    const text = await search({ query: QUERIES[0] }, false);

    expect(fixture.embedQueryWithDaemon).toHaveBeenCalled();
    expect(text).toContain('Warning: semantic/vector retrieval unavailable; used keyword fallback.');
    expect(fixture.getDefaultEmbedder).not.toHaveBeenCalled();
  });

  it('keeps the keyword stage\'s quality filters in that fallback', async () => {
    fixture.embedQueryWithDaemon.mockRejectedValue(Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }));

    // Shares only "the" with the memories: the keyword stage drops every match.
    const text = await search({ query: 'keeping the background process small' }, false);

    expect(text).toContain('Warning: semantic/vector retrieval unavailable; used keyword fallback.');
    expect(citations(text)).toEqual([]);
  });

  it('answers a keyword-confident query without the daemon', async () => {
    fixture.embedQueryWithDaemon.mockRejectedValue(Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }));

    const text = await search({ query: 'release signing key' }, false);

    expect(citations(text).length).toBeGreaterThan(0);
    expect(text).not.toContain('Warning:');
  });

  it('ranks the same memories as the model-backed path for a session-filtered search', async () => {
    let daemonQueries = 0;
    for (const query of QUERIES) {
      const args = { query, sessionId: 'seed-session-1' };
      const viaModel = citations(await search(args, true));
      fixture.embedQueryWithDaemon.mockClear();
      const viaDaemon = citations(await search(args, false));
      daemonQueries += fixture.embedQueryWithDaemon.mock.calls.length;

      expect(viaDaemon, query).toEqual(viaModel);
    }
    expect(daemonQueries).toBeGreaterThan(0);
    expect(fixture.getDefaultEmbedder).not.toHaveBeenCalled();
  });

  it('keeps a session-filtered search\'s keyword result with the fallback warning when no daemon answers', async () => {
    fixture.embedQueryWithDaemon.mockRejectedValue(Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }));

    const text = await search({ query: QUERIES[0], sessionId: 'seed-session-1' }, false);

    expect(fixture.embedQueryWithDaemon).toHaveBeenCalled();
    expect(text).toContain('Warning: semantic/vector retrieval unavailable; used keyword fallback.');
    expect(fixture.getDefaultEmbedder).not.toHaveBeenCalled();
  });

  it('still loads the local model when the opt-in asks for it', async () => {
    await search({ query: QUERIES[0] }, true);

    expect(fixture.localEmbedder.embed).toHaveBeenCalled();
    expect(fixture.embedQueryWithDaemon).not.toHaveBeenCalled();
  });
});
