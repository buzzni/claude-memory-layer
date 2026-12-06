import type { MemoryEvent } from '../../src/core/types.js';

/**
 * A mirror entry as formatMirrorEntry wrote it before #318: header values as
 * they are, so a line break in one adds lines of its own. Files written then
 * stay on disk, and everything that reads mirror files still has to take them.
 */
export function legacyMirrorEntry(event: MemoryEvent): string {
  const metadata = event.metadata as Record<string, unknown> | undefined;
  const category = Array.isArray(metadata?.categoryPath)
    ? (metadata.categoryPath as unknown[]).join('/')
    : String(metadata?.category ?? event.eventType);

  return [
    '',
    `- ts: ${event.timestamp.toISOString()}`,
    `  id: ${event.id}`,
    `  type: ${event.eventType}`,
    `  session: ${event.sessionId}`,
    `  category: ${category}`,
    '  content: |',
    ...event.content.split('\n').map((line) => `    ${line}`)
  ].join('\n') + '\n';
}
