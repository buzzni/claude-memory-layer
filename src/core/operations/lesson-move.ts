/**
 * Moves lessons that a `.claude-memory-root` directory still holds to the
 * project below it that they belong to. Lessons saved before they were kept per
 * project carry the marker directory's hash, and nothing in the store records
 * which project they came from, so a person names them.
 */
import { sqliteAll, sqliteRun, type SQLiteDatabase } from '../sqlite-wrapper.js';
import type { MemoryLesson } from '../types.js';
import { writeGovernanceAuditEntrySync } from './governance-audit.js';
import { lessonToAuditJson, LessonRepository } from './lesson-repository.js';

/** Project hashes the lessons leave and join; both are rows of the same store. */
export interface LessonMoveScope {
  from: string;
  to: string;
}

export interface LessonMoveEntry {
  selector: string;
  /** `absorbed`: a runbook replaced it, so it moves with that runbook only. */
  action: 'move' | 'not_found' | 'conflict' | 'absorbed';
  lessonId?: string;
  name?: string;
  /** Lessons a moved runbook absorbed; they move with it. */
  absorbed?: number;
}

export interface LessonMovePlan {
  entries: LessonMoveEntry[];
  lessons: MemoryLesson[];
}

export function countLessons(db: SQLiteDatabase, projectHash: string): number {
  return sqliteAll<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM memory_lessons WHERE project_hash = ?', [projectHash])[0]?.n ?? 0;
}

export function planLessonMove(db: SQLiteDatabase, scope: LessonMoveScope, selectors: readonly string[]): LessonMovePlan {
  const repository = new LessonRepository(db);
  const lessons = new Map<string, MemoryLesson>();
  const entries = [...new Set(selectors)].map((selector): LessonMoveEntry => {
    const byId = repository.get(selector);
    const lesson = byId?.projectHash === scope.from ? byId : repository.getByProjectAndName(scope.from, selector);
    if (!lesson) return { selector, action: 'not_found' };
    const found = { selector, lessonId: lesson.lessonId, name: lesson.name };
    if (lesson.absorbedInto) return { ...found, action: 'absorbed' };
    const absorbed = repository.listAbsorbedInto(scope.from, lesson.lessonId);
    const group = [lesson, ...absorbed];
    if (group.some(({ name }) => repository.getByProjectAndName(scope.to, name))) return { ...found, action: 'conflict' };
    for (const item of group) lessons.set(item.lessonId, item);
    return { ...found, action: 'move', ...(absorbed.length > 0 ? { absorbed: absorbed.length } : {}) };
  });
  return { entries, lessons: [...lessons.values()] };
}

/** All or nothing: a lesson that changed after the plan read it stops the whole move. */
export function applyLessonMove(db: SQLiteDatabase, scope: LessonMoveScope, plan: LessonMovePlan, actor: string): void {
  const repository = new LessonRepository(db);
  db.transaction(() => {
    for (const lesson of plan.lessons) {
      const moved = sqliteRun(
        db,
        `UPDATE memory_lessons SET project_hash = ?, revision = revision + 1, updated_at = ?
         WHERE lesson_id = ? AND project_hash = ? AND revision = ?`,
        [scope.to, new Date().toISOString(), lesson.lessonId, scope.from, lesson.revision]
      );
      if (moved.changes !== 1) throw new Error(`lesson ${lesson.lessonId} changed since the preview; run the move again`);
      writeGovernanceAuditEntrySync(db, {
        operation: 'lesson_move',
        actor,
        projectHash: scope.to,
        targetType: 'lesson',
        targetId: lesson.lessonId,
        beforeJson: lessonToAuditJson(lesson),
        afterJson: lessonToAuditJson(repository.get(lesson.lessonId)!)
      });
    }
  }).immediate();
}
