# Runtime-Enforced Engineering Controller

This package now includes a Pi-native TypeScript extension at `extensions/engineering-controller/index.ts`.

It converts the elite engineering workflow from prompt guidance into a persistent runtime state machine.

## Enforcement

Starting `/engineer ...` creates a persisted controller state. While that state is `running`:

- `before_agent_start` injects the current gate state into every parent turn.
- source mutation is blocked before plan approval;
- read-only mode blocks source mutation entirely;
- common irreversible/external shell actions are blocked inside the automatic loop;
- the LLM must call `engineering_gate` for stage transitions;
- `PASS` is rejected unless all mandatory gates are satisfied for the current source revision;
- source changes invalidate downstream review and validation evidence;
- `agent_settled` automatically queues another turn whenever the controlled task is still non-terminal;
- state survives reload/resume through Pi custom session entries;
- cycle, time, and stall budgets provide deterministic termination.

Pi's current extension API explicitly supports lifecycle interception, persistent `appendEntry()` state, custom commands/tools, and automatic follow-up turns through `sendMessage(..., { triggerTurn: true })`. The controller uses those native primitives rather than a simulated prompt loop.

## Terminal states

A controlled task can stop only in one of these states:

- `pass`
- `blocked`
- `requires_approval`
- `failed`
- `failed_budget`

Ordinary assistant prose cannot set a terminal state.

## PASS contract

`engineering_gate(action="pass")` is rejected unless all of the following are true:

1. Plan approved (unless read-only).
2. Implementation complete (unless read-only).
3. Fresh lane acceptance passed.
4. Integration complete.
5. Aggregate deterministic validation passed with at least one recorded command and `exitCode=0`.
6. Fresh aggregate watchdog review passed with reviewer evidence.
7. Double-check passed for the current source revision.
8. Validation evidence belongs to the current source revision.
9. No unresolved critical defects remain.

## Commands

```text
/engineer <task>
/engineer-team <task>
/engineer-swarm <task>
/engineer-goal <task>
/engineer-debug <task>
/engineer-ui <task>
/engineer-audit <task>
/engineering-status
/engineering-approve-plan
/engineering-resume <resolution evidence>
/engineering-abort <reason>
```

`/engineer` accepts:

```text
--mode=auto|direct|delegate|debug|team|swarm|goal|ui|audit
--approval=read-only|manual|plan-gated-auto
--max-cycles=1..100
```

Default approval mode is `plan-gated-auto`: the plan requires explicit approval once, then reversible in-scope implementation and validation can proceed automatically.

## Gate tool

The controller registers `engineering_gate`, which supports:

```text
plan_ready
implementation_complete
lane_acceptance_passed
integration_complete
aggregate_validation_passed
watchdog_passed
double_check_passed
requires_approval
blocked
failed
pass
```

Each review/validation stage requires structured evidence. The controller intentionally does not accept a bare prose claim as completion.

## Scope of enforcement

The controller governs the parent Pi session. `pi-subagents` remains the worker runtime. For worktree swarms, child writers still use lane contracts and acceptance roles; the parent controller prevents the overall task from terminating until their results have been accepted, integrated, validated, watchdog-reviewed, and double-checked.

Runtime command/path protection from `pi-defender` remains complementary and should stay installed.
