# PI Global Session Runtime Specification

## 1. Title And Metadata

- Spec type: runtime correctness and concurrency
- Status: approved
- Owner: Codex
- Last updated: 2026-08-24

## 2. Problem Statement

PI Global currently combines session-scoped persisted state with process-global live state and hard workflow policy. This causes cross-session corruption, missing event delivery, false blockers, stale completion proof, and global tool visibility changes.

## 3. Goals And Non-Goals

Goals:

- Multiple sessions operate independently in one extension process.
- Closing, clearing, pausing, or failing one session cannot alter another session.
- All installed tools remain available in every session.
- Workflow prerequisites are retryable and advisory unless they protect integrity or an irreversible effect.
- Completion evidence is tied to current repository bytes.
- Shared setup and memory resources are concurrency-safe.

Non-goals:

- Weakening destructive Git, external publication, authentication, path containment, control-file ownership, or corrupt-state preservation.
- Automatically merging incompatible edits made by two humans or agents to the same source lines.
- Deleting inactive package caches or user history.

## 4. Requirements

- REQ-001: Controller state and pending tool fingerprints are keyed by session and workspace.
- REQ-002: Conductor event listeners remain active until extension teardown; shutdown removes one session only.
- REQ-003: Conductor never changes the process-wide active tool list.
- REQ-004: Goal pending tools, continuations, bindings, start queues, and live receipts are session-scoped.
- REQ-005: Developer Board holds independent session views and routes native events by durable ownership.
- REQ-006: Model selection and pending failover are session-scoped.
- REQ-007: Hermes project context and schedulers are session-scoped and immutable during an operation.
- REQ-008: One evidence-free turn, review count, manual plan approval, and literal validation-script names cannot terminally block work.
- REQ-009: Current repository bytes are rechecked before validation, review, double-check, or achieved proof is accepted.
- REQ-010: Runtime-owned `.pi` state does not count as source change.
- REQ-011: Bootstrap owns a fenced global transaction lock and cannot roll back a newer writer.
- REQ-012: The package's clean-install test is independent of the developer's real global PI settings.

## 5. Acceptance Criteria

- Given two live sessions, when one shuts down, then the other continues receiving native lifecycle events and retains its runtime state.
- Given identical tool-call IDs in two sessions, when results arrive, then each consumes only its own fingerprint.
- Given an idle session and an active session, when either settles, then every installed tool remains available.
- Given another session changes repository bytes after validation, when completion is attempted, then prior proof becomes retryable-stale.
- Given a project-declared test script, when a goal is active, then PI does not reject the command by name.
- Given two setup callers, when their executions overlap, then only the current transaction may commit or roll back shared files.
- Given two Hermes sessions on different projects, when awaited operations interleave, then prompts and writes retain the initiating project identity.

## 6. Risks And Mitigations

- Mixed edits in one checkout: detect source epoch changes before proof and rely on contextual patch application; recommend separate worktrees for intentionally overlapping writers.
- Pinned shipped Pi builds create one ExtensionRunner per AgentSession and bind append/send/model actions to that runner. Generation and capability checks still fence late callbacks after shutdown, reload, or workspace rebind; unsupported hosts must not be assumed to provide this isolation.
- Long-lived maps: remove only the departing session on shutdown and bound transient event records.
- Setup contention: use a transaction token, adequate wait, and compare-before-rollback.

## 7. Rollback

The implementation is isolated on a repair branch derived from the exact dirty baseline. Integration applies only the baseline-to-repair diff. Reverting that scoped diff restores prior behavior without discarding the pre-existing user changes.
