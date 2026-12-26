import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { createMemoryServiceRegistry } from '../../src/services/memory-service-registry.js';
import type { SharedStoreConfig } from '../../src/core/types.js';

interface FakeService {
  config: Record<string, unknown>;
  disposed?: boolean;
}

const disabledSharedStoreConfig: SharedStoreConfig = {
  enabled: false,
  autoPromote: false,
  searchShared: false,
  minConfidenceForPromotion: 0.8,
  sharedStoragePath: '/home/test/.claude-code/memory/shared'
};

function createRegistry(sessionProject?: { projectHash: string; projectPath: string }) {
  const createdConfigs: Array<Record<string, unknown>> = [];
  const disposedServices: FakeService[] = [];
  const registry = createMemoryServiceRegistry<FakeService>({
    createService: (config) => {
      createdConfigs.push(config as unknown as Record<string, unknown>);
      return { config: config as unknown as Record<string, unknown> };
    },
    disposeService: async (service) => {
      service.disposed = true;
      disposedServices.push(service);
    },
    hashProjectPath: (projectPath) => `hash:${projectPath}`,
    getProjectStoragePath: (projectPath) => `/storage/${projectPath}`,
    getSessionProject: (sessionId) => sessionId === 'known-session' ? sessionProject ?? null : null,
    homedir: () => '/home/test',
    disabledSharedStoreConfig
  });

  return { registry, createdConfigs, disposedServices };
}

describe('createMemoryServiceRegistry', () => {
  it('stays independent from the MemoryService facade to avoid service-locator cycles', () => {
    const source = readFileSync('src/services/memory-service-registry.ts', 'utf8');

    expect(source).not.toContain("from './memory-service.js'");
    expect(source).not.toContain('from "./memory-service.js"');
  });

  it('caches the default writable service with global storage and disabled shared store', () => {
    const { registry, createdConfigs } = createRegistry();

    const first = registry.getDefaultMemoryService();
    const second = registry.getDefaultMemoryService();

    expect(first).toBe(second);
    expect(createdConfigs).toHaveLength(1);
    expect(first.config).toMatchObject({
      storagePath: '~/.claude-code/memory',
      analyticsEnabled: false,
      sharedStoreConfig: disabledSharedStoreConfig
    });
  });

  it('creates fresh read-only services to avoid holding locks', () => {
    const { registry, createdConfigs } = createRegistry();

    const first = registry.getReadOnlyMemoryService();
    const second = registry.getReadOnlyMemoryService();

    expect(first).not.toBe(second);
    expect(createdConfigs).toHaveLength(2);
    expect(first.config).toMatchObject({
      storagePath: '~/.claude-code/memory',
      readOnly: true,
      snapshotReads: true,
      analyticsEnabled: false,
      sharedStoreConfig: disabledSharedStoreConfig
    });
  });

  it('creates fresh project-scoped snapshot readers owned by the caller', () => {
    const { registry, createdConfigs } = createRegistry();

    const first = registry.getReadOnlyMemoryServiceForProject('/workspace/app');
    const second = registry.getReadOnlyMemoryServiceForProject('/workspace/app');

    expect(first).not.toBe(second);
    expect(createdConfigs).toHaveLength(2);
    expect(first.config).toMatchObject({
      storagePath: '/storage//workspace/app',
      projectHash: 'hash:/workspace/app',
      projectPath: '/workspace/app',
      readOnly: true,
      snapshotReads: true,
      analyticsEnabled: false,
      sharedStoreConfig: disabledSharedStoreConfig
    });
  });

  it('caches project services by project hash and preserves project scope config', () => {
    const { registry, createdConfigs } = createRegistry();

    const first = registry.getMemoryServiceForProject('/workspace/app');
    const second = registry.getMemoryServiceForProject('/workspace/app');

    expect(first).toBe(second);
    expect(createdConfigs).toHaveLength(1);
    expect(first.config).toMatchObject({
      storagePath: '/storage//workspace/app',
      projectHash: 'hash:/workspace/app',
      projectPath: '/workspace/app',
      analyticsEnabled: false,
      sharedStoreConfig: disabledSharedStoreConfig
    });
  });

  it('preserves the first shared store config for cached project services', () => {
    const { registry, createdConfigs } = createRegistry();
    const firstSharedConfig: SharedStoreConfig = {
      ...disabledSharedStoreConfig,
      enabled: true,
      searchShared: true,
      sharedStoragePath: '/shared/first'
    };
    const laterSharedConfig: SharedStoreConfig = {
      ...disabledSharedStoreConfig,
      enabled: true,
      autoPromote: true,
      sharedStoragePath: '/shared/later'
    };

    const first = registry.getMemoryServiceForProject('/workspace/app', firstSharedConfig);
    const second = registry.getMemoryServiceForProject('/workspace/app', laterSharedConfig);

    expect(second).toBe(first);
    expect(createdConfigs).toHaveLength(1);
    expect(first.config.sharedStoreConfig).toBe(firstSharedConfig);
    expect(first.config.sharedStoreConfig).not.toBe(laterSharedConfig);
  });

  it('resolves session services from the session registry and falls back to global service', () => {
    const { registry } = createRegistry({
      projectHash: 'registered-hash',
      projectPath: '/workspace/registered'
    });

    const projectService = registry.getMemoryServiceForSession('known-session');
    const directService = registry.getMemoryServiceForProject('/workspace/registered');
    const fallbackService = registry.getMemoryServiceForSession('unknown-session');

    expect(projectService).toBe(directService);
    expect(fallbackService).toBe(registry.getDefaultMemoryService());
  });

  it('keeps registry methods safe when callers destructure a custom registry', () => {
    const { registry } = createRegistry({
      projectHash: 'registered-hash',
      projectPath: '/workspace/registered'
    });
    const {
      getDefaultMemoryService,
      getMemoryServiceForProject,
      getMemoryServiceForSession
    } = registry;

    const projectService = getMemoryServiceForSession('known-session');
    const directService = getMemoryServiceForProject('/workspace/registered');
    const fallbackService = getMemoryServiceForSession('unknown-session');

    expect(projectService).toBe(directService);
    expect(fallbackService).toBe(getDefaultMemoryService());
  });

  it('caches lightweight services separately for project and global sessions', () => {
    const { registry } = createRegistry({
      projectHash: 'registered-hash',
      projectPath: '/workspace/registered'
    });

    const projectService = registry.getLightweightMemoryService('known-session');
    const sameProjectService = registry.getLightweightMemoryService('known-session');
    const globalService = registry.getLightweightMemoryService('unknown-session');

    expect(projectService).toBe(sameProjectService);
    expect(projectService).not.toBe(globalService);
    expect(projectService.config).toMatchObject({
      storagePath: '/storage//workspace/registered',
      projectHash: 'registered-hash',
      projectPath: '/workspace/registered',
      lightweightMode: true,
      analyticsEnabled: false,
      sharedStoreConfig: disabledSharedStoreConfig
    });
    expect(globalService.config).toMatchObject({
      storagePath: '/home/test/.claude-code/memory',
      lightweightMode: true,
      analyticsEnabled: false,
      sharedStoreConfig: disabledSharedStoreConfig
    });
  });

  it('uses the same project storage view for full MCP services and lightweight CLI read services', () => {
    const { registry } = createRegistry();

    const fullProjectService = registry.getMemoryServiceForProject('/workspace/app');
    const lightweightProjectService = registry.getLightweightMemoryServiceForProject('/workspace/app');

    expect(lightweightProjectService).not.toBe(fullProjectService);
    expect(lightweightProjectService.config.storagePath).toBe(fullProjectService.config.storagePath);
    expect(lightweightProjectService.config.projectHash).toBe(fullProjectService.config.projectHash);
    expect(lightweightProjectService.config.projectPath).toBe(fullProjectService.config.projectPath);
  });

  it('caches lightweight project services for CLI read paths without reusing the full project service', () => {
    const { registry, createdConfigs } = createRegistry();

    const fullProjectService = registry.getMemoryServiceForProject('/workspace/app');
    const lightweightProjectService = registry.getLightweightMemoryServiceForProject('/workspace/app');
    const sameLightweightProjectService = registry.getLightweightMemoryServiceForProject('/workspace/app');

    expect(lightweightProjectService).toBe(sameLightweightProjectService);
    expect(lightweightProjectService).not.toBe(fullProjectService);
    expect(createdConfigs).toHaveLength(2);
    expect(lightweightProjectService.config).toMatchObject({
      storagePath: '/storage//workspace/app',
      projectHash: 'hash:/workspace/app',
      projectPath: '/workspace/app',
      lightweightMode: true,
      analyticsEnabled: false,
      sharedStoreConfig: disabledSharedStoreConfig
    });
  });

  it('caches query-embedding services apart from the model-backed ones, for project and global stores', async () => {
    const { registry, createdConfigs, disposedServices } = createRegistry();
    const queryEmbedder = { marker: 'daemon-query-embedder' } as never;

    const project = registry.getQueryEmbeddingMemoryServiceForProject('/repo/app', queryEmbedder);
    const global = registry.getQueryEmbeddingMemoryService(queryEmbedder);

    expect(registry.getQueryEmbeddingMemoryServiceForProject('/repo/app', queryEmbedder)).toBe(project);
    expect(registry.getQueryEmbeddingMemoryService(queryEmbedder)).toBe(global);
    expect(registry.getMemoryServiceForProject('/repo/app')).not.toBe(project);
    expect(registry.getDefaultMemoryService()).not.toBe(global);
    expect(project.config).toMatchObject({
      storagePath: '/storage//repo/app',
      projectHash: 'hash:/repo/app',
      projectPath: '/repo/app',
      analyticsEnabled: false,
      sharedStoreConfig: disabledSharedStoreConfig,
      queryEmbedder
    });
    expect(global.config).toMatchObject({
      storagePath: '~/.claude-code/memory',
      analyticsEnabled: false,
      sharedStoreConfig: disabledSharedStoreConfig,
      queryEmbedder
    });
    expect(createdConfigs).toHaveLength(4);

    await registry.shutdownAll();
    expect(disposedServices).toEqual(expect.arrayContaining([project, global]));
  });

  it('creates uncached services through the explicit factory facade', () => {
    const { registry } = createRegistry();

    const first = registry.createMemoryService({ storagePath: '/tmp/a' });
    const second = registry.createMemoryService({ storagePath: '/tmp/a' });

    expect(first).not.toBe(second);
    expect(first.config).toMatchObject({ storagePath: '/tmp/a' });
  });

  it('shuts down cached services once without retaining caller-owned one-shot services', async () => {
    const { registry, createdConfigs, disposedServices } = createRegistry();
    const cached = registry.getMemoryServiceForProject('/workspace/app');
    const lightweight = registry.getLightweightMemoryServiceForProject('/workspace/app');
    const uncached = registry.createMemoryService({ storagePath: '/tmp/one-shot' });

    await registry.shutdownAll();
    await registry.shutdownAll();

    expect(disposedServices).toHaveLength(2);
    expect(new Set(disposedServices)).toEqual(new Set([cached, lightweight]));
    expect(disposedServices).not.toContain(uncached);
    expect(disposedServices.every((service) => service.disposed)).toBe(true);

    expect(registry.getMemoryServiceForProject('/workspace/app')).not.toBe(cached);
    expect(createdConfigs).toHaveLength(4);
  });
});
