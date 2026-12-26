/**
 * Whether a write failed because another process holds the store's lock. The
 * next write would wait for the same lock, so a caller a prompt is waiting for
 * leaves the rest of its writes rather than repeat the wait.
 */
export function isStoreBusyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'));
}
