# Runtime-Enforced Engineering Control

For normal engineering, use `/conductor <task or multiple tasks>`. Conductor is the recommended coordination command: it recommends a bounded tool/skill/native-agent plan and enters the canonical `/goal` state machine without hiding or changing the installed tool surface. Every installed tool remains available in every session. `/develop`, `/goal`, and plain `/engineer` remain compatibility entry points to that same completion loop, not additional routers. When Pi starts outside Git, the validated `defaultWorkspace` runtime preference supplies the repository; a real Git cwd always wins. The mode-specific controller below remains an explicitly invoked compatibility surface scoped to its own session and workspace.

The compatibility controller is a Pi-native TypeScript extension at `extensions/engineering-controller/index.ts`.

It converts the controlled engineering workflow from prompt guidance into a persistent runtime state machine.

## Enforcement

Starting `/engineer --mode=<explicit-compatibility-mode> ...` or a mode-specific alias creates persisted, session-scoped controller state. Plain `/engineer <task>` does not; it enters `/goal`. While compatibility-controller state is `running`:

- `before_agent_start` injects the current evidence and progress state into every parent turn;
- planning is recorded evidence required before implementation-complete and PASS, not a workflow-only mutation or terminal gate; the manual approval preference records how that evidence is handled;
- read-only mode blocks source mutation entirely;
- common irreversible/external shell actions are blocked inside the automatic loop;
- the LLM must call `engineering_gate` for stage transitions;
- `PASS` is rejected unless all mandatory gates are satisfied for the current source revision;
- source changes invalidate downstream review and validation evidence;
- additive user instructions are persisted as controller task IDs, reset the plan when required, and must reach `proven` through `task_complete` evidence before PASS;
- `agent_settled` advances each settled session leaf at most once and queues another turn only while its captured session generation remains current;
- an active `/goal` and a compatibility controller cannot compete within the same session/workspace scope; other sessions retain independent state;
- durable custom session entries and messages use Pi's AgentSession-bound ExtensionRunner APIs, with generation checks fencing shutdown, reload, and rebind callbacks;
- cycle, time, and no-progress conditions create resumable attention state rather than deterministic termination.

Pi's current extension API explicitly supports lifecycle interception, persistent `appendEntry()` state, custom commands/tools, and automatic follow-up turns through `sendMessage(..., { triggerTurn: true })`. The controller uses those native primitives rather than a simulated prompt loop.

## Completion and resumable states

`pass` requires current evidence; an explicit abort or failure can end a controlled task without declaring PASS. `blocked`, `requires_approval`, legacy `failed_budget`, cycle/time budget attention, and a settled turn without measurable progress are resumable states, not terminal workflow stops. Use `/engineering-resume <resolution evidence>` to continue after resolving the stated attention item. Ordinary assistant prose cannot set PASS or invent completion evidence.

## PASS contract

`engineering_gate(action="pass")` is rejected unless every gate required by the selected mode is fresh:

- `audit`: read-only acceptance manifest and final double-check; no fabricated implementation or integration.
- `direct`: approved implementation, targeted deterministic validation, and final double-check.
- `delegate`, `debug`, `team`, `ui`, and `auto`: implementation, fresh acceptance, aggregate validation, and final double-check.
- `swarm`: implementation, per-lane acceptance, serial integration, aggregate validation, adversarial watchdog, and final double-check.

All modes require a recorded plan when planning applies, current-revision evidence, and zero unresolved critical defects; manual approval is not a prerequisite for otherwise-authorized work. Validation evidence requires a recorded command with `exitCode=0`; acceptance/watchdog evidence requires reviewer identity. Swarm requires `--writer-lanes=2..4`. On a dirty source checkout it safely downgrades to team mode with one serial shared-workspace writer. Otherwise acceptance requires a distinct `laneId`, independent reviewer, `runId`, and validated native handoff artifact for every declared lane before integration can begin.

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
/approval-mode on|off|status
```

`Alt+Shift+Tab` toggles the same approval preference. The persistent footer displays `approval:AUTO` or `approval:MANUAL`; manual is the safe default and malformed preference state fails back to manual. The preference records how plans are handled; it does not grant or withhold mutation authority.

Conductor routes into the same canonical research-first completion loop used by `/develop`, plain `/engineer <task>`, and `/goal`. Their final quality stage automatically expands the `double-check` skill; confirmed repairs invalidate stale task proof and return through validation and independent review without a fixed review-round cap. `/engineer-goal <task>` and `/engineer --mode=goal <task>` delegate directly to `/goal`; they create session-scoped, workspace-bound goal state and do not create engineering-controller state. These engineering entry points fail early outside a Git workspace so a source-tracked goal cannot be accidentally created in the home directory.

The agent-callable `goal_start` tool solves the complementary case where Pi was launched outside the target repository. It accepts a stable request ID and explicit Git workspace, invokes the same canonical state constructor, and binds that workspace to the live Pi session. The binding is durably appended through that session's ExtensionRunner while its generation remains current; a retired/rebound callback cannot publish it. Identical replay is idempotent; conflicting active-goal replacement is rejected within the requesting session, and an active controller in that scope blocks creation. Tool creation does not recursively enqueue kickoff—normal goal continuation takes over after the creating turn.

While goal or controller work is active, only explicitly additive interactive/RPC instructions are queued and trigger plan reconciliation; status questions, corrections, and ordinary conversation are not converted into tasks. Explicit control instructions are honored only in their owning session and never affect peers. The separate Developer Board/task-manager ledger works without either completion authority and never bypasses integrity protections.

`/engineer` accepts:

```text
--mode=auto|direct|delegate|debug|team|swarm|goal|ui|audit
# goal delegates to /goal; the other values start the controller
--approval=read-only|plan-gated-auto
--max-cycles=1..100
--writer-lanes=0..4
```

Unknown options and invalid values fail visibly; they are never silently folded into the task text. `/team-software` and `/audit-software` are real extension aliases, not prompt-only approximations.

Controlled mutating modes retain `plan-gated-auto` as a compatibility option name. A completed plan is recorded as evidence before implementation-complete and PASS; bounded work may proceed without a manual-confirmation pause. The approval preference never changes audit/read-only tool authority, Git protection, destructive-operation policy, credential boundaries, or external-effect authorization.

## Gate tool

The controller registers `engineering_gate`, which supports:

```text
plan_ready
task_complete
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

`plan_ready` records planning evidence; `requires_approval` and `blocked` record resumable attention states. `task_complete` requires tracked additive task IDs plus concrete evidence; tasks move `pending → planned → proven`, and PASS rejects every non-proven additive task. Each review/validation stage requires structured evidence. The controller intentionally does not accept a bare prose claim as completion.

## Workspace policy

The shared workspace is the default for single-writer and read-only work. Worktrees are allowed only when the task contract records `parallel-writers`, `risk-isolation`, or `explicit-user-request`. Dirty repository state alone never forces a worktree. Parallel read-only auditors share the checkout unless a named test requires mutable isolation.

Before multiple writers launch, the task contract records exact ownership and isolation paths. `/subagents-fleet`, native run receipts, handoff manifests, and supervisor messages are the authoritative board and communication surfaces; missions and scheduled runs are disabled by default. Conductor projects goal/checklist/native lane status and records immutable task/run receipts but never replaces those control paths. Routine progress is event/UI-only; actionable attention wakes the parent once to steer/resume or recover only the affected lane. Writer relaunch requires lease transfer and retry limits. Integration is serial. Cleanup removes only task-created, clean, merged, accepted, unowned resources and never force-deletes a branch or dirty worktree.

## Scope of enforcement

The controller governs its owning parent Pi session and workspace; it does not hide tools, clear state, or route ambient messages for other sessions. `pi-subagents` remains the worker runtime. For worktree swarms, child writers still use lane contracts and acceptance roles; the parent controller prevents its own task from passing until their results have been accepted, integrated, validated, watchdog-reviewed, and double-checked.

The package-level Git safety extension blocks destructive or ambiguous `origin/main` operations even outside a running controller. Repository-local pre-commit/pre-push hooks enforce generated checks and fast-forward-only main publication. Goal/controller tool hooks provide the active-loop mutation boundary; the default profile does not load a second command-policy engine.
