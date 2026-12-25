/**
 * What a follow-up request in a conversation asks for, by wording alone.
 *
 * Answers one question: how much of what people type back is a step the agent
 * could have taken on its own. Checked against 215 labelled Korean follow-ups
 * (2026-12): 80% of `routine` and 96% of `approval` matches were right.
 * `approval` finds under half of all approvals, so it is a lower bound.
 */

export const FOLLOW_UP_KINDS = ['routine', 'needs_permission', 'approval', 'question', 'other'] as const;

/**
 * `routine` is review, commit, push, pull request, conflict or CI work;
 * `needs_permission` also asks to merge, deploy or release.
 */
export type FollowUpKind = typeof FOLLOW_UP_KINDS[number];

/** Longer requests describe work of their own, whatever steps they mention. */
const MAX_STEP_CHARS = 300;
const MAX_APPROVAL_CHARS = 80;

const URL = /https?:\/\/\S+/g;
/** "I merged it" reports a step; it does not ask for one. */
const REPORTED_MERGE = /(?:머지|병합)\s*했(?:어|다|습니다|음)?/g;
const PERMISSION_STEP = /머지|병합|배포|릴리[즈스]|\b(?:merge|deploy|release|publish)\b/i;
const ROUTINE_STEP = /리뷰|커밋|푸시|충돌|(?<![a-z])(?:review|commit|push|conflicts?|prs?|ci)(?![a-z])/i;
const APPROVAL = /^(?:응|어|네|넵|예|그래|좋아|승인)(?![가-힣])|^(?:ok|okay|yes|go)\b|승인할게|추천\s*(?:안|대로|순서|작업)|(?:계속|이어서|그대로|다음|제안).*진행/i;

export function classifyFollowUp(request: string): FollowUpKind {
  const text = request.replace(URL, ' ').trim();
  if (text.endsWith('?')) return 'question';
  const asked = text.replace(REPORTED_MERGE, ' ');
  if (text.length <= MAX_STEP_CHARS) {
    if (PERMISSION_STEP.test(asked)) return 'needs_permission';
    if (ROUTINE_STEP.test(asked)) return 'routine';
  }
  if (text.length <= MAX_APPROVAL_CHARS && (APPROVAL.test(text) || asked !== text)) return 'approval';
  return 'other';
}
