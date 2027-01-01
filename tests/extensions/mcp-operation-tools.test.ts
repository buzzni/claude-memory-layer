import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const fakeDb = { kind: 'fake-db' };
  const sqliteInstances: Array<{
    dbPath: string;
    options: Record<string, unknown>;
    initialize: ReturnType<typeof vi.fn>;
    getDatabase: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }> = [];

  const SQLiteEventStore = vi.fn(function SQLiteEventStoreMock(dbPath: string, options: Record<string, unknown>) {
    const instance = {
      dbPath,
      options,
      initialize: vi.fn(async () => undefined),
      getDatabase: vi.fn(() => fakeDb),
      close: vi.fn(async () => undefined)
    };
    sqliteInstances.push(instance);
    return instance;
  });

  function createService() {
    return { initialize: vi.fn(async () => undefined) };
  }

  const defaultService = createService();
  const projectService = createService();

  const facetRepository = {
    query: vi.fn(),
    assign: vi.fn()
  };
  const actionRepository = {
    list: vi.fn(),
    update: vi.fn()
  };
  const frontierService = {
    rank: vi.fn()
  };
  const checkpointRepository = {
    create: vi.fn(),
    list: vi.fn()
  };
  const lessonRepository = {
    list: vi.fn(),
    get: vi.fn(),
    getByProjectAndName: vi.fn()
  };
  const lessonService = {
    saveCurated: vi.fn()
  };
  const graphPathService = {
    expand: vi.fn()
  };
  const queryEntityExtractor = {
    extract: vi.fn()
  };
  const memoryAssetPermissionService = {
    create: vi.fn(),
    get: vi.fn(),
    list: vi.fn(),
    update: vi.fn(),
    bind: vi.fn(),
    setGrant: vi.fn(),
    check: vi.fn()
  };
  const memoryAssetCatalogService = {
    sync: vi.fn()
  };
  const canonicalMemoryAccessService = {
    mode: 'legacy' as 'legacy' | 'registered' | 'strict',
    requireRequester: vi.fn(),
    requireUnregisteredWrite: vi.fn(),
    check: vi.fn(),
    require: vi.fn()
  };
  const coreMemoryBlockRepository = {
    get: vi.fn(),
    listByProject: vi.fn(),
    upsert: vi.fn()
  };
  const identitySchema = { parse: vi.fn((value: unknown) => value) };

  return {
    fakeDb,
    sqliteInstances,
    SQLiteEventStore,
    defaultService,
    projectService,
    getDefaultMemoryService: vi.fn(() => defaultService),
    getMemoryServiceForProject: vi.fn(() => projectService),
    hashProjectPath: vi.fn(() => 'deadbeef'),
    getProjectStoragePath: vi.fn(() => '/tmp/cml-project-store'),
    facetRepository,
    actionRepository,
    frontierService,
    checkpointRepository,
    lessonRepository,
    lessonService,
    graphPathService,
    queryEntityExtractor,
    memoryAssetPermissionService,
    memoryAssetCatalogService,
    canonicalMemoryAccessService,
    coreMemoryBlockRepository,
    FacetRepository: vi.fn(function FacetRepositoryMock() { return facetRepository; }),
    ActionRepository: vi.fn(function ActionRepositoryMock() { return actionRepository; }),
    FrontierService: vi.fn(function FrontierServiceMock() { return frontierService; }),
    CheckpointRepository: vi.fn(function CheckpointRepositoryMock() { return checkpointRepository; }),
    LessonRepository: vi.fn(function LessonRepositoryMock() { return lessonRepository; }),
    LessonService: vi.fn(function LessonServiceMock() { return lessonService; }),
    GraphPathService: vi.fn(function GraphPathServiceMock() { return graphPathService; }),
    QueryEntityExtractor: vi.fn(function QueryEntityExtractorMock() { return queryEntityExtractor; }),
    MemoryAssetPermissionService: vi.fn(function MemoryAssetPermissionServiceMock() { return memoryAssetPermissionService; }),
    MemoryAssetCatalogService: vi.fn(function MemoryAssetCatalogServiceMock() { return memoryAssetCatalogService; }),
    CanonicalMemoryAccessService: vi.fn(function CanonicalMemoryAccessServiceMock() { return canonicalMemoryAccessService; }),
    CoreMemoryBlockRepository: vi.fn(function CoreMemoryBlockRepositoryMock() { return coreMemoryBlockRepository; }),
    identitySchema,
    runRetentionAudit: vi.fn()
  };
});

vi.mock('../../src/services/memory-service.js', () => ({
  getDefaultMemoryService: mocks.getDefaultMemoryService,
  getMemoryServiceForProject: mocks.getMemoryServiceForProject,
  // The default runtime's daemon-embedding services resolve the same stores.
  getQueryEmbeddingMemoryService: () => mocks.getDefaultMemoryService(),
  getQueryEmbeddingMemoryServiceForProject: (projectPath: string) => mocks.getMemoryServiceForProject(projectPath),
  shutdownMemoryServices: vi.fn(async () => undefined)
}));

vi.mock('../../src/core/registry/project-path.js', () => ({
  hashProjectPath: mocks.hashProjectPath,
  hashLessonProjectPath: mocks.hashProjectPath,
  getProjectStoragePath: mocks.getProjectStoragePath,
  resolveMemoryRootMarkerPath: () => null
}));

// Read-only lesson tools open a validated snapshot instead of SQLiteEventStore;
// route that through the same fake database.
vi.mock('../../src/core/registry/existing-store.js', () => ({
  ExistingStoreReadError: class ExistingStoreReadError extends Error {},
  withExistingStoreReadSnapshot: (_projectHash: string, callback: (db: unknown, resolution: unknown) => unknown) =>
    callback(mocks.fakeDb, { status: 'existing' })
}));

vi.mock('../../src/core/sqlite-event-store.js', () => ({
  SQLiteEventStore: mocks.SQLiteEventStore
}));

vi.mock('../../src/core/operations/index.js', () => ({
  FacetRepository: mocks.FacetRepository,
  ActionRepository: mocks.ActionRepository,
  FrontierService: mocks.FrontierService,
  CheckpointRepository: mocks.CheckpointRepository,
  LessonRepository: mocks.LessonRepository,
  LessonService: mocks.LessonService,
  GraphPathService: mocks.GraphPathService,
  QueryEntityExtractor: mocks.QueryEntityExtractor,
  MemoryAssetPermissionService: mocks.MemoryAssetPermissionService,
  MemoryAssetCatalogService: mocks.MemoryAssetCatalogService,
  CanonicalMemoryAccessService: mocks.CanonicalMemoryAccessService,
  CoreMemoryBlockRepository: mocks.CoreMemoryBlockRepository,
  MemoryAssetPermissionSchema: mocks.identitySchema,
  MemoryAssetStatusSchema: mocks.identitySchema,
  MemoryAssetTypeSchema: mocks.identitySchema,
  MemoryAssetVisibilitySchema: mocks.identitySchema,
  runRetentionAudit: mocks.runRetentionAudit
}));

const { tools } = await import('../../src/extensions/mcp/tools.js');
const { handleToolCall } = await import('../../src/extensions/mcp/handlers.js');

function toolByName(name: string) {
  return tools.find((tool) => tool.name === name);
}

function propertiesFor(name: string): Record<string, unknown> {
  const tool = toolByName(name);
  expect(tool, `${name} should be registered`).toBeDefined();
  expect(tool?.inputSchema).toMatchObject({ type: 'object' });
  return tool?.inputSchema.properties as Record<string, unknown>;
}

function requiredFor(name: string): string[] {
  return (toolByName(name)?.inputSchema.required as string[] | undefined) ?? [];
}

function textOf(result: Awaited<ReturnType<typeof handleToolCall>>): string {
  const first = result.content[0];
  return first?.type === 'text' ? String(first.text ?? '') : '';
}

function jsonOf(result: Awaited<ReturnType<typeof handleToolCall>>): Record<string, unknown> {
  return JSON.parse(textOf(result)) as Record<string, unknown>;
}

function resetOperationMocks() {
  mocks.sqliteInstances.length = 0;
  mocks.SQLiteEventStore.mockClear();
  mocks.getDefaultMemoryService.mockClear();
  mocks.getMemoryServiceForProject.mockClear();
  mocks.hashProjectPath.mockClear().mockReturnValue('deadbeef');
  mocks.getProjectStoragePath.mockClear().mockReturnValue('/tmp/cml-project-store');
  mocks.defaultService.initialize.mockClear();
  mocks.projectService.initialize.mockClear();

  mocks.FacetRepository.mockClear();
  mocks.ActionRepository.mockClear();
  mocks.FrontierService.mockClear();
  mocks.CheckpointRepository.mockClear();
  mocks.LessonRepository.mockClear();
  mocks.LessonService.mockClear();
  mocks.GraphPathService.mockClear();
  mocks.QueryEntityExtractor.mockClear();
  mocks.MemoryAssetPermissionService.mockClear();
  mocks.MemoryAssetCatalogService.mockClear();
  mocks.CanonicalMemoryAccessService.mockClear();
  mocks.CoreMemoryBlockRepository.mockClear();
  mocks.runRetentionAudit.mockReset();

  mocks.facetRepository.query.mockReset().mockResolvedValue([]);
  mocks.facetRepository.assign.mockReset().mockResolvedValue({
    id: 'facet-1',
    targetType: 'event',
    targetId: 'event-1',
    dimension: 'workflow',
    value: 'release',
    confidence: 1,
    source: 'manual',
    evidenceEventIds: [],
    projectHash: 'deadbeef',
    createdAt: new Date('2026-05-01T00:00:00.000Z'),
    updatedAt: new Date('2026-05-01T00:00:00.000Z')
  });
  mocks.actionRepository.list.mockReset().mockResolvedValue([]);
  mocks.actionRepository.update.mockReset().mockResolvedValue({
    actionId: '11111111-1111-4111-8111-111111111111',
    projectHash: 'deadbeef',
    title: 'Ship handler tests',
    status: 'done',
    priority: 50,
    sourceEventIds: ['event-1'],
    relatedEntityIds: [],
    createdAt: new Date('2026-05-01T00:00:00.000Z'),
    updatedAt: new Date('2026-05-01T01:00:00.000Z')
  });
  mocks.frontierService.rank.mockReset().mockResolvedValue([]);
  mocks.checkpointRepository.create.mockReset().mockResolvedValue({
    checkpointId: '22222222-2222-4222-8222-222222222222',
    projectHash: 'deadbeef',
    actionId: '11111111-1111-4111-8111-111111111111',
    title: 'safe checkpoint',
    summary: 'safe checkpoint',
    stateJson: {},
    sourceEventIds: [],
    createdAt: new Date('2026-05-01T00:00:00.000Z')
  });
  mocks.checkpointRepository.list.mockReset().mockResolvedValue([]);
  mocks.lessonRepository.list.mockReset().mockResolvedValue([]);
  mocks.lessonRepository.getByProjectAndName.mockReset().mockReturnValue(null);
  mocks.lessonRepository.get.mockReset().mockReturnValue(null);
  mocks.lessonService.saveCurated.mockReset().mockResolvedValue({
    lessonId: '33333333-3333-4333-8333-333333333333',
    projectHash: 'deadbeef',
    name: 'Deploy GPU before API',
    trigger: 'When rolling out a runtime split',
    steps: ['Roll out GPU', 'Verify readiness', 'Roll out API'],
    confidence: 1,
    sourceSessionIds: ['curated:operator'],
    sourceEventIds: [],
    failureModes: [],
    skillCandidate: true,
    sourceClass: 'curated',
    createdAt: new Date('2026-05-01T00:00:00.000Z'),
    updatedAt: new Date('2026-05-01T00:00:00.000Z')
  });
  mocks.graphPathService.expand.mockReset().mockReturnValue({
    startNodes: [],
    effectiveMaxHops: 1,
    paths: []
  });
  mocks.queryEntityExtractor.extract.mockReset().mockReturnValue({
    query: 'empty',
    candidates: []
  });
  const asset = {
    assetId: 'asset-1',
    projectHash: 'deadbeef',
    assetType: 'lesson',
    title: 'Safe deployment order',
    ownerActorId: 'owner',
    version: 1,
    status: 'active',
    visibility: 'private',
    sourceRefs: ['lesson-1'],
    createdAt: new Date('2026-05-01T00:00:00.000Z'),
    updatedAt: new Date('2026-05-01T00:00:00.000Z')
  };
  mocks.memoryAssetPermissionService.create.mockReset().mockResolvedValue(asset);
  mocks.memoryAssetPermissionService.get.mockReset().mockResolvedValue(asset);
  mocks.memoryAssetPermissionService.list.mockReset().mockResolvedValue([asset]);
  mocks.memoryAssetPermissionService.update.mockReset().mockResolvedValue({ ...asset, version: 2 });
  mocks.memoryAssetPermissionService.bind.mockReset().mockResolvedValue({
    projectHash: 'deadbeef', assetId: 'asset-1', actorId: 'agent-a', injectionMode: 'reference', priority: 0, enabled: true,
    createdAt: new Date('2026-05-01T00:00:00.000Z'), updatedAt: new Date('2026-05-01T00:00:00.000Z')
  });
  mocks.memoryAssetPermissionService.setGrant.mockReset().mockResolvedValue({
    projectHash: 'deadbeef', assetId: 'asset-1', actorId: 'agent-a', permissions: ['read'], createdBy: 'owner',
    createdAt: new Date('2026-05-01T00:00:00.000Z'), updatedAt: new Date('2026-05-01T00:00:00.000Z')
  });
  mocks.memoryAssetPermissionService.check.mockReset().mockReturnValue({
    asset,
    decision: { allowed: true, permission: 'read', source: 'grant', reason: 'explicit actor grant' }
  });
  mocks.memoryAssetCatalogService.sync.mockReset().mockResolvedValue({
    dryRun: true,
    projectHash: 'deadbeef',
    totalCandidates: 1,
    scanned: 1,
    truncated: false,
    planned: 1,
    created: 0,
    existing: 0,
    conflicts: 0,
    items: [{
      action: 'create',
      candidate: {
        canonicalType: 'lesson',
        canonicalId: 'lesson-1',
        assetId: 'lesson:lesson-1',
        assetType: 'lesson',
        title: 'Safe deployment order',
        status: 'active',
        sourceRefs: ['lesson:lesson-1'],
        metadata: { canonicalType: 'lesson', canonicalId: 'lesson-1' }
      }
    }]
  });
  mocks.canonicalMemoryAccessService.mode = 'legacy';
  mocks.canonicalMemoryAccessService.requireRequester.mockReset();
  mocks.canonicalMemoryAccessService.requireUnregisteredWrite.mockReset().mockReturnValue({
    allowed: true, mode: 'legacy', registered: false, source: 'legacy'
  });
  mocks.canonicalMemoryAccessService.check.mockReset().mockReturnValue({
    allowed: true, mode: 'legacy', registered: false, source: 'legacy'
  });
  mocks.canonicalMemoryAccessService.require.mockReset().mockReturnValue({
    allowed: true, mode: 'legacy', registered: false, source: 'legacy'
  });
  mocks.coreMemoryBlockRepository.get.mockReset().mockResolvedValue(null);
  mocks.coreMemoryBlockRepository.listByProject.mockReset().mockResolvedValue([]);
  mocks.coreMemoryBlockRepository.upsert.mockReset().mockResolvedValue({
    projectHash: 'deadbeef',
    blockKey: 'project',
    content: 'Keep releases reversible',
    sourceEventIds: [],
    updatedBy: 'operator',
    createdAt: new Date('2026-05-01T00:00:00.000Z'),
    updatedAt: new Date('2026-05-01T00:00:00.000Z')
  });
  mocks.runRetentionAudit.mockReturnValue({
    dryRun: true,
    projectHash: 'deadbeef',
    policyVersion: 'retention-policy.v1',
    scanned: 0,
    limit: 50,
    decisions: { keep: 0, review: 0, downgrade: 0, quarantine: 0, tombstone_candidate: 0 },
    wouldChange: 0,
    samples: []
  });
}

describe('MCP memory operation tool definitions', () => {
  const operationToolNames = [
    'mem-facet-query',
    'mem-facet-tag',
    'mem-action-list',
    'mem-action-update',
    'mem-frontier',
    'mem-checkpoint-create',
    'mem-checkpoint-list',
    'mem-retention-audit',
    'mem-graph-query',
    'mem-lesson-list',
    'mem-lesson-get',
    'mem-lesson-save',
    'mem-asset-create',
    'mem-asset-get',
    'mem-asset-list',
    'mem-asset-catalog-sync',
    'mem-asset-update',
    'mem-asset-bind',
    'mem-asset-grant-set',
    'mem-asset-check'
  ];

  it('registers the curated memory operations tool surface exactly once', () => {
    const registered = tools.map((tool) => tool.name);

    for (const name of operationToolNames) {
      expect(registered.filter((registeredName) => registeredName === name)).toHaveLength(1);
    }
  });

  it('advertises an explicit actor mapping before scoped shared search', () => {
    const sharedToolNames = [
      'mem-shared-actor-link',
      'mem-shared-actor-status',
      'mem-shared-actor-unlink',
      'mem-shared-search',
      'mem-shared-asset-get'
    ];
    const registered = tools.map((tool) => tool.name);
    for (const name of sharedToolNames) {
      expect(registered.filter((registeredName) => registeredName === name)).toHaveLength(1);
      expect(requiredFor(name)).toEqual(expect.arrayContaining(['projectPath', 'requesterActorId']));
    }
    expect(requiredFor('mem-shared-actor-link')).toContain('sharedPrincipalId');
    expect(requiredFor('mem-shared-search')).toContain('query');
    expect(String(toolByName('mem-shared-search')?.description)).toContain('explicitly linked');
    expect(requiredFor('mem-shared-asset-get')).toEqual(expect.arrayContaining([
      'sourceProjectPath', 'sourceActorId', 'canonicalType', 'canonicalId'
    ]));
    expect(propertiesFor('mem-shared-asset-get').canonicalType).toMatchObject({
      enum: ['lesson', 'core_memory_block']
    });
  });

  it('requires projectPath on all operation tools to avoid cross-project leakage', () => {
    for (const name of operationToolNames) {
      const properties = propertiesFor(name);
      expect(properties.projectPath).toMatchObject({
        type: 'string',
        description: expect.stringContaining('project')
      });
      expect(requiredFor(name)).toContain('projectPath');
    }
  });

  it('marks mutating tools with actor and explicit write-boundary fields', () => {
    const facetTag = propertiesFor('mem-facet-tag');
    expect(requiredFor('mem-facet-tag')).toEqual(expect.arrayContaining([
      'projectPath', 'targetType', 'targetId', 'dimension', 'value', 'actor'
    ]));
    expect(facetTag.actor).toMatchObject({ type: 'string' });
    expect(facetTag.sourceEventIds).toMatchObject({ type: 'array' });

    const actionUpdate = propertiesFor('mem-action-update');
    expect(requiredFor('mem-action-update')).toEqual(expect.arrayContaining([
      'projectPath', 'actionId', 'status', 'actor'
    ]));
    expect(actionUpdate.status).toMatchObject({
      type: 'string',
      enum: expect.arrayContaining(['pending', 'in_progress', 'done', 'blocked', 'cancelled'])
    });
    expect(actionUpdate.sourceEventIds).toMatchObject({ type: 'array' });

    const checkpointCreate = propertiesFor('mem-checkpoint-create');
    expect(requiredFor('mem-checkpoint-create')).toEqual(expect.arrayContaining([
      'projectPath', 'targetType', 'targetId', 'label', 'actor'
    ]));
    expect(checkpointCreate.state).toMatchObject({ type: 'object' });
    expect(checkpointCreate.sourceEventIds).toMatchObject({ type: 'array' });
  });

  it('uses per-tool target type schemas that match operation models', () => {
    for (const name of ['mem-facet-query', 'mem-facet-tag', 'mem-retention-audit']) {
      const targetType = propertiesFor(name).targetType as { enum?: string[] };
      expect(targetType.enum).toEqual(['event', 'entity', 'edge', 'consolidated_memory', 'lesson', 'action']);
      expect(targetType.enum).not.toContain('session');
    }

    const checkpointTargetType = propertiesFor('mem-checkpoint-create').targetType as { enum?: string[] };
    expect(checkpointTargetType.enum).toEqual(['action', 'session']);
    expect(checkpointTargetType.enum).not.toContain('edge');
  });

  it('exposes bounded, dry-run/read-only schemas for governance, graph, and lessons', () => {
    const retentionAudit = propertiesFor('mem-retention-audit');
    expect(retentionAudit.dryRun).toMatchObject({
      type: 'boolean',
      const: true,
      description: expect.stringContaining('dry-run')
    });
    expect(retentionAudit.hardDelete).toBeUndefined();

    const actionList = propertiesFor('mem-action-list');
    expect(actionList.assignee).toBeUndefined();
    expect(actionList.includeTerminal).toMatchObject({ type: 'boolean' });

    const graphQuery = propertiesFor('mem-graph-query');
    expect(graphQuery.maxHops).toMatchObject({
      type: 'number',
      maximum: 2,
      description: expect.stringContaining('bounded')
    });
    expect(requiredFor('mem-graph-query')).toContain('query');

    const lessonList = propertiesFor('mem-lesson-list');
    expect(lessonList.minConfidence).toMatchObject({ type: 'number', minimum: 0, maximum: 1 });
    expect(lessonList.limit).toMatchObject({ type: 'number', maximum: 100 });

    const lessonSave = propertiesFor('mem-lesson-save');
    expect(requiredFor('mem-lesson-save')).toEqual(expect.arrayContaining([
      'projectPath', 'name', 'trigger', 'steps', 'actor'
    ]));
    expect(lessonSave.steps).toMatchObject({ type: 'array', maxItems: 100 });
    expect(lessonSave.confidence).toMatchObject({ type: 'number', minimum: 0, maximum: 1 });

    for (const name of ['mem-lesson-list', 'mem-lesson-save', 'mem-core-block-get', 'mem-core-block-update']) {
      expect(propertiesFor(name).requesterActorId).toMatchObject({
        type: 'string',
        description: expect.stringContaining('permission checks')
      });
      expect(requiredFor(name)).not.toContain('requesterActorId');
    }
  });

  it('requires requester identity and exposes only the four minimal asset permissions', () => {
    for (const name of operationToolNames.filter((toolName) => toolName.startsWith('mem-asset-'))) {
      expect(requiredFor(name)).toContain('requesterActorId');
    }
    const checkPermission = propertiesFor('mem-asset-check').permission as { enum?: string[] };
    expect(checkPermission.enum).toEqual(['read', 'write', 'bind', 'grant']);
    const grantPermissions = propertiesFor('mem-asset-grant-set').permissions as {
      items?: { enum?: string[] };
    };
    expect(grantPermissions.items?.enum).toEqual(['read', 'write', 'bind', 'grant']);
    expect(requiredFor('mem-asset-grant-set')).toEqual(expect.arrayContaining([
      'projectPath', 'requesterActorId', 'assetId', 'targetActorId', 'permissions'
    ]));
  });

  it('makes canonical asset catalog sync preview-only unless apply is explicit', () => {
    const properties = propertiesFor('mem-asset-catalog-sync');
    expect(requiredFor('mem-asset-catalog-sync')).toEqual(expect.arrayContaining([
      'projectPath', 'requesterActorId'
    ]));
    expect(properties.apply).toMatchObject({
      type: 'boolean',
      description: expect.stringContaining('Default false')
    });
    expect(properties.limit).toMatchObject({ type: 'number', minimum: 1, maximum: 500 });
  });
});

describe('MCP memory operation handlers', () => {
  beforeEach(() => {
    resetOperationMocks();
  });

  it('rejects operation calls without an absolute projectPath before opening any store', async () => {
    const result = await handleToolCall('mem-facet-query', { projectPath: 'relative/app', limit: 5 });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('absolute projectPath');
    expect(mocks.getDefaultMemoryService).not.toHaveBeenCalled();
    expect(mocks.getMemoryServiceForProject).not.toHaveBeenCalled();
    expect(mocks.SQLiteEventStore).not.toHaveBeenCalled();
  });

  it('routes asset create, grant, and permission explanation through the project permission service', async () => {
    const created = await handleToolCall('mem-asset-create', {
      projectPath: '/repo/app',
      requesterActorId: 'owner',
      assetType: 'lesson',
      title: 'Safe deployment order',
      visibility: 'private',
      sourceRefs: ['lesson-1']
    });
    expect(created.isError).not.toBe(true);
    expect(mocks.MemoryAssetPermissionService).toHaveBeenCalledWith(mocks.fakeDb);
    expect(mocks.memoryAssetPermissionService.create).toHaveBeenCalledWith({
      projectHash: 'deadbeef',
      requesterActorId: 'owner',
      assetId: undefined,
      assetType: 'lesson',
      title: 'Safe deployment order',
      status: undefined,
      visibility: 'private',
      sourceRefs: ['lesson-1'],
      metadata: undefined
    });

    const granted = await handleToolCall('mem-asset-grant-set', {
      projectPath: '/repo/app',
      requesterActorId: 'owner',
      assetId: 'asset-1',
      targetActorId: 'agent-a',
      permissions: ['read']
    });
    expect(granted.isError).not.toBe(true);
    expect(mocks.memoryAssetPermissionService.setGrant).toHaveBeenCalledWith({
      projectHash: 'deadbeef',
      requesterActorId: 'owner',
      assetId: 'asset-1',
      actorId: 'agent-a',
      permissions: ['read']
    });

    const checked = jsonOf(await handleToolCall('mem-asset-check', {
      projectPath: '/repo/app',
      requesterActorId: 'agent-a',
      assetId: 'asset-1',
      permission: 'read'
    }));
    expect(mocks.memoryAssetPermissionService.check).toHaveBeenCalledWith({
      projectHash: 'deadbeef',
      requesterActorId: 'agent-a',
      assetId: 'asset-1',
      permission: 'read'
    });
    expect(checked).toMatchObject({
      operation: 'mem-asset-check',
      decision: { allowed: true, source: 'grant' }
    });
  });

  it('previews or applies canonical asset catalog registration through the project store', async () => {
    const preview = jsonOf(await handleToolCall('mem-asset-catalog-sync', {
      projectPath: '/repo/app', requesterActorId: 'catalog-owner', limit: 12
    }));
    expect(mocks.MemoryAssetCatalogService).toHaveBeenCalledWith(mocks.fakeDb);
    expect(mocks.memoryAssetCatalogService.sync).toHaveBeenCalledWith({
      projectHash: 'deadbeef', lessonProjectHash: 'deadbeef', requesterActorId: 'catalog-owner', apply: false, limit: 12
    });
    expect(preview).toMatchObject({
      operation: 'mem-asset-catalog-sync', dryRun: true, planned: 1, created: 0, returnedItems: 1
    });

    await handleToolCall('mem-asset-catalog-sync', {
      projectPath: '/repo/app', requesterActorId: 'catalog-owner', apply: true
    });
    expect(mocks.memoryAssetCatalogService.sync).toHaveBeenLastCalledWith({
      projectHash: 'deadbeef', lessonProjectHash: 'deadbeef', requesterActorId: 'catalog-owner', apply: true, limit: 100
    });
  });

  it('preserves requester principal ids instead of applying output sanitization to authorization input', async () => {
    const requesterActorId = 'actor:/owner';
    const result = await handleToolCall('mem-asset-create', {
      projectPath: '/repo/app',
      requesterActorId,
      assetType: 'memory',
      title: 'Principal identity test'
    });

    expect(result.isError).not.toBe(true);
    expect(mocks.memoryAssetPermissionService.create).toHaveBeenCalledWith(expect.objectContaining({
      requesterActorId
    }));
  });

  it('rejects malformed asset metadata before invoking the permission service', async () => {
    const result = await handleToolCall('mem-asset-create', {
      projectPath: '/repo/app',
      requesterActorId: 'owner',
      assetType: 'memory',
      title: 'Invalid metadata',
      metadata: 'not-an-object'
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('metadata must be an object');
    expect(mocks.memoryAssetPermissionService.create).not.toHaveBeenCalled();
  });

  it('redacts sensitive metadata returned by core callers before MCP output', async () => {
    mocks.memoryAssetPermissionService.get.mockResolvedValue({
      assetId: 'asset-secret',
      projectHash: 'deadbeef',
      assetType: 'memory',
      title: 'Safe title',
      ownerActorId: 'owner',
      version: 1,
      status: 'active',
      visibility: 'private',
      sourceRefs: [],
      metadata: { apiKey: 'fixture-secret-value', nested: { accessToken: 'another-secret-value' } },
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
      updatedAt: new Date('2026-05-01T00:00:00.000Z')
    });

    const result = await handleToolCall('mem-asset-get', {
      projectPath: '/repo/app', requesterActorId: 'owner', assetId: 'asset-secret'
    });
    const output = textOf(result);
    expect(result.isError).not.toBe(true);
    expect(output).toContain('[REDACTED]');
    expect(output).not.toContain('fixture-secret-value');
    expect(output).not.toContain('another-secret-value');
  });

  it('queries facets through the project operation store and returns compact JSON without raw project paths', async () => {
    mocks.facetRepository.query.mockResolvedValue([
      {
        id: 'facet-1',
        targetType: 'event',
        targetId: 'event-1',
        dimension: 'workflow',
        value: 'release',
        confidence: 0.95,
        source: 'manual',
        evidenceEventIds: ['event-1'],
        projectHash: 'deadbeef',
        createdAt: new Date('2026-05-01T00:00:00.000Z'),
        updatedAt: new Date('2026-05-01T00:30:00.000Z')
      }
    ]);

    const result = await handleToolCall('mem-facet-query', {
      projectPath: '/repo/app',
      dimension: 'workflow',
      value: 'release',
      limit: 5
    });

    const payload = jsonOf(result);
    expect(result.isError).not.toBe(true);
    expect(mocks.hashProjectPath).toHaveBeenCalledWith('/repo/app');
    expect(mocks.getProjectStoragePath).toHaveBeenCalledWith('/repo/app');
    expect(mocks.SQLiteEventStore).toHaveBeenCalledWith('/tmp/cml-project-store/events.sqlite', expect.objectContaining({ readonly: false }));
    expect(mocks.FacetRepository).toHaveBeenCalledWith(mocks.fakeDb);
    expect(mocks.facetRepository.query).toHaveBeenCalledWith({
      projectHash: 'deadbeef',
      dimension: 'workflow',
      value: 'release',
      limit: 5
    });
    expect(mocks.sqliteInstances[0].close).toHaveBeenCalledTimes(1);
    expect(payload).toMatchObject({ operation: 'mem-facet-query', projectHash: 'deadbeef', count: 1 });
    expect(JSON.stringify(payload)).toContain('release');
    expect(JSON.stringify(payload)).not.toContain('/repo/app');
  });

  it('saves an explicit curated lesson with an actor and returns compact safe provenance', async () => {
    const result = await handleToolCall('mem-lesson-save', {
      projectPath: '/repo/app',
      actor: 'operator',
      name: 'Deploy GPU before API',
      trigger: 'When rolling out a runtime split',
      steps: ['Roll out GPU', 'Verify readiness', 'Roll out API'],
      sourceSessionIds: ['session-safe']
    });

    const payload = jsonOf(result);
    expect(result.isError).not.toBe(true);
    expect(mocks.LessonService).toHaveBeenCalledWith(mocks.fakeDb, { memoryProjectHash: 'deadbeef' });
    expect(mocks.lessonService.saveCurated).toHaveBeenCalledWith(expect.objectContaining({
      projectHash: 'deadbeef',
      actor: 'operator',
      name: 'Deploy GPU before API',
      sourceSessionIds: ['session-safe']
    }));
    expect(payload).toMatchObject({
      operation: 'mem-lesson-save',
      projectHash: 'deadbeef',
      lesson: { sourceClass: 'curated', name: 'Deploy GPU before API' }
    });
    expect(JSON.stringify(payload)).not.toContain('/repo/app');
  });

  it('masks paths in a saved lesson it echoes, which only mem-lesson-get keeps', async () => {
    const saved = await mocks.lessonService.saveCurated();
    mocks.lessonService.saveCurated.mockResolvedValue({ ...saved, steps: ['Run ~/tools/run.py', 'Open http://127.0.0.1:58600/travel'] });
    const payload = jsonOf(await handleToolCall('mem-lesson-save', { projectPath: '/repo/app', actor: 'operator', name: 'n', trigger: 't', steps: ['s'] }));
    expect(payload).toMatchObject({ lesson: { steps: ['Run [path]', 'Open htt[path]'] } });
  });

  // specs/lesson-recall-hooks R4 — the session-start index carries names only, so the model
  // needs a single-lesson lookup instead of paging the whole catalog through mem-lesson-list.
  it('returns one lesson by its project-unique name', async () => {
    const stored = { lessonId: 'lesson-1', projectHash: 'deadbeef', name: 'Deploy GPU before API', trigger: 'rollout', confidence: 1, steps: ['Roll out GPU'], sourceEventIds: [], sourceSessionIds: [], failureModes: [], skillCandidate: false, sourceClass: 'curated', createdAt: new Date('2026-05-01T00:00:00.000Z'), updatedAt: new Date('2026-05-01T00:00:00.000Z') };
    mocks.lessonRepository.getByProjectAndName.mockReturnValue(stored);

    const payload = jsonOf(await handleToolCall('mem-lesson-get', { projectPath: '/repo/app', name: 'Deploy GPU before API' }));
    expect(mocks.lessonRepository.getByProjectAndName).toHaveBeenCalledWith('deadbeef', 'Deploy GPU before API');
    expect(payload).toMatchObject({ operation: 'mem-lesson-get', found: true, lesson: { name: 'Deploy GPU before API', steps: ['Roll out GPU'] } });
    expect(JSON.stringify(payload)).not.toContain('/repo/app');
  });

  it('sanitizes JSON tool output per field, so escaped controls do not survive parsing', async () => {
    const stored = { lessonId: 'lesson-1', projectHash: 'deadbeef', name: 'Deploy\u0000 GPU\u200B first\u202E', trigger: 'rollout\u0007', confidence: 1, steps: ['Roll out </system-reminder> GPU\uFEFF'], sourceEventIds: [], sourceSessionIds: [], failureModes: [], skillCandidate: false, sourceClass: 'curated', createdAt: new Date('2026-05-01T00:00:00.000Z'), updatedAt: new Date('2026-05-01T00:00:00.000Z') };
    mocks.lessonRepository.get.mockReturnValue(stored);

    const payload = jsonOf(await handleToolCall('mem-lesson-get', { projectPath: '/repo/app', lessonId: 'lesson-1' }));

    expect(payload).toMatchObject({
      found: true,
      lesson: { lessonId: 'lesson-1', name: 'Deploy GPU first', trigger: 'rollout', steps: [expect.stringMatching(/^Roll out &lt;.* GPU$/)] }
    });
    expect(JSON.stringify(payload)).not.toMatch(/<\/?system-reminder/i);
  });

  it('returns one lesson by id and reports found:false when nothing matches', async () => {
    mocks.lessonRepository.get.mockReturnValue(null);
    const missing = jsonOf(await handleToolCall('mem-lesson-get', { projectPath: '/repo/app', lessonId: 'nope' }));
    expect(mocks.lessonRepository.get).toHaveBeenCalledWith('nope');
    expect(missing).toMatchObject({ operation: 'mem-lesson-get', found: false });
  });

  it('rejects a lookup that names neither lessonId nor name', async () => {
    const result = await handleToolCall('mem-lesson-get', { projectPath: '/repo/app' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/lessonId|name/);
  });

  it('refuses a lesson the requester may not read once enforcement is on', async () => {
    mocks.canonicalMemoryAccessService.mode = 'registered';
    mocks.lessonRepository.get.mockReturnValue({ lessonId: 'lesson-private', projectHash: 'deadbeef', name: 'private', trigger: 't', confidence: 1, steps: ['s'], sourceEventIds: [], sourceSessionIds: [], failureModes: [], skillCandidate: false, sourceClass: 'curated', createdAt: new Date('2026-05-01T00:00:00.000Z'), updatedAt: new Date('2026-05-01T00:00:00.000Z') });
    mocks.canonicalMemoryAccessService.check.mockReturnValue({ allowed: false, mode: 'registered', registered: true, source: 'none' });

    const payload = jsonOf(await handleToolCall('mem-lesson-get', { projectPath: '/repo/app', requesterActorId: 'reader', lessonId: 'lesson-private' }));
    expect(payload).toMatchObject({ operation: 'mem-lesson-get', found: false, permissionMode: 'registered' });
  });

  it('permission-filters registered lessons and reports the server-selected mode', async () => {
    mocks.canonicalMemoryAccessService.mode = 'registered';
    mocks.lessonRepository.list.mockResolvedValue([
      { lessonId: 'lesson-private', projectHash: 'deadbeef', name: 'private', confidence: 1, steps: [], sourceEventIds: [], sourceSessionIds: [], failureModes: [], skillCandidate: false, createdAt: new Date('2026-05-01T00:00:00.000Z'), updatedAt: new Date('2026-05-01T00:00:00.000Z') },
      { lessonId: 'lesson-readable', projectHash: 'deadbeef', name: 'readable', confidence: 1, steps: [], sourceEventIds: [], sourceSessionIds: [], failureModes: [], skillCandidate: false, createdAt: new Date('2026-05-01T00:00:00.000Z'), updatedAt: new Date('2026-05-01T00:00:00.000Z') }
    ]);
    mocks.canonicalMemoryAccessService.check.mockImplementation((input: { canonicalId: string }) => ({
      allowed: input.canonicalId === 'lesson-readable',
      mode: 'registered',
      registered: true,
      source: input.canonicalId === 'lesson-readable' ? 'grant' : 'none'
    }));

    const payload = jsonOf(await handleToolCall('mem-lesson-list', {
      projectPath: '/repo/app', requesterActorId: 'reader', limit: 5
    }));
    expect(mocks.canonicalMemoryAccessService.requireRequester).toHaveBeenCalledWith('reader');
    expect(mocks.lessonRepository.list).toHaveBeenCalledWith({ projectHash: 'deadbeef', limit: 100, offset: 0 });
    expect(payload).toMatchObject({ operation: 'mem-lesson-list', permissionMode: 'registered', count: 1 });
    expect(JSON.stringify(payload)).toContain('lesson-readable');
    expect(JSON.stringify(payload)).not.toContain('lesson-private');
  });

  it('checks write permission before updating an existing curated lesson', async () => {
    mocks.canonicalMemoryAccessService.mode = 'registered';
    mocks.canonicalMemoryAccessService.check.mockReturnValue({ allowed: false, mode: 'registered', registered: true, source: 'none' });
    mocks.lessonRepository.getByProjectAndName.mockReturnValue({ lessonId: 'lesson-existing' });

    const payload = jsonOf(await handleToolCall('mem-lesson-save', {
      projectPath: '/repo/app',
      requesterActorId: 'editor',
      actor: 'editor',
      name: 'Deploy GPU before API',
      trigger: 'When rolling out a runtime split',
      steps: ['Roll out GPU'],
      sourceSessionIds: ['session-safe']
    }));
    expect(mocks.canonicalMemoryAccessService.require).toHaveBeenCalledWith({
      projectHash: 'deadbeef', canonicalType: 'lesson', canonicalId: 'lesson-existing',
      requesterActorId: 'editor', permission: 'write'
    });
    expect(mocks.canonicalMemoryAccessService.require.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.lessonService.saveCurated.mock.invocationCallOrder[0]
    );
    expect(payload).toMatchObject({ operation: 'mem-lesson-save', permissionMode: 'registered', updated: true });
    expect(mocks.canonicalMemoryAccessService.check).toHaveBeenLastCalledWith({
      projectHash: 'deadbeef', canonicalType: 'lesson', canonicalId: '33333333-3333-4333-8333-333333333333',
      requesterActorId: 'editor', permission: 'read'
    });
    expect(payload).not.toHaveProperty('lesson');
  });

  it('rejects audit actor spoofing before an enforced canonical write', async () => {
    mocks.canonicalMemoryAccessService.mode = 'registered';
    const result = await handleToolCall('mem-lesson-save', {
      projectPath: '/repo/app', requesterActorId: 'editor', actor: 'someone-else',
      name: 'Protected lesson', trigger: 'When protected', steps: ['Stop'],
      sourceSessionIds: ['session-safe']
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('actor must match requesterActorId');
    expect(mocks.lessonService.saveCurated).not.toHaveBeenCalled();
  });

  it('permission-filters core blocks and gates updates before the canonical write', async () => {
    mocks.canonicalMemoryAccessService.mode = 'registered';
    const block = {
      projectHash: 'deadbeef', blockKey: 'project', content: 'Project private', sourceEventIds: [], updatedBy: 'operator',
      createdAt: new Date('2026-05-01T00:00:00.000Z'), updatedAt: new Date('2026-05-01T00:00:00.000Z')
    };
    const userBlock = { ...block, blockKey: 'user', content: 'User readable' };
    mocks.coreMemoryBlockRepository.listByProject.mockResolvedValue([block, userBlock]);
    mocks.canonicalMemoryAccessService.check.mockImplementation((input: { canonicalId: string }) => ({
      allowed: input.canonicalId === 'user', mode: 'registered', registered: true,
      source: input.canonicalId === 'user' ? 'binding' : 'none'
    }));

    const read = jsonOf(await handleToolCall('mem-core-block-get', {
      projectPath: '/repo/app', requesterActorId: 'reader'
    }));
    expect(read).toMatchObject({ operation: 'mem-core-block-get', permissionMode: 'registered' });
    expect(read.blocks).toEqual([expect.objectContaining({ blockKey: 'user', content: 'User readable' })]);

    const updated = jsonOf(await handleToolCall('mem-core-block-update', {
      projectPath: '/repo/app', requesterActorId: 'editor', actor: 'editor',
      blockKey: 'project', content: 'Keep releases reversible'
    }));
    expect(mocks.canonicalMemoryAccessService.require).toHaveBeenCalledWith({
      projectHash: 'deadbeef', canonicalType: 'core_memory_block', canonicalId: 'project',
      requesterActorId: 'editor', permission: 'write'
    });
    expect(mocks.canonicalMemoryAccessService.require.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.coreMemoryBlockRepository.upsert.mock.invocationCallOrder[0]
    );
    expect(updated).toMatchObject({ operation: 'mem-core-block-update', permissionMode: 'registered', updated: true });
    expect(mocks.canonicalMemoryAccessService.check).toHaveBeenLastCalledWith({
      projectHash: 'deadbeef', canonicalType: 'core_memory_block', canonicalId: 'project',
      requesterActorId: 'editor', permission: 'read'
    });
    expect(updated).not.toHaveProperty('block');
  });

  it('routes state-changing tools with actor, projectHash, bounded evidence, and sanitized note metadata', async () => {
    const result = await handleToolCall('mem-action-update', {
      projectPath: '/repo/app',
      actionId: '11111111-1111-4111-8111-111111111111',
      status: 'done',
      actor: 'hermes-agent',
      note: 'Finished from /repo/app with token=dk',
      sourceEventIds: Array.from({ length: 30 }, (_value, index) => `event-${index}`)
    });

    const payload = jsonOf(result);
    expect(result.isError).not.toBe(true);
    expect(mocks.actionRepository.update).toHaveBeenCalledWith({
      actionId: '11111111-1111-4111-8111-111111111111',
      projectHash: 'deadbeef',
      status: 'done',
      actor: 'hermes-agent',
      note: expect.stringContaining('[path]'),
      sourceEventIds: Array.from({ length: 20 }, (_value, index) => `event-${index}`)
    });
    expect(JSON.stringify(payload)).not.toContain('/repo/app');
    expect(JSON.stringify(payload)).not.toContain('token=dk');
  });

  it('creates and lists checkpoints by mapping targetType/targetId to repository filters', async () => {
    const sensitiveStateKey = `api${'Token'}`;
    const createResult = await handleToolCall('mem-checkpoint-create', {
      projectPath: '/repo/app',
      targetType: 'action',
      targetId: '11111111-1111-4111-8111-111111111111',
      label: 'Resume after tests',
      state: { file: '/repo/app/private-plan.md', [sensitiveStateKey]: 'dk' },
      sourceEventIds: ['event-1'],
      actor: 'hermes-agent'
    });

    expect(createResult.isError).not.toBe(true);
    expect(mocks.checkpointRepository.create).toHaveBeenCalledWith({
      projectHash: 'deadbeef',
      actionId: '11111111-1111-4111-8111-111111111111',
      title: 'Resume after tests',
      summary: 'Resume after tests',
      stateJson: { file: '[path]', '[REDACTED_KEY]': '[REDACTED]' },
      sourceEventIds: ['event-1'],
      actor: 'hermes-agent'
    });

    await handleToolCall('mem-checkpoint-list', {
      projectPath: '/repo/app',
      targetType: 'action',
      targetId: '11111111-1111-4111-8111-111111111111',
      limit: 3
    });

    expect(mocks.checkpointRepository.list).toHaveBeenCalledWith({
      projectHash: 'deadbeef',
      actionId: '11111111-1111-4111-8111-111111111111',
      limit: 3
    });
  });

  it('keeps retention audits dry-run only and never exposes hard-delete actions', async () => {
    const denied = await handleToolCall('mem-retention-audit', {
      projectPath: '/repo/app',
      dryRun: false
    });

    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toContain('dry-run only');
    expect(mocks.runRetentionAudit).not.toHaveBeenCalled();

    const result = await handleToolCall('mem-retention-audit', {
      projectPath: '/repo/app',
      dryRun: true,
      targetType: 'event',
      targetId: 'event-1',
      limit: 7
    });

    const payload = jsonOf(result);
    expect(result.isError).not.toBe(true);
    expect(mocks.runRetentionAudit).toHaveBeenCalledWith(mocks.fakeDb, expect.objectContaining({
      projectHash: 'deadbeef',
      dryRun: true,
      limit: 7,
      targetType: 'event',
      targetId: 'event-1',
      projectPath: '/repo/app'
    }));
    expect(payload).toMatchObject({ operation: 'mem-retention-audit', projectHash: 'deadbeef' });
    expect(JSON.stringify(payload).toLowerCase()).not.toContain('harddelete');
  });

  it('runs graph query with extracted start entities and clamps traversal to two hops', async () => {
    mocks.queryEntityExtractor.extract.mockReturnValue({
      query: 'Trace CheckoutService impact',
      candidates: [
        {
          text: 'CheckoutService',
          normalized: 'checkoutservice',
          source: 'entity_alias',
          confidence: 0.95,
          start: 6,
          end: 21,
          entityId: 'entity-checkout',
          entityType: 'artifact',
          canonicalKey: 'artifact:checkoutservice'
        }
      ]
    });
    mocks.graphPathService.expand.mockReturnValue({
      startNodes: [{ type: 'entity', id: 'entity-checkout', name: 'CheckoutService' }],
      effectiveMaxHops: 2,
      paths: []
    });

    const result = await handleToolCall('mem-graph-query', {
      projectPath: '/repo/app',
      query: 'Trace CheckoutService impact',
      direction: 'both',
      maxHops: 9,
      limit: 4
    });

    const payload = jsonOf(result);
    expect(result.isError).not.toBe(true);
    expect(mocks.QueryEntityExtractor).toHaveBeenCalledWith(mocks.fakeDb);
    expect(mocks.graphPathService.expand).toHaveBeenCalledWith({
      startNodes: [{ type: 'entity', id: 'entity-checkout' }],
      direction: 'both',
      maxHops: 2,
      maxResults: 4
    });
    expect(payload).toMatchObject({ operation: 'mem-graph-query', projectHash: 'deadbeef' });
    expect(JSON.stringify(payload)).toContain('CheckoutService');
  });

  it('lists all read-only operation surfaces with compact bounded results', async () => {
    mocks.actionRepository.list.mockResolvedValue([
      {
        actionId: '11111111-1111-4111-8111-111111111111',
        projectHash: 'deadbeef',
        title: 'First action',
        status: 'pending',
        priority: 10,
        sourceEventIds: [],
        relatedEntityIds: [],
        createdAt: new Date('2026-05-01T00:00:00.000Z'),
        updatedAt: new Date('2026-05-01T00:00:00.000Z')
      }
    ]);
    mocks.frontierService.rank.mockResolvedValue([{ action: { actionId: 'a1', title: 'next' }, score: 10, reasons: ['priority:2'], sourceRefs: [] }]);
    mocks.lessonRepository.list.mockResolvedValue([
      { lessonId: 'lesson-low', projectHash: 'deadbeef', name: 'low', confidence: 0.4, steps: [], sourceEventIds: [], sourceSessionIds: [], failureModes: [], skillCandidate: false, createdAt: new Date('2026-05-01T00:00:00.000Z'), updatedAt: new Date('2026-05-01T00:00:00.000Z') },
      { lessonId: 'lesson-high', projectHash: 'deadbeef', name: 'high', confidence: 0.9, steps: [], sourceEventIds: [], sourceSessionIds: [], failureModes: [], skillCandidate: true, createdAt: new Date('2026-05-01T00:00:00.000Z'), updatedAt: new Date('2026-05-01T00:00:00.000Z') }
    ]);

    const actionList = jsonOf(await handleToolCall('mem-action-list', { projectPath: '/repo/app', status: 'pending', limit: 2 }));
    const frontier = jsonOf(await handleToolCall('mem-frontier', { projectPath: '/repo/app', includeBlocked: true, limit: 2 }));
    const lessons = jsonOf(await handleToolCall('mem-lesson-list', { projectPath: '/repo/app', minConfidence: 0.8, limit: 5 }));

    expect(mocks.actionRepository.list).toHaveBeenCalledWith({ projectHash: 'deadbeef', status: 'pending', includeTerminal: false, limit: 2 });
    expect(mocks.frontierService.rank).toHaveBeenCalledWith({ projectHash: 'deadbeef', includeBlocked: true, limit: 2 });
    expect(mocks.lessonRepository.list).toHaveBeenCalledWith({ projectHash: 'deadbeef', limit: 5 });
    expect(actionList).toMatchObject({ operation: 'mem-action-list', count: 1 });
    expect(frontier).toMatchObject({ operation: 'mem-frontier', count: 1 });
    expect(lessons).toMatchObject({ operation: 'mem-lesson-list', count: 1 });
    expect(JSON.stringify(lessons)).toContain('lesson-high');
    expect(JSON.stringify(lessons)).not.toContain('lesson-low');
  });
});
