# Lesson index in every session, and less noise in recall (2.5.26)

## Why

Measured on one machine, 2026-12-10 to 2026-12-24:

- Per-turn lesson matching ran 1,524 times and delivered 5 lessons. Under a host that owns those turns,
  the session-start index listed only runbooks, and no project had one. Approved lessons went unseen.
- Lessons with `validVersions` never entered any automatic lane: 5 of 45 approved lessons, including one approved that day.
- About 8% of delivered memories were announcements of the next step ("이어서 코드를 확인하겠습니다").
- Messages from messengers and the office mode carry an app header, so a short follow-up counted as a long request.

## What changes

1. **Lesson index.** SessionStart lists every recall-enabled lesson, runbooks first, whoever owns per-turn delivery:
   name and trigger, with the wording the runbook index used ("even partly", "when unsure, open it"). Triggers are cut at
   200 characters, or at 90 when the list would not fit. The budget is 4,000 characters, 2,400 for Codex, whose hook
   output limit also holds the recap and Claude's notes. A host's Codex sessions list none, as before.
2. **Version-conditional lessons** are listed too. Their body still never enters a prompt on its own;
   whoever opens it sees `validVersions`.
3. **`claude-memory-layer lesson show <name or id>`** prints one lesson. The index names it because sessions without
   the MCP server cannot call `mem-lesson-get`. It asks for the same read permission, and opening a lesson this way
   counts as a body read.
4. **Announcements** in the present tense and waits for the assistant's own reviews, tests, builds, CI or agents are
   content-free. When a sentence could also state a fact, it stays: "서버가 서명을 확인합니다", "The old cluster is still
   running". Missing some announcements costs less than losing a fact.
5. **App headers.** The chat author line and the office and planner role blocks are removed before recall and storage
   (classifier version 6). Forms that 2.5.25 stored are still recognized on re-import. Stored prompts are not rewritten.

## Earlier evidence against a full list

From 2026-10-18 to 2026-11-07 a full lesson list was shown 659 times and opened once, while the runbook index was opened in
51 of 168 sessions. That list had up to 354 lessons, triggers cut at 90 characters and weaker wording; the largest project
now has 25. If the list stays unread again, replace it with a hint at the moment a matching command or error appears.

## How to measure (from 2027-01-07)

- `memory_helpfulness` rows with `memory_kind='lesson'`, `trigger_type='session_start'`, `delivery_status='emitted'` and a
  `query_preview` of `[session-start] lesson index` or `[session-start] runbook index`: distinct sessions, and those with
  `evidence_json.lessonFollowThrough.opened = 1`. Leave out sessions not evaluated yet.
- Compare with the 5 deliveries in 1,524 lookups above.

## Verified

- Replay over 22,665 stored answers of 300 characters or less: 247 more are content-free, read for lost facts. Among 3,628
  delivered answers since 2026-12-10, 207 are now left out instead of 150.
- 255 of 255 stored prompts with a header lose it; 53 of them become short follow-ups.
- The hook run on three real stores lists 25, 14 and 4 lessons within the budget.
