---
name: worktree-orchestration
description: Safe single-writer and parallel-writer Git worktree protocol with disjoint ownership, serial integration, conflict handling, evidence refresh, and cleanup controls.
disable-model-invocation: true
---

# Worktree Orchestration

Use worktrees as an exceptional isolation mechanism, not as an orchestration engine. The shared workspace is the default.

Before creating one, record exactly one allowed reason in the task contract: `parallel-writers`, `risk-isolation`, or `explicit-user-request`. Preflight `git status` before choosing managed isolation because pi-subagents requires a clean source checkout. If unrelated dirty work cannot be checkpointed with explicit user authority, preserve it and downgrade writer execution to one serial shared-workspace writer while keeping independent read-only lanes parallel. Never auto-stash, stage, commit, reset, clean, or discard work merely to unlock worktrees.

## Valid patterns

### Isolated single writer

Use only when a broad/risky change has a concrete isolation rationale recorded in the contract, or when the user explicitly requests an abandonable branch. One writer receives one worktree and one lane contract. A fresh reviewer inspects the lane before serial integration.

### Parallel writer lanes

Use only when the task graph has two or more independent implementation slices. Each writer receives:

- a unique branch and worktree,
- an immutable baseline SHA,
- explicit owned and forbidden paths,
- dependencies and shared-contract owner,
- lane-specific acceptance criteria and commands,
- a prohibition on nested delegation and scope expansion.

Read-only discovery agents do not need worktrees unless a named validation command would otherwise contend for mutable test state. Parallel read-only reviews normally share the current checkout.

## Team board and communication

Before writer launch, record the lane board from `elite-engineering-harness`, including the exact worktree path and branch for each isolated lane. `/subagents-fleet` is the live board; native run receipts and handoff manifests are the durable record. A child reports collisions or unapproved decisions with `contact_supervisor`; only the parent replies or changes ownership.

## Integration

`software-worktree-integrator` is the parent-appointed sole merger. It verifies lane provenance, exact ownership, clean status, durable handoff, and independent acceptance; applies lanes in dependency order; handles one conflict at a time; runs affected checks after each lane; then runs aggregate checks. It rejects scope drift rather than normalizing it into the merge.

Never integrate directly into a dirty target tree without first identifying every pre-existing change and proving the operation preserves it. Never force-update or delete `origin/main`. A normal fast-forward push may occur only after the protected pre-push gate succeeds.

## Cleanup state machine

A worktree or temporary branch is removable only when all conditions are true:

1. It was created by the active task and appears in the durable handoff.
2. No active or resumable run owns it.
3. `git status --porcelain` is empty.
4. Its work is integrated or its patch is durably captured and explicitly discarded with authority.
5. The aggregate diff has passed required review, validation, watchdog, and final double-check.
6. The parent has recorded provenance and the cleanup decision.

If any condition is false or unknown, preserve the worktree and branch and report the exact recovery action. Never auto-stash, hard-reset, clean, or delete a dirty/divergent tree. Pi-subagents may remove its own clean temporary worktree after capturing the handoff; use the handoff manifest as evidence rather than assuming removal.

After successful integration, remove the task-owned worktree, prune worktree metadata, and delete only the merged temporary local branch. Re-run `git worktree list --porcelain` and `git branch --merged` to prove cleanup. Remote branch deletion requires explicit authority and never applies to `origin/main`.
