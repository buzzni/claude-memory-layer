import { describe, expect, it } from 'vitest';

import { classifyFollowUp } from '../../src/core/follow-up-requests.js';

describe('classifyFollowUp', () => {
  it.each([
    ['코드 리뷰 후에 PR 올려줘', 'routine'],
    ['Review the diff, then open a PR', 'routine'],
    ['https://github.com/acme/app/pull/12 conflict 해결해줘', 'routine'],
    ['ci 실패 해결', 'routine'],
    ['커밋하고 푸시해줘', 'routine'],
    ['머지했어. 코드 리뷰 이어서 해줘', 'routine']
  ])('calls a step the agent could take on its own routine: %s', (text, kind) => {
    expect(classifyFollowUp(text)).toBe(kind);
  });

  it.each([
    '#249 병합하고 dev까지 배포해줘',
    '코드 리뷰 후 PR 올리고 dev에 배포해줘',
    'merge it and cut a release'
  ])('keeps a step that needs the user’s permission apart: %s', (text) => {
    expect(classifyFollowUp(text)).toBe('needs_permission');
  });

  it.each(['응', '응, 그렇게 해줘', '추천대로 진행해줘', '다음 추천 작업 진행', '이어서 진행', 'ok, go ahead', '승인할게', '머지했어'])(
    'recognizes an approval: %s', (text) => {
      expect(classifyFollowUp(text)).toBe('approval');
    }
  );

  it.each(['이제 PR 올리면 될까?', 'Is the deploy done?'])('leaves a question a question: %s', (text) => {
    expect(classifyFollowUp(text)).toBe('question');
  });

  it.each([
    '주소 검색 화면에 최근 검색어를 보여줘',
    'Make the price column wider',
    '응답이 너무 느려',
    '네이버 로그인 버튼을 추가해줘',
    '예전 버튼으로 되돌려줘',
    '계속 에러가 나',
    'Show the circle in the preview and express it in rem',
    `리뷰 화면을 새로 만들어줘. ${'요구 사항 '.repeat(80)}`,
    '사진이 안 보여. https://github.com/acme/app/pull/12'
  ])('leaves other requests alone: %s', (text) => {
    expect(classifyFollowUp(text)).toBe('other');
  });
});
