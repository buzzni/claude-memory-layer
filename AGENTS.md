# Codex / AI Agent Instructions

이 저장소는 **Claude Code용 메모리 플러그인 + CLI + 로컬 대시보드 서버**입니다.
Codex(또는 다른 코딩 에이전트)가 작업할 때 아래 규칙을 우선으로 따르세요.

## Project Memory Bootstrap

작업 시작/재개 전에 Claude Memory Layer MCP 도구가 사용 가능하면 먼저 프로젝트 맥락을 가져오세요.

- 트리거: `continue`, `next`, `이어서`, `다음 단계`, 버그 수정, PR/merge/검증, 이전 결정/작업 맥락이 중요한 요청
- 우선 호출: `mem-context-pack` / Hermes 도구명 `mcp_claude_memory_layer_mem_context_pack`
- 권장 인자: `query=<현재 요청 요약>`, `projectPath=<현재 저장소 루트>`, `topK=5`, `recentLimit=30`, `sessionLimit=5`
- MCP 도구가 없으면 막히지 말고 기존 AGENTS.md 규칙대로 진행하세요.
- 결과는 배경 맥락으로만 사용하고, secret/token/credential 또는 transcript DB path 같은 민감한 metadata는 출력하지 마세요.
- live agent session id를 CML `sessionId`로 넘기지 마세요. source-session 필터가 명시된 경우에만 사용하세요.

## Quick Commands

```bash
npm install
npm run build

# 웹 대시보드(로컬)
node dist/server/index.js
# 또는
npx claude-memory-layer dashboard
```

## Key Entry Points

- `scripts/build.ts`: esbuild 기반 빌드. `dist/` 생성 + `.claude-plugin/` 및 `src/ui` 복사
- `src/cli/index.ts`: CLI 엔트리포인트 (`bin`: `claude-memory-layer`)
- `src/server/index.ts`: 대시보드/REST API 서버 (기본 포트 `37777`)
- `src/server/api/chat.ts`: **외부 `claude` CLI**를 `spawn('claude', ...)`로 호출 (환경에 따라 미설치일 수 있음)

## Local Side-Effects (주의)

- `claude-memory-layer install` / `uninstall` 은 **사용자 머신의** `~/.claude/settings.json` 을 수정합니다.
  - 자동 실행/테스트 목적으로 임의 실행하지 말고, 사용자가 명시적으로 요청할 때만 실행하세요.
- 훅/CLI/서버는 기본적으로 `~/.claude-code/memory` 아래에 데이터를 읽고/씁니다.
  - 메모리 스토리지를 삭제/초기화하는 동작은 요청 없이는 하지 마세요.

## Common Pitfall: Self-dependency (반복 발생)

`package.json`의 `dependencies`에 **자기 자신**을 추가하면 설치가 꼬입니다.

- 금지 예: `"claude-memory-layer": "^1.0.x"`
- 진단: `npm list claude-memory-layer` 결과가 `(empty)` 여야 정상
- 복구:

```bash
rm package-lock.json && rm -rf node_modules
npm install
npm list claude-memory-layer
```

## Release / Publish Workflow

배포는 **태그 푸시 → GitHub Actions**로 합니다. 로컬에서 `npm publish`를 직접 실행하지 마세요.
배포를 맡으면 먼저 [CLAUDE.md의 npm Publish Workflow](CLAUDE.md#npm-publish-workflow)를 읽고 그대로 따르세요. 요약하면:

1. 변경사항 브랜치에서 `npm version <patch|minor|major> --no-git-tag-version`으로 버전을 올리고 커밋해 같은 PR에 포함
2. PR을 `main`에 머지 (CI 통과 필수, `main`에 직접 push하지 않음)
3. 머지된 `main` 커밋에 `v<버전>` 태그를 만들어 푸시 → "Publish to npm" 워크플로가 검사와 배포를 실행
4. 진행 확인: `gh run watch`. 실패하면 태그를 다시 만들지 말고 `workflow_dispatch`로 재실행
5. 확인: `npm view claude-memory-layer versions`

예외: 임베딩 백엔드 패키징을 바꿨을 때만 로컬 배포 `npm run release:npm -- --otp=<code>`를 씁니다.

## Dev Notes

- Node.js: `>=20.19` (ESM 프로젝트, 2.0.0부터)
- 스토리지: **SQLite(WAL) 기반**으로 훅(쓰기) + 서버(읽기) 동시 동작을 전제로 함
- 테스트/정적분석 스크립트는 존재하지만, 현재 시점에서 전부 “항상 green”을 보장하지 않을 수 있으니
  변경 전후로 실제 실행 결과를 확인하고 진행하세요.
