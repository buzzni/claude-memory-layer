# Codex and Hermes

[← README](../README.md)

Codex and Hermes sessions go into the same project-scoped memory as Claude Code. Codex can load and store memory automatically through opt-in lifecycle hooks; Hermes history is imported explicitly. Both can also query memory through the MCP server ([MCP.md](MCP.md)).

## Codex

### Automatic memory with lifecycle hooks (opt-in)

```bash
# once
claude-memory-layer codex hooks install

# restart Codex, review and trust the new definitions in /hooks, then check
claude-memory-layer codex hooks status --project /path/to/project

# removes only the memory hooks; other Codex hooks are kept
claude-memory-layer codex hooks uninstall
```

`codex hooks install` merges SessionStart, UserPromptSubmit and SessionEnd hooks into `~/.codex/hooks.json`. Codex runs them only after you restart it and trust the new definitions in `/hooks`.

- **SessionStart** injects the project's core memory and excerpts of its most recent work memories, the same text Claude Code gets. It applies to resume, clear and compact as well as new sessions; after a compaction the excerpts are the conversation's own, as far as its turns are imported.
- **Claude Code's notes** (opt-in). Claude Code writes [notes about each repository](https://code.claude.com/docs/en/memory) and loads their index itself; Codex sees neither. With `claudeNotesForCodex.enabled` in [`operations.json`](CONFIGURATION.md#optional-features-operationsjson), SessionStart also gives Codex that index and the folder it is in, and Codex opens a note when a line fits the task.
  - The index and the notes Codex opens are not stored in project memory, so Mongo sync does not send them. The tool calls with which Claude Code itself reads and writes notes are not stored either, whether or not this is on. An answer that quotes a note is stored like any other answer.
  - The section is at most 8,000 bytes. In a longer index the lines are shortened first; if that is not enough, lines are left out from the top, where the oldest notes usually are, and the section says how many are shown.
  - The notes are read from Claude Code's default place, also under `CLAUDE_CONFIG_DIR`. A custom `autoMemoryDirectory` is not followed: those notes are not listed, and Claude Code's tool calls on them are stored like those on any other file.
- **UserPromptSubmit** searches the project's memories for each prompt except a [short follow-up](HOW_IT_WORKS.md#retrieving-memories) ("go on with the next step") and injects the text of the ones that match, up to 1,000 characters each. Claude Code gets 300 and can open the rest with the memory tools; Codex has those tools only where you [registered the MCP server](MCP.md). A longer follow-up that does not say what it is about is searched together with the start of the previous answer, once that turn is imported. Each memory has a number, and Codex shows it at the end of an answer, as in `📎 Recalled: [2] …`, only when it actually used that memory. Answers that state nothing ("ready", an announcement of the next step, "pick one in the card below") are not injected; a direct search still finds them.
- Both blocks are enclosed in `<recalled-project-memory>`. Codex keeps them apart from your request, but an app that runs these hooks for Codex may send both in one message, and the tag is how the importer leaves the memories out when it stores that request.

Before 2.5.19 the UserPromptSubmit hook was installed with a context limit of 1,800 tokens, which several long memories exceed; Codex then shows only the beginning and the end and saves the full text to a file. Run `codex hooks install` again and trust the changed definition to raise the limit to 5,000.
- **SessionEnd** hands the one finished transcript to a separate worker, which imports it into the project store. Codex fires it when a session ends, for example when Codex exits or a conversation is archived or deleted.
- Automatic import skips duplicates by content hash; embeddings are computed by the existing vector worker, outside the hook time limit.
- `codex hooks status --project <path>` shows the last automatic import success/failure time and aggregate counts for that project. Transcript text is not written to the status file.
- The Codex transcript format is not a stable public API of Codex, so `codex validate` and the importer regression tests have to be kept up to date.

### Import Codex history

Codex CLI history (`~/.codex/sessions`) is checked first with a read-only validate/replay report, then stored with an explicit import.

```bash
# read-only report
claude-memory-layer codex validate --project /path/to/project --format markdown

# import this project's Codex sessions into project memory
cd /path/to/project
claude-memory-layer codex import

# import one session; session file paths are in the JSON report (sessions[].filePath), not the Markdown one
claude-memory-layer codex validate --project /path/to/project --format json
claude-memory-layer codex import --project /path/to/project --session /path/to/session.jsonl

# import every Codex session into the global store (only when you mean it)
claude-memory-layer codex import --all --verbose
```

- `codex validate` (alias `codex replay`) never writes. Options: `--sessions-dir`, `--limit`, `--format json|markdown`, `--output <path>`, `--anonymize-projects` (hashed project labels instead of raw cwd paths).
- `codex import` options: `--sessions-dir`, `--limit`, `--session-limit`, `--force`, `--verbose`, `--no-process-embeddings`.
- The project filter matches `session_meta.payload.cwd`, the directory the session was started in.

## Hermes

Hermes Agent history (`~/.hermes/state.db`) is checked first with a read-only validate/replay of the original database and stored in project memory only by an explicit import. The default strategy is not a live sync but an **explicit derived import from SessionDB into memory**.

```bash
# read-only report
claude-memory-layer hermes validate --project /path/to/project --format markdown

# import this project's Hermes sessions into project memory
cd /path/to/project
claude-memory-layer hermes import

# import one Hermes session id; ids are in the JSON report (sessions[].sessionId), not the Markdown one
claude-memory-layer hermes validate --project /path/to/project --format json
claude-memory-layer hermes import --project /path/to/project --session 20260505_010203_abcd1234

# import every Hermes session into the global store (only when you mean it)
claude-memory-layer hermes import --all --verbose
```

- `hermes validate` (alias `hermes replay`) never writes. Options: `--state-db`, `--limit`, `--format json|markdown`, `--output <path>`.
- `hermes import` options: `--state-db`, `--limit`, `--session-limit`, `--force`, `--verbose`, `--no-process-embeddings`.
- Hermes import stores only user/assistant turns and skips tool/system messages. The validate report contains aggregate counts only, not transcript text.

How Hermes built-in memory, `session_search` and the memory layer's context pack fit together is described in [HERMES_CML_HEADROOM_OPERATING_MODEL.md](HERMES_CML_HEADROOM_OPERATING_MODEL.md).

To move Codex or Hermes history from another server, see [IMPORT_AND_MIGRATION.md](IMPORT_AND_MIGRATION.md#moving-to-a-new-server).
