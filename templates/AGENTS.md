# AGENTS.md — Elite Pi Engineering Policy

## Authority

Latest explicit user instruction > approved task contract > repository instructions > validated project memory > inference.

## Before mutation

- Read repository instructions and canonical scripts.
- Record `git status`, baseline SHA, branch, dirty/staged/untracked files, and protected work.
- Create a task contract from `schemas/task-contract.schema.json`.
- Map every MUST requirement to implementation and validation evidence.
- Select orchestration, workspace, approval, validation, and persistence controls.
- In `approval:MANUAL`, obtain plan approval before local mutation. `approval:AUTO` may skip only that confirmation pause; all safety and authority gates remain.

## Orchestration

- Use `pi-subagents` as the only worker kernel.
- No nested swarm or nested delegation by children.
- Ordinary workflows keep one default enclosing pi-subagents mission for assignments, recovery, and receipts. Never create child-specific/nested goal missions; use `mission: false` only for explicitly disposable probes.
- One writer per overlapping path set.
- The shared workspace is the default for read-only and single-writer work.
- Worktrees require `parallel-writers`, a recorded `risk-isolation` rationale, or an `explicit-user-request`; dirty state alone is not a reason.
- Before multiple writers, publish exact ownership and isolation on the lane board. `/subagents-fleet` is the live board; missions/handoffs are durable; native supervisor messaging handles collisions and decisions.
- Every parallel writer requires its own managed worktree plus explicit disjoint ownership. Shared work is limited to one writer even when agents believe their edits will not overlap.
- Shared contracts, schemas, migrations, lockfiles, configuration roots, release artifacts, and generated files have one named owner.
- `software-worktree-integrator` is the only serial integrator. Cleanup preserves active, dirty, divergent, unmerged, or owner-unknown work.

## Engineering quality

- Follow repository conventions and the approved architecture.
- Apply SOLID, DRY, KISS, secure defaults, explicit contracts, strict types, and deterministic validation where they improve the code; do not force patterns that add needless abstraction.
- No placeholders, TODO implementations, fake success, silent fallback, weakened checks, broad ignores, or out-of-scope cleanup.
- Trace changed public behavior through direct callers and consumers.
- Update relevant tests, schemas, configuration, migrations, and documentation.

## Validation

- Run canonical formatting, lint, type, test, build, security, migration, and runtime checks required by the task.
- A source change invalidates affected prior evidence.
- Every writer scope gets a fresh read-only acceptance review when the selected mode requires one.
- Multi-writer swarm integration gets QA plus adversarial scope-drift review; add security/architecture review when risk warrants it.
- Run a risk-scaled `double-check` after the mode-required gates. Audit mode does not fabricate implementation/integration evidence; direct mode does not fabricate lane integration. If final checking repairs code, rerun affected validation and fresh review.

## Hard approval gates

Never infer approval for deploy, publish, push, force-git, destructive delete, production data write, credential change, external message, purchase, trade, or irreversible external side effect.

## Memory and context

- Store task state in `.pi/runs/<task-id>/` and checkpoint before compaction or clear.
- Write Hermes memory only after validation and only for stable repository knowledge.
- Never store secrets, chain-of-thought, raw customer data, or speculative diagnoses.
