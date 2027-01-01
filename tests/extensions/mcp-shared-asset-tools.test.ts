import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../../src/core/registry/project-path.js', () => ({
  hashProjectPath: (projectPath: string) => projectPath.endsWith('/source') ? 'source-project' : 'destination-project',
  hashLessonProjectPath: (projectPath: string) => projectPath.endsWith('/source') ? 'source-project' : 'destination-project',
  getProjectStoragePath: (projectPath: string) => `${projectPath}/.cml-memory`,
  resolveMemoryRootMarkerPath: () => null
}));

import { LessonRepository } from '../../src/core/operations/lesson-repository.js';
import { MemoryAssetPermissionService } from '../../src/core/operations/memory-asset-permission-service.js';
import { SQLiteEventStore } from '../../src/core/sqlite-event-store.js';
import { createSQLiteDatabase, sqliteClose, sqliteRun } from '../../src/core/sqlite-wrapper.js';
import { SHARED_MEMORY_STORAGE_PATH_ENV } from '../../src/services/memory-service-config.js';
import { handleToolCall } from '../../src/extensions/mcp/handlers.js';

const tempDirs: string[] = [];
const originalSharedPath = process.env[SHARED_MEMORY_STORAGE_PATH_ENV];

function textOf(result: Awaited<ReturnType<typeof handleToolCall>>): string {
  return String(result.content[0]?.text ?? '');
}

function jsonOf(result: Awaited<ReturnType<typeof handleToolCall>>): Record<string, unknown> {
  return JSON.parse(textOf(result)) as Record<string, unknown>;
}

afterEach(() => {
  if (originalSharedPath === undefined) delete process.env[SHARED_MEMORY_STORAGE_PATH_ENV];
  else process.env[SHARED_MEMORY_STORAGE_PATH_ENV] = originalSharedPath;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function createTeamLesson() {
  const root = mkdtempSync(join(tmpdir(), 'cml-mcp-team-'));
  tempDirs.push(root);
  const sourceProjectPath = join(root, 'source');
  const projectPath = join(root, 'destination');
  process.env[SHARED_MEMORY_STORAGE_PATH_ENV] = join(root, 'shared');
  const store = new SQLiteEventStore(join(sourceProjectPath, '.cml-memory', 'events.sqlite'));
  await store.initialize();
  try {
    const projectHash = 'source-project';
    const lesson = await new LessonRepository(store.getDatabase()).upsert({
      projectHash, name: 'Restricted deployment', trigger: 'release', steps: ['check logs'], sourceEventIds: ['event-2']
    });
    const assetId = `lesson:${lesson.lessonId}`;
    const owner = { projectHash, requesterActorId: 'owner', assetId };
    const permissions = new MemoryAssetPermissionService(store.getDatabase());
    await permissions.create({
      ...owner, assetType: 'lesson', title: lesson.name, visibility: 'team', sourceRefs: [assetId],
      metadata: { internal: 'restricted notes' }
    });
    return { store, permissions, owner, lesson, sourceProjectPath, projectPath };
  } catch (error) {
    await store.close();
    throw error;
  }
}

describe('MCP shared canonical asset reads', () => {
  it('requires matching principals and a current team read grant even with an active local binding', async () => {
    const { store, permissions, owner, lesson, sourceProjectPath, projectPath } = await createTeamLesson();
    try {
      const sourceActorId = 'member';
      const requesterActorId = 'destination-actor';
      const read = async (canonicalId = lesson.lessonId) => jsonOf(await handleToolCall('mem-shared-asset-get', {
        projectPath, requesterActorId, sourceProjectPath, sourceActorId, canonicalType: 'lesson', canonicalId
      }));
      const link = (sharedPrincipalId: string) => handleToolCall('mem-shared-actor-link', {
        projectPath, requesterActorId, sharedPrincipalId
      });
      await handleToolCall('mem-shared-actor-link', {
        projectPath: sourceProjectPath, requesterActorId: sourceActorId, sharedPrincipalId: 'principal-a'
      });
      await link('principal-a');
      const missing = await read('missing');
      expect(missing).toEqual({ operation: 'mem-shared-asset-get', projectHash: 'destination-project', found: false });
      expect(await read()).toEqual(missing);

      const member = { ...owner, actorId: sourceActorId };
      await permissions.bind(member);
      const localRead = () => permissions.check({ ...owner, requesterActorId: sourceActorId, permission: 'read' }).decision;
      expect(localRead()).toMatchObject({ allowed: true, source: 'binding' });
      expect(await read()).toEqual(missing);
      await permissions.setGrant({ ...member, permissions: ['read'] });
      expect(await read()).toMatchObject({ found: true, asset: { canonical: { lessonId: lesson.lessonId } } });
      await handleToolCall('mem-shared-actor-unlink', { projectPath, requesterActorId });
      expect(await read()).toEqual(missing);
      await link('principal-b');
      expect(await read()).toEqual(missing);
      await link('principal-a');
      expect(await read()).toMatchObject({ found: true });
      await permissions.update({ ...owner, status: 'archived' });
      expect(await read()).toEqual(missing);
      await permissions.update({ ...owner, status: 'active' });
      expect(await read()).toMatchObject({ found: true });
      await permissions.setGrant({ ...member, permissions: [] });
      expect(localRead()).toMatchObject({ allowed: true, source: 'binding' });
      expect(await read()).toEqual(missing);
    } finally {
      await store.close();
    }
  });

  it('hides team records from write-only update responses and catalog previews', async () => {
    const { store, permissions, owner, lesson, sourceProjectPath } = await createTeamLesson();
    try {
      const editor = { projectPath: sourceProjectPath, requesterActorId: 'editor' };
      await permissions.setGrant({ ...owner, actorId: editor.requesterActorId, permissions: ['write'] });
      const updated = jsonOf(await handleToolCall('mem-asset-update', {
        ...editor, assetId: owner.assetId, title: 'Edited title'
      }));
      expect(updated).toEqual({ operation: 'mem-asset-update', projectHash: owner.projectHash, updated: true });
      expect(await permissions.get(owner)).toMatchObject({
        title: 'Edited title', sourceRefs: [owner.assetId], metadata: { internal: 'restricted notes' }
      });
      const preview = jsonOf(await handleToolCall('mem-asset-catalog-sync', editor));
      expect(preview).toMatchObject({ dryRun: true, returnedItems: 0, items: [] });
      expect(JSON.stringify(preview)).not.toContain(lesson.lessonId);
      expect(JSON.stringify(preview)).not.toContain(lesson.name);
      const visible = jsonOf(await handleToolCall('mem-asset-catalog-sync', {
        ...editor, requesterActorId: owner.requesterActorId
      }));
      expect(visible).toMatchObject({ items: [{ assetId: owner.assetId, title: lesson.name }] });
    } finally {
      await store.close();
    }
  });

  it('requires identity mapping and source shared state before returning a lesson', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cml-mcp-shared-asset-'));
    tempDirs.push(root);
    const destinationProjectPath = join(root, 'destination');
    const sourceProjectPath = join(root, 'source');
    const sharedStorePath = join(root, 'shared');
    process.env[SHARED_MEMORY_STORAGE_PATH_ENV] = sharedStorePath;

    const sourceStore = new SQLiteEventStore(join(sourceProjectPath, '.cml-memory', 'events.sqlite'));
    await sourceStore.initialize();
    try {
      const lessons = new LessonRepository(sourceStore.getDatabase());
      const permissions = new MemoryAssetPermissionService(sourceStore.getDatabase());
      const lesson = await lessons.upsert({
        projectHash: 'source-project',
        name: 'Shared deploy order', trigger: 'deployment', steps: ['verify first'], sourceEventIds: ['event-1']
      });
      const assetId = `lesson:${lesson.lessonId}`;
      await permissions.create({
        projectHash: lesson.projectHash!, requesterActorId: 'source-owner', assetId, assetType: 'lesson',
        title: lesson.name, visibility: 'shared', sourceRefs: [assetId]
      });

      await handleToolCall('mem-shared-actor-link', {
        projectPath: destinationProjectPath, requesterActorId: 'destination-actor', sharedPrincipalId: 'principal-a'
      });
      await handleToolCall('mem-shared-actor-link', {
        projectPath: sourceProjectPath, requesterActorId: 'source-actor', sharedPrincipalId: 'principal-a'
      });

      const allowed = jsonOf(await handleToolCall('mem-shared-asset-get', {
        projectPath: destinationProjectPath,
        requesterActorId: 'destination-actor',
        sourceProjectPath,
        sourceActorId: 'source-actor',
        canonicalType: 'lesson',
        canonicalId: lesson.lessonId
      }));
      expect(allowed).toMatchObject({
        operation: 'mem-shared-asset-get', found: true,
        asset: { asset: { assetId, visibility: 'shared' }, canonical: { lessonId: lesson.lessonId } }
      });

      const wrongActor = jsonOf(await handleToolCall('mem-shared-asset-get', {
        projectPath: destinationProjectPath,
        requesterActorId: 'destination-actor',
        sourceProjectPath,
        sourceActorId: 'other-source-actor',
        canonicalType: 'lesson',
        canonicalId: lesson.lessonId
      }));
      expect(wrongActor).toEqual(expect.objectContaining({ found: false }));

      await permissions.update({
        projectHash: lesson.projectHash!, requesterActorId: 'source-owner', assetId, visibility: 'private'
      });
      const privateAsset = jsonOf(await handleToolCall('mem-shared-asset-get', {
        projectPath: destinationProjectPath,
        requesterActorId: 'destination-actor',
        sourceProjectPath,
        sourceActorId: 'source-actor',
        canonicalType: 'lesson',
        canonicalId: lesson.lessonId
      }));
      expect(privateAsset).toEqual(expect.objectContaining({ found: false }));
    } finally {
      await sourceStore.close();
    }
  });

  it('returns found false when the source database predates the asset schema', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cml-mcp-shared-asset-legacy-'));
    tempDirs.push(root);
    const destinationProjectPath = join(root, 'destination');
    const sourceProjectPath = join(root, 'source');
    process.env[SHARED_MEMORY_STORAGE_PATH_ENV] = join(root, 'shared');

    await handleToolCall('mem-shared-actor-link', {
      projectPath: destinationProjectPath, requesterActorId: 'destination-actor', sharedPrincipalId: 'principal-a'
    });
    await handleToolCall('mem-shared-actor-link', {
      projectPath: sourceProjectPath, requesterActorId: 'source-actor', sharedPrincipalId: 'principal-a'
    });

    const sourceStoragePath = join(sourceProjectPath, '.cml-memory');
    mkdirSync(sourceStoragePath, { recursive: true });
    const legacyDb = createSQLiteDatabase(join(sourceStoragePath, 'events.sqlite'));
    sqliteRun(legacyDb, `CREATE TABLE legacy_events (event_id TEXT PRIMARY KEY)`);
    sqliteClose(legacyDb);

    const result = await handleToolCall('mem-shared-asset-get', {
      projectPath: destinationProjectPath,
      requesterActorId: 'destination-actor',
      sourceProjectPath,
      sourceActorId: 'source-actor',
      canonicalType: 'lesson',
      canonicalId: 'legacy-lesson'
    });

    expect(result.isError).not.toBe(true);
    expect(jsonOf(result)).toEqual(expect.objectContaining({ found: false }));
    expect(textOf(result)).not.toContain('no such table');
  });

  it('does not create shared storage for status, search, unlink, or asset reads', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cml-mcp-shared-readonly-'));
    tempDirs.push(root);
    const destinationProjectPath = join(root, 'destination');
    const sourceProjectPath = join(root, 'source');
    const sharedStorePath = join(root, 'shared');
    process.env[SHARED_MEMORY_STORAGE_PATH_ENV] = sharedStorePath;

    const status = jsonOf(await handleToolCall('mem-shared-actor-status', {
      projectPath: destinationProjectPath, requesterActorId: 'destination-actor'
    }));
    const search = jsonOf(await handleToolCall('mem-shared-search', {
      projectPath: destinationProjectPath, requesterActorId: 'destination-actor', query: 'timeout'
    }));
    const unlink = jsonOf(await handleToolCall('mem-shared-actor-unlink', {
      projectPath: destinationProjectPath, requesterActorId: 'destination-actor'
    }));
    const asset = jsonOf(await handleToolCall('mem-shared-asset-get', {
      projectPath: destinationProjectPath,
      requesterActorId: 'destination-actor',
      sourceProjectPath,
      sourceActorId: 'source-actor',
      canonicalType: 'lesson',
      canonicalId: 'missing'
    }));

    expect(status).toEqual(expect.objectContaining({ linked: false }));
    expect(search).toEqual(expect.objectContaining({ linked: false, count: 0, entries: [] }));
    expect(unlink).toEqual(expect.objectContaining({ unlinked: false }));
    expect(asset).toEqual(expect.objectContaining({ found: false }));
    expect(existsSync(sharedStorePath)).toBe(false);

    await handleToolCall('mem-shared-actor-link', {
      projectPath: destinationProjectPath, requesterActorId: 'destination-actor', sharedPrincipalId: 'principal-a'
    });
    expect(existsSync(join(sharedStorePath, 'shared.duckdb'))).toBe(true);
  });
});
