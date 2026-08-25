# PI Global Session Runtime Repair Design

Status: approved for implementation
Owner: Codex
Date: 2026-08-24

## Problem

PI persists goals and task ledgers per session, but several live extensions still keep one process-wide mutable runtime. A second session can overwrite controller state, replace the active dashboard, change the global tool surface, consume another session's pending tool record, or detach listeners needed by a surviving session. Separately, workflow policy turns ordinary recoverable conditions into hard stops: manual plan approval, one evidence-free turn, lifetime review caps, a five-name build-script allowlist, and Conductor-only tool activation.

The configured global runtime loads `/Users/jacobfox/Developer/Pi-Agent-setup` directly. Existing user changes in that checkout must be preserved.

## Design alternatives

1. Disable the controller extensions. This removes immediate friction but strands compatibility commands, leaves shared-memory bugs in Hermes and model routing, and loses useful observability.
2. Keep the current architecture and change preferences to auto approval. This is small, but it masks rather than fixes cross-session state corruption, shutdown fan-out, stale proof, and tool-surface interference.
3. Make runtime ownership explicitly session-scoped and convert workflow gates into evidence/advisory state. This repairs the underlying lifecycle model while retaining integrity protections. This is the selected design.

## Selected architecture

Every mutable live runtime is keyed by stable session identity, with canonical workspace added where state can change repositories. Event subscriptions live for the extension instance; a session shutdown removes only that session's state. Native events without a session ID are routed by durable run ownership rather than whichever context was most recently active.

Every goal-creation entry point also publishes the same authenticated workspace binding. This includes `/goal`, `/develop`, `goal_start`, and Conductor-routed creation. The binding is written to the owning Pi session and broadcast for same-turn consumers. Its identity is the explicit creation request when present, otherwise the canonical goal identity derived from the persisted state. Goal and Conductor restore this binding from the session log after an extension reload or live-cache miss; neither may infer ownership from the process's most recently active directory.

Conductor stops changing the process-wide active-tool list. All installed tools remain available; Conductor recommends and coordinates tools without hiding them from other sessions. Controller and Goal no longer require manual plan approval, terminate after one non-progress turn, cap clean review cycles globally, or reject declared project validation commands by literal name. Recoverable prerequisites return actionable state and remain retryable.

Integrity boundaries remain: goal control files cannot be directly edited, path traversal and symlink escapes remain rejected, destructive Git/external publication stays protected, corrupt ledgers remain preserved, and completion proof is invalidated whenever the current repository fingerprint differs from the fingerprint recorded by validation/review.

Evidence produced by a completed native subagent is accepted without requiring the user to copy it into the workspace. Acceptance is capability-based: the current parent session must contain the completed handoff, the child run metadata and transcript must match that handoff and the bound goal workspace, and the canonical source must be a regular non-symlink file beneath that parent session's subagent output directory. Accepted bytes are copied into the goal's content-addressed artifact store before validation. Arbitrary files under `~/.pi`, output from another parent session, incomplete or failed runs, and symlink escapes remain rejected. Gate-specific evidence labels such as `qa-report` are normalized to the gate's internal evidence kind so callers are not blocked by private naming conventions.

Shared global setup becomes one fenced transaction. The bootstrap owns its lock, concurrent callers wait or report an in-progress transaction, and rollback cannot overwrite bytes written by a newer transaction. Global package-source drift is reported without blocking unrelated sessions.

Hermes memory stores immutable per-session project contexts. Prompt injection, tools, observers, flush counters, background review, live indexing, and shutdown all resolve through that context rather than process-global mutable project references.

## Data flow

1. A session starts and registers its session/workspace runtime.
2. User commands and tool events resolve that exact runtime.
3. Native lifecycle events are matched to persisted lane/run ownership.
4. State updates use the session's durable files and locks.
5. Repository proof records a content fingerprint; another session's source change makes old proof retryable-stale, never successful.
6. Session shutdown removes only that session's volatile state; process listeners and other sessions remain live.
7. Goal creation persists and broadcasts the session-to-workspace binding before later gates or Conductor status resolve the goal.
8. Completed child evidence is authenticated against the parent session and goal workspace, then imported into the immutable goal artifact store.

## Error handling

Recoverable missing evidence, temporary setup contention, unavailable fingerprints, or repeated no-progress turns produce actionable nonterminal status. Corruption, path escape, destructive Git, unauthorized external effects, and control-file mutation remain hard failures. Errors never clear another session's state.

An evidence path outside the workspace is not rejected solely for being external. It is either authenticated as output from a completed child of the current session and imported, or rejected with the precise provenance failure. A missing live workspace cache is restored from the durable session binding before any `No /goal owned` result is returned.

## Testing

Tests will interleave two sessions through one extension instance, deliberately reuse tool-call IDs, shut down one session while another owns native work, switch projects during awaited Hermes operations, and run overlapping setup transactions. Each regression must fail against the approved baseline before production code is changed. The final tree must pass unit, validation, clean-install, release, checksum, and diff checks.

The goal regressions additionally create goals for two sessions through slash-command/Conductor routing, change the ambient working directory, clear live caches by reloading extensions, and prove that each later gate and status lookup resolves only its persisted workspace. Artifact regressions exercise the exact completed-subagent path shape shown by the runtime, plus foreign-session, failed-run, arbitrary external-file, and symlink-escape rejection.
