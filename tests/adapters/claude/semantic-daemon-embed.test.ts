import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  embed: vi.fn()
}));
vi.mock('../../../src/services/memory-service.js', () => ({
  DISABLED_SHARED_STORE_CONFIG: {},
  MemoryService: class {
    constructor(options: unknown) { return mocks.create(options); }
  }
}));
vi.mock('../../../src/core/embedder.js', () => ({
  getDefaultEmbedder: () => ({ embed: mocks.embed }),
  disposeDefaultEmbedder: vi.fn(async () => undefined)
}));

beforeEach(() => {
  vi.resetModules();
  mocks.create.mockReset();
  mocks.embed.mockReset().mockResolvedValue({ vector: [0.25, -0.5], model: 'Xenova/multilingual-e5-small', dimensions: 2 });
});

describe('semantic daemon embed request', () => {
  it('embeds the text with the model it already holds and opens no store', async () => {
    const { handleSemanticDaemonRequest } = await import('../../../src/adapters/claude/hooks/semantic-daemon.js');

    const result = await handleSemanticDaemonRequest(JSON.stringify({ type: 'embed', sessionId: 'mcp-query', prompt: 'release approval' }));

    expect(mocks.embed).toHaveBeenCalledWith('release approval');
    expect(result).toEqual({ ok: true, embedding: { vector: [0.25, -0.5], model: 'Xenova/multilingual-e5-small', dimensions: 2 } });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([{ prompt: '' }, { prompt: 12 }, { sessionId: '' }])('rejects a malformed embed request without loading the model (%o)', async (override) => {
    const { handleSemanticDaemonRequest } = await import('../../../src/adapters/claude/hooks/semantic-daemon.js');

    const result = await handleSemanticDaemonRequest(JSON.stringify({ type: 'embed', sessionId: 'mcp-query', prompt: 'x', ...override }));

    expect(result).toEqual({ ok: false, error: 'invalid request' });
    expect(mocks.embed).not.toHaveBeenCalled();
  });
});

describe('embedQueryWithDaemon', () => {
  let dir: string;
  let server: net.Server | null = null;
  const originalSocket = process.env.CLAUDE_MEMORY_SEMANTIC_SOCKET;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cml-embed-'));
    process.env.CLAUDE_MEMORY_SEMANTIC_SOCKET = path.join(dir, 'daemon.sock');
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
    if (originalSocket === undefined) delete process.env.CLAUDE_MEMORY_SEMANTIC_SOCKET;
    else process.env.CLAUDE_MEMORY_SEMANTIC_SOCKET = originalSocket;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function serve(answer: (request: Record<string, unknown>) => unknown): Promise<Array<Record<string, unknown>>> {
    const requests: Array<Record<string, unknown>> = [];
    server = net.createServer({ allowHalfOpen: true }, (socket) => {
      let raw = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => { raw += chunk; });
      socket.on('end', () => {
        const request = JSON.parse(raw) as Record<string, unknown>;
        requests.push(request);
        socket.end(JSON.stringify(answer(request)));
      });
    });
    return new Promise((resolve) => server!.listen(process.env.CLAUDE_MEMORY_SEMANTIC_SOCKET, () => resolve(requests)));
  }

  it('returns the vector a running daemon computed', async () => {
    const requests = await serve(() => ({ ok: true, embedding: { vector: [1, 0], model: 'm', dimensions: 2 } }));
    const { embedQueryWithDaemon } = await import('../../../src/adapters/claude/hooks/semantic-daemon-client.js');

    await expect(embedQueryWithDaemon('what broke the release', 1000)).resolves.toEqual({ vector: [1, 0], model: 'm', dimensions: 2 });
    expect(requests).toEqual([expect.objectContaining({ type: 'embed', prompt: 'what broke the release' })]);
  });

  it('fails without starting a daemon when none is running', async () => {
    const { embedQueryWithDaemon } = await import('../../../src/adapters/claude/hooks/semantic-daemon-client.js');

    await expect(embedQueryWithDaemon('anything', 500)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('fails when an older daemon does not know the request', async () => {
    await serve(() => ({ ok: false, error: 'invalid request' }));
    const { embedQueryWithDaemon } = await import('../../../src/adapters/claude/hooks/semantic-daemon-client.js');

    await expect(embedQueryWithDaemon('anything', 1000)).rejects.toThrow('invalid request');
  });

  it('fails when the answer carries no vector', async () => {
    await serve(() => ({ ok: true, memories: [] }));
    const { embedQueryWithDaemon } = await import('../../../src/adapters/claude/hooks/semantic-daemon-client.js');

    await expect(embedQueryWithDaemon('anything', 1000)).rejects.toThrow('no embedding');
  });
});
