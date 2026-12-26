/**
 * Memory Service Registry
 *
 * Owns process-local MemoryService instance caching and project/session service
 * resolution. Keeping this out of MemoryService prevents the compatibility
 * facade from also being the application-level service locator.
 */

import * as path from 'path';

import type { Embedder } from '../core/embedder.js';
import type { SharedStoreConfig } from '../core/types.js';
import type { MemoryServiceConfig } from './memory-service-config.js';

export type MemoryServiceRegistryConfig = MemoryServiceConfig & {
  projectHash?: string;
  projectPath?: string;
  sharedStoreConfig?: SharedStoreConfig;
};

export interface MemoryServiceRegistryDeps<TService> {
  createService: (config: MemoryServiceRegistryConfig) => TService;
  disposeService?: (service: TService) => void | Promise<void>;
  hashProjectPath: (projectPath: string) => string;
  getProjectStoragePath: (projectPath: string) => string;
  getSessionProject: (sessionId: string) => { projectHash: string; projectPath: string } | null;
  homedir: () => string;
  disabledSharedStoreConfig: SharedStoreConfig;
  serviceCache?: Map<string, TService>;
}

export interface MemoryServiceRegistry<TService> {
  getDefaultMemoryService(): TService;
  getReadOnlyMemoryService(): TService;
  getReadOnlyMemoryServiceForProject(projectPath: string): TService;
  getMemoryServiceForProject(projectPath: string, sharedStoreConfig?: SharedStoreConfig): TService;
  getMemoryServiceForSession(sessionId: string): TService;
  getQueryEmbeddingMemoryService(queryEmbedder: Embedder): TService;
  getQueryEmbeddingMemoryServiceForProject(projectPath: string, queryEmbedder: Embedder): TService;
  getLightweightMemoryService(sessionId: string): TService;
  getLightweightMemoryServiceForProject(projectPath: string): TService;
  createMemoryService(config: MemoryServiceRegistryConfig): TService;
  shutdownAll(): Promise<void>;
}

const GLOBAL_KEY = '__global__';

export function createMemoryServiceRegistry<TService>(
  deps: MemoryServiceRegistryDeps<TService>
): MemoryServiceRegistry<TService> {
  const serviceCache = deps.serviceCache ?? new Map<string, TService>();
  const ownedServices = new Set<TService>();
  const createOwnedService = (config: MemoryServiceRegistryConfig): TService => {
    const service = deps.createService(config);
    ownedServices.add(service);
    return service;
  };

  const getDefaultMemoryService = (): TService => {
    if (!serviceCache.has(GLOBAL_KEY)) {
      serviceCache.set(GLOBAL_KEY, createOwnedService({
        storagePath: '~/.claude-code/memory',
        analyticsEnabled: false,
        sharedStoreConfig: deps.disabledSharedStoreConfig
      }));
    }
    return serviceCache.get(GLOBAL_KEY)!;
  };

  // Read-only and explicit factory services are intentionally uncached. Their
  // callers own their lifetime; retaining every dashboard/API request here
  // would turn shutdown bookkeeping into a process-lifetime memory leak.
  const getReadOnlyMemoryService = (): TService => deps.createService({
    storagePath: '~/.claude-code/memory',
    readOnly: true,
    snapshotReads: true,
    analyticsEnabled: false,
    sharedStoreConfig: deps.disabledSharedStoreConfig
  });

  const getReadOnlyMemoryServiceForProject = (projectPath: string): TService => {
    const projectHash = deps.hashProjectPath(projectPath);
    return deps.createService({
      storagePath: deps.getProjectStoragePath(projectPath),
      projectHash,
      projectPath,
      readOnly: true,
      snapshotReads: true,
      analyticsEnabled: false,
      sharedStoreConfig: deps.disabledSharedStoreConfig
    });
  };

  const getMemoryServiceForProject = (
    projectPath: string,
    sharedStoreConfig?: SharedStoreConfig
  ): TService => {
    const hash = deps.hashProjectPath(projectPath);

    if (!serviceCache.has(hash)) {
      serviceCache.set(hash, createOwnedService({
        storagePath: deps.getProjectStoragePath(projectPath),
        projectHash: hash,
        projectPath,
        sharedStoreConfig: sharedStoreConfig ?? deps.disabledSharedStoreConfig,
        analyticsEnabled: false
      }));
    }

    // Project services are keyed only by project hash. This intentionally means
    // the first sharedStoreConfig used for a project wins; later calls for the
    // same project reuse the cached instance to preserve historical lock/cache
    // semantics instead of replacing the service graph under existing callers.
    return serviceCache.get(hash)!;
  };

  const getMemoryServiceForSession = (sessionId: string): TService => {
    const projectInfo = deps.getSessionProject(sessionId);

    if (projectInfo) {
      return getMemoryServiceForProject(projectInfo.projectPath);
    }

    return getDefaultMemoryService();
  };

  // Writable services that embed queries through `queryEmbedder` instead of a
  // local model. Cached apart from the model-backed services; like those, the
  // first embedder given for a store wins.
  const getQueryEmbeddingMemoryService = (queryEmbedder: Embedder): TService => {
    const key = 'query_embedding_global';
    if (!serviceCache.has(key)) {
      serviceCache.set(key, createOwnedService({
        storagePath: '~/.claude-code/memory',
        analyticsEnabled: false,
        sharedStoreConfig: deps.disabledSharedStoreConfig,
        queryEmbedder
      }));
    }
    return serviceCache.get(key)!;
  };

  const getQueryEmbeddingMemoryServiceForProject = (projectPath: string, queryEmbedder: Embedder): TService => {
    const hash = deps.hashProjectPath(projectPath);
    const key = `query_embedding_${hash}`;
    if (!serviceCache.has(key)) {
      serviceCache.set(key, createOwnedService({
        storagePath: deps.getProjectStoragePath(projectPath),
        projectHash: hash,
        projectPath,
        analyticsEnabled: false,
        sharedStoreConfig: deps.disabledSharedStoreConfig,
        queryEmbedder
      }));
    }
    return serviceCache.get(key)!;
  };

  const getOrCreateLightweightProjectService = (
    projectHash: string,
    projectPath: string
  ): TService => {
    const key = `lightweight_${projectHash}`;
    if (!serviceCache.has(key)) {
      serviceCache.set(key, createOwnedService({
        storagePath: deps.getProjectStoragePath(projectPath),
        projectHash,
        projectPath,
        lightweightMode: true,
        analyticsEnabled: false,
        sharedStoreConfig: deps.disabledSharedStoreConfig
      }));
    }

    return serviceCache.get(key)!;
  };

  const getLightweightMemoryService = (sessionId: string): TService => {
    const projectInfo = deps.getSessionProject(sessionId);
    if (projectInfo) {
      return getOrCreateLightweightProjectService(projectInfo.projectHash, projectInfo.projectPath);
    }

    const key = 'lightweight_global';
    if (!serviceCache.has(key)) {
      serviceCache.set(key, createOwnedService({
        storagePath: path.join(deps.homedir(), '.claude-code', 'memory'),
        lightweightMode: true,
        analyticsEnabled: false,
        sharedStoreConfig: deps.disabledSharedStoreConfig
      }));
    }

    return serviceCache.get(key)!;
  };

  const getLightweightMemoryServiceForProject = (projectPath: string): TService => {
    const projectHash = deps.hashProjectPath(projectPath);
    return getOrCreateLightweightProjectService(projectHash, projectPath);
  };

  const shutdownAll = async (): Promise<void> => {
    const services = Array.from(ownedServices);
    // Clear first so repeated close signals cannot dispose the same native or
    // vector resources twice.
    ownedServices.clear();
    serviceCache.clear();
    if (!deps.disposeService || services.length === 0) return;

    const settled = await Promise.allSettled(services.map((service) => deps.disposeService!(service)));
    const failures = settled
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);
    if (failures.length > 0) {
      throw new AggregateError(failures, `Failed to shut down ${failures.length} memory service(s)`);
    }
  };

  return {
    getDefaultMemoryService,
    getReadOnlyMemoryService,
    getReadOnlyMemoryServiceForProject,
    getMemoryServiceForProject,
    getMemoryServiceForSession,
    getQueryEmbeddingMemoryService,
    getQueryEmbeddingMemoryServiceForProject,
    getLightweightMemoryService,
    getLightweightMemoryServiceForProject,
    createMemoryService: (config: MemoryServiceRegistryConfig): TService => deps.createService(config),
    shutdownAll
  };
}
