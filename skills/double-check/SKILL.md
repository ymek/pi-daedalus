---
name: double-check
description: Final, scope-locked implementation audit and automatic repair for the active task in the current conversation. Reconstructs requirements, verifies the plan against implemented code, traces behavior end to end, repairs missing or defective work, validates affected runtime paths, and only passes when evidence is complete and fresh.
disable-model-invocation: true
---

# Double Check

## Purpose

Perform a final, adversarial, evidence-based implementation audit for the **active task only**.

The objective is not to review superficially. The objective is to determine whether the user's actual request was implemented correctly, completely, safely, maintainably, and in accordance with the active plan, repository conventions, relevant documentation, and applicable engineering standards.

If anything in scope is missing, partial, defective, misleading, weakly tested, incorrectly wired, undocumented where documentation is required, or inconsistent with the user's latest instructions, fix it automatically.

Do not stop at findings when the issue is safely repairable within scope.

Do not touch unrelated work.

---

# Non-Negotiable Operating Principles

1. **The user request is the source of truth.**
2. **The latest explicit user instruction overrides earlier conflicting instructions.**
3. **The plan is evidence, not authority.**
4. **Implemented code is not assumed correct merely because it exists.**
5. **Tests are not assumed meaningful merely because they pass.**
6. **Green CI is not proof of requirement completeness.**
7. **A feature is not complete until its real runtime path is verified.**
8. **Do not infer success where evidence is unavailable.**
9. **Do not broaden scope for opportunistic cleanup.**
10. **Do not modify unrelated files, unrelated hunks, unrelated formatting, or unrelated behavior.**
11. **Do not overwrite or disturb concurrent work.**
12. **Do not manufacture success by weakening tests, suppressing errors, disabling checks, loosening types, or adding silent fallbacks.**
13. **Any source change invalidates affected prior validation evidence.**
14. **PASS requires evidence, not confidence.**
15. **If a correct fix requires touching out-of-scope or protected work, stop that repair and report BLOCKED with exact evidence.**

---

# Scope Model

Before changing anything, build a precise scope boundary.

## In-Scope

Only include:

- requirements explicitly stated in the active conversation,
- files intentionally changed for the active task,
- files explicitly named by the active plan,
- directly required supporting files necessary to make those changes function,
- relevant tests,
- relevant schemas/contracts,
- relevant configuration,
- relevant documentation that must be synchronized,
- direct callers and consumers affected by changed public behavior.

## Out-of-Scope

Treat everything else as protected unless the active task explicitly requires it.

This includes:

- unrelated dirty files,
- unrelated uncommitted work,
- files changed by another agent,
- unrelated refactors,
- unrelated style cleanup,
- unrelated dependency upgrades,
- speculative improvements,
- unrelated test failures,
- unrelated documentation,
- unrelated generated files.

## Scope Expansion Rule

Scope may expand only when all of the following are true:

1. The active requirement cannot be correctly completed without the additional file or behavior.
2. The dependency relationship is direct and demonstrable.
3. The new item is added to the scope ledger before modification.
4. The modification is minimal.
5. The change does not disturb unrelated work.

Never silently expand scope.

---

# Phase 0 — Safety Snapshot

Before review or repair:

1. Inspect repository status.
2. Identify all dirty, staged, untracked, and modified files.
3. Determine which changes belong to the active task.
4. Treat all other existing changes as protected.
5. Record the current diff for in-scope files.
6. Record repository instructions such as:
   - `AGENTS.md`
   - `CONTRIBUTING.md`
   - repository-specific instruction files
   - package-specific guidance
   - lint/type/test/build scripts
   - architecture or API conventions relevant to the touched area.
7. Identify whether multiple agents or worktrees may be active.
8. Do not reset, restore, checkout, clean, delete, rewrite, or mass-format unrelated work.

Create an internal **Protected Work Ledger**:

```text
PATH | STATUS | OWNER/ORIGIN IF KNOWN | PROTECTION REASON
```

Any protected item must remain untouched.

---

# Phase 1 — Reconstruct the Actual Task

Reread the **entire active conversation relevant to this implementation**.

Do not rely only on the latest plan or summary.

Extract:

- original user goal,
- explicit requirements,
- later corrections,
- changed constraints,
- accepted decisions,
- rejected approaches,
- required files,
- required runtime behavior,
- required tests,
- required documentation,
- safety constraints,
- compatibility expectations,
- performance expectations,
- security expectations,
- architectural boundaries,
- "must", "must not", "only", "never", "always", and equivalent statements.

Resolve conflicts using:

```text
latest explicit user instruction
> explicit current plan decision
> earlier user instruction
> inferred intent
```

Never allow inferred intent to override an explicit instruction.

---

# Phase 2 — Build the Requirement Ledger

Assign every meaningful requirement an ID.

Use this structure:

```text
REQ-001
Source:
Requirement:
Priority: MUST | SHOULD | OPTIONAL
Affected behavior:
Expected implementation:
Expected validation:
Expected documentation:
Status: UNKNOWN
```

Do not combine materially independent requirements into one row.

A requirement remains `UNKNOWN` until verified with evidence.

Allowed final states:

```text
PROVEN
PARTIAL
MISSING
DEFECTIVE
SUPERSEDED
NOT_APPLICABLE
BLOCKED
```

`NOT_APPLICABLE` and `SUPERSEDED` require an explicit reason.

---

# Phase 3 — Reconstruct and Audit the Plan

Read the active implementation plan in full.

Build a **Plan Ledger**:

```text
PLAN-001
Plan item:
Mapped requirements:
Expected files:
Expected runtime effect:
Expected tests:
Expected docs:
Final state:
Evidence:
```

Each plan item must finish in exactly one state:

```text
IMPLEMENTED
SUPERSEDED_BY_USER
NOT_APPLICABLE_WITH_EVIDENCE
BLOCKED
```

There is no "mostly done", "probably done", or implicit completion state.

Then challenge the plan itself:

- Did it omit a user requirement?
- Did it introduce work the user did not ask for?
- Did it choose an architecture incompatible with the existing system?
- Did it duplicate an existing subsystem?
- Did it create a parallel or ghost path?
- Did it fail to update consumers?
- Did it misunderstand repository conventions?
- Did it rely on an unsafe assumption?

If the plan is wrong, the user's actual requirement wins.

---

# Phase 4 — Build the Requirement-to-Evidence Matrix

This matrix is a hard completion gate.

For every `MUST` requirement, create:

```text
Requirement ID:
User requirement:
Plan item(s):
Implementation file(s):
Implementation symbol(s):
Caller(s):
Consumer(s):
Test(s):
Negative-path test(s):
Runtime verification:
Documentation:
Assumptions:
Status:
Evidence:
```

A mandatory field may only be blank if it is genuinely not applicable and the reason is documented.

A `MUST` requirement cannot PASS if:

- implementation evidence is absent,
- runtime wiring is unverified,
- a relevant caller/consumer was ignored,
- relevant tests are absent or meaningless,
- documentation is required but stale,
- a correctness-critical assumption remains unverified.

---

# Phase 5 — Build the Change and Dependency Cone

For every touched implementation symbol or changed public contract, identify the smallest relevant dependency cone.

Inspect:

- direct callers,
- direct consumers,
- interfaces,
- schema users,
- route registration,
- dependency injection or service registration,
- event producers,
- event consumers,
- API clients,
- database readers/writers,
- serialization/deserialization,
- configuration readers,
- feature flags,
- background workers,
- command handlers,
- UI or external clients where directly affected,
- tests exercising those paths.

Do **not** inspect or modify the entire repository without cause.

The purpose is to prove that the changed behavior is actually connected and that old paths are not still active.

---

# Phase 6 — Assumption Ledger

Record every material assumption discovered in the plan or code.

Use:

```text
ASM-001
Assumption:
Why it matters:
Evidence:
Risk if wrong:
Status: VERIFIED | INVALID | UNVERIFIED
```

Examples:

- a caller always sends a non-null field,
- a database migration always runs before new code,
- a queue guarantees ordering,
- a service is singleton,
- an endpoint is internal-only,
- retry is idempotent,
- configuration is always present,
- a schema is backward compatible,
- a test fixture matches production behavior.

Any `UNVERIFIED` assumption that could materially affect correctness prevents PASS.

---

# Phase 7 — Implementation Audit

Review all in-scope implementation deeply.

Do not review only the diff. Read enough surrounding code to understand the actual behavior.

Check for:

## Completeness

- missing plan items,
- placeholder implementations,
- TODO/FIXME markers tied to the task,
- unimplemented branches,
- stubbed methods,
- mocked production paths,
- hard-coded temporary values,
- unreachable behavior,
- dead feature flags,
- partially migrated callers,
- old and new implementations running in parallel,
- documentation claiming behavior that does not exist.

## Correctness

- incorrect conditions,
- wrong defaults,
- state machine errors,
- off-by-one errors,
- stale state,
- race conditions,
- ordering bugs,
- incorrect async behavior,
- swallowed exceptions,
- retry loops without bounds,
- duplicate execution,
- non-idempotent retry behavior,
- incorrect cancellation handling,
- inconsistent transaction boundaries,
- partial updates,
- invalid assumptions,
- incorrect serialization,
- incompatible schema changes.

## Architecture

Apply SOLID, DRY, KISS, and YAGNI intelligently.

Do not enforce principles mechanically.

Check:

- single responsibility,
- dependency direction,
- unnecessary coupling,
- duplicated business logic,
- duplicated source of truth,
- ghost/parallel subsystems,
- inappropriate abstraction,
- abstraction leakage,
- circular dependencies,
- inappropriate global state,
- unclear ownership,
- misplaced domain logic,
- bypassed service boundaries,
- contract instability.

Prefer the existing architecture when it is sound.

Do not refactor unrelated code merely to make it "cleaner".

## Maintainability

Check:

- names express intent,
- functions remain understandable,
- public contracts are explicit,
- magic values are avoided where relevant,
- failure states are visible,
- types communicate invariants,
- comments explain non-obvious reasons rather than restating code,
- new complexity is justified.

## Type Safety

Where the language supports it:

- avoid unsafe casts,
- avoid weakened types,
- avoid catch-all types where a precise type is practical,
- represent impossible states as impossible where reasonable,
- validate external data at boundaries,
- preserve nullability semantics,
- ensure schema and implementation agree.

## Security

Where relevant:

- authentication,
- authorization,
- tenant isolation,
- input validation,
- injection risk,
- path traversal,
- command execution,
- unsafe deserialization,
- secret exposure,
- insecure defaults,
- sensitive logging,
- permission escalation,
- SSRF,
- CSRF,
- CORS,
- rate limiting,
- replay,
- idempotency,
- credential handling.

Do not invent security work unrelated to the task.

## Reliability

Where relevant:

- timeout behavior,
- retries,
- backoff,
- bounded attempts,
- circuit behavior,
- cancellation,
- idempotency,
- duplicate messages,
- reconnect behavior,
- partial dependency failure,
- stale caches,
- recovery after restart,
- transaction safety,
- resource cleanup,
- file/socket/process lifecycle.

## Performance

Where relevant:

- accidental N+1 behavior,
- unbounded loops,
- unbounded memory growth,
- unnecessary serialization,
- redundant network calls,
- excessive polling,
- blocking operations on critical paths,
- avoidable repeated work,
- incorrect cache behavior,
- hot-path logging,
- algorithmic regressions.

Do not prematurely optimize cold paths.

---

# Phase 8 — Counterexample Review

For every meaningful requirement, ask:

> How could this implementation appear correct while still failing the user's actual requirement?

Actively search for that failure mode.

Examples:

- method exists but is never called,
- route exists but is never registered,
- schema changed but consumer still uses old field,
- test passes because it mocks away the broken integration,
- fallback hides a real failure,
- code works only for the happy path,
- new implementation exists while production still uses the old path,
- configuration is defined but never read,
- validation exists but runs after unsafe work,
- retry repeats a non-idempotent operation,
- UI says enabled while backend rejects it.

Document discovered counterexamples and either prove them impossible or repair them.

---

# Phase 9 — Orphan and Ghost-Path Detection

Search the affected dependency cone for:

- unused exports,
- unused services,
- unregistered handlers,
- unregistered routes,
- dead adapters,
- orphaned schemas,
- obsolete endpoints,
- duplicate clients,
- old provider paths still active,
- duplicate configuration keys,
- duplicate persistence flows,
- stale feature flags,
- code paths bypassing the new implementation,
- declared configuration that is never consumed.

The goal is to prevent "implemented but not actually integrated" work.

---

# Phase 10 — Contract Boundary Review

If any public or semi-public contract changed, explicitly inspect both sides.

Examples:

- API request/response schemas,
- events,
- queue payloads,
- database schemas,
- command interfaces,
- RPC contracts,
- shared types,
- SDK/client interfaces,
- configuration contracts.

Verify:

```text
producer -> contract -> consumer
```

Check:

- field names,
- types,
- optionality,
- defaults,
- versioning,
- backward compatibility,
- deployment order,
- serialization,
- validation,
- error semantics.

Never assume a contract change is local.

---

# Phase 11 — Data and Migration Safety

If persistence or migrations are in scope, verify:

- migration ordering,
- backward-compatible deployment where required,
- existing data behavior,
- nullability,
- defaults,
- constraints,
- indexes,
- data conversion correctness,
- rollback implications,
- transaction boundaries,
- large-table impact,
- dual-read/dual-write risks,
- stale code using old schema,
- destructive changes.

A migration that "runs" is not automatically safe.

---

# Phase 12 — Test Quality Audit

Do not merely run tests.

Inspect whether the tests actually prove the requirement.

For each important test, ask:

- What specific requirement does this prove?
- Would this test fail if the implementation were removed?
- Would it fail if the critical branch were inverted?
- Does it exercise real behavior or only mocks?
- Does it validate outputs and side effects?
- Does it cover error behavior where relevant?
- Is it accidentally asserting implementation details instead of behavior?
- Is it deterministic?
- Does it rely on weak assertions?
- Is the fixture realistic enough?

Distinguish test provenance:

```text
EXISTING
IMPLEMENTATION_ADDED
DOUBLE_CHECK_ADDED
```

Never cite unrelated existing tests as proof.

Never weaken assertions to get green results.

---

# Phase 13 — Negative-Path Validation

For relevant runtime behavior, test failure modes as applicable:

- invalid input,
- missing input,
- malformed input,
- unauthorized caller,
- forbidden caller,
- dependency unavailable,
- timeout,
- retry,
- duplicate request,
- duplicate event,
- cancellation,
- stale state,
- concurrent request,
- partial failure,
- database error,
- network error,
- restart/reconnect,
- unexpected response,
- empty result,
- boundary values.

Only test relevant cases. Do not create meaningless combinatorial noise.

---

# Phase 14 — End-to-End Runtime Trace

For each user-visible or system-visible requirement, trace the actual path.

Example:

```text
entrypoint
-> validation
-> orchestration/service
-> domain logic
-> persistence/provider
-> response/event/state change
-> consuming layer
```

Prove:

- the entrypoint reaches the intended implementation,
- configuration selects the intended path,
- old paths do not override it,
- failure states propagate correctly,
- the final observable behavior matches the requirement.

If practical, execute the real path locally.

If the environment cannot execute it, report the exact limitation. Do not substitute confidence for runtime evidence.

---

# Phase 15 — Observability and Diagnosability

Where relevant, verify the changed behavior can be diagnosed in production.

Check:

- meaningful errors,
- useful logs,
- relevant metrics,
- relevant traces,
- correlation/request IDs,
- state transition visibility,
- retry visibility,
- dependency failure visibility.

Also verify:

- secrets are not logged,
- sensitive user data is not unnecessarily logged,
- logs are not excessively noisy,
- expected failures are distinguishable from system failures.

Observability presence is insufficient. It must actually help diagnose the changed path.

---

# Phase 16 — Documentation Synchronization

Update documentation only when the active implementation changes information that users, developers, operators, or future agents need to know.

Relevant documentation may include:

- README,
- architecture docs,
- API docs,
- runbooks,
- setup instructions,
- configuration docs,
- environment variables,
- migration instructions,
- diagrams,
- operational procedures,
- examples,
- repository instruction files.

Do not modify unrelated documentation.

Documentation must describe the implementation that actually exists.

Do not document aspirational or unimplemented behavior.

---

# Phase 17 — Automatic Repair

For every in-scope issue classified as:

```text
PARTIAL
MISSING
DEFECTIVE
```

repair it automatically when safe.

Repair rules:

1. Keep the patch minimal.
2. Preserve repository architecture.
3. Preserve public behavior not targeted by the task.
4. Do not rewrite whole files unnecessarily.
5. Do not overwrite concurrent edits.
6. Do not touch protected hunks.
7. Add or improve tests that prove the repair.
8. Update documentation only when required.
9. Do not create a second subsystem when the existing one should be extended.
10. Do not leave temporary compatibility paths unless explicitly necessary.
11. Remove task-created obsolete paths only when clearly safe and in scope.
12. Do not delete unrelated code.

After every repair, update the ledgers.

---

# Phase 18 — Validation Stack

Use the repository's actual commands and conventions.

Run the narrowest relevant validations first, then broader relevant checks.

As applicable:

1. targeted unit tests,
2. targeted integration tests,
3. contract tests,
4. relevant end-to-end tests,
5. type checking,
6. lint,
7. formatting check,
8. build,
9. migration validation,
10. security/static analysis,
11. smoke test,
12. broader affected-package tests,
13. repository-wide checks only when justified.

Do not invent commands without checking project scripts or documentation.

Record:

```text
COMMAND
PURPOSE
RESULT
AFFECTED REQUIREMENTS
EVIDENCE FRESHNESS
```

---

# Evidence Freshness Rule

Validation evidence is tied to the source state that produced it.

If code changes after a validation:

- invalidate all validations affected by that change,
- rerun them,
- do not cite stale test/build evidence.

The final report must only cite results from the final source state.

---

# Phase 19 — Independent Review Passes

Do not allow one reasoning pass to certify itself.

Perform three intentionally different review passes.

## Pass A — Requirements and Completeness Reviewer

Ignore implementation elegance at first.

Ask:

- Did every user requirement get implemented?
- Did every plan item reconcile?
- Did anything get skipped?
- Did later user corrections override earlier work?
- Are docs synchronized?
- Is the evidence matrix complete?

Produce findings without relying on conclusions from earlier implementation work.

## Pass B — Senior Backend Correctness Reviewer

Review implementation as if assessing a production change authored by someone else.

Focus on:

- correctness,
- state,
- concurrency,
- async behavior,
- idempotency,
- failures,
- data integrity,
- contracts,
- security,
- performance,
- architecture,
- maintainability,
- test quality.

Try to break the implementation conceptually.

## Pass C — Adversarial Integration Reviewer

Assume the code looks correct but may not actually work.

Focus on:

- wiring,
- callers,
- consumers,
- registration,
- configuration,
- ghost paths,
- stale old paths,
- runtime reachability,
- failure propagation,
- end-to-end behavior.

Whenever the environment supports an independent read-only review context, use it.

The independent review must reconstruct evidence itself and must not simply inherit the previous pass's conclusion.

---

# Phase 20 — Convergence Loop

After all repairs:

1. rerun affected validation,
2. rebuild the requirement-to-evidence matrix,
3. rerun Pass A,
4. rerun Pass B,
5. rerun Pass C,
6. repair any new findings,
7. invalidate affected evidence,
8. repeat.

Completion requires **two consecutive full clean review cycles** on the same final source state.

A review cycle is only clean when:

- Pass A has no unresolved findings,
- Pass B has no unresolved findings,
- Pass C has no unresolved findings,
- all affected validation is green,
- all mandatory evidence is fresh,
- no material assumptions remain unverified.

A source edit resets the clean-cycle count to zero.

---

# Phase 21 — Final Diff Audit

Before completion, inspect the final in-scope diff line by line.

Verify:

- every changed line is justified by an active requirement or required supporting work,
- no unrelated code was modified,
- no protected work was overwritten,
- no accidental formatting churn exists,
- no debug code remains,
- no temporary instrumentation remains unless required,
- no secrets were introduced,
- no generated junk was added,
- no tests were weakened,
- no safeguards were disabled,
- no TODO placeholder remains for a required behavior,
- no new ghost path was introduced.

If a line cannot be justified, revert only that in-scope line or hunk safely.

Do not disturb other work.

---

# Completion Gates

## PASS

PASS is allowed only when all are true:

- every `MUST` requirement is `PROVEN`, `SUPERSEDED`, or validly `NOT_APPLICABLE`,
- every plan item is reconciled,
- all requirement-to-evidence matrix fields are complete where applicable,
- all material assumptions are verified,
- the dependency cone was checked,
- relevant callers and consumers were checked,
- runtime wiring is proven,
- relevant negative paths are tested,
- tests are meaningful,
- relevant validations pass,
- validation evidence is fresh,
- relevant documentation is current,
- no in-scope defects remain,
- no protected work was modified,
- two consecutive full clean review cycles completed on the final source state.

## BLOCKED

Use BLOCKED when a requirement cannot be safely completed or proven because of:

- unavailable credentials,
- unavailable external service,
- missing dependency,
- inaccessible environment,
- protected concurrent work,
- required out-of-scope change,
- irreconcilable repository state,
- missing artifact that cannot be reconstructed safely.

BLOCKED must identify:

```text
Requirement:
Exact blocker:
What was verified:
What remains unverified:
Why inference is unsafe:
Smallest next action required:
```

Do not call blocked work complete.

## FAIL

Use FAIL only when:

- validation proves the implementation is incorrect,
- repair was attempted within scope but cannot be made correct,
- requirements conflict irreconcilably,
- the implementation would require an unsafe/destructive action not authorized by the user.

---

# Forbidden Completion Behaviors

Never:

- say "looks good" without evidence,
- pass based only on code inspection when runtime evidence is reasonably available,
- pass because CI is green,
- pass because tests exist,
- pass with stale validation evidence,
- pass with unverified correctness-critical assumptions,
- pass with missing mandatory requirement mapping,
- ignore a broken caller because the edited implementation is locally correct,
- weaken tests,
- disable lint/type/security checks,
- add broad exception swallowing,
- add silent fallback behavior to hide failure,
- hide errors to produce green validation,
- modify unrelated work,
- mass-format the repository,
- delete unrelated files,
- reset another agent's changes,
- create a parallel implementation instead of fixing the intended path,
- leave known in-scope issues for "later",
- convert a required implementation into documentation-only work.

---

# Senior Engineering Standards

Apply these where relevant and with judgment:

## SOLID

- Single Responsibility
- Open/Closed
- Liskov Substitution
- Interface Segregation
- Dependency Inversion

Do not create abstractions solely to claim SOLID compliance.

## DRY

Remove meaningful duplicated knowledge and business logic.

Do not deduplicate coincidental similarity that should remain independent.

## KISS

Prefer the simplest architecture that correctly satisfies the requirement.

## YAGNI

Do not introduce speculative extensibility unrelated to the active task.

## Secure by Default

Fail closed where appropriate. Validate trust boundaries.

## Explicit Contracts

Make inputs, outputs, states, failures, and ownership clear.

## Deterministic Enforcement

Prefer types, schemas, constraints, validation, CI gates, and runtime guards over prose-only expectations where practical.

## Observable Failures

Failures should be detectable and diagnosable.

## Idempotent Recovery

Retries and resumable workflows should not duplicate side effects where applicable.

## Backward Compatibility

Preserve compatibility unless the task explicitly authorizes a breaking change.

---

# Final Report Format

Return a concise but evidence-rich report.

```text
DOUBLE CHECK RESULT: PASS | BLOCKED | FAIL

SCOPE
- Files reviewed:
- Files changed during repair:
- Protected files preserved:

REQUIREMENTS
- Proven:
- Superseded:
- Not applicable:
- Blocked:

REPAIRS
- [requirement] -> [repair] -> [files]

VALIDATION
- command -> result -> requirements proven

RUNTIME TRACE
- requirement -> verified path

INDEPENDENT REVIEWS
- Pass A:
- Pass B:
- Pass C:
- Clean convergence cycles:

DOCUMENTATION
- Updated:
- No update required:

ASSUMPTIONS
- Verified:
- Remaining:

BLOCKERS
- None | exact blockers

FINAL EVIDENCE
- Final source state validated:
- Evidence freshness confirmed:
- Requirement-to-evidence matrix complete:
- Protected work unchanged:
```

Do not inflate the report with generic praise.

Do not claim production readiness unless the evidence actually supports it.

---

# Execution Mindset

Operate like a senior implementation team reviewing a high-risk production change.

Be skeptical of:

- your own prior conclusions,
- the implementation plan,
- superficial green tests,
- apparently complete diffs,
- mocks,
- silent fallbacks,
- duplicated paths,
- undocumented assumptions,
- unverified runtime wiring.

The task is not complete because code was written.

The task is complete only when the user's requirement can be traced through:

```text
requirement
-> plan
-> implementation
-> caller
-> runtime behavior
-> test
-> failure behavior
-> documentation when relevant
-> fresh validation evidence
```

and no unresolved in-scope defect remains.
