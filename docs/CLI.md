# CLI Reference

[← README](../README.md)

After a global install, run `claude-memory-layer`. From a local checkout use `npx claude-memory-layer` or `node dist/cli/index.js`. Every command has `--help`; most project-scoped commands take `-p, --project <path>` and default to the current directory.

## Commands

| Command | Purpose |
|---|---|
| `install` / `uninstall` | Add / remove the Claude Code hooks in `~/.claude/settings.json`; each hook command names the Node that ran `install` (`install --with-maintenance` also installs the maintenance scheduler) |
| `status` | Check the hook and plugin installation |
| `doctor [--fix]` | Diagnose Node version, embedding backend, `PATH` conflicts, hooks and the Node they run with, session-end work, MCP client configs, store access, and whether recent conversations reached the store ([OPERATIONS.md](OPERATIONS.md#when-the-hooks-cannot-reach-the-store)) |
| `doctor --host` | Run isolated lesson approval and Codex ingestion checks, then show the current project's last recorded lesson store open and Codex import |
| `doctor --context` | Read-only: what this project's recent Claude Code conversations carry at their first call, by source, and the skills and MCP servers they were offered and never used (`--days`, `--json`; see [below](#context-diagnostics)) |
| `search <query>` | Search memories (`--top-k`, `--min-score`, `--strategy auto\|fast\|deep`, `--disclosure`, `--include-shared`) |
| `expand <resultId>` / `source <resultId>` | Expand a `search --disclosure` result with surrounding context / show its source |
| `history` | View stored events (`--limit`, `--session`, `--type`) |
| `stats` | Read-only store statistics |
| `health` | Read-only aggregate health reports |
| `audit` | Read-only per-project memory audit |
| `audit economics` | Read-only totals for this machine: what people type back after a conversation's first request, per project, how much of what was typed the stores kept, and where Claude Code's tokens go ([OPERATIONS.md](OPERATIONS.md#development-economics)) |
| `audit repeats` | Read-only list of short step instructions (review, commit, push, merge, approvals) typed in 3 or more Claude Code conversations, with lines a work agreement could hold; prints the instructions' text, writes nothing ([OPERATIONS.md](OPERATIONS.md#repeated-instructions)) |
| `audit repeats --ai` | Rules you keep repeating in different words, found by your local `claude` in what you typed in the chosen projects; `--add 1,3 --to <file>` puts the ones you choose in an instruction file ([OPERATIONS.md](OPERATIONS.md#rules-repeated-in-different-words)) |
| `forget <eventId>`, `forget --session <id>`, `forget --before <YYYY-MM-DD>` | Delete one event, every event of a session, or events older than a date (optionally only one `--type`); dry-run unless `--confirm` (see [below](#forget)) |
| `list` / `import` | List / import Claude Code sessions ([IMPORT_AND_MIGRATION.md](IMPORT_AND_MIGRATION.md)) |
| `organize-import [sourceDir]` | Import legacy Markdown memory or bootstrap knowledge docs from code and git |
| `codex …` | Codex hooks, validate, replay, import ([CODEX_AND_HERMES.md](CODEX_AND_HERMES.md)) |
| `hermes …` | Hermes validate, replay, import ([CODEX_AND_HERMES.md](CODEX_AND_HERMES.md#hermes)) |
| `process` | Process pending embeddings and run one bounded graduation pass |
| `vector-status` / `vector compact` | Read-only vector outbox status / preview or apply vector compaction |
| `runtime-status` | Aggregate MCP/semantic daemon resource and model lifecycle status |
| `maintenance run\|install\|status\|uninstall` | Opt-in periodic maintenance of all local stores ([INSTALL.md](INSTALL.md#maintenance-optional)) |
| `project identity\|scope-audit\|bootstrap-health` | Inspect project storage identity and scope |
| `facet`, `action`, `frontier`, `checkpoint`, `lesson`, `retention` | Memory operations |
| `lesson export` / `lesson import` | Share curated lessons as reviewed files in git; dry-run unless `--apply` ([LESSON_SHARING.md](LESSON_SHARING.md)) |
| `lesson move` | Assign lessons a `.claude-memory-root` directory still holds to a project below it; dry-run unless `--apply` ([CONFIGURATION.md](CONFIGURATION.md#lessons-saved-before-they-were-kept-per-project)) |
| `actors repair` | Backfill perspective memory actors and session memberships |
| `retrieval selections\|reevaluate` | Read-only retrieval ledger reports |
| `repair …`, `cleanup …` | Repair legacy metadata, redact stored credentials, clean up CML-owned state (dry-run by default) |
| `endless …` | Endless Mode |
| `mcp install` | Register the MCP server in Claude Desktop ([MCP.md](MCP.md)) |
| `dashboard` | Local web dashboard ([DASHBOARD.md](DASHBOARD.md)) |
| `mongo-sync` | Optional MongoDB sync ([MONGO_SYNC.md](MONGO_SYNC.md)); `--lessons` also proposes approved lessons for review on the other machines (off by default) |
| `market-context` | Read-only DART/FRED/Finnhub context ([EXTERNAL_MARKET_CONTEXT.md](EXTERNAL_MARKET_CONTEXT.md)) |

## Examples

```bash
# search and progressive disclosure
claude-memory-layer search "React component patterns" --top-k 10
claude-memory-layer search "API error handling" --disclosure
# expand/source take the `id:` printed by search --disclosure
claude-memory-layer expand <resultId>
claude-memory-layer source <resultId>

# history and statistics
claude-memory-layer history --limit 50 --type user_prompt
claude-memory-layer stats --project /path/to/project

# Claude Code session import
claude-memory-layer list --project /path/to/project
claude-memory-layer import --project /path/to/project --verbose
# --force replaces only the prompts and responses earlier imports of the transcript wrote; hook rows stay,
# and a session --limit could cut short is skipped (docs/OPERATIONS.md, #227)

# Codex/Hermes: read-only validation first, then an explicit import
claude-memory-layer codex validate --project /path/to/project --format markdown --anonymize-projects
claude-memory-layer codex import --project /path/to/project --verbose
claude-memory-layer hermes validate --project /path/to/project --format markdown
claude-memory-layer hermes import --project /path/to/project --verbose

# embedding/vector outbox processing and status
claude-memory-layer process --project /path/to/project
claude-memory-layer process --project /path/to/project --dry-run-recovery
claude-memory-layer vector-status --project /path/to/project

# aggregate-only runtime resource status of the MCP server and semantic daemon
claude-memory-layer runtime-status
claude-memory-layer runtime-status --json

# bounded maintenance of every project store on the machine
claude-memory-layer maintenance run
claude-memory-layer maintenance run --min-free-gb 10
claude-memory-layer maintenance install --interval 300
claude-memory-layer maintenance status
claude-memory-layer maintenance uninstall

# aggregate-only audit of how the registry and canonical stores are split
claude-memory-layer project scope-audit --days 7
claude-memory-layer project scope-audit --days 7 --json

# once after upgrading: make the full-text index read event text instead of keeping a copy
# (dry-run; convert while hooks keep writing; then drop the old copies and VACUUM, which blocks writers)
claude-memory-layer repair search-index --project /path/to/project
claude-memory-layer repair search-index --project /path/to/project --apply
claude-memory-layer repair search-index --project /path/to/project --apply --vacuum

# once after upgrading: keep one visible summary per older session (dry-run, then apply)
claude-memory-layer repair supersede-session-summaries --project /path/to/project
claude-memory-layer repair supersede-session-summaries --project /path/to/project --apply

# perspective memory actor/session membership backfill
claude-memory-layer actors repair --project /path/to/project --dry-run
claude-memory-layer actors repair --project /path/to/project --apply

# memory operations
claude-memory-layer facet query --project /path/to/project --dimension workflow
claude-memory-layer facet tag --project /path/to/project --target-type event --target-id <id> --dimension workflow --value release --actor <actor> --apply
claude-memory-layer action list --project /path/to/project
claude-memory-layer frontier --project /path/to/project --limit 20
claude-memory-layer checkpoint list --project /path/to/project
claude-memory-layer retention audit --project /path/to/project
claude-memory-layer retention trim-tool-output --all-projects          # preview; --apply trims (opt-in, OPERATIONS.md#tool-output-retention)

# dashboard
claude-memory-layer dashboard --no-open
claude-memory-layer dashboard --bind localhost --port 37777 --password "<local-password>" --no-open

# external read-only market/company context
claude-memory-layer market-context --company 삼성전자 --dart-corp-code 00126380 --symbol 005930.KS --json
```

Context injected by the hooks and MCP results cite memories as `[mem:…]`. The CLI `expand` and `source` commands take the `id:` from `search --disclosure` output; to resolve a `mem:` citation, use the MCP `mem-source-ref` or `mem-details` tool.

## Review a perspective conflict

In Diagnostics, open **Contradiction Review Queue** and expand **Compare
sources locally**. From the project directory, inspect the conflict and its
direct observations. Output includes sanitized previews of up to 480 characters
and a review revision. Only live observations of the same actor pair in this
project are eligible. A preview uses a read-only snapshot.

```bash
claude-memory-layer repair review-conflict <conflictId>
claude-memory-layer repair review-conflict <conflictId> --approve <sourceId>
claude-memory-layer repair review-conflict <conflictId> --approve <sourceId> --expect <revision> --apply
```

Choose `--dismiss` instead of `--approve <sourceId>` when the conflict requires
no action. To change a decision, preview again and use `--reopen --expect
<revision> --apply` first. A stale revision rejects the write. Every decision
appends a local governance audit entry without claim text. An approved source wins relevance ties in [scoped MCP perspective searches](MCP.md#approved-perspective-evidence).
The decision leaves original observations and other projects untouched. If the approved source
becomes unavailable, the conflict appears pending while that source is missing.

## Supersede an event

These commands operate on the local project memory store. Use the `eventId` from
`mem-source-ref`. The default preview validates that both IDs are distinct,
visible, and explicitly scoped to the selected project. It leaves the project
store untouched.

```bash
claude-memory-layer repair supersede-event <oldId> <replacementId> --project /path/to/project
claude-memory-layer repair supersede-event <oldId> <replacementId> --project /path/to/project --apply
claude-memory-layer repair superseded-event <oldId> --project /path/to/project
```

With `--apply`, the CLI revalidates both events, hides the old event from
normal retrieval, and records the replacement ID in the local governance audit.
The original stored event content is preserved. Deleting the replacement does
not automatically restore the old event.

The history command prints the old event ID, the recorded replacement ID, and
`contentPreview`. The preview masks sensitive values and local paths, normalizes
whitespace, and is limited to 4,000 characters.

## Forget

Pick exactly one of an event id, `--session <id>` or `--before <date>`; giving more than one exits 1. Without `--confirm` the command only previews what matches.

```bash
# one event: preview, then delete
claude-memory-layer forget <eventId>
claude-memory-layer forget <eventId> --confirm
# every event of a session, whatever wrote it (hooks, imports, summaries)
claude-memory-layer forget --session <sessionId> --confirm
# by date: preview, only tool observations, delete
claude-memory-layer forget --before 2026-01-01
claude-memory-layer forget --before 2026-01-01 --type tool_observation
claude-memory-layer forget --before 2026-01-01 --confirm
```

`forget <eventId>` and `forget --session` delete the events and their dependent rows and pending embedding jobs from SQLite and the vectors of exactly the deleted events. They do **not** clean the store's Markdown mirror, so the forgotten text stays there (#276). No form of `forget` touches the copies older versions wrote under the project directory (`<project>/memory/`, #274); [OPERATIONS.md](OPERATIONS.md#old-copies-of-event-text-in-project-directories) shows how to remove them. If vectors could not be removed, the command says so and exits 1; re-running `forget <eventId>` finishes the cleanup, while a session's vectors are picked by the ids the delete removed, so a re-run of `--session` cannot find them again. `forget --before` removes whole dated mirror files and runs VACUUM; the other two do not, so the database file shrinks only on a later vacuum.

The deletion cannot be undone. Each run that deletes SQLite rows writes one governance audit row (`event_delete`, actor `cli`) in the same transaction as the delete, with the scope (event id, session id, or cutoff and type), the planned counts and the rows deleted, but none of the deleted text (#228); [OPERATIONS.md](OPERATIONS.md#what-unattended-work-changes-and-what-it-does-not) lists what each command and unattended job removes.

## Endless Mode

Endless Mode keeps one continuous memory stream instead of session boundaries (experimental).

```bash
claude-memory-layer endless enable
claude-memory-layer endless status    # working set, continuity, consolidated memories, last consolidation
claude-memory-layer endless disable
```

Other subcommands: `consolidate`, `working-set` (`ws`), `memories`.

| Session mode | Endless Mode |
|---|---|
| Clear start and end | Continuous stream |
| Summary per session | Gradual consolidation |
| Empty state on restart | Previous context kept |

## Host diagnostics

Run `claude-memory-layer doctor --host` from the project. The check starts a
fresh Node process and, when installed at the standard macOS location, also
runs the signed Saycode Node. Each process uses temporary storage and a test
identity. It checks that a proposed lesson stays hidden until approval and
that replaying a completed Codex turn adds no duplicates. No real lesson is
approved or conversation imported.

The last recorded project operations are separate. An open store does not
prove account authorization. A missing record is a warning, including when
an older host has never written one. Check the timestamps because a host
that cannot write diagnostics may leave a previous result. A failed check
exits with code 1. If a fresh check passes after an update but an existing
session still fails, compare a new session before changing the installation.

## Context diagnostics

Run `claude-memory-layer doctor --context` from the project. It reads the
transcripts Claude Code keeps under `~/.claude/projects` for this project's
conversations that started in the last 14 days (`--days <n>` to change it):
those started in the checkout, a folder inside it or a worktree git still
lists, and those SessionStart registered for the project. It writes nothing
and prints sizes and names only, never the text of a prompt or file.
`--json` prints the same report as JSON.

| Check | What it reports |
|---|---|
| `start-context` | Median tokens at a conversation's first model call, split into the skill listing, instruction files (`CLAUDE.md`, the memory index), deferred tool names, MCP server instructions, the agent listing, hook text, the request, and the rest |
| `unused-skills` | Skills listed in these conversations that were never loaded: not by the Skill tool, and not among the skills Claude Code records as invoked |
| `unused-mcp` | MCP servers offered in them none of whose `mcp__<server>__*` tools was called, subagents included |
| `cml-mcp-tools` | How many of the tools this package's MCP server offered were called, and which |

Each part is measured from the attachment Claude Code records for it, as text
length divided by 3.2, so compare the parts with each other. The rest is the
first call's context less those parts: the system prompt, the definitions of
the tools loaded at start, the environment and git status, and any text the
transcript does not record separately. Claude Code records none of these on
its own, so they cannot be told apart. A resumed conversation, whose first
call carries another one's history, is left out of the medians. A server whose
tools are loaded in full rather than listed by name, with no instructions of
its own, does not show up as offered. Warnings never change the exit code.
