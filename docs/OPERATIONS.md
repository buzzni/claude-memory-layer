# Operations Runbook

## Health scripts

- `npm run ops:sync-gap:report`
- `npm run ops:sync-gap:fix`
- `npm run ops:sync-gap:heal`
- `npm run ops:review:resolve`
- `npm run ops:heartbeat`

## Status policy

- `ok`: no failed outbox items and no un-leveled events after heal
- `needs-attention`: failed outbox remains or level sync still broken

## Notes

These scripts are best-effort operational automation for Claude memory DB (`~/.claude-code/memory/events.sqlite`).

## When the hooks cannot reach the store

Every hook fails open: when it cannot open the store it exits 0 and the session goes on without memory. Nothing is recalled and nothing is saved, and from inside a session that looks the same as a project with no memories. Three things report it.

**Session start.** A SessionStart hook that cannot open or read the store prints one line, to the person as `systemMessage` and to the model as `additionalContext`:

```text
claude-memory-layer: memory is off. The Node running its hooks (v26.15.1) cannot load its SQLite module, so nothing is recalled or saved until that is fixed. Run: claude-memory-layer doctor
claude-memory-layer: memory did not load for this session because its store could not be opened (SQLITE_CANTOPEN). Nothing was recalled, and this session is probably not being saved. Run: claude-memory-layer doctor
```

The line carries the error's code and never its text, which names store paths. A host that runs the hook as its worker (`CLAUDE_MEMORY_RECALL_OWNER=host-worker`) still gets the empty envelope and reads the `[cml-recall]` diagnostic, where a Node that cannot load the module is `ERR_DLOPEN_FAILED`.

**`doctor`, check `install-versions`.** When two or more CML package roots are identifiable, this line groups the CLI, registered Claude Code and Codex hooks, plugin hooks, absolute MCP targets and PATH candidates by their real package directory. It compares versions on disk. Aliases of one package count once. A mismatch or an unknown version produces a warning. Matching versions can still have different Node runtimes or broken bindings. Check `sqlite` and `hook-node` separately.

The report reuses the CLI and hook SQLite checks. It does not launch additional MCP or PATH programs, infer a running server's version or scan hidden host installations. Relative scripts, wrappers, Node flags and broken targets may be absent. An absent line does not prove there is only one copy. Existing path and registration warnings still apply. Before using [team visibility](memory-asset-permissions.md#compatibility), align the copies sharing that store through their respective package managers, restart clients and run `doctor` again. `doctor --fix` does not update these installations.

#### Which installation to check first

The first message identifies the highest-priority difference. The same directory
can serve the CLI and several registered clients. Finding it on PATH as well
does not lower its priority. All differences and unknown versions remain
warnings. Check each directory's version in the same report.

1. If registered hooks or MCP clients differ, identify the ones sharing a store.
   Align those copies before enabling new shared features and restart affected clients.
2. If only the running CLI differs from registered clients, check whether you
   launched a development checkout or a temporary CLI before changing any copy.
3. Verify missing or invalid CLI and registered package versions with the installer.
4. For PATH-only differences or unknown candidates, check which executable the
   launcher selects, including relative commands and wrappers. An unused candidate can remain installed.

Saycode manages its bundled copies. Use the host update process for those.
The owner of a user-managed global npm prefix can use [installation recovery](#recover-a-user-owned-npm-installation)
where supported. Use the original installer for other packages. After an update,
rerun `doctor` and check `install-versions`, `hook-node`, `sqlite` and `capture`.
Matching identified versions alone cannot confirm that every client is running
the same code or that every client shares a store.

**`doctor`, check `hook-node`.** A hook runs with the Node its command names, in the install its command points at; neither has to be the Node or the install that runs `doctor`. The check starts each registered Node (Claude Code `settings.json`, Codex `hooks.json`, the plugin) and has it open SQLite from that install.

| Result | Meaning | What to do |
|---|---|---|
| fail | That Node cannot open SQLite from the install, or the Node is gone. The hooks store and recall nothing | `claude-memory-layer install` (Codex: `claude-memory-layer codex hooks install`), run with a Node that opens SQLite |
| warn | A command says `node`: it runs with whichever Node is first on the `PATH` of the program that starts it, which can differ from this terminal's | The same command; it writes the Node it runs with into each hook command |
| pass | The named Node opens SQLite | |

`install` registers nothing when its own Node cannot open SQLite, so it cannot write a command that fails. On Windows the commands keep `node`, and the plugin always runs `node` from `PATH`; for both the check passes while that Node opens SQLite.

**`doctor`, check `capture`.** The transcripts Claude Code keeps are the one record made without the hooks. The check takes the requests typed in this project's Claude Code conversations in the last 7 days (the 30 most recently written conversations at most) and looks in the store for each: a request is saved when the store holds any event of its conversation from that request up to the next one.

| Result | Meaning | What to do |
|---|---|---|
| fail | The latest requests left nothing in the store | Fix `hook-node`, `sqlite` and `hooks` first, then import |
| warn | An earlier stretch left nothing; later requests were saved | `claude-memory-layer import --project <path>` brings in what the transcripts hold |
| pass | Every request left something, or one did not among saved ones | |

It reads a temporary copy of the store, like the other read-only diagnostics, so it takes longer on a large store. Requests from the last two minutes are not judged.

**The semantic daemon.** A daemon started by a Node that cannot load the SQLite module answers one request with an error and exits, so the next hook starts one with its own Node. Before 2.5.29 such a daemon kept answering every request with an error for as long as requests kept arriving.

## Dashboard network access

The dashboard answers a request only when its `Host` header names an allowed host. This blocks DNS-rebinding pages
that resolve an attacker's domain to `127.0.0.1`. Rejected requests get an empty `403` on every route, including
`/health`. A syntactically invalid `Host` (spaces, `@`, …) or an HTTP/1.1 request without `Host` is answered with
`400` by Node's HTTP server or the adapter before the allow-list runs.

- **Default:** `localhost`, `127.0.0.1` and `[::1]` on the serving port (for example `localhost:37777`). Case and a
  single trailing dot are ignored. A `Host` without a port counts as port 80. A request with no `Host` is rejected.
- **Other names or addresses** (a `0.0.0.0` bind reached over the LAN, or a reverse proxy that forwards the public
  `Host`): set `DASHBOARD_ALLOWED_HOSTS` to a comma-separated list. `hostname` allows any port and `hostname:port`
  allows only that port, e.g. `DASHBOARD_ALLOWED_HOSTS=192.168.0.10:37777,memory.example.com`. Entries are host names,
  not origins: `http://…` entries are ignored. Programmatic callers can pass `allowedHosts` to `startServer` or
  `createDashboardApp` instead.
- A `0.0.0.0` bind without `DASHBOARD_ALLOWED_HOSTS` prints a startup warning. It still answers the loopback names only.
- State-changing `/api/*` requests that carry an `Origin` must name an allowed host (`http` or `https`) or be listed
  in `DASHBOARD_ALLOWED_ORIGINS`. The `Origin` is not compared with the request's own `Host` header.
- Check from a shell: `curl -i -H 'Host: evil.example:37777' http://127.0.0.1:37777/health` returns `403` with an
  empty body; `curl -i http://127.0.0.1:37777/health` returns `200`.

## Lesson usage and lookup diagnostics

The inspection steps below are read-only. The optional restart is a separate, deliberate user action.

1. **Installed CLI version** — `claude-memory-layer --version`. A long-running MCP server keeps the code it started
   with. The audit's `runtimeVersions` (step 3) describe retrieval-trace writers, not the running MCP process;
   verify that process's installed artifact independently before deciding it needs a restart.
2. **Same-store view** — `claude-memory-layer stats -p <project>` and an MCP `mem-lesson-list` / `mem-lesson-get` for
   the same `projectPath` must describe the same store. MCP list/get each read one validated snapshot and do not create a missing
   store (`store_missing`), and an old schema without a required lesson column returns `schema_incompatible`.
   `snapshot_inconsistent` is retryable (a writer raced the copy); the read is retried once internally first.
   `snapshot_unavailable` points to temporary storage, while `source_unreadable` points to the source store's access.
   Older stores without the asset table remain unregistered: with a requester, `registered` permits access and
   `strict` excludes them. Reads do not create the table or remove existing permission checks.
   The copied snapshot is best effort: a checkpoint that runs during the copy can also produce a valid but stale
   view, which is not detected or retried. If a just-written lesson or event is missing, repeat the read; there is
   no consistency or latency guarantee.
3. **Audit** — `claude-memory-layer audit --since <iso> --until <iso> --format json` (window is `[since, until)` on the
   stored-at clock). Read per store:
   - `promptQuality`: stored `user_prompt` rows split by classifier v1 (automated notifications, host scaffolding,
     requests left after normalization). Overlapping counts — never sum them. Older rows are classified on read, not
     rewritten.
   - `lessonUsage`: `selection` (hook/SessionStart listings; a reference listing is not a delivered body),
     `host` selected/delivered/read traces with `deliveryLineage` (exact / legacy unique / ambiguous / unlinked),
     and `mcpBodyLookups` (Claude tool observations only; Codex/Hermes are *unobserved*, not zero). These are separate
     provenances and are not summed into a read or adoption rate. `applied`/`taskSuccess` stay `unknown`.
   - `lessonQuality`: `active` means `recall_enabled` only (`activeBasis`), not that a lesson passes scope,
     permission, or version gates. Evidence refs are `no refs` / `local refs found` / `refs unresolved here`. Missing evidence is not
     a verdict on the lesson; nothing is disabled or deleted.
   - `sources`: source clocks vs stored-at clocks. A quiet period can simply mean no activity; it is not a backlog.
4. **Restart only if needed** — if the running MCP process uses an older installed artifact than step 1,
   the user restarts it (for example by restarting the client session). Retrieval-trace versions alone do not establish this.
5. **Re-run the same read** — repeat the step 2 read for the same project and compare.

## Development economics

`claude-memory-layer audit economics [--since <iso>] [--until <iso>] [--format json]` shows whether a change makes development
cheaper. Run it with the same length of time before and after the change. It covers the whole machine, by default the last
14 days, writes nothing, and prints totals only.

- **Follow-up requests** come from the memory stores, so Claude Code and Codex both count. Each request after a conversation's
  first is sorted by its wording: `routine` (review, commit, push, pull request, conflict, CI), `needs_permission` (also merge,
  deploy or release), `approval`, `question` or `other`. On 215 labelled Korean follow-ups, 80% of `routine` and 96% of
  `approval` matches were right; over half of the approvals are missed, so read `approval` as a lower bound.
- `workAgreementSince` is when a project first got the `user` core memory block (`mem-core-block-update`) that its sessions start
  with. Projects without one show what changed for other reasons.
- **`all, from transcripts`** sorts the same way the requests typed in Claude Code transcripts: no Codex, but turns the hooks did
  not store still count. Subagents and non-interactive runs (`claude -p`, SDK calls, this package's own summary calls) are left out.
- **Capture** compares those requests with the stores: a request counts as kept when its project's store holds an event of the
  conversation from that turn (the prompt, a tool call or the answer). It shows the share for the machine and per project, and lists
  the UTC days under 90%. A store-based measure is only as good as this share for the same window.
- **Token flow** comes from the transcripts in `~/.claude/projects`, so it has no Codex. Costs are tokens weighted by price
  (input 1, cache write 1.25 or 2, cache read 0.1, output 5). `carryShare` and the output read after a compaction are estimated
  from text length: compare them with each other, not with billed tokens.
- **Experiments** split conversations into an `on` and an `off` arm by session id, so both arms cover the same days. For
  `precompact-guidance` (the summary instructions the PreCompact hook prints, see
  [HOW_IT_WORKS.md](HOW_IT_WORKS.md#compaction-checkpoint)) the table compares the output read in the first 20 tool results
  after a compaction and the file-view tokens spent on files seen before it. Start the window after the version with the
  experiment was installed; sessions from before it fall in both arms and narrow the difference.

## Repeated instructions

`claude-memory-layer audit repeats [--since <iso>] [--until <iso>] [--min-conversations <n>] [--format json]` lists the follow-ups
of 80 characters or fewer that `audit economics` sorts as `routine`, `needs_permission` or `approval`, typed in at least 3
(default) Claude Code conversations of the window (default the last 14 days). The same wording with other spacing, punctuation or
case counts once. A conversation's first request is the work itself and is not counted; subagents and non-interactive runs are
left out.

For each kind that repeats it prints one line a work agreement could hold. It writes nothing: the agreement lives in the agent
instructions you or the host keep, and only a person decides what goes in. After adding a line, compare `audit economics` over the
same length of time before and after. Unlike the other audits it prints the text of those instructions, so read it before you
share it.

### Rules repeated in different words

Most standing instructions are worded differently each time, and the list above cannot see them. `audit repeats --ai` can:

```bash
claude-memory-layer audit repeats --ai --project ~/work/app --with-project ~/work/site
claude-memory-layer audit repeats --add 1,3 --to ~/.claude/CLAUDE.md
```

The first command reads what you typed in Claude Code and Codex in those projects (default: this folder) over the last 90 days
and prints each instruction that came back in two or more conversations, with the number of conversations and your own words.
Rules your instruction files already hold are listed apart: they are being repeated anyway, or were before you wrote them down.
The second command adds the numbers you chose from the last run to the file you name. Nothing else is written to an instruction
file.

Your local `claude` reads the messages a part at a time, twice, and copies out the words that tell the agent how to work. It then
names the rules in those words and says which words belong to each, and does so once more for the words no rule took, because the
first answer keeps to what is said most. Copied words that are not in the message are dropped, and the command itself counts the
conversations.

- **What is sent**: your typed messages and the instruction files, with secrets and email addresses masked, to the account your
  `claude` is logged in to. Answers and tool output are not. Masking works by pattern, so choose projects you may send.
  `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` and each project's `CLAUDE.md` and `AGENTS.md` are read; name files kept elsewhere
  with `--instructions <file>`.
- **What is left out**: conversations with fewer than three typed messages, copies of a conversation, subagents, `codex exec`
  and other non-interactive runs, text a host adds, pasted text, the text of an app button (three or more sentences that stand
  word for word in another conversation too), and messages the model takes for a program's or another agent's. Three or
  more sentences you type or paste identically every time therefore count as a button's, with any sentence you add in the same
  words each time.
- **How much is read**: the newest conversations up to 120,000 characters, each message cut to 800; the output says when older
  ones were left out, and `--until` reads those. On 104 conversations a run made 18 calls with 375,000
  input tokens (`claude-haiku-5-5`, a quarter to two thirds of them read from the prompt cache) and took seven minutes.
- **Accuracy**: a model chooses, so two runs differ at the end of the list, where rules rest on two or three conversations, and a
  quote may be about something else. Read the quotes before you add a rule.

## LLM provider circuit breaker

Session summaries and lesson extraction call a local `claude` (or `codex`) CLI. When that CLI is logged out or has hit a
usage/rate limit, every call fails the same way until someone logs in or the quota resets. A per-provider circuit
breaker stops paying for those calls:

- **Opens** after 3 consecutive `provider-auth` or `provider-rate-limit` failures. Timeouts and other errors neither
  count nor reset the streak, so a single slow call never opens it.
- **While open**, calls are skipped without starting the CLI (`provider-circuit-open`).
- **Probes** once after a 5-minute cooldown. Concurrent hook and daemon processes share the state, and only one of them
  sends the probe; its claim lasts as long as the call's CLI timeout plus a minute. Success closes the breaker; the same
  kind of failure reopens it and doubles the cooldown, up to 1 hour.
- **Fails open**: if the state cannot be read, locked or written, or holds times the clock cannot have produced, calls
  go to the provider as if there were no breaker.
- **Skipped session summaries are kept**, one file per session in `~/.claude-code/memory/summary-pending/` (session
  ids and times only). The semantic daemon retries them after the next summary call the provider answers. A kept
  summary does not disappear before its retry is done (the summary was stored, or there was nothing left to store);
  the only exceptions are the bounds: 7 days, 100 entries in the whole queue, 3 failed retries. A daemon that dies
  mid-retry leaves a claim the next retry takes back. An entry that cannot be read (permissions, I/O) is left alone;
  one that cannot be understood (corrupt, unknown version) is moved aside as `<name>.invalid-<time>` and removed after
  7 days.
  Lesson extraction needs no queue: it is computed on demand and failed groups are never cached, so the next
  `mem-lesson-candidates` call after recovery extracts them; until then its note names the open circuit and the next
  probe time.

State: `~/.claude-code/memory/llm-provider-breaker.json`. Check it with:

- `claude-memory-layer doctor`: the `llm-provider-breaker` check shows open circuits, the reason code, the next probe
  time and the number of kept summaries. `summary-provider` shows how many summary calls the daemon skipped.
- `claude-memory-layer audit`: the "LLM provider circuit" section, `llmProviderCircuit` in `--format json`.

Settings, including how to turn the breaker off, are in
[CONFIGURATION.md](CONFIGURATION.md#llm-summaries-and-lessons). To retry right away after logging in, delete
`llm-provider-breaker.json`; the next call then runs normally.

Known limits:

- When two processes take over a dead process's state lock at the same instant, both can get in, so the breaker may
  send one extra probe (one extra provider call) and two queue changes may overlap (#217).
- A summary skipped while the queue lock is unavailable for half a second is not kept; it stays eligible for the
  session-start backfill.

## What unattended work changes and what it does not

Hooks, the semantic daemon, background workers and the opt-in `maintenance` scheduler run with no one at the keyboard.
None of them deletes or rewrites the content of a stored event (prompt, response, tool observation, session summary)
or a lesson. What they remove is either derived data that is rebuilt from the events in SQLite, or bookkeeping that
holds no memory content. Deleting or rewriting stored memory takes an explicit command, or an explicit tool argument
from an agent.

The tables cover the paths that delete or change stored memory records (events, lessons, entities, actions, memory
assets, core blocks, actor cards, facets, perspective observations) and the vectors and queues built from them.
Access-control changes (`mem-asset-bind`, `mem-asset-grant-set`, shared actor links), telemetry, caches and
configuration are not listed.

"Recoverable" below means the data can be rebuilt from what is still stored. The governance audit is the
`memory_governance_audit` table in the project's `events.sqlite`; no command prints it yet. Its before and after
snapshots mask absolute paths and credential-looking values, so a version restored from one lacks those values.

### Unattended

| What runs | Started by | What it removes or changes | Recoverable | Audit |
|---|---|---|---|---|
| `maintenance run` | The launchd/systemd job from `maintenance install` (opt-in) | Requeues stuck vector jobs, embeds pending events, compacts LanceDB tables and drops table versions older than 1 hour (`CLAUDE_MEMORY_LANCE_VERSION_RETENTION_MS`) | Yes: vectors are rebuilt from SQLite | No; `maintenance status` shows the last run |
| Compaction after vector writes | Any process that writes vectors | After every 50 writes to a table (`CLAUDE_MEMORY_LANCE_OPTIMIZE_EVERY`), the same compaction and version cleanup | Yes | No |
| Embedding model change | An import that finds vectors from another model, including the Codex SessionEnd auto-import | Drops the legacy `conversations` vector table, empties the embedding queue and queues every event for embedding again. The per-version `event_vectors_*` tables are left in place. A store with vectors but no `embedding-meta.json` is first checked: if re-embedding a few stored vectors reproduces them, the file is written and nothing is dropped | Yes | No |
| Tool-observation vector auto-heal | SessionStart hook, in the background | Deletes vectors of `tool_observation` events embedded before those events were excluded from embedding, then compacts every vector table | Yes; the events stay | No |
| Embedding queue | Vector worker | Removes finished `embedding_outbox` jobs | Not memory | No |
| Graduation | Semantic daemon, background graduation worker | Raises an event's `memory_levels` entry (L0 → L1 …); never lowers one | The events are untouched | A run record in `build_runs` |
| Endless Mode consolidation | Consolidation worker, only while Endless Mode is enabled | Adds consolidated memories; prunes expired and over-limit `working_set` entries | The working set only lists event ids; the events stay | No |
| Kept session summaries (`summary-pending/`) | Semantic daemon | Entries past 7 days, beyond 100, or after 3 failed retries ([circuit breaker](#llm-provider-circuit-breaker)) | Entries hold session ids only; the session's events stay, without a summary unless the session-start backfill reaches it | Shown by `doctor` and `audit` |
| SessionEnd retry jobs (`session-end-pending/`) | Session-end worker | Jobs past 7 days, beyond 50, or after 3 failed retries | The session's stored events stay. While the transcript still exists and is readable, importing it restores prompts and responses, not hook-only rows or the rest of the SessionEnd work | `session-end-diagnostics.jsonl` |
| Event capture, session summaries, PreCompact checkpoints, Codex SessionEnd auto-import | Hooks and the semantic daemon | Add events and checkpoints and never change an existing event's content. SessionEnd also sets the session's `ended_at` | — | — |
| Session summary refresh ([session summaries](HOW_IT_WORKS.md#session-summaries)) | Semantic daemon | Hides the session's previous summary in the transaction that stores the newer one (`quarantine` metadata, category `superseded`); shows an earlier hidden summary again when the newer one repeats it word for word; records how much of the session a summary covers (`summarizedExchangeCount`, `summaryRefreshes`) on the summary itself | Yes: the hidden row, its text and vectors stay; clearing `quarantine.status` shows it again | Yes, a `quarantine` row per hidden or re-shown summary (no text) |
| Hook scratch files | Hooks | Transcript cursors idle for 14 days, pre-edit "already shown" markers older than 7 days, read snapshots left by exited processes, runtime telemetry files | Not memory | No |

### Agents (MCP tools, no human confirmation)

| Tool call | What it removes or changes | Recoverable | Audit |
|---|---|---|---|
| `mem-import-latest` with `force: true`; `mem-context-pack` with `refreshForce: true` when its freshness refresh runs (with `refreshLatest: true`, or automatically for a generic continuation query without a `sessionId` unless `refreshLatest: false`) | Force reimport of the most recent session of each source (`hermes` and `codex` by default, `claude` when asked), as the CLI `--force` below, under the tool's message limit (default 200, at most 1000). A session the limit could cut short is skipped, nothing deleted, and the result says why. Without `force`/`refreshForce` an import or refresh only adds events | **Partly**: the deleted rows come back from the transcript, with new event ids | Yes, a `session_reimport` row per session with deleted rows (actor `mcp`; session id, source, rows deleted; no text) |
| `mem-entity-supersede` | Marks the entity superseded and adds a `supersedes` edge | Yes; the entity stays | Yes |
| `mem-lesson-save` with an existing lesson's name | Replaces that lesson | From the audit's before snapshot | Yes |
| `mem-action-update` | Replaces an action's title, status, priority, source event ids, related entities, checkpoint or lease | From the audit's before snapshot | Yes |
| `mem-asset-update` | Replaces a memory asset's title, status, visibility, source refs or metadata (version checked) | From the audit's before snapshot | Yes |
| `mem-facet-tag` on an existing facet | Replaces its confidence and evidence event ids | From the audit's before snapshot | Yes |
| `mem-core-block-update`, `mem-actor-card-upsert` | Replace the block or the card | From the audit's before snapshot | Yes |
| `mem-perspective-observation-delete` | Sets `deleted_at` (soft delete) | Yes | Yes |

### Explicit commands

| Command | What it removes or changes | Recoverable | Audit |
|---|---|---|---|
| `forget --before <date> [--type <type>] --confirm` | Deletes the matching events, their vectors and dated mirror files in the store, then runs VACUUM. Copies older versions wrote under the project directory's `memory/` are not touched (#274). Without `--confirm` it only previews | No | Yes, one `event_delete` row per run (actor `cli`; cutoff, type, the plan counted before the delete: matching rows and bytes and the number of mirror files to remove, not how many were removed; rows deleted; no text or event ids) |
| `forget <eventId> --confirm`, `forget --session <id> --confirm` | Deletes the event, or every event of the session whatever wrote it, with dependent rows and pending embedding jobs, and the vectors of the deleted ids. The store's Markdown mirror is not cleaned, so the forgotten text stays there (#276), and neither are copies older versions wrote under the project directory's `memory/` (#274). Exits 1 if vectors were left. Without `--confirm` it only previews | No | Yes, one `event_delete` row per run that deletes rows; a preview, or an id or session with no rows, writes none (actor `cli`; target `event` or `session` and its id, the planned row and byte counts, rows deleted; no text) |
| Dashboard `DELETE /api/events/:id` | Deletes one event and its vectors; the response names the event (id, type, time, session, content length), not its content | No | Yes, an `event_delete` row (actor `dashboard`; the same fields as the response, no text) |
| `import --force`, `codex import --force`, `hermes import --force` | Deletes the session's prompts and responses that earlier imports of the same transcript (Hermes: the same `state.db`) wrote, with their vectors and embedding jobs, then imports the transcript again and queues the rows it puts back for embedding. With `--limit`, a session the limit could cut short is skipped, nothing deleted, and the command exits 1. A session whose source has nothing to import again is skipped with a warning (exit 0). See the known limits below for what it keeps | **Partly**: the deleted rows come back from the transcript, with new event ids | Yes, a `session_reimport` row per session with deleted rows (actor `cli`; session id, source, rows deleted; no text) |
| `lesson add --apply`, `action update --apply`, `facet tag --apply` | The same changes as `mem-lesson-save`, `mem-action-update` and `mem-facet-tag` above | From the audit's before snapshot | Yes |
| `repair redact-credentials --apply` | Rewrites credential-looking text in events, helpfulness rows, retrieval traces and the Markdown mirror; deletes the affected vectors and requeues the events. What it could not finish is printed under `NOT FINISHED` and the command exits 1 ([below](#credential-redaction-runs-and-what-it-leaves-undone)) | No, by design | Yes, `credential_redact` rows that share a run id: one per committed batch of up to 100 rows (rows redacted per table and column, rows skipped, the batch's event ids) and a closing row with the run's totals and the mirror outcome; actor `cli`; no secret, text or preview |
| `repair client-prompts --apply` | Rewrites stored prompts without Saycode's instruction blocks and recalled memories, updates the full-text index and queues the prompts for embedding again | Yes: each original row is saved first, in `before-prompt-repair-*/snapshot.sqlite` beside the database ([how to put them back](../README.md#client-prompts-and-lesson-delivery)) | No |
| `repair legacy-project-scope --apply` | Adds repair or quarantine markers to event metadata; content is untouched | Yes | Markers in the metadata only |
| `vector compact --apply`, `repair prune-tool-observation-vectors --apply` | Compact vector tables; delete `tool_observation` vectors | Yes | No |
| `repair backfill-vectors --apply` | Only adds. For each event semantic search cannot reach: copies its vector from an unread `event_vectors_*` table when the current model made it and the event text is unchanged, otherwise queues the event for embedding | Yes: vectors are rebuilt from SQLite | No |
| `repair drop-spare-vectors --apply` | Drops the `event_vectors_*` tables, which search does not read. Refuses unless every event worth searching has a searchable vector or is waiting for the embedding worker, since until `repair backfill-vectors` such a table could hold an event's only vector | **No** | No |
| `repair search-index --apply [--vacuum]` | Replaces the full-text indexes that keep their own copy of event text with ones that read it from `events`; search answers stay the same. `--vacuum` then drops the old copies and runs VACUUM ([below](#full-text-index-that-keeps-a-copy-of-event-text)) | Not needed: no event or text is removed, and a delete rebuilds the indexes | No |
| `repair supersede-session-summaries --apply` | In each session with two or more visible summaries, hides all but one the way a [summary refresh](HOW_IT_WORKS.md#session-summaries) does ([below](#older-sessions-with-more-than-one-summary)) | Yes: the hidden rows, their text and vectors stay; clearing `quarantine.status` shows one again | Yes, a `quarantine` row per hidden summary (no text) |
| `retention audit` | Nothing; reads a read-only snapshot | — | — |
| `retention apply-lifecycle` | Writes retention scores; deletes no events | Yes | Yes |
| `retention trim-tool-output --apply` | Shortens `tool_observation` content older than a cutoff (default 90 days) to the first and last 1000 characters of each long value and drops those rows' queued embedding jobs. Refused unless `retention.toolOutput.enabled` is set in `operations.json`. Without `--apply` it only previews ([below](#tool-output-retention)) | **No**: the removed text is gone from SQLite. The store's Markdown mirror still holds it (#276) | Yes, one `tool_output_trim` row per store and run (actor `cli`; cutoff, rows trimmed, bytes before and after, batches; no text or event ids) |
| `lesson consolidate --apply` | Adds a runbook and switches the lessons it absorbs off | Yes: `lesson revert-consolidation --apply` | Yes |
| `lesson move --apply` | Changes which project a lesson belongs to, inside one store | By hand: the audit row keeps the previous project hash | Yes, a `lesson_move` row per lesson |
| `cleanup ephemeral --apply` | Stale runtime and adherence files | Not memory | No |
| `cleanup stores` | Nothing; preview only | — | — |
| `mongo-sync` (pull) | Only adds rows. With `--lessons`, also adds review candidates and one receipt event per candidate; never a lesson | — | — |

Without `--apply`, the `repair` commands above, `repair backfill-trace-items`, `retention trim-tool-output` and `retrieval reevaluate` only preview.
The preview reads a temporary copy of the store, as the read-only diagnostics do, so the store and its `-wal`/`-shm`
files are not created or touched. The copy is not a consistent point-in-time read: a checkpoint during the copy can make
the preview a little stale or, rarely, fail (run it again). A store reached through a symlink in the store path (the
memory root `~/.claude-code/memory`, `projects/`, the project directory or `events.sqlite`) cannot be previewed: the
copy refuses it with `SQLITE_SNAPSHOT_UNSAFE_SOURCE` and nothing changes. `--apply` opens the store through the link and
changes it without a preview, so back up the project directory first.

Known limits:

- **Force reimport replaces only rows it can put back** (#227). It deletes a row only when all of these hold: it is a
  prompt or a response, its `metadata.importedFrom` is the transcript (Hermes: the `state.db`) being imported again,
  it has no `metadata.mongoSync` marker, and no lesson lists it in `source_event_ids`. Everything else stays: rows the
  hooks and the daemon wrote (prompts, responses, session summaries, tool observations), rows another source or
  another path wrote, rows `mongo-sync` pulled, and lesson sources. The Claude hooks' prompts and responses that stay
  are not stored a second time: the append dedupe key and the SessionEnd reconcile recognize them. Before deleting, every
  importer checks that the source has something to import again (Claude: a record that parses; Codex: a message line
  that parses; Hermes: a user message), and the Codex importer still skips the delete when the Codex host wrote rows
  for the session. A message limit stops the reimport before the end of the session, so before deleting, the importer
  counts the most the session can count against the limit, with the import's own parsing and turn rules, and skips
  the session when that reaches the limit. Where the count depends on the store (duplicates, hook responses, turns
  the Codex host completed) it assumes the import counts, so it may skip a session that would have fit, never the
  other way round. Codex shares its limit across the selected sessions, so it adds them up and skips all of them.
  Limits: the rule reads `importedFrom` from metadata. Only the importers write it, but a row whose metadata names
  the same path is treated as imported, including a row pulled by `mongo-sync` before every pull was stamped, from
  a machine where the transcript had the same path. Such a row is deleted and imported again from the local
  transcript. A row imported from the same transcript under another path (a relative `--session` path, a moved
  transcript) is kept; the append dedupe key skips a new copy with the same content.
- **Re-created rows get new event ids** (#250). References to the deleted rows (helpfulness and usefulness
  observations, retrieval traces, working set, actions, facets, perspective observations, audit source ids and
  others) are not rewritten and point at missing events; their `memory_levels` entries, citations and embedding jobs
  (`embedding_outbox`, `vector_outbox`) are deleted with them. Their vectors are deleted from the legacy
  `conversations` table and every `event_vectors_*` table right after the rows; the rows put back are embedded again
  under their new ids, one vector each. If that vector delete fails, the reimport still succeeds and prints a warning,
  since the rows are already gone: the vectors left behind belong to no event. Semantic search of a project store
  goes through the retriever, which checks every vector hit against SQLite and drops them, asking for more hits in
  their place, so they cost vector search rounds and disk until removed. The vector index itself
  (`VectorStore.search`) still returns them. Vectors that force reimports before this change left behind stay too. Rows
  the reimport keeps keep their ids and vectors, so references to them stay valid.
- **Deletes are audited without their content** (#228). `forget`, the dashboard delete and force reimport
  write their audit row in the transaction that deletes the rows, so a delete never commits without it; a delete
  that removes nothing writes no row. The row records scope and counts, never the deleted text, so it shows when,
  by whom and how much was deleted, not what. `repair redact-credentials --apply` writes each batch's
  `credential_redact` row in the transaction that rewrites that batch's rows; a dry run writes none.
- **Project directories can hold an old copy of event text** (#274). Earlier versions also wrote every stored event
  under the project directory's `memory/`. Ingest no longer writes there, but none of the commands above touches what
  is already there, so text they deleted or redacted can still be in it. See
  [Old copies of event text in project directories](#old-copies-of-event-text-in-project-directories) to remove it.
- **`before-prompt-repair-*` directories keep original prompts.** `repair client-prompts --apply` saves the prompts it
  changes there, beside the project's `events.sqlite`. None of the other commands above touches that copy, so text they
  deleted or redacted can still be in it. Delete the directory once you no longer need to undo the repair.

## Tool-output retention

Tool output (`tool_observation` events) is most of a busy store's text: about 94% of the stored text in the
largest measured store. Every event is kept in full unless you opt in to trimming old tool output. Turn the policy on in
`~/.claude-code/memory/operations.json` ([CONFIGURATION.md](CONFIGURATION.md#optional-features-operationsjson)):

```json
{ "retention": { "toolOutput": { "enabled": true, "olderThanDays": 90 } } }
```

then run the command yourself, or from cron or launchd as often as you like. No hook, daemon or `maintenance` job runs
it.

```bash
claude-memory-layer retention trim-tool-output --project /path/to/project   # preview this project
claude-memory-layer retention trim-tool-output --all-projects               # preview every store
claude-memory-layer retention trim-tool-output --all-projects --apply       # trim
```

The preview works whether or not the policy is on, reads a temporary copy of each store (as the `repair` previews do)
and prints, per store, how many rows it would trim and their content size before and after. `--older-than-days <n>`
overrides `olderThanDays` for one run. `doctor` shows whether the policy is on and its cutoff date.

- **What it trims**: only `tool_observation` rows older than the cutoff (by event timestamp) that hold a value longer
  than 2,500 characters. A tool record (`{"toolName", "toolInput", "toolOutput", …}`) stays valid JSON: each string
  value longer than that keeps its first and last 1000 characters with
  `[... N characters trimmed by tool-output retention ...]` between them, so the tool name, success flag, short inputs
  and the start and end of the output stay readable and keyword-searchable (`mem-search` with
  `eventType: tool_observation`). Text that is not JSON is trimmed as a whole. Prompts, responses, session summaries
  and every other type are never touched.
- **What stays**: the event id, timestamp, session, dedupe key and every other column, so checkpoints, lessons,
  citations and traces that point at the event still resolve. `metadata.retentionTrim` records the policy, when it was
  trimmed, the age it used and the original length in characters and UTF-8 bytes. A row carrying it is never trimmed
  again, so a second run changes nothing; lowering the age later trims only rows not trimmed yet.
- **Derived data**: the content changes only through `UPDATE events`, so the full-text triggers keep `events_fts` in
  step (tool output is not in `events_conversation_fts`). Tool output is not embedded; queued `embedding_outbox` jobs
  of a trimmed row, which older stores can still hold with a copy of the old text, are dropped and nothing is queued
  again. Vectors left from before tool output was excluded from embedding are removed by the SessionStart auto-heal or
  `repair prune-tool-observation-vectors --apply`, not by this command.
- **Not trimmed**: the store's Markdown mirror (`<store>/memory/<namespace>/tool_observation/*.md`) keeps the full text
  (#276); `forget --before <date> --type tool_observation --confirm` removes whole dated mirror files together with the
  events. Copies older versions wrote under project directories are not touched either (#274).
- **Live stores**: hooks keep writing while it runs. The scan holds no lock; each batch of up to 25 rows (or 1 MB of
  content) is one short write transaction. On a 3 GB store a batch held the write lock 12 ms at the median and 170 ms
  at the 99th percentile. If the store stays busy past its 5 s busy timeout the run stops, says so and exits 1; run it
  again to continue, since trimmed rows are marked. A row that changed between the scan and its batch is left for the
  next run.
- **Disk space**: trimming frees pages inside `events.sqlite`, which SQLite reuses for new rows, but the file shrinks
  only when the store is vacuumed. Neither this command nor anything unattended runs VACUUM. To hand the space back,
  run one yourself while no session uses the project, with free disk about the size of the store:
  `sqlite3 ~/.claude-code/memory/projects/<hash>/events.sqlite 'VACUUM; PRAGMA wal_checkpoint(TRUNCATE);'`.
  VACUUM holds the write lock throughout (83 s for the 3 GB store), so hooks of a running session give up their writes
  meanwhile. `forget --before … --confirm` also runs one.
- **Measured**: on a clone of a 3 GB store with five months of history, 90 days trimmed 32,418 rows from 247 MB to
  104 MB of content in under a minute; after VACUUM the file went from 3.08 GB to 2.80 GB (VACUUM alone: 3.04 GB).
  The saving grows as more history passes the cutoff.

## Old copies of event text in project directories

Versions released before the #274 fix wrote a second copy of every stored event outside the store: each event was
appended to `<project>/memory/<type>/…/YYYY-MM-DD.md` and the files were listed in `<project>/memory/_index.md`.
`<project>` was the directory the writing process resolved its project to: the project root, a worktree's main
checkout, or the directory a `.claude-memory-root` marker names. A process with no project path resolved the
directory it ran in the same way. `forget`, the dashboard delete and `repair redact-credentials` never cleaned this
copy, so text they removed or redacted may still be there in plain text.

Ingest no longer writes this copy, and no command deletes it for you. The store's own mirror under
`~/.claude-code/memory/projects/<hash>/memory/` is a different copy: it is still written and still cleaned as described
above. Search, context injection, the MCP tools and the dashboard never read the old copy. `organize-import` can: it
imports every Markdown file under the folder it is given (by default the project directory), so run on a project
that still holds the old copy it stores that text again, including text you had deleted or redacted.

To find the old copies, look for their index, whose header the store's mirror never writes:

```bash
find ~ -path '*/memory/_index.md' -not -path '*/node_modules/*' \
  -exec grep -l 'Generated automatically by MarkdownMirror' {} + 2>/dev/null
```

Searching all of `~` can take a while and, on macOS, ask for access to protected folders; replace `~` with the
folder that holds your projects to search less. Each path printed is the `_index.md` of one old copy.

The old writer did not check whose files it wrote to. It appended its entries to a dated `YYYY-MM-DD.md` file even
when that file already held something else, and `_index.md` lists every Markdown file under `memory/`, not only the
ones it wrote. So read each file in full before deleting it:

- `_index.md` and any leftover `_index.md.<pid>.<n>.tmp` are rewritten whole by the writer; delete them.
- A dated file the writer made holds only its entries. Each entry starts with a line `## <ISO timestamp> | <event id>`
  followed by `- type:` and `- session:` lines, then the event's text, and runs to the next such line or the end of
  the file. Delete a dated file whole only when everything in it is such entries.
- If a file also holds your own text, or you cannot tell where an entry's text ends (the text can contain headings
  and blank lines of its own), keep the file and delete only the generated entries you can identify.
- Any other file under `memory/` is yours; the writer never created it.

If you are unsure, you can leave a file as it is: nothing writes to it any more. Keep it out of commits, though, and
out of `organize-import`.

If the copy was committed (`git log --oneline -- memory/` in that repository prints commits), deleting the files in a
new commit leaves the text in the repository's history and in every clone and remote that has those commits. If it
may hold credentials, rotate them first; removing the text from history needs a history rewrite (for example
`git filter-repo`) and a force push, which every collaborator has to follow.

## Credential redaction runs and what it leaves undone

`repair redact-credentials --apply` works in this order:

1. It scans SQLite without taking the write lock. Every 100 values that need redacting are written as one batch: a
   short transaction with the batch's updates, the removal of the changed events' queued embedding jobs (they carry
   their own copy of the old text) and the batch's audit row. The write lock is held one batch at a time, never for
   the scan. Measured on one machine with every value changing, the longest write transaction of a run (batch,
   re-queue or closing row) was about 15 to 115 ms: 100 values of 4 to 14 KB each, with up to 115,000 jobs already in
   the embedding queue, against the hooks' 5 s busy timeout. That is a measurement, not a guarantee for every store
   and machine. The output prints the longest committed batch of the run.
   A tool_observation row holds JSON, so its string values are redacted one by one and only the values that change
   are rewritten, in place, which keeps the row parseable; what redacting the row as one text masked (a tag opened in
   one value and closed in another, for example) stays masked. Its Markdown mirror entry is still redacted as one text.
   Masking one part can uncover another (a credential match takes the code fence that hid a closing tag), so each
   value, and the content of each mirror entry, is filtered again until that changes nothing, and a second run finds
   nothing more to hide there (#308).
2. Right after a batch commits, it deletes the old vectors of the batch's events and queues them for re-embedding.
3. It rewrites the Markdown mirror files, whatever happened in SQLite. Each file is replaced by a redacted copy
   rather than rewritten in place, and what the hooks appended to it while the copy was made is redacted and added
   to the copy, so the run does not drop entries the hooks write meanwhile (#267). Both parts are redacted entry by
   entry, as the rows are. A file with more than one name (a hard link) is still rewritten in place, so that every
   name gets the redacted text.
4. It writes a closing audit row with the run's totals and the mirror outcome.

Each SQLite update applies only while the value still matches what the scan read. A value a hook or another command
changed in between is left as it is, never overwritten with the redacted form of its old text. Batches that
committed stay committed whatever happens later. When a run cannot finish, it says so under `NOT FINISHED` and
exits 1:

| What happened | What is left | What to do |
|---|---|---|
| Values changed or deleted after the scan read them | The changed values, which may still hold a credential | Run `--apply` again; the next run redacts them |
| A batch failed (an update, the removal of its queued embedding jobs, or its audit row could not be written) | The batch is retried one value at a time, so only the values that still fail keep their text (and their queued jobs), with no audit row | Run `--apply` again once the cause is fixed |
| SQLite stayed busy past the busy timeout, in a batch or in a re-queue | The values the run had not reached, and in a re-queue that batch's events without a queued job. The SQLite pass stops; the mirror is still rewritten | Run `--apply` again; `repair backfill-vectors --apply` for events left without a vector |
| A mirror file could not be rewritten (permissions, or a full disk while it was being replaced) | That file, unchanged: a replaced file is put back with every entry the hooks wrote to it, credential included; the run carries on | Fix the file's permissions or free disk space, then run `--apply` again |
| An old vector could not be deleted | That vector, which may hold the credential. The event is redacted, so a re-run does not retry the delete | No command retries it yet. The run lists the events in `redact-credentials-<runId>-vector-delete-failures.txt` in the project store (readable by you only) and prints its path. An event id that looks like it holds a credential is listed as `events rowid <n>` instead; read it with `SELECT id FROM events WHERE rowid = <n>` before the next VACUUM (`forget` runs one) |
| Queuing for re-embedding failed | The batch's redacted events with no queued job: the old jobs went with the update. Their old vectors may or may not have been deleted | `repair backfill-vectors --apply` queues events that have no vector |
| The closing audit row could not be written | The batch rows; the totals and mirror counts are only in the output | — |

Row ids in the output (dry run and apply), in the failure file and in the audit rows' `source_event_ids` are the ids
themselves, except an id that looks like it holds a credential, which imported events can have: it is given as
`<table> rowid <n>` instead.

Reading the audit: every `credential_redact` row of one run has the same `runId` in `after_json`; batch rows carry
`batch`, the closing row `summary: true`. Batch rows without a closing row mean the run did not finish. A closing
row does not mean it succeeded: check its `rowsFailed`, `rowsSkipped`, `stoppedBusy`, `mirrorFilesFailed`,
`vectorDeleteFailures` and `requeueFailures`.

Known limits:

- A run that is interrupted (killed, or the machine stops) loses the batch it was building: up to 99 values it had
  already scanned stay unredacted, where committing every value on its own would have kept them. Nothing is printed
  in that case, and a re-run picks the values up.
- A value is redacted only together with the removal of its event's queued embedding jobs and with its audit row,
  in one transaction. If either of those cannot be written, the value keeps its text (with a retry per value), where
  a commit per value without them would have redacted it. That is the price of never committing a redaction without
  its audit row, and never leaving a queued job with the old text behind a redacted event.
- A run interrupted before its first batch committed leaves no audit row, and neither does one interrupted while
  only the mirror had changed, since the mirror is recorded in the closing row. The audit cannot show such runs.
- An embedding worker that took a job before the run removed it can still write a vector of the old text after the
  run deleted the event's vectors. The command has always had this race; nothing in the run detects it.
- A mirror directory or file that cannot be read is skipped without a message, as before: it is neither counted nor
  reported, so a run can finish with exit 0 while such a file still holds a credential.
- A hook that opened a mirror file before the run replaced it, but writes only after the run has read what was
  appended to the replaced file, loses that entry from the mirror; its SQLite row is not affected. A hook opens the
  file and writes its entry in one synchronous step, so this takes a hook process paused between those two system
  calls. Nothing locks the hooks out to close it: every hook append would pay for a lock to cover a manual command.
  A replaced file keeps its mode but is a new file owned by the user who ran the command.
- While a file is replaced, the old file keeps a second name, `<file>.<id>.old`, until what the hooks appended to it
  is in the copy, so that a failure there (a full disk) puts it back whole. An entry a hook wrote to the copy before
  it is put back is lost from the mirror. A `.old` file the run could neither delete nor put back holds the old text,
  so it is listed under `NOT FINISHED` (exit 1). The next run finds it, as it finds one a killed run left: a dry run
  lists it, and `--apply` first gives the mirror file, redacted and added at its end, the entries of the old text it
  does not hold yet, then deletes the `.old` file. Entries are matched by their event id (the `id:` line), wherever
  the hooks put theirs in between. An entry the mirror file holds only in part (it was being written when the run
  read the file) is added again in full, and so is a piece with no `id:` line unless its redacted text is already
  there: at worst a duplicate, never the old text. A `.old` file a run cannot read stays, listed under
  `NOT FINISHED`.
- A hard-linked mirror file, and any mirror file on a filesystem without hard links, is rewritten in place, as before
  #267, so an entry a hook appends to it while the run rewrites it can be lost from the mirror.
- The mirror it rewrites is the store's. Copies older versions wrote under a project directory's `memory/` are not
  touched and can still hold the credential (#274); see
  [Old copies of event text in project directories](#old-copies-of-event-text-in-project-directories).

## Full-text index that keeps a copy of event text

Stores created by 2.5.30 and before have full-text indexes (`events_fts`, `events_conversation_fts`) that each keep
their own copy of every event's text: 1.2 GB of a 3.1 GB store measured. Newer versions create indexes that read the
text from `events`, and leave an older store's indexes as they are, since rebuilding them takes minutes and every hook
opens the store. Convert a store once, after every install on the machine runs this version:

```bash
claude-memory-layer repair search-index --project /path/to/project                   # preview
claude-memory-layer repair search-index --project /path/to/project --apply           # convert
claude-memory-layer repair search-index --project /path/to/project --apply --vacuum  # convert, then shrink the file
```

- **The preview writes nothing.** It shows the index layout, the number of events and about how much VACUUM can free
  (it reads the size of the old tables, which takes some seconds on a large store).
- **Hooks keep writing during `--apply`.** The new indexes are built beside the old ones in write transactions sized to
  take about 200 ms, with their own triggers, so events stored meanwhile are indexed too; one short transaction then
  swaps them in. Until then the old indexes answer every search. On the 3.1 GB store (225 000 events) it took 90 s,
  and a writer inserting every 20 ms waited at most 1.3 s for the lock (a hook waits up to 5 s); 300 000 smaller
  synthetic events took 14 s. If it is stopped, running it again continues where it stopped.
- **The file does not shrink without `--vacuum`.** The swapped-out copies stay in the file, and the new index is added
  (the 3.1 GB store grew to 3.4 GB). `--vacuum` drops the old copies and runs VACUUM, which rewrites the whole file:
  it **needs free disk about the size of the store** (the command refuses before changing anything otherwise) and
  **blocks every writer until it finishes**, so hooks that try to store an event meanwhile give up after 5 s. On the
  3.1 GB store it took 35 s and left 1.86 GB; run it when no session is working. A later `--apply --vacuum` on a
  converted store only vacuums.
- **Deletes convert too.** `forget`, `import --force` and the other deletes rebuild both indexes inside their own
  transaction, as before; they now build the new layout.
- **Older versions on a converted store** (another install on the same machine that was not upgraded) store events as
  before, but their keyword search fails and falls back to a slower `LIKE` scan, and a delete they run rebuilds the old
  layout. Upgrade every install first.

## Older sessions with more than one summary

Sessions summarized before the summary refresh can hold two or more visible summaries, so search, injection and
context packs return several summaries of one session (#254). The refresh hides only the summaries it replaces, so these
sessions stay as they are. After upgrading, run this once per project store:

```bash
claude-memory-layer repair supersede-session-summaries --project /path/to/project          # preview
claude-memory-layer repair supersede-session-summaries --project /path/to/project --apply  # hide the others
```

- **Which summary stays**: the newest summary written by the LLM (`metadata.generated: "llm"`), else the newest. Some
  older sessions hold an LLM summary next to a later template summary (`Session with N user prompts…`); the LLM
  summary stays and the template is hidden. Only the newest LLM summary of a session stays: older LLM summaries of the
  same session are hidden too, without comparing what they say, so anything only an older one recorded is no longer
  returned. On a tie in time, the row stored last stays.
- **The preview writes nothing**: without `--apply` the command reads a temporary copy of the store, as the read-only
  diagnostics do, so the store and its `-wal`/`-shm` files are not created or touched. The copy is not a consistent
  point-in-time read: a checkpoint during the copy can make the preview a little stale or, rarely, fail (run it again).
  `--apply` decides again from the store itself.
- **Symlinks**: a project path that is a symlink is resolved first, so it reaches the same store as its target. A store
  reached through a symlink in the store path itself (the memory root `~/.claude-code/memory`, `projects/`, the project
  directory or `events.sqlite`) cannot be previewed: the copy refuses it, as for the read-only diagnostics, and the
  command fails with `SQLITE_SNAPSHOT_UNSAFE_SOURCE` and changes nothing. `--apply` opens the store through the link
  and changes it without a preview, so back up the project directory first.
- **How they are hidden**: as the refresh does, with `quarantine` metadata in category `superseded` and a governance
  audit row each. Nothing is deleted. The preview prints the number of sessions and summaries and how many of each kind
  (`metadata.generated`, `unlabeled` when absent) it keeps and hides.
- **All or nothing**: `--apply` takes the store's write lock first and waits up to 5 seconds for a hook that is
  writing. If it still fails, nothing has changed; run it again. A second run finds nothing to hide.
- **Afterwards**: a refresh treats the kept summary as the session's current one. When an older LLM summary is kept
  over a later template summary, it covers fewer prompts and answers, so the session can become due for a refresh when
  its next turn ends (one LLM call). A refresh whose text repeats a hidden summary shows that summary again in place of
  the kept one, as for any summary a refresh hid.
- **Other machines**: summaries already pushed by `mongo-sync` stay visible on the other machines until the command
  runs there too.

### Check delivery quality from a source checkout

Run `npm run --silent audit:delivery -- /absolute/project/path` (default project is
the working directory). This reads a temporary SQLite snapshot. It may lag concurrent
writes. The output groups all available project traces by runtime, trigger, client and presentation mode
with the first and last recorded UTC days. Tagged evaluation runs are excluded.
Untagged automated sessions can still appear. Compare like groups only.

Each trace contributes its strongest current evaluator signal (grounded, navigated,
not observed, then unknown). Grounding rates apply only to evidence and
navigation rates only to references. Their denominators exclude unknown outcomes
and traces with any incomplete or unverifiable evaluation window (`pending`).
A pending result needs reevaluation after its window closes. The audit itself
never triggers evaluation.
Selected traces without an outcome are unmeasured. A null rate means no observations.
Delivery means at least one item was delivered. Context pack counts separately
measure complete returned blocks. Neither signal establishes answer quality.

With local tags `v2.8.1` and `v2.9.0`, git, tar and installed development dependencies,
run `npm run benchmark:delivery-versions` to compare both source trees in temporary
directories with the same dependencies. Only run this on trusted tags. The offline
fixture measures both outputs with o200k_base (v2.8.1 approximated the budget
using four characters per token). It reports historical overruns without changing the regression thresholds
in `npm run benchmark:multisession`.

### Verify an installation after an update

On builds supporting `recover-install --verify-only`, run that command using the
updated copy's own Node and CLI. This works for managed installations too. It checks
the CLI version, host runtime and hook storage and recall in temporary homes. Exit
status zero and JSON with `verified: true` indicate success. Compare the reported
package and Node versions with the intended ones. This does not check live client
configuration. Run `doctor` separately to check for version conflicts.
Do not combine verification with replacement options.

### Recover a user-owned npm installation

Run `recover-install` from the copy you intend to replace. It identifies that
CLI from its own file. By default it only prints a plan. It never takes
a target directory from the command line. Keep Saycode-managed copies on the
host's update path. For system packages, wrappers, Windows or a custom layout,
use the original installer. Do not use sudo.

A failed write/search access check on the package parent blocks recovery before
staging. Check the prefix in a terminal authorized to update it. Even when access
checks pass, filesystem policy can still prevent the eventual rename.

For a user-owned POSIX npm global prefix, stop hooks, MCP clients and workers
using that copy and avoid concurrent package management. Check the reported
prefix, Node and npm first. Choose a published version containing the recovery
hook check and compatible with the data already stored. The example uses
`PREFIX` for the absolute prefix and `VERSION` for an exact release you trust.
Run each step only after the previous one succeeds.

```sh
node_bin="$PREFIX/bin/node"
cli="$PREFIX/bin/claude-memory-layer"
"$node_bin" "$cli" recover-install
stage="$(mktemp -d)"
stage="$(cd "$stage" && pwd -P)"
(umask 022 && PATH="$PREFIX/bin:$PATH" "$PREFIX/bin/npm" install -g --prefix "$stage" "claude-memory-layer@$VERSION")
candidate="$stage/lib/node_modules/claude-memory-layer"
"$node_bin" "$cli" recover-install --from "$candidate" --expect "$VERSION"
"$node_bin" "$cli" recover-install --from "$candidate" --expect "$VERSION" --apply
"$node_bin" "$cli" doctor
```

Use a fresh stage and a trusted npm registry. npm checks download integrity.
The command checks package identity and version but does not authenticate a
local folder. Applying runs package code with your account's privileges.
A temporary HOME isolates test data and the checks have a limited environment.
This is not a security sandbox. Keep space for the stage, a second copy and
the previous installation. The stage remains yours.

The command copies the candidate to a private sibling directory, runs the
lesson host check and a cross-session prompt/stop hook storage and recall
check, moves the old package to `previous`, then moves the candidate into place
and repeats the checks. There is a short gap between renames. A failed check
after replacement restores the previous package and retains the rejected copy
under `failed`. If another installer changes the target during verification,
recovery leaves its files in place and keeps the backup for manual recovery. Keep the printed backup until all clients have restarted and
`doctor` confirms the expected versions. Package recovery does not migrate or
restore memory stores, re-register hooks, or rewrite MCP settings.

If interrupted, stop all clients and confirm no updater is running. Inspect
`$PREFIX/lib/node_modules/.cml-recovery-lock/recovery.json` for the target and
backup paths. If the backup exists, verify its manifest and move any unverified
replacement aside before renaming `previous` back to the exact target. If the
backup does not exist, verify the original in place. If neither is available,
use the original installer. Move the stale lock aside only after checking the
installation. Run `doctor` again before restarting clients.
