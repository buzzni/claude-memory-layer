import { embedQueryWithDaemon, type DaemonEmbedding } from '../../adapters/claude/hooks/semantic-daemon-client.js';
import { DEFAULT_EMBEDDING_MODEL, Embedder, type EmbeddingResult } from '../vector/embedder.js';

/** Same budget as the read-only semantic lane: a busy or cold daemon costs a search no more than this. */
export const DAEMON_QUERY_EMBED_TIMEOUT_MS = 1500;

export class QueryEmbeddingUnavailableError extends Error {
  readonly code = 'QUERY_EMBEDDING_UNAVAILABLE';
  constructor(reason: string, options?: { cause?: unknown }) {
    super(`query embedding unavailable: ${reason}`, options);
    this.name = 'QueryEmbeddingUnavailableError';
  }
}

export function isQueryEmbeddingUnavailableError(error: unknown): error is QueryEmbeddingUnavailableError {
  return error instanceof QueryEmbeddingUnavailableError;
}

/**
 * Embeds retrieval queries with the model the running semantic daemon holds,
 * so an MCP server process never loads its own (one that did was measured at
 * 1.4 GB, and a machine runs one per conversation). It never starts a daemon. When none answers, or the daemon's
 * model is not the one this process would use, embed() throws
 * QueryEmbeddingUnavailableError and the caller keeps its lexical result.
 * Only queries are embedded here; bulk work stays with the vector workers.
 */
export class DaemonQueryEmbedder extends Embedder {
  constructor(
    private readonly embedText: (text: string, timeoutMs: number) => Promise<DaemonEmbedding> = embedQueryWithDaemon,
    modelName: string = process.env.CLAUDE_MEMORY_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL
  ) {
    super(modelName, {
      loadPipeline: () => Promise.reject(new Error('DaemonQueryEmbedder never loads a local model'))
    });
  }

  override async initialize(): Promise<void> {}

  override isReady(): boolean {
    return true;
  }

  override async embed(text: string): Promise<EmbeddingResult> {
    let embedding: DaemonEmbedding;
    try {
      embedding = await this.embedText(text, DAEMON_QUERY_EMBED_TIMEOUT_MS);
    } catch (error) {
      throw new QueryEmbeddingUnavailableError('semantic daemon did not answer', { cause: error });
    }
    if (embedding.model !== this.getModelName()) {
      throw new QueryEmbeddingUnavailableError('semantic daemon holds a different embedding model');
    }
    return { vector: embedding.vector, model: embedding.model, dimensions: embedding.vector.length };
  }

  override async embedBatch(): Promise<EmbeddingResult[]> {
    throw new Error('DaemonQueryEmbedder embeds queries only');
  }

  override async dispose(): Promise<void> {}
}
