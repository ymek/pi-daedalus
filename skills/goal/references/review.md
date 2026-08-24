# `/goal` review gate in Pi

After every meaningful increment, and always before `achieved`, review the work against the **Original request** and immutable checklist revision—not against a later summary. Record the independent reviewer and native run ID through `goal_gate`; prose is not a receipt.

## Preferred Pi review path

When `pi-subagents` is available, the parent Pi session should launch one fresh-context `reviewer` child through the `subagent` tool. The reviewer is read-only and must not launch more subagents.

Use a focused task containing:

- the Original request;
- Condition, Verification, Constraints, and Boundaries;
- the actual changed-file list and diff;
- the verification command and result;
- an instruction to return only concrete must-fix findings and a terminal verdict.

Example shape:

```text
Run one fresh-context reviewer against the current /goal increment.
Do not modify project files. Compare the actual diff and verification evidence
against the Original request and goal contract. Report concrete scope drift,
unsupported completion claims, weakened checks, regressions, and files that
must be reverted. End with: verdict: clean | must-fix.
```

Do not require a fictional `Task` or `code-reviewer` tool. Pi's supported review path is the configured `subagent` tool; when it is unavailable, perform the same checklist in the parent session and record that fallback in the progress evidence.

## Review checklist

1. **Grounding:** every changed behavior is required by the Original request or contract.
2. **Scope:** no unrelated files, formatting, generated artifacts, or opportunistic refactors remain.
3. **Verification integrity:** tests and assertions were not weakened, skipped, mocked, or narrowed to manufacture success.
4. **Regression risk:** changed interfaces, lifecycle paths, persistence, error handling, and edge cases were checked.
5. **Evidence:** completion claims name a command/artifact and current result.
6. **Residual risk:** blocked or unverified requirements remain `not_yet`, `blocked`, or `budget`—never `achieved`.

## Verdict handling

- **must-fix:** keep the task unproven; fix, re-verify, and re-review at the new source revision.
- **clean:** call the applicable increment/review gate with reviewer/run identity; `achieved` still requires fresh aggregate validation and double-check.
- Optional nits do not keep the loop alive unless they are inside the goal contract.
- Never widen the goal merely to make an out-of-scope change appear acceptable.
