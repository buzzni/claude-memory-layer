import type { MemoryLesson } from '../core/types.js';

// This projection is applied AFTER permissions. It never loads the underlying lesson.
type Body = Pick<MemoryLesson, 'lessonId' | 'revision' | 'name'> &
  Partial<Pick<MemoryLesson, 'trigger' | 'scope' | 'validVersions' | 'steps' | 'validation' | 'failureModes' | 'reconsiderWhen'>> & {
    injectionMode: 'direct' | 'summary' | 'reference';
    truncated?: boolean;
    detailReference?: string;
  };

// Happy v1 counts the rendered block, not the transport JSON. The fixed frame
// includes the heading, safety footer and four line breaks. Shortened blocks
// also carry a shared lookup line and a per-lesson revision-specific pointer.
const DEFAULT_BLOCK_LIMIT = 1_500;
const FRAME_BYTES = 33 + 196 + 4;
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const line = (label: string, text?: string) => text ? bytes('\n  ' + label + text) : 0;
const lines = (label: string, items?: string[]) => items?.reduce((n, item) => n + line(label, item), 0) ?? 0;
const shortened = (body: Body) => body.injectionMode !== 'direct' || body.truncated;

type LookupFormat = 'turn' | undefined;

function entryBytes(body: Body, format?: LookupFormat): number {
  const { name, lessonId, revision } = body;
  const mode = body.injectionMode === 'reference' ? 'reference only' : 'summary';
  const lookup = format === 'turn'
    ? body.injectionMode === 'direct'
      ? `Read first: mcp__happy__read_project_lesson lessonId=${lessonId} (revision ${revision})`
      : 'Restricted preview. Full text unavailable.'
    : `Read the full lesson before applying: mem-lesson-get lessonId=${lessonId} (delivered revision ${revision})`;
  const pointer = shortened(body)
    ? line('', `(${mode} — ${lookup})`)
    : 0;
  return bytes(`- ${name} [lesson:${lessonId}] (revision ${revision})`) + pointer
    + line('when: ', body.trigger) + line('scope: ', body.scope)
    + line('verified on: ', body.validVersions?.join(', '))
    + lines('• ', body.steps) + lines('✓ verified by: ', body.validation)
    + lines('! ', body.failureModes) + line('revisit when: ', body.reconsiderWhen);
}

export function lessonBlockBytes(bodies: Body[], projectPath?: string, format?: LookupFormat): number {
  if (!bodies.length) return 0;
  const path = projectPath ? JSON.stringify(projectPath) : '<this workspace>';
  const lookup = bodies.some(shortened)
    ? format === 'turn' ? bytes('Only directly selected lessons can be read. Never apply an incomplete procedure.\n')
      : bytes(`Look up a lesson with mem-lesson-get, projectPath=${path} and the lessonId shown.\n`) : 0;
  return FRAME_BYTES + lookup + bodies.length - 1 + bodies.reduce((n, body) => n + entryBytes(body, format), 0);
}

/** Avoid the v1 renderer switching the entire selection to title-only previews. */
export function fitLessonBodies(bodies: Body[], projectPath?: string, negotiatedLimit?: number, format?: LookupFormat): Body[] {
  if (negotiatedLimit !== 3072) format = undefined;
  const limit = negotiatedLimit === 3072 ? 3072 : DEFAULT_BLOCK_LIMIT;
  if (lessonBlockBytes(bodies, projectPath, format) <= limit) return bodies;

  const result = bodies.map((body): Body => {
    if (body.injectionMode === 'reference') return body;
    // Preserve applicability and version restrictions. A scope can stand in
    // for the trigger in a preview. Never cut a command or skip a prerequisite.
    const compact: Body = {
      lessonId: body.lessonId, revision: body.revision, name: body.name,
      injectionMode: body.injectionMode, truncated: true, detailReference: 'mem-lesson-get',
      scope: body.scope, trigger: body.scope ? undefined : body.trigger,
      validVersions: body.validVersions, steps: []
    };
    return entryBytes(body, format) <= entryBytes(compact, format) ? body : compact;
  });
  let remaining = limit - lessonBlockBytes(result, projectPath, format);
  // When even the required fields do not fit, preserve the host's native
  // fallback. Dropping a lesson would invalidate its selection and ACK.
  if (remaining < 0) return bodies;

  // Give each ranked lesson a turn before adding the next step to any of them.
  for (let index = 0; ; index++) {
    let added = false;
    for (const [i, body] of result.entries()) {
      if (body === bodies[i] || body.steps?.length !== index) continue;
      const step = bodies[i].steps?.[index];
      if (!step || line('• ', step) > remaining) continue;
      body.steps.push(step);
      remaining -= line('• ', step);
      added = true;
    }
    if (!added) break;
  }
  if (!result.some(body => body.steps?.length)) return bodies;

  for (const [i, body] of result.entries()) {
    const original = bodies[i];
    if (body === original) continue;
    const extra = entryBytes(original, format) - entryBytes(body, format);
    if (extra <= remaining) {
      remaining -= extra;
      result[i] = original;
      continue;
    }
    if (!body.trigger && line('when: ', original.trigger) <= remaining) {
      body.trigger = original.trigger;
      remaining -= line('when: ', original.trigger);
    }
    for (const warning of original.failureModes ?? []) {
      if (line('! ', warning) > remaining) break;
      (body.failureModes ??= []).push(warning);
      remaining -= line('! ', warning);
    }
  }
  return result;
}
