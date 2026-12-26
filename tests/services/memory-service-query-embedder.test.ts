import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Embedder, type EmbeddingResult } from '../../src/extensions/vector/embedder.js';
import { DISABLED_SHARED_STORE_CONFIG, MemoryService } from '../../src/services/memory-service.js';

class RecordingQueryEmbedder extends Embedder {
  readonly texts: string[] = [];
  constructor() {
    super('Xenova/multilingual-e5-small', { loadPipeline: () => Promise.reject(new Error('no local model in this test')) });
  }
  override async initialize(): Promise<void> {}
  override async embed(text: string): Promise<EmbeddingResult> {
    this.texts.push(text);
    return { vector: new Array(384).fill(0.01), model: this.getModelName(), dimensions: 384 };
  }
}

describe('MemoryService with a query embedder', () => {
  let dir: string;
  let service: MemoryService | null = null;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cml-query-embedder-'));
  });

  afterEach(async () => {
    await service?.shutdown();
    service = null;
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('embeds queries through it, never loads a local model and leaves the outbox to other processes', async () => {
    const localInitialize = vi.spyOn(Embedder.prototype, 'initialize');
    const queryEmbedder = new RecordingQueryEmbedder();
    service = new MemoryService({
      storagePath: dir,
      analyticsEnabled: false,
      sharedStoreConfig: DISABLED_SHARED_STORE_CONFIG,
      queryEmbedder
    });

    await service.initialize();
    await service.storeUserPrompt('session-a', 'How do we rotate the release signing key safely?');
    await service.retrieveMemories('release signing key rotation', { strategy: 'deep', recordTrace: false });

    expect(service.capabilities.localEmbeddingModel).toBe(false);
    expect(queryEmbedder.texts).toContain('release signing key rotation');
    expect(localInitialize).not.toHaveBeenCalled();
    expect(await service.processPendingEmbeddings()).toBe(0);
  });

  it('reports a local model when none is given', () => {
    service = new MemoryService({ storagePath: dir, analyticsEnabled: false, sharedStoreConfig: DISABLED_SHARED_STORE_CONFIG });

    expect(service.capabilities.localEmbeddingModel).toBe(true);
  });
});
