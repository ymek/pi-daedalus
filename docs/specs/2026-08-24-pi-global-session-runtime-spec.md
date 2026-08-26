# PI Global Session Runtime Specification

## 1. Title And Metadata

- Spec type: runtime correctness and concurrency
- Status: approved
- Owner: Codex
- Last updated: 2026-08-25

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
- REQ-013: Every goal creation entry point publishes the same authenticated durable workspace binding, and later goal/Conductor calls restore it when their live cache is absent.
- REQ-014: Evidence produced by a completed PI subagent owned by the current parent session and repository is copied directly into the goal's content-addressed artifact store; arbitrary external, foreign-session, and symlinked sources remain rejected.
- REQ-015: `research_ready` treats a supplied report artifact as research evidence without requiring callers to know an internal kind literal.
- REQ-016: Adding an actionable MUST task during validation or final review atomically publishes the checklist and rollback-to-execute state, with forward recovery after interruption.
- REQ-017: Repairable review findings use a nonterminal `repair_required` transition; `blocked` remains reserved for a concrete external unlock.
- REQ-018: Prompt-receipted workflow proof binds the immutable bytes of the actual static child task, workflow key, reviewer, session, goal, workspace, and structured host completion; a failure remains sticky and text/custom/lane forgeries, mutated dispatch data, or extra children cannot satisfy review.
- REQ-019: Existing structured workflow completions receive one startup migration boundary and remain usable without rerunning completed work.
- REQ-020: Accepted targeted Node and npm validation commands execute from the authenticated goal workspace when the ambient Pi cwd differs.
- REQ-021: A native non-workflow review receipt is accepted only when the session-owned checklist contains exactly one matching durable completed or post-terminal accepted lane with the same run, host event key, complete status, and reviewer; transcript-only, ambiguous, or mismatched receipt claims fail closed.

## 5. Acceptance Criteria

- Given two live sessions, when one shuts down, then the other continues receiving native lifecycle events and retains its runtime state.
- Given identical tool-call IDs in two sessions, when results arrive, then each consumes only its own fingerprint.
- Given an idle session and an active session, when either settles, then every installed tool remains available.
- Given another session changes repository bytes after validation, when completion is attempted, then prior proof becomes retryable-stale.
- Given a project-declared test script, when a goal is active, then PI does not reject the command by name.
- Given two setup callers, when their executions overlap, then only the current transaction may commit or roll back shared files.
- Given two Hermes sessions on different projects, when awaited operations interleave, then prompts and writes retain the initiating project identity.
- Given Conductor starts a goal from ambient home, when a later tool context resolves from another cwd or after cache loss, then `goal_gate` and Conductor resolve the original authenticated repository and agree on active status.
- Given a completed current-session PI subagent writes its required report under the PI subagent output root, when `research_ready` receives that artifact and run identity, then the runtime authenticates provenance and imports immutable bytes without a manual workspace copy.
- Given another session's run, an arbitrary outside file, or a symlink escape, when it is supplied as goal evidence, then ingestion rejects it without changing goal state.
- Given review is active, when a new MUST repair task is accepted, then state and checklist either both advance to execution or recover forward as that same transaction after interruption.
- Given a repairable P1 evidence finding, when `repair_required` and a targeted repair are recorded, then the original directive, task history, review history, and unrelated proof remain intact through re-review.
- Given a fresh prompt-receipted reviewer workflow, when its structured child completes successfully, then `review_passed` accepts it; an unrelated task string, failed/stale completion, unreceipted launch, text notice, or lane event does not.
- Given a completed pre-receipt reviewer was already launched before startup migration, when its completion is observed before or after that boundary, then it remains eligible without relaunch.
- Given Pi's ambient cwd differs from the goal binding, when a declared targeted test is approved, then the command executes from the bound workspace and malformed, external, or symlinked npm prefixes remain blocked.
- Given a custom transcript entry claims a completed native reviewer but no matching durable lane exists, or duplicate lanes claim the same run, when final review is submitted, then the claim is rejected without advancing the goal; one matching host-produced completed/accepted lane remains usable after reload and in concurrent sessions.

## 6. Risks And Mitigations

- Mixed edits in one checkout: detect source epoch changes before proof and rely on contextual patch application; recommend separate worktrees for intentionally overlapping writers.
- Pinned shipped Pi builds create one ExtensionRunner per AgentSession and bind append/send/model actions to that runner. Generation and capability checks still fence late callbacks after shutdown, reload, or workspace rebind; unsupported hosts must not be assumed to provide this isolation.
- Long-lived maps: remove only the departing session on shutdown and bound transient event records.
- Setup contention: use a transaction token, adequate wait, and compare-before-rollback.

## 7. Rollback

The implementation is isolated on a repair branch derived from the exact dirty baseline. Integration applies only the baseline-to-repair diff. Reverting that scoped diff restores prior behavior without discarding the pre-existing user changes.
