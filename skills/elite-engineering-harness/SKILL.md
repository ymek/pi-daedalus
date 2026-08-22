---
name: elite-engineering-harness
description: Parent-owned, policy-driven orchestration for software tasks. Selects a bounded mode, creates a typed task contract, controls worktree isolation, delegates through pi-subagents, enforces acceptance and aggregate evidence, and invokes the final double-check without allowing competing loops or nested swarms.
disable-model-invocation: true
---

# Elite Engineering Harness

## Runtime controller (mandatory for `/engineer*`)

The package-level `engineering-controller` extension is the authoritative lifecycle owner for controlled engineering commands. It persists state, blocks mutation before plan approval, invalidates stale evidence after source changes, automatically continues on `agent_settled`, and rejects final PASS until all mandatory gates are current. Do not bypass it by declaring completion in prose. Use the `engineering_gate` tool for every stage transition.

Use this skill only in the parent session. Child agents do not inherit it automatically.

## Control-plane rule

`pi-subagents` is the only worker-execution kernel. It owns child launches, bounded parallelism, acceptance roles, watchdogs, and worktree lanes. The goal skill may own long-running lifecycle state, but it delegates actual workers through this kernel. UI workflow packages may run a sealed UI phase, but they return a typed handoff to this kernel for implementation and validation.

Never create a second swarm engine, a nested swarm, a child mission loop, a second worktree manager, or a second durable memory authority.

## Five orthogonal controls

For every task choose and record:

1. Orchestration: `direct`, `delegate`, `debug`, `team`, `swarm`, `goal`, `ui`, or `audit`.
2. Workspace: `shared`, `isolated-worktree`, `worktree-per-writer`, or `auto`.
3. Approval: `read-only`, `manual`, or `plan-gated-auto`.
4. Validation: `targeted`, `standard`, or `critical`.
5. Persistence: `ephemeral`, `checkpointed-goal`, or `validated-memory`.

Do not multiply these into dozens of engines. They are policy dimensions applied to one kernel.

## Mandatory task contract

Before mutation, create a task contract conforming to `schemas/task-contract.schema.json`. Record the baseline commit and dirty state, requirements, non-goals, allowed and protected paths, acceptance criteria, validation commands, risk, chosen controls, and budgets.

Latest explicit user instructions override the plan. Memory is advisory and never overrides the active task contract.

## Mode selection

- Use `direct` only for tiny, deterministic, reversible work with one obvious owner.
- Use `delegate` for one bounded specialty task.
- Use `debug` when the cause is uncertain: read-only reproduction first, exactly one repair writer second, fresh verification third.
- Use `team` for known staged work: bounded read-only discovery, one writer, parallel fresh validators.
- Use `swarm` only when decomposition is uncertain or there are at least two materially independent lanes. Cap it, prohibit recursion, and require a worktree per writer lane.
- Use `goal` only for resumable multi-cycle work. The goal loop owns checkpoint/retry state; every child launch uses mission disabled.
- Use `ui` for UI-specific discovery/specification. Treat `pi-ui-workflow` as a sealed phase and require a `ui-handoff.schema.json` result before implementation.
- Use `audit` for read-only review.

## Writer and worktree invariants

- Exactly one writer may own an overlapping path set.
- Parallel writers require disjoint lane contracts and one worktree per writer.
- Shared contracts, schemas, lockfiles, generated artifacts, and migrations have one named owner.
- Only `software-worktree-integrator` performs serial integration.
- No child cleans up branches or worktrees.
- No lane may broaden scope without parent approval and a revised task contract.

## Acceptance and watchdog gates

Every writer lane receives an independent fresh-context acceptance review. Rejected defects return to that lane's writer. After serial integration, run an aggregate adversarial watchdog for scope drift, hidden coupling, weakened checks, missing tests/docs, security regressions, and incomplete runtime wiring.

A source change invalidates affected prior evidence. Re-run the affected commands and hash the new aggregate diff.

## Final gate

Invoke `double-check` only after aggregate integration. It is a deep task-wide audit and repair process, not the per-lane acceptance check. If it repairs source, invalidate and rerun affected evidence, then commission a fresh final review. PASS requires the requirement ledger, fresh validation, and unresolved-risk report.

## Hard approval boundary

Even in `plan-gated-auto`, explicit approval remains mandatory for deployment, publishing, pushes or force-git operations, destructive deletion, production data writes, credential changes, external messages, purchases, trades, or other irreversible external side effects.
