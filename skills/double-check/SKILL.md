---
name: double-check
description: Final risk-scaled, scope-locked audit for the active task. Reconciles requirements with the actual diff and runtime evidence, identifies concrete defects, coordinates minimal in-scope repair through the existing writer authority, refreshes affected evidence, and permits PASS only when mode-required proof is current.
disable-model-invocation: true
---

# Double Check

Use only in the parent Pi session after the active engineering mode's required implementation/review/validation gates. This is a final convergence check, not a second orchestration engine.

## Authority boundary

- The latest explicit user request and approved task contract define scope.
- `pi-subagents` remains the only child-execution kernel.
- Do not launch a swarm, create nested delegation, invent a second goal loop, or transfer lifecycle ownership.
- Do not create a worktree merely because this is a final review. Reuse the active workspace. Isolation requires an already recorded `parallel-writers`, `risk-isolation`, or `explicit-user-request` reason.
- Preserve unrelated dirty, staged, and untracked work.
- When repair is required, return confirmed defects to the existing writer owner or make the minimal parent-owned repair only when the parent is already the sole writer.
- Never deploy, publish, push, message externally, mutate production, change credentials, or perform destructive cleanup without explicit authority.

## Risk-scaled depth

Choose the smallest depth that can prove the active task:

- **Audit/read-only:** verify scope, evidence quality, deduplicated findings, and unsupported claims. Do not fabricate implementation or integration stages.
- **Direct/low risk:** requirement-to-diff check, focused tests, changed runtime path, and final diff inspection.
- **Delegate/debug/team/UI/goal:** add fresh acceptance, contract boundaries, negative paths, and affected caller/consumer checks.
- **Swarm/high/critical risk:** add lane provenance, serial integration, cross-lane coupling, security/privacy, migrations/data, rollback, observability, and aggregate adversarial review.

A mode may use deeper checks when the task's actual risk warrants it. Never run ceremonial checks that cannot affect the verdict.

## Procedure

### 1. Reconstruct the contract

Record:

- original user objective and latest corrections;
- MUST requirements and explicit non-goals;
- allowed/protected paths;
- selected mode, workspace, and workspace reason;
- expected observable behavior;
- required commands, runtime flows, reviews, and documentation;
- unresolved approvals or external dependencies.

If the finish line is not testable, return `BLOCKED` with the exact decision needed. Do not invent acceptance criteria after implementation merely to make the diff pass.

### 2. Snapshot actual state

Inspect current branch/SHA, status, task diff, staged/untracked files, and relevant generated artifacts. Separate:

- active-task changes;
- protected pre-existing work;
- suspicious or unexplained changes;
- expected generated output.

Do not reset, clean, stash, reformat, or move protected work.

### 3. Build a compact requirement ledger

For each MUST requirement, record one status:

- `PROVEN` — current evidence directly demonstrates it;
- `DEFECTIVE` — implementation exists but is wrong;
- `MISSING` — no implementation/evidence exists;
- `PARTIAL` — only part is demonstrated;
- `BLOCKED` — an external decision/permission/dependency is required;
- `NOT_APPLICABLE` — justified by the active contract.

Attach file/line evidence and the command/runtime artifact that proves each `PROVEN` item. Plans and writer summaries are pointers, not proof.

### 4. Audit the changed behavior

Always check:

- scope drift and unrelated edits;
- logical contradictions, hidden assumptions, invalid state transitions, unreachable branches, and requirement gaps;
- direct callers/consumers of changed contracts;
- error, empty, cancellation, retry, and boundary paths made reachable by the change;
- tests that could pass without exercising the changed code;
- weakened assertions, ignores, silent fallback, placeholders, and false success;
- configuration/schema/docs/runtime wiring required for the observable result, including necessary work the user did not explicitly enumerate;
- avoidable policy duplication, repeated knowledge, accidental complexity, and premature abstraction (DRY/KISS);
- cohesion, dependency direction, interface boundaries, and substitutability when the change actually affects architecture (SOLID);
- secrets, unsafe logging, authorization boundaries, and irreversible effects where relevant.

Treat unrequested work as in-scope only when it is required to make the requested result correct, safe, integrated, or provable. Record useful product expansion or cleanup as optional/deferred rather than silently broadening scope. Add performance, concurrency, migration, compatibility, accessibility, browser/CLI interaction, or operational checks only when the task actually touches those risks.

### 5. Disposition and repair

Classify every concrete finding:

- **must-fix now** — violates a MUST requirement, safety boundary, runtime path, or required evidence;
- **optional/deferred** — useful but outside the active contract;
- **invalid/stale** — contradicted by current source or evidence;
- **needs user decision** — changes product, architecture, authority, release, cost, or risk.

For must-fix items inside approved scope:

1. assign the existing writer owner;
2. apply the smallest coherent fix;
3. search the immediate blast radius for the same defect class;
4. rerun affected checks;
5. commission fresh review when source changed materially.

Never weaken a check, broaden scope, or create a new writer lane to manufacture convergence.

### 6. Refresh evidence and decide

Any source change invalidates affected evidence. Re-run only the required affected commands plus the highest-value runtime flow. Confirm the changed path actually executed.

Verdicts:

- **PASS:** every MUST requirement is `PROVEN` or justified `NOT_APPLICABLE`; mode-required checks are current; no must-fix defect or unresolved critical issue remains.
- **BLOCKED:** a named external decision, permission, secret, environment, or protected-path conflict prevents proof. State the exact unlock.
- **FAIL:** the current result violates the contract and no safe in-scope repair remains.
- **NOT_YET:** a valid next repair or verification action remains. Continue rather than yielding a ceremonial summary.

When an engineering controller is active, record the verdict through `engineering_gate`; prose alone cannot transition controller state.

## Evidence rules

Valid evidence includes:

- current command plus exit code and relevant output;
- directly observed runtime behavior;
- current file/line or diff references;
- fresh reviewer identity and concrete verdict;
- artifact path/hash tied to the current source revision.

Invalid evidence includes confidence language, stale test output, writer self-attestation as independent review, green commands unrelated to the changed path, or a generated report that was not checked against current source.

## Final report

Return:

1. **Verdict** — PASS, BLOCKED, FAIL, or NOT_YET.
2. **Scope checked** — task diff and protected work boundaries.
3. **Requirement ledger** — concise status and proof per MUST requirement.
4. **Findings disposition** — fixed, deferred, invalid, or decision-required.
5. **Validation evidence** — exact commands/runtime checks and results.
6. **Residual risk** — only concrete remaining uncertainty.
7. **Next action** — absent for PASS; exact unlock or repair for other verdicts.

Do not pad the report with generic best practices or repeat every phase when there were no findings.
