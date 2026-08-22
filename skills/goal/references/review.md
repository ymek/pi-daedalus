# /goal code review

After every meaningful increment, and always before `achieved`, review the work against the **Original request** in `.cursor/goal/state.md` — not later rationalizations.

## Launch

Use the Cursor **Task** tool:

- `subagent_type`: `code-reviewer`
- `description`: short title such as `Review goal increment`
- `prompt`: the template below, filled with the original contract and the diff

This is the same code-reviewer subagent used when a major project step is done: review against the original plan and coding standards.

If Task / code-reviewer is unavailable, perform the same checklist in-session, say that the subagent was unavailable, and still do not skip the check.

One review per increment. Do not spawn a reviewer from inside the reviewer.

## Prompt template

```text
You are reviewing a /goal increment. Judge the diff against the ORIGINAL USER REQUEST
and the written contract. Do not accept later summaries as a replacement for that request.

Original request (source of truth):
<paste ## Original request from .cursor/goal/state.md>

Condition / constraints / boundaries:
<paste those sections from state.md>

Original user messages, plan, or docs that started this /goal:
<paste or quote>

Diff of files actually touched:
<paste git diff / file list>

Flag:
1. Hallucinations — claims or edits not grounded in the original request
2. Scope creep — files or behavior that should not have changed
3. Deviations from the original plan / contract
4. Coding-standard breaks that are in-scope to call out

Return:
- must-fix issues (block achieved)
- optional nits (do not expand scope to chase these)
- files that should be reverted
- verdict: clean | must-fix
```

## After the review

- **must-fix:** `last_verdict: not_yet`. Fix, re-verify, re-review. Do not emit the promise tag.
- **clean:** continue to evaluate. `achieved` still requires the stated verification to pass.
- Do not weaken tests or widen the contract so the review will pass.
- Nits are not a reason to keep looping unless they are inside the original condition.
