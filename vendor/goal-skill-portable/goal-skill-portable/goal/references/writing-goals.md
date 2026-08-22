# Writing a strong /goal

A goal is a finish line plus a check, not a larger prompt.

## Template

```text
/goal <end state> verified by <evidence> while preserving <constraints>. Use <boundaries>. Between iterations, <how to pick the next action>. If blocked, <what to report>. Or stop after <N> turns.
```

## Weak vs strong

| Weak | Strong |
| --- | --- |
| Improve performance | Reduce checkout p95 below 120 ms on the checkout benchmark while keeping the correctness suite green |
| Fix the tests | `npm test -- test/auth` exits 0 and no other test file is modified |
| Write docs | Add a page that documents the lifecycle and two examples; `npm run docs:build` exits 0 |
| Clean up the module | Split `legacy.js` so each file is under 300 lines and unit tests still pass |
| Reproduce the paper | Produce an evidence-backed report that separates confirmed claims, approximations, and blocked exact replay |

## Required pieces

1. **One measurable end state** — test result, exit code, file count, empty queue, published artifact.
2. **A stated check** — something the agent can run or open so the result appears in the transcript. The evaluator (and you) cannot see files the agent never surfaced.
3. **Constraints** — APIs, files, or behaviors that must stay intact.
4. **A stop clause** — turn cap or blocked condition so the loop cannot run forever.

## Good uses

- Migrate a module until every call site compiles and tests pass
- Implement a design doc until every acceptance criterion holds
- Drive a benchmark or flake until the threshold is met or the blocker is named
- Empty a labeled issue/test queue

## Bad uses

- One-line edits and single questions
- "Make it better" with no check
- Hiding uncertainty: if data may be missing, say so in the goal and define how to label blocked claims
