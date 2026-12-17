import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const STORE_FAILURES = [
  'store_signature', 'store_binding', 'store_permission', 'store_busy',
  'store_corrupt', 'store_full', 'store_unavailable'
] as const;

/** Host status can cross process boundaries. Never include paths or driver messages. */
export function storeFailure(error: unknown): typeof STORE_FAILURES[number] | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code !== 'string') return;
  if (code === 'ERR_DLOPEN_FAILED') {
    return error instanceof Error && error.message.includes('different Team IDs') ? 'store_signature' : 'store_binding';
  }
  if (/^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)) return 'store_busy';
  if (/^SQLITE_(READONLY|PERM)(_|$)/.test(code) || ['EACCES', 'EPERM', 'EROFS'].includes(code)) return 'store_permission';
  if (/^SQLITE_(CORRUPT|NOTADB)(_|$)/.test(code)) return 'store_corrupt';
  if (code === 'SQLITE_FULL' || code === 'ENOSPC') return 'store_full';
  if (/^SQLITE_CANTOPEN(_|$)/.test(code)) return 'store_unavailable';
  return undefined;
}

/** Retry initialization only. Never repeat a mutation or stack another long busy timeout. */
export async function openHostStore<T extends { initialize(): Promise<void> }>(
  create: () => T | Promise<T>, close: (store: T) => Promise<void>
): Promise<T> {
  const started = performance.now();
  for (let attempt = 0; ; attempt++) {
    let store: T | undefined;
    try {
      store = await create();
      await store.initialize();
      return store;
    } catch (error) {
      if (store) {
        try { await close(store); } catch { throw error; }
      }
      if (attempt || storeFailure(error) !== 'store_busy' || performance.now() - started >= 250) throw error;
      await delay(50);
    }
  }
}

export function writeHostStatus(target: string, status: object): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(status) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

const LESSON_STATUS = 'lesson-host-status.json';
const OPEN_FAILURES = [...STORE_FAILURES, 'open_failed'] as const;
type OpenFailure = typeof OPEN_FAILURES[number];

export function recordLessonHostStatus(storage: string, reason?: OpenFailure): void {
  try {
    writeHostStatus(path.join(storage, LESSON_STATUS), {
      status: reason ? 'failed' : 'opened', updatedAt: new Date().toISOString(), reason
    });
  } catch { /* a diagnostic failure must not change the outcome of opening the store */ }
}

export function readLessonHostStatus(storage: string) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(storage, LESSON_STATUS), 'utf8'));
    if (typeof value?.updatedAt !== 'string') return null;
    const updatedAt = new Date(value.updatedAt).toISOString();
    if (value.status === 'opened') return { status: 'opened' as const, updatedAt };
    const reason = OPEN_FAILURES.find(code => value.reason === code);
    if (value.status === 'failed' && reason) return { status: 'failed' as const, updatedAt, reason };
  } catch { /* missing or malformed status is not evidence of success */ }
  return null;
}
