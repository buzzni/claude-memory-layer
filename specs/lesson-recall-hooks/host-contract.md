# Authenticated Lesson Host Contract v1

`dist/services/lesson-host-service.js` is the stable CML package entry point
for a trusted host (Desktop or Happy). It is a callable in-process service,
not an HTTP endpoint. CML does not mint identity, accept anonymous REST
requests, or invoke a provider from this contract.

## Construction

```ts
import { openLessonHostService } from 'claude-memory-layer/dist/services/lesson-host-service.js';

const { service, close } = await openLessonHostService({ projectPath, verifyBinding });
```

The factory resolves the canonical host path and runs CML SQLite migration
before returning the service. `projectPath` is host-resolved, never a
renderer/model DTO. `isolatedStorageRoot` is an explicit test-only fixture
option. Hosts must not import `dist/core/*` or open SQLite directly.

`verifyBinding` receives an opaque host credential and returns a verified
binding, or throws. The verified binding supplies `projectHash`, `actorId`,
`userId`, `machineId`, `sessionId`, `generation`, and capabilities. A request
cannot provide or override any of these fields.

```ts
interface VerifiedLessonHostBinding {
  projectHash: string;
  actorId: string;
  userId: string;
  machineId: string;
  sessionId: string;
  generation: number;
  capabilities: readonly ('lesson.read' | 'lesson.review' | 'lesson.manage')[];
}
```

Every request has `{ version: 1, requestId, binding }`; unsupported versions
return `{ outcome: 'unsupported_version' }`. `requestId` is idempotent only
for the operation, verified scope, and canonical request payload that
originally claimed it; a reuse with a different payload is `request_conflict`.

## Model-readable operations

`recall({ version, requestId, binding, turnId, query, limit? })` and
`get({ version, requestId, binding, lessonId })` require `lesson.read`.
They only read the binding project and return bounded lesson refs/bodies.
`recall` produces `selected` trace records; it does **not** claim delivery.

### Desktop v1 display budget

The unmodified v1 host renders up to three lessons in one 1,500-byte UTF-8 block.
If the complete block fits, CML preserves each permission-filtered body.
Otherwise CML budgets the frame, JSON-escaped workspace path, lookup hints,
revision labels and all selected entries together. It retains scope (or the
trigger when scope is absent), version restrictions, and complete steps in
original order. Each entry gets a chance at its first step before a second
step is considered. A step that does not fit ends that procedure's prefix.
Spare room can restore a full entry, a trigger or failure warnings.

An abbreviated body carries `truncated: true` and
`detailReference: 'mem-lesson-get'`. `injectionMode` remains the authorized
mode for permission rechecks. A direct grant can therefore yield a shortened
preview. Summary grants still expose at most the first two steps, and
reference grants still expose no steps. Preserve the original IDs, order
and revisions for ACK. If the minimum representation or every first step
is too large, defer to the host's existing preview fallback. Authorized
`get` still returns the original body. A preview does not count as a read.

### Negotiated display and detail lookup

The trusted opener may set `lessonBlockMaxBytes: 3072` when
`LESSON_HOST_CAPABILITIES` advertises version 1 and `lessonDeliveryV2: true`.
Missing or unknown limits retain 1,500 bytes. Both limits include the frame.
The host measures the final UTF-8 block. Happy CLI 1.1.10-aplus.484 keeps
the existing fallback when the full representation does not fit.

For an authenticated foreground Codex turn with the lookup enabled, the model
can supply only a lesson ID to `read_project_lesson`. The runner accepts IDs
from this turn's direct grants, rechecks identity and recall settings, and
issues a fresh read binding. Restricted previews remain restricted. The runner
passes `selection: { traceId, turnId, revision }` to `get`. CML verifies the
selected trace, binding, revision, original and current direct permission and recall status
before recording a read for that turn. No source event or session IDs are sent
to the model. Ordinary unscoped host reads keep their original contract.

With the negotiated capability, ACK can include `renderedBodies`. True counts
the projected steps in the stored recall response, false reports zero for the
renderer’s title/trigger fallback. `renderedStepCounts` in the ACK result and
delivery trace view follows the selected lesson order. A legacy ACK omits this
field and has unknown counts. No new raw prompt or procedure is logged. A read
means that the service returned details. Neither read nor delivery proves that
a model used the lesson.

`ackDelivery({ version, requestId, binding, turnId, traceId, lessonIds,
lessonRevisions })`
is host-only (not model-facing), requires `lesson.read`, and the same current
generation/session as selection. It records `delivered` only after the host
says provider input was accepted;
replays return the original typed result. `recordRead` separately records a
lesson body read. Trace records contain ids, scope-safe outcome, and times,
never query or raw lesson/evidence text.

## UI-only mutations

The verified opt-in host review worker uses `enqueueCandidate` and
`markReviewed` with `lesson.review`; these transitions still only create or
review a proposal and never persist a lesson. Authenticated UI actions use
`approveCandidate`, `rejectCandidate`, and `setRecallEnabled` with
`lesson.manage`. There is no `actor`, `approved`, or approval boolean in these
DTOs: the verifier and the appropriate host/UI capability are the sole
authority. `listCandidates`/`listLessons` are paginated at 100 items and
`reviewStatus` is a UI service read. `listTraces` is a `lesson.manage` UI read
with the same pagination; it exposes only id/revision pairs, scope identity,
phase/outcome, and timestamps (never query or body text).
`listLessons` includes `lastSelectedAt`, `lastDeliveredAt`, and `lastReadAt`
from actual host traces; unavailable historical phases remain `null`.

Candidates persist `pending`, `reviewed`, `accepted`, `rejected`, or
`expired`, plus `evidenceKey`, CML-computed SHA-256 `payloadHash`, `revision`,
and evidence refs. Every background candidate payload requires `scope`, one or
more `validation` results, and `reconsiderWhen`; `validVersions` is optional.
These are preserved in the UI snapshot alongside source refs and timestamps.
Snapshots also contain read-only lexical `duplicateLessonIds`; approval never
auto-merges or overwrites those lessons.
`enqueueCandidate` accepts a candidate and optional
`payloadHash`; when present it must equal CML's canonical hash, and all source
event refs must belong to the verified project. It returns
`{ outcome, candidateId, evidenceKey, payloadHash, revision, status }`.
`listCandidates`/`reviewStatus` return the same safe metadata plus candidate
payload; they never return raw source-event bodies.

`appendNormalEndEvidence({ version, requestId, binding, generation, evidenceKey,
sessionId, content, occurredAt? })` is a host-review-worker operation. It
requires `lesson.review`, a binding whose verified normal-end session set
contains the exact current session, and bounded privacy-filtered content. It
uses CML's existing event ingestion path and returns the actual persisted
`eventId`; it does not accept a caller event id, write event SQL directly, or
trust a DTO normal-end flag. `evidenceKey` and request id are idempotent.

The stable service entry exports `LESSON_HOST_CAPABILITIES` with `version: 1`
and `nativeLessonOwnerMarker: true`. Hosts check these exact values on the
installed artifact before choosing host ownership for a provider launch.
Additional fields describe additional behaviour and are checked one by one,
never by comparing the whole object.

`lessonUpdates: true` (CML 2.4.14+) means a candidate payload may carry
`updatesLesson: { lessonId, revision }`: the proposal revises that lesson
instead of adding a new one. The payload schema is strict, so a host must not
send the field to an installed artifact without this capability. Enqueue
rejects a lesson outside the binding project (`lesson_not_found`) or one whose
revision already moved (`lesson_revision_conflict`); duplicate suggestions
exclude the target. Approval is a revision compare-and-swap: it keeps the
lesson id and recall state, replaces the reviewed fields, unions provenance,
bumps the revision, and audits the previous revision. A lesson that changed
after enqueue fails approval with `lesson_revision_conflict` and the candidate
stays reviewed. Renaming onto another lesson's name fails with
`merge_required`, as does a new proposal that reuses an existing name.

Approving an update candidate requires `confirmUpdatesLesson: { lessonId,
revision }` on the approve request, equal to the candidate's target; without it
approval fails with `update_confirmation_required`, so a client that does not
show updates cannot replace a lesson. Enqueue treats a target the actor cannot
read as `lesson_not_found`, and so does a lesson a runbook absorbed (switched
off and pointing at it, see `lesson consolidate`): the runbook is what to
revise, and `mem-lesson-get` names it as `absorbedInto`. Approval requires `write` on the target lesson
(the same rule as `mem-lesson-save`) and otherwise fails with
`permission_denied`. A replayed enqueue returns its first result even if the
target moved since. The audit entry records the full previous and new lesson
(steps, failure modes, scope, validation, reconsider-when, valid versions).
`mem-lesson-get` returns the lesson `revision` and every field an update
replaces, with up to 20 steps and failure modes and explicit truncation flags.
Its text keeps file paths and URLs, because an update copies it back;
credentials in it stay masked. `claude-memory-layer lesson show` does the same.

`listCandidates` and `reviewStatus` add `updateTarget` to an update candidate:
`{ available: true, lessonId, currentRevision, name, trigger, steps,
failureModes, scope, validation, reconsiderWhen, validVersions, recallEnabled }`
for the lesson as it is now, or `{ available: false, lessonId }` when it is gone
or unreadable for this actor, or absorbed into a runbook. A client shows current and proposed text side by
side and does not offer approval when the target is unavailable or
`currentRevision` differs from `updatesLesson.revision`: such a candidate can
only be rejected and proposed again.

When a host owns provider lesson injection it may set the launch-only
environment marker `CLAUDE_MEMORY_LESSON_OWNER=host`. The native Claude
`user-prompt-submit` and `session-start` hooks then skip only their curated lesson lanes; event-memory
retrieval is unchanged. Absent or other values preserve native ownership. The
host must not set this marker unless it actually injects lessons; it is neither
persisted nor a user setting or managed-hook change.

One exception holds under the host marker: the Claude `session-start` hook
lists the project's recall-enabled lessons as references — name and trigger,
body through `mem-lesson-get` or `claude-memory-layer lesson show` — with
consolidated runbooks first. Before 2.5.26 it listed runbooks only, which is
what `sessionStartRunbookIndex: true` announced; the flag stays for hosts that
read it. Per-turn lessons stay the host's; host recall may also select a listed
lesson, and the host may deliver it again in a turn. The Codex `session-start`
hook lists nothing under the host marker. A host that must keep the
session-start lane empty sets `CLAUDE_MEMORY_SESSION_START_LESSON_BUDGET=0` for
the launch.

`markReviewed({ candidateId, expectedRevision, payloadHash, generation })`,
`approveCandidate({ candidateId, expectedRevision, payloadHash, generation })`,
and `rejectCandidate({ candidateId, expectedRevision, payloadHash, generation,
reason? })` use exact revision/hash CAS. Background enqueue/review transitions
also require the candidate creation generation; approval deliberately does not:
a reviewed proposal may survive a worker restart or review-setting change. Its
current UI binding generation is nevertheless checked again immediately before
the atomic approval transaction. `setRecallEnabled({
lessonId, expectedRevision, enabled, generation })` is the corresponding UI
revocation mutation. Approval atomically upserts the lesson and marks the
candidate accepted; a stale revision, revoked recall, lost capability, or
generation mismatch writes neither record. A model `no-lesson` reflection is
represented by no enqueue call and therefore creates no candidate.

If approval collides with an existing lesson name, CML returns a merge-required
conflict: it never auto-overwrites a semantically similar lesson. A future
explicit merge requires the target lesson revision and separate UI consent.

## Lifecycle and compatibility

Lesson recall requires both the CML recall flag and the existing registered
asset lifecycle when an asset exists. In legacy mode, the additive CML flag
still excludes disabled lessons from every automatic reader; re-enabling
restores them. Existing explicit `mem-lesson-save` stays compatible and
increments the lesson revision.

The host must cancel/fence work when its grant generation changes. CML checks
the verified binding at each callable entry and again immediately before each
write; approval's candidate/lesson transaction has no async gap between its
final fence and commit. CML never treats model arguments as identity or
approval. Gateway pricing, reservation, usage, and provider execution remain
host responsibilities.

Trace rows retain selected lesson id/revision pairs and timestamps, never raw
query/evidence. Delivery acknowledgement fails when a selected revision has
changed. A host `get` that returns a body records `read` at the store boundary.
The caller may still discard the result after cancellation, expiry or a failed
authorization recheck. This trace does not prove model receipt or application.
Legacy MCP reads are outside this host trace contract.

Recall has a CML-internal 900ms read/permission/ranking deadline. It scans in
100-item pages, yields between pages, and retains only page-local candidates
before a final bounded ranking. On deadline it returns `{ outcome: 'timeout',
lessonIds: [], lessons: [] }`, writes no `selected` trace, and injects nothing.
This is a safety budget, not a claim that the current warm lexical benchmark
proves an end-to-end hard latency bound. Any hybrid embedding path must obey
the same deadline before it can be enabled for injection.
