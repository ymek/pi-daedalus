---
name: goal
description: >-
  Persistent /goal completion loop that keeps working until a verifiable end
  state is 100% met, judged impossible, or blocked. Use when the user invokes
  /goal, says keep going until finished, asks to complete a goal to 100%, or
  sets a durable objective with a checkable completion condition.
user-invocable: true
argument-hint: "[condition | pause | resume | clear]"
when-to-use: >-
  /goal, keep going until finished, complete this to 100%, do not stop until
  verified, durable objective, completion contract
compatibility: Requires python3 for Cursor stop and afterAgentResponse hooks.
environments:
  - local
  - cloud
metadata:
  author: jacobfox
  short-description: Loop until a verifiable goal is 100% done
  surfaces: ide,cloud
---

# /goal

Treat the request as a **completion contract**, not a one-shot prompt. Work immediately. Loop until the condition is **100% true**, impossible, or honestly blocked. Do not return control because a step finished, a plan exists, or the work "looks mostly done."

This skill is the Cursor equivalent of Codex `/goal` and Claude `/goal`: one active objective, evidence-based completion, and automatic continuation until the finish line. Canonical copy: `~/.cursor/skills/goal` (all local projects). Do not add a project copy unless Cloud Agents in that repo cannot see `$HOME`.

## Command surface

Parse the text after `/goal` or the user's natural-language goal. Subcommands:

| Input | Action |
| --- | --- |
| `/goal <condition>` | Replace any active goal and start the loop now. The condition is the directive. |
| `/goal` | Report status only. Do not start new work. |
| `/goal pause` | Freeze the loop. Keep state. |
| `/goal resume` | Unfreeze and continue from the last evidence. |
| `/goal clear` | Remove the goal. Aliases: `stop`, `off`, `reset`, `none`, `cancel`. |

A new condition replaces the current goal. One goal is active per conversation.

If the user sent only `/goal` and no condition is stored, ask for a verifiable end state, then stop. Do not invent a goal.

## Install hooks before working

The in-turn loop is mandatory. Cross-turn continuation uses Cursor `stop` / `afterAgentResponse` hooks (`followup_message` until the contract is done). `loop_limit` must be JSON `null` so Cursor does not kill the loop at the default of 5.

Install globally from this package:

```bash
bash ~/.cursor/skills/goal/scripts/install.sh --user
```

`--user` installs `~/.cursor/hooks.json` (every local project). Optional `--project` writes workspace `.cursor` copies for Cloud Agents that cannot see `~/.cursor`. Prefer the global skill; skip `--project` when the repo should not ship a local copy. The installer is idempotent and merges existing hooks.

If hook install fails, continue the in-turn loop anyway and arm the fallback wake below. Tell the user that auto-continue across turns may not fire.

## Write the contract

Turn the user's words into a contract before editing. Infer missing pieces; only ask a question when a missing fact makes every path unsafe.

1. **Original request** — persist the user's directive **verbatim-ish** (the starting message, plus any plan/docs they pointed at). This is the source of truth for review. Later rationalizations do not replace it.
2. **Condition** — one observable end state (tests green, build exits 0, queue empty, artifact exists).
3. **Verification** — the exact command, file, or artifact that proves it. The check must land in the transcript.
4. **Constraints** — what must not regress or be touched.
5. **Boundaries** — files, packages, tools, and systems in scope.
6. **Stop clause** — default `max_iterations: 25` unless the user set a turn/time cap (`or stop after 20 turns`).
7. **Blocked stop** — when to halt and report the unlock instead of thrashing.

Refuse vague finish lines such as "improve it" or "clean up the code." Rewrite them into a checkable condition (see [references/writing-goals.md](references/writing-goals.md)) and proceed if the rewrite is faithful. If you cannot make it checkable, ask once.

Persist the contract to `.cursor/goal/state.md` using the template in [references/state-template.md](references/state-template.md). Leave `conversation_id` empty; the stop hook binds it to this chat so another conversation cannot steal the loop.

Also keep a matching `TodoWrite` list for the remaining work. The state file is the source of truth for the hook; todos are for execution.

Do not commit `.cursor/goal/` unless the user asks.

## 100% means 100%

`achieved` is only valid when the stated verification proves the **entire** condition in this session **and** the increment passed review (below).

| Not done | Why |
| --- | --- |
| 9 of 10 checks | The condition is not met |
| "should work" / "looks good" | Belief is not evidence |
| Skipped, mocked, or weakened tests | The check was changed to escape the loop |
| Partial ship with leftovers | Leftovers inside the contract are `not_yet` |
| Plan, patch, or recap without re-running the check | No transcript evidence |
| Review not run, or must-fix findings still open | `achieved` requires a clean review |

Close enough is `not_yet`. Mostly done is `not_yet`. Do not mark `achieved` to be polite, to save turns, or because the remaining work "is obvious."

## Hard loop rules

While `status` is `active`:

1. **Start now.** Setting a goal starts work. Do not wait for a second prompt.
2. **Never stop for courtesy.** No "I can continue if you want," no plan-only ending, no recap that yields the turn while work remains.
3. **Cycle is `plan → act → verify → review → evaluate`.** After every meaningful change, run the verification, then review, then compare to the condition.
4. **Evidence decides done.** Mark `achieved` only after the stated check succeeds in this session and review has no must-fix issues.
5. **No fake completion.** Never emit `<goal-promise>GOAL_ACHIEVED</goal-promise>` unless the verification just passed. Never write `status: achieved` to escape the loop.
6. **No narration-only turns.** If you are about to respond without tools, you must have just proven `achieved`, `impossible`, or `blocked`. Otherwise take the next tool action.
7. **User input wins.** `pause`, `clear`, or a new user message that changes direction stops new autonomous work. Apply the subcommand and report.
8. **Stay inside the contract.** Do not expand scope, refactor opportunistically, or touch files the constraints exclude.

## Review after every increment

Review is a gate, not a suggestion. After every meaningful increment, and **always** before `achieved`:

1. Launch the Cursor **Task** tool with `subagent_type: "code-reviewer"` (use when a major step is done; review against the original plan and coding standards).
2. Pass the **Original request** from `.cursor/goal/state.md`, the original user messages/plan/docs, and the diff of files actually touched.
3. Instruct it to flag hallucinations, files that should not have changed, and deviations from the original plan. Prompt template: [references/review.md](references/review.md).
4. If the review reports must-fix issues: verdict is `not_yet`. Fix, re-verify, re-review. Do **not** mark `achieved`.
5. Do not weaken tests or expand scope to satisfy the reviewer.
6. If Task / code-reviewer is unavailable, do an equivalent in-session review against the stored Original request and say so. Do not skip the check.
7. One review per increment. Do not nest infinite review loops.

## Evaluate after every increment

Choose exactly one verdict:

| Verdict | When | Next |
| --- | --- | --- |
| `not_yet` | Condition is false, review has must-fixes, or a next action exists | Immediately do that action |
| `achieved` | Verification proves the **full** condition **and** review has no must-fix issues | Write state, emit the promise tag, summarize, stop |
| `impossible` | The condition cannot be satisfied as written | Write state, explain why, stop |
| `blocked` | A missing secret, permission, decision, or external action is required | Write state, name the unlock, stop |
| `budget` | `iteration >= max_iterations` or the user's stop clause hit | Write state, summarize remaining work, stop |

Update `.cursor/goal/state.md` on every verdict: set `last_verdict`, `last_reason` (one line), `updated_at`, and append a short progress line. Do not increment `iteration` — the stop hook increments it when a turn ends. If hooks are not installed, increment `iteration` yourself at the start of each self-cycle. If an increment produced no file/command evidence, increment `stall_count`. Two consecutive stalls → `blocked` (loop spinning).

## Cross-turn continuation

If a turn ends while the goal is still `active`, the stop hook submits a follow-up that looks like:

```text
[ /goal iteration N/M | not yet: <reason> ]
<original condition>
Continue the active /goal until the condition is 100% met. Re-verify. Review. Do not yield while status is active.
```

On that follow-up: reload `.cursor/goal/state.md`, resume the loop, do not restart from zero, do not ask whether to continue.

If the hook is absent, you are still bound by the in-turn rules. Keep using tools in the current turn until a terminal verdict.

**Fallback wake (hooks missing only):** if you must end the turn while `status` is `active` and neither `~/.cursor/hooks.json` nor `.cursor/hooks.json` contains `goal-hooks.py`, arm a one-shot Cursor `/loop` sleeper that prints `AGENT_LOOP_WAKE_goal` with the same continue prompt. Do not arm this fallback when the stop hook is installed (that would double-run).

## Terminal output

**Achieved** — only after the check passed and review has no must-fix issues:

```text
<goal-promise>GOAL_ACHIEVED</goal-promise>
```

Then a short summary: condition, evidence (command + result), what changed, and anything left outside the contract.

**Impossible / blocked / budget** — no promise tag. Report the verdict, evidence, attempted paths, and the exact unlock or remaining work.

**Status** — condition, status, iteration/max, last verdict + reason, verification command, and whether hooks are installed.

**Clear / pause** — confirm the condition and new status. Pause keeps state; clear deletes `.cursor/goal/state.md` and `.cursor/goal/done`.

## Safety

- Do not weaken tests, delete assertions, or skip verification to satisfy the goal or the reviewer.
- Do not deploy, publish, or mutate production systems unless the condition explicitly requires it and the user has authority.
- Never put secrets in the state file, hooks, or chat.
- If the requested goal is disallowed, mark `impossible` and stop.

## Red flags — keep looping

| Excuse | Reality |
| --- | --- |
| "Good enough for now" | The contract is 100% or `not_yet` |
| "I can continue if you want" | Courtesy yield is forbidden while `active` |
| "The remaining work is obvious" | Do it, then re-verify and review |
| "Hooks will pick it up later" | Finish the in-turn cycle first |
| "Tests are slow / flaky" | Run the stated check; if blocked, say so |
| "Review is optional / unavailable" | Run code-reviewer or an in-session equivalent |

## When not to use this skill

One-line edits, a single question, or a request that should stop after one answer. Those are normal prompts. If `/goal` was invoked anyway, say so and do the small task without opening a loop.

## Additional resources

- [references/writing-goals.md](references/writing-goals.md)
- [references/state-template.md](references/state-template.md)
- [references/evaluations.md](references/evaluations.md)
- [references/review.md](references/review.md)
