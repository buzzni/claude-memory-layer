import { z } from 'zod';

import type { SQLiteDatabase } from '../sqlite-wrapper.js';
import {
  canonicalMemoryAssetId,
  isCanonicalMemoryAssetRegistration,
  type CanonicalMemoryAssetType
} from './memory-asset-catalog-service.js';
import {
  CANONICAL_MEMORY_PERMISSION_MODE_ENV,
  resolveCanonicalMemoryPermissionMode,
  type CanonicalMemoryPermissionMode
} from './canonical-memory-access-service.js';
import { MemoryAssetRepository } from './memory-asset-repository.js';
import type { MemoryAssetInjectionMode } from './memory-asset-permissions.js';

export const CANONICAL_MEMORY_ACTOR_ID_ENV = 'CLAUDE_MEMORY_ACTOR_ID';

const ActorIdSchema = z.string().trim().min(1).max(240);

export type CanonicalMemoryInjectionLane = 'session_start' | 'prompt' | 'context_pack';

export interface CanonicalMemoryInjectionCandidate<T> {
  canonicalType: CanonicalMemoryAssetType;
  canonicalId: string;
  value: T;
}

export interface CanonicalMemoryInjection<T> {
  value: T;
  injectionMode: Extract<MemoryAssetInjectionMode, 'direct' | 'summary' | 'reference'>;
  priority: number;
}

export interface CanonicalMemoryInjectionSelection<T> {
  mode: CanonicalMemoryPermissionMode;
  items: CanonicalMemoryInjection<T>[];
}

export function resolveCanonicalMemoryActorId(
  explicitActorId: unknown,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const raw = typeof explicitActorId === 'string' && explicitActorId.trim().length > 0
    ? explicitActorId
    : env[CANONICAL_MEMORY_ACTOR_ID_ENV];
  const parsed = ActorIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function injectionModeRank(mode: 'direct' | 'summary' | 'reference'): number {
  if (mode === 'direct') return 3;
  if (mode === 'summary') return 2;
  return 1;
}

export class CanonicalMemoryInjectionService {
  private readonly repository: MemoryAssetRepository;
  private readonly env: NodeJS.ProcessEnv;
  readonly mode: CanonicalMemoryPermissionMode;

  constructor(
    db: SQLiteDatabase,
    options: { mode?: CanonicalMemoryPermissionMode; env?: NodeJS.ProcessEnv } = {}
  ) {
    this.repository = new MemoryAssetRepository(db);
    this.env = options.env ?? process.env;
    this.mode = options.mode ?? resolveCanonicalMemoryPermissionMode(this.env);
  }

  select<T>(input: {
    projectHash: string;
    actorId?: string;
    lane: CanonicalMemoryInjectionLane;
    candidates: CanonicalMemoryInjectionCandidate<T>[];
    /** Keep lessons that hold for some versions only: for a listing, whose reader opens the body and sees them. */
    versionConditional?: boolean;
  }): CanonicalMemoryInjectionSelection<T> {
    const actorId = resolveCanonicalMemoryActorId(input.actorId, this.env);
    if (this.mode !== 'legacy' && !actorId) {
      throw new Error(`actor identity is required when ${CANONICAL_MEMORY_PERMISSION_MODE_ENV}=${this.mode}`);
    }

    // Lesson lifecycle eligibility is independent of legacy ACL compatibility.
    // Apply it before the legacy fast-path so disabled/version-conditional
    // lessons never enter any automatic injection lane with their body.
    const candidates = input.candidates.filter((candidate) => {
      const lesson = candidate.value as Partial<{ recallEnabled: boolean; validVersions: string[] }>;
      return candidate.canonicalType !== 'lesson' || (
        lesson.recallEnabled !== false && (input.versionConditional || (lesson.validVersions?.length ?? 0) === 0)
      );
    });

    if (this.mode === 'legacy') {
      return {
        mode: this.mode,
        items: candidates.map((candidate) => ({
          value: candidate.value,
          injectionMode: 'direct',
          priority: 0
        }))
      };
    }

    const selected: Array<CanonicalMemoryInjection<T> & { canonicalId: string }> = [];
    for (const candidate of candidates) {
      const assetId = canonicalMemoryAssetId(candidate.canonicalType, candidate.canonicalId);
      const asset = this.repository.get(assetId, input.projectHash);
      const registered = Boolean(
        asset && isCanonicalMemoryAssetRegistration(asset, candidate.canonicalType, candidate.canonicalId)
      );

      if (!asset) {
        if (this.mode === 'registered') {
          selected.push({ value: candidate.value, injectionMode: 'direct', priority: 0, canonicalId: candidate.canonicalId });
        }
        continue;
      }
      if (!registered || asset.status !== 'active') continue;

      const binding = this.repository.getBinding(assetId, actorId!, input.projectHash);
      if (!binding?.enabled || binding.injectionMode === 'tool') continue;
      selected.push({
        value: candidate.value,
        injectionMode: binding.injectionMode,
        priority: binding.priority,
        canonicalId: candidate.canonicalId
      });
    }

    selected.sort((left, right) => (
      right.priority - left.priority
      || injectionModeRank(right.injectionMode) - injectionModeRank(left.injectionMode)
      || left.canonicalId.localeCompare(right.canonicalId)
    ));
    return {
      mode: this.mode,
      items: selected.map(({ canonicalId: _canonicalId, ...item }) => item)
    };
  }
}
