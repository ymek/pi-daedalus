---
name: elite-engineering-harness
description: Parent-owned, policy-driven orchestration for software tasks. Selects a bounded mode, creates a typed task contract, controls worktree isolation, delegates through pi-subagents, enforces acceptance and aggregate evidence, and invokes the final double-check without allowing competing loops or nested swarms.
---

# Elite Engineering Harness

## Runtime controller (mandatory for `/engineer*`)

The package-level `engineering-controller` extension is the authoritative lifecycle owner for controlled engineering commands. It persists state, blocks mutation before plan approval, invalidates stale evidence after source changes, automatically continues on `agent_settled`, and rejects final PASS until all mandatory gates are current. Do not bypass it by declaring completion in prose. Use the `engineering_gate` tool for every stage transition.

Use this skill only in the parent session. Child agents do not inherit it automatically.

## Control-plane rule

`pi-subagents` is the only worker-execution kernel. It owns child launches, bounded parallelism, acceptance roles, watchdogs, and worktree lanes. Launch foreground by default; background work requires a concrete independent task and available async capacity. The goal skill may own long-running lifecycle state, but it delegates actual workers through this kernel. UI workflow packages may run a sealed UI phase, but they return a typed handoff to this kernel for implementation and validation.

Never create a second swarm engine, a nested swarm, a child mission loop, a second worktree manager, a second agent message bus, or a second durable memory authority. Pi's `/subagents-fleet` is the authoritative live team board; native run/lifecycle receipts and explicit handoffs are the durable assignment record; `contact_supervisor` and `subagent_supervisor` are reserved for blocking communication. A package adapter may explain or link these surfaces but must not copy their state.

## Five orthogonal controls

For every task choose and record:

1. Orchestration: `direct`, `delegate`, `debug`, `team`, `swarm`, `goal`, `ui`, or `audit`.
2. Workspace: `shared`, `isolated-worktree`, or `worktree-per-writer`, plus a recorded workspace reason.
3. Approval: `read-only` or `plan-gated-auto`.
4. Validation: `targeted`, `standard`, or `critical`.
5. Persistence: `ephemeral`, `checkpointed-goal`, or `validated-memory`.

Do not multiply these into dozens of engines. They are policy dimensions applied to one kernel.

## Mandatory task contract

Before mutation, create a task contract conforming to `schemas/task-contract.schema.json`. Record the baseline commit and dirty state, requirements, non-goals, allowed and protected paths, acceptance criteria, validation commands, risk, chosen controls, and budgets.

Latest explicit user instructions override the plan. Memory is advisory and never overrides the active task contract.

## Additive instruction rule

A new user instruction does not erase or suspend unfinished work unless it explicitly says to stop, cancel, pause, abandon, or replace that work. Immediately preserve both the existing requirement and the new instruction in the parent-owned task ledger.

- If the new work depends on the active work or touches overlapping ownership, sequence it after its prerequisites under the same parent controller.
- If the work is genuinely independent, the same parent may launch parallel lanes with disjoint ownership; do not create a second completion-loop controller or a second orchestrator.
- If independence or ownership is unclear, keep one serial writer and parallelize only read-only investigation until the parent resolves the boundary.
- Never silently drop a queued instruction. Keep it pending until it is mapped to explicit task IDs and a sequential or parallel strategy.

## Mode selection

- Use `direct` only for tiny, deterministic, reversible work with one obvious owner.
- Use `delegate` for one bounded specialty task.
- Use `debug` when the cause is uncertain: read-only reproduction first, exactly one repair writer second, fresh verification third.
- Use `team` for known staged work: bounded read-only discovery, one writer, parallel fresh validators.
- Use `swarm` only when decomposition is uncertain or there are at least two materially independent lanes. Cap it and prohibit recursion. Read-only swarm lanes stay shared; two or more independent writer lanes require disjoint contracts and one worktree per writer.
- Use `goal` only for resumable multi-cycle work. `/goal`, `/engineer-goal`, and `/engineer --mode=goal` all use the same canonical goal runtime; none may create controller state. Missions and scheduled runs remain disabled in the lean default profile; do not create one implicitly.
- Use `ui` for UI-specific discovery/specification. The global lean profile does not load a UI workflow engine; if the user explicitly enables one for a project, treat it as a sealed phase and require a `ui-handoff.schema.json` result before implementation.
- Use `audit` for read-only review.

Resolve workspace to `shared` unless the user explicitly requests isolation, the contract records a concrete broad/risky isolation reason, or parallel writers have disjoint ownership. A dirty repository alone never selects a worktree; record and protect pre-existing changes instead.

## Writer, board, and worktree invariants

- Before launching multiple writers, record a lane board with repository/cwd, exact decision, owned and protected paths, isolation path, authority, next gate, handoff, independence reason, and current owner/status.
- Exactly one writer may own an overlapping path set. Unknown ownership fails closed and must be resolved through the supervisor before mutation.
- Parallel writers always use one managed worktree per writer, even when their declared files are disjoint. Before selecting that mode, preflight that the source checkout is clean enough for pi-subagents managed worktrees. If unrelated dirty work cannot be checkpointed with explicit user authority, keep parallel read-only advisers but downgrade mutation to one serial shared-workspace writer; never auto-stash, commit, stage, reset, or discard the dirty work.
- Single-writer and read-only work use the shared workspace by default.
- Every worktree records one allowed reason: `parallel-writers`, `risk-isolation`, or `explicit-user-request`.
- Dirty state alone is not an allowed worktree reason.
- Shared contracts, schemas, lockfiles, generated artifacts, and migrations have one named owner.
- Use `/subagents-fleet` to inspect live owners and assignments. Children use `contact_supervisor` for decisions or collisions; the parent replies through `subagent_supervisor`.
- Only the parent-appointed `software-worktree-integrator` performs serial integration.
- A child never unilaterally discards a branch or worktree. Pi may automatically remove a clean managed temporary worktree after its durable patch/handoff is captured; dirty or divergent work is preserved.
- After integration and aggregate validation, the parent cleans only task-owned, clean, merged, unowned worktrees and branches. Active, dirty, unmerged, divergent, or owner-unknown resources are preserved and reported.
- No lane may broaden scope without parent approval and a revised task contract.

## Acceptance and watchdog gates

Final-only review is the default: one fresh independent reviewer inspects the integrated task after aggregate validation. Use per-lane acceptance only for isolated parallel writers or critical boundaries. Rejected defects return to the existing writer. Run an aggregate adversarial watchdog only for multi-writer or high/critical-risk work.

A source change invalidates affected prior evidence. Re-run the affected commands and hash the new aggregate diff.

## Final gate

Invoke a risk-scaled `double-check` after the mode's required validation/review gates. Audit mode needs a clean final review but no fake implementation or integration. Direct mode needs targeted validation and final checking; only multi-writer swarm mode requires serial integration and the full aggregate watchdog. If double-check repairs source, invalidate and rerun affected evidence. PASS requires the requirement ledger, fresh mode-required evidence, and unresolved-risk report.

## Hard approval boundary

Even in `plan-gated-auto`, explicit approval remains mandatory for deployment, publishing, pushes or force-git operations, destructive deletion, production data writes, credential changes, external messages, purchases, trades, or other irreversible external side effects.
