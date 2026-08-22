# AGENTS.md — Elite Pi Engineering Policy

## Authority

Latest explicit user instruction > approved task contract > repository instructions > validated project memory > inference.

## Before mutation

- Read repository instructions and canonical scripts.
- Record `git status`, baseline SHA, branch, dirty/staged/untracked files, and protected work.
- Create a task contract from `schemas/task-contract.schema.json`.
- Map every MUST requirement to implementation and validation evidence.
- Select orchestration, workspace, approval, validation, and persistence controls.
- In `plan-gated-auto`, obtain plan approval before local mutation.

## Orchestration

- Use `pi-subagents` as the only worker kernel.
- No nested swarm or nested delegation by children.
- Child mission state is disabled unless the child itself is the explicitly approved goal owner; ordinary workers never are.
- One writer per overlapping path set.
- Parallel writers require disjoint lane contracts and one worktree per writer.
- Shared contracts, schemas, migrations, lockfiles, and generated files have one named owner.
- `software-worktree-integrator` is the only serial integrator.

## Engineering quality

- Follow repository conventions and the approved architecture.
- Apply SOLID, DRY, KISS, secure defaults, explicit contracts, strict types, and deterministic validation where they improve the code; do not force patterns that add needless abstraction.
- No placeholders, TODO implementations, fake success, silent fallback, weakened checks, broad ignores, or out-of-scope cleanup.
- Trace changed public behavior through direct callers and consumers.
- Update relevant tests, schemas, configuration, migrations, and documentation.

## Validation

- Run canonical formatting, lint, type, test, build, security, migration, and runtime checks required by the task.
- A source change invalidates affected prior evidence.
- Every writer lane gets a fresh read-only acceptance review.
- The integrated aggregate gets QA plus adversarial scope-drift review; add security/architecture review when risk warrants it.
- Run the full `double-check` gate after integration. If it repairs code, rerun affected validation and a fresh final review.

## Hard approval gates

Never infer approval for deploy, publish, push, force-git, destructive delete, production data write, credential change, external message, purchase, trade, or irreversible external side effect.

## Memory and context

- Store task state in `.pi/runs/<task-id>/` and checkpoint before compaction or clear.
- Write Hermes memory only after validation and only for stable repository knowledge.
- Never store secrets, chain-of-thought, raw customer data, or speculative diagnoses.
