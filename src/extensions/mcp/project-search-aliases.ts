import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { getProjectStoragePath } from '../../core/registry/project-path.js';

const MAX_BYTES = 16_384;
const MAX_GROUPS = 64;
const MAX_GROUP_SIZE = 8;
const MAX_EXPANSIONS = 8;
const ALIAS = /^[\p{L}\p{N}]{2,40}$/u;

/** Only the canonical local project storage directory can opt in. */
export function readProjectSearchAliases(projectPath: string | undefined, query: string): string[][] {
  if (!projectPath) return [];
  const terms = new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu));
  if (terms.size === 0) return [];

  try {
    let directory = homedir();
    for (const part of ['.claude-code', 'memory', 'projects', basename(getProjectStoragePath(projectPath))]) {
      directory = join(directory, part);
      const stat = lstatSync(directory);
      if (!stat.isDirectory() || (stat.mode & 0o022) !== 0) return [];
    }

    const fd = openSync(join(directory, 'search-aliases.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0 || stat.size > MAX_BYTES) return [];
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      const bytes = readSync(fd, buffer);
      if (bytes > MAX_BYTES) return [];
      const groups: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes)));
      if (!Array.isArray(groups) || groups.length > MAX_GROUPS) return [];

      const aliases = new Set<string>();
      let concepts: string[][] = [];
      for (const group of groups) {
        if (!Array.isArray(group) || group.length < 2 || group.length > MAX_GROUP_SIZE
          || !group.every((term) => typeof term === 'string' && ALIAS.test(term))) return [];
        const normalized = group.map((term: string) => term.toLowerCase());
        if (!normalized.some((term: string) => terms.has(term))) continue;
        const accepted = normalized.filter((term: string) => {
          if (terms.has(term) || aliases.has(term)) return true;
          if (aliases.size >= MAX_EXPANSIONS) return false;
          aliases.add(term);
          return true;
        });
        const overlapping = concepts.filter((concept) => concept.some((term) => accepted.includes(term)));
        concepts = concepts.filter((concept) => !overlapping.includes(concept));
        concepts.push([...new Set<string>([...accepted, ...overlapping.flat()])]);
      }
      return concepts.filter((concept) => concept.length > 1);
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
}
