# Validation Report — PI Global session-runtime repair

## Scope

This report covers the session-runtime repair defined by
`docs/specs/2026-08-24-pi-global-session-runtime-spec.md` and its checking
plan. The repaired runtime removes process-global ownership, artificial
workflow gates, stale proof acceptance, and unsafe portable-install rollback
behavior while preserving explicit operator stops, read-only boundaries, and
irreversible-action approval.

The canonical development checkout remains:

```text
/Users/jacobfox/Developer/Pi-Agent-setup
```

## Automated evidence

- Root unit and integration suite: **322/322 passed**.
- Hermes memory concurrency and filesystem suite: **107/107 passed**.
- Hermes TypeScript typecheck: passed with no diagnostics.
- Controller focused suite: **35/35 passed**.
- Conductor focused suite: **21/21 passed**.
- Goal-gate focused suite: **47/47 passed**.
- Developer Board focused suite: **26/26 passed**.
- Portable transaction suite: **18/18 passed**.
- Clean-install environment isolation regression: **1/1 passed**.
- npm install scripts are version-pinned and strict-allow enforced. The only
  permitted npm warning is the exact `node-domexception@1.0.0` deprecation
  emitted twice by Pi's development-only Google authentication dependency
  paths; any new warning fails clean-install acceptance.
- Agent discovery: **45** unique agents.
- Static policy evaluations: **32/32 passed**.
- Controller static invariants: **18/18 passed**.
- Portable runtime discovery: **83 commands**, **33 required singleton
  commands**, zero duplicates, and zero load failures.
- Release-topology validation and `git diff --check`: passed.
- `SHA256SUMS` is generated from the final repository bytes and verified by
  the aggregate validation command.

Expected child-process stack traces in the portable-bootstrap suite are
intentional negative-path fixtures. Each corresponding test asserts the
failure and the aggregate suite exits successfully; they are not compiler or
runtime warnings from the repaired candidate.

## Session and workspace ownership

- Every extension runtime is keyed by the live Pi session object and its
  current workspace generation. A durable session identifier never aliases
  two simultaneously live managers.
- Controller pending tool fingerprints, continuation delivery, queued tasks,
  proof state, and shutdown fences are session-owned.
- Conductor listeners remain extension-lived, while active lanes, wake
  deduplication, and cleanup are isolated by session and workspace. Shutting
  down one session cannot retire another session's listeners or state.
- Developer Board dashboards, overlay handles, event queues, and native lane
  ownership are independent per live session. Delayed events are rejected
  after rebind or shutdown.
- Goal state, CAS mutations, workspace bindings, native receipts, pending
  prompts, and continuation markers are isolated per session. Runtime receipt
  caches retain only the current goal and are capped at 256 entries.
- Every goal entry point persists its authenticated workspace binding before
  same-turn publication. Reloads and cache loss restore it from the owning
  session log; a malformed or unavailable binding returns an explicit
  unavailable status and cannot redirect mutation into an ambient directory.
- Two simultaneously live sessions retain independent Conductor scopes,
  kickoffs, repository bindings, goal gates, status, and shutdown cleanup.
- Parent model selection, failover cooldown, and deferred selection are local
  to the invoking session. Explicit per-run model and thinking choices remain
  authoritative.
- Hermes binds immutable project context to a live session generation.
  Schedulers, flushes, correction work, reviews, indexing, memory tools, and
  skill tools cannot borrow another session's context or commit after their
  lease closes.

## Removed blockers and proof gaps

- Completed plans proceed without a manual approval gate. Controlled direct
  work may begin bounded implementation before plan evidence, but it cannot
  claim implementation completion or PASS without current proof.
- A settled turn with no measurable progress pauses automatic wakeups without
  failing or terminally blocking the task. Additive input or fresh evidence
  resumes progress.
- A continuation transport exception leaves the task running and retryable;
  it no longer creates a synthetic `continuation-failed` blocker.
- Explicit continuation budgets are bounded and resumable. They do not erase
  state or claim terminal failure.
- The controller never hides tools process-wide. Conductor recommends a
  bounded surface without mutating global tool availability.
- Goal/controller proof commits re-read current repository bytes. Changed or
  unavailable fingerprints invalidate stale evidence instead of accepting it.
- Runtime-owned `.pi` state is excluded from source proof, while tracked `.pi`
  extension source remains included.
- Completed native-child research output can be consumed from Pi's artifact
  store without copying it into the repository. The current parent completion,
  attested child metadata, workspace, and the child's exact authoritative
  output path must agree; captured bytes are then materialized into immutable
  goal-local storage. Failed, foreign, sibling, arbitrary, symlinked, and
  concurrently replaced sources are rejected. Long child sessions are checked
  from a stable bounded prefix instead of being blocked by unrelated history.
- A rewritten workspace QA summary that identifies a completed reviewer/run is
  replaced automatically with that child's unique authenticated authoritative
  output. Missing or ambiguous output contracts fail closed, including direct
  external-path submissions without a caller-supplied evidence kind. QA agents
  persist exact commands, exit codes, bounded stdout/stderr, and concrete
  `NOT RUN` reasons in the authoritative report artifact.
- Developer Board startup now reports one truthful loading state, performs Git
  metadata probes asynchronously and concurrently, shares one project load per
  UI refresh, preserves selected work and required summaries at the 38×20
  minimum panel size, uses the live terminal height, accepts grapheme-safe
  Unicode filters, and renders refresh timestamps. Native lifecycle updates are
  monotonic per run, while canonical accepted/terminal lanes retire matching
  stale transient progress and activity without crossing session boundaries.
- Legacy PASS state without a source fingerprint restores as retryable
  attention-required state; it never adopts a fresh fingerprint as proof of
  old work.

## Durable concurrency and bounded state

- Native lifecycle receipts must authenticate the exact run, session,
  workspace, and goal binding before they can satisfy a gate.
- Duplicate lifecycle events are idempotent. A failure revokes a prior
  completion for the same current run.
- Conductor wake keys are capped at 100 per live scope and transient attention
  is rebuilt from durable lanes instead of accumulating process-global flags.
- Queued work survives `clear`; same-session workspace rebind and shutdown
  purge only that session's transient state.
- Dirty shared workspaces are preserved. Parallel writers require isolated
  accepted handoffs; otherwise the controller conservatively selects a single
  shared-workspace writer.

## Portable installation safety

- Bootstrap is a fenced transaction with a live-owner lock, strict receipt
  schema, staged publication, and ownership-checked rollback.
- Rollback atomically claims only bytes published by its transaction. It never
  overwrites a newer public writer, follows a replacement symlink, or deletes
  a newer created-file writer.
- If restoring prior bytes fails after an owned claim, the transaction
  republishes its own previously published bytes and records the failure
  without displacing an external writer.
- Clean-install validation isolates `HOME`, `USERPROFILE`, XDG directories,
  npm and Git global configuration, Pi agent/session directories, and
  developer-profile variables from its first subprocess.
- Hermes uses `better-sqlite3@13.0.3`, eliminating the deprecated
  `prebuild-install` chain; packed-install acceptance executes a real in-memory
  SQLite query before declaring success.
- Bootstrap and doctor reject symlinked managed parents and report unresolved
  transaction artifacts without deleting them.

## Publication boundary

The validated candidate is published to `TradeWithCash2025/Pi-Agent-setup`
`main` and `ymek/pi-daedalus` `pi-global-lean-runtime-20260824`. This branch
publication does not move or replace immutable Git tags. Any future tag or
release remains a separate operator-authorized action.
