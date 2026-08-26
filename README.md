# Pi Developer Packages

Pi Developer Packages combines 45 specialist agents, runtime-enforced engineering commands, agent-callable canonical goals, a durable six-mode work/message ledger, a responsive in-terminal Developer Board, classified model cooldown/failover, protected Git/worktree lifecycle, and portable setup bootstrap.

This source is the post-`v4.4.0` lean-runtime branch candidate. The published `v4.4.0` tag remains immutable and does not contain these changes; branch publication advances independently without replacing that historical tag. Stable internal command, tool, schema, skill, and custom-entry identities remain compatible.

## Install on an existing Pi base

Install the immutable baseline or a reviewed local checkout. Branch publication preserves source history but does not replace the pinned runtime release without a separately authorized tag:

```bash
# Published baseline
pi install git:github.com/tradewithcash2025/Pi-Agent-setup@v4.4.0

# Local branch-candidate validation
pi install /absolute/path/to/Pi-Agent-setup
```

Then restart Pi or run `/reload`. Pi automatically installs the package's exact dependency graph during its normal Git-package lifecycle; do not run a separate npm command. The package declares Pi core as an optional host peer and rejects a nested Pi-core copy, so it does not duplicate or update the existing Pi installation.

The install performs normal GitHub/npm HTTPS downloads and records the package source in Pi settings and the local clone. It never copies Git credentials, SSH configuration, provider logins, model tokens, or another machine's auth files. Pi packages and extensions execute with full user permissions; use an immutable reviewed tag or commit.

## Portable behavior included

### Specialist agents

The package exposes 45 agents across software, content, marketing, executive, and prompt-engineering work. Agent files use pi-subagents-compatible indented tool/alias lists, complete folded descriptions, explicit read-only/writer authority, role-appropriate `fresh`/`fork` context, native supervisor communication, foreground execution, no routine progress wakes, and `inheritSkills: false` by default. Project instructions still inherit where declared.

Use the minimum specialist set that materially improves the outcome. The parent Pi session owns orchestration, integration, publication decisions, and final reporting.

### One canonical development loop

Use `/conductor <task or multi-task directive>` as the recommended engineering coordination command. It recommends a bounded task-specific tool/skill/native-agent plan, then enters the same persisted canonical goal state machine; underlying `/develop`, `/goal`, `/engineer`, Developer Board, and FleetView surfaces remain compatible authorities rather than competing routers. The loop derives only necessary missing requirements, tracks multiple MUST tasks, uses the minimum foreground specialist lanes, repairs confirmed in-scope defects, re-proves changed work, runs fresh aggregate validation and independent review, then automatically expands the `double-check` skill. A repair found during review or double-check rolls back to execution proof → validation → review. Plan approval, repeated no-progress, and review-count heuristics are advisory and retryable; they do not terminally stop otherwise-authorized work.

Paste a numbered list after `/conductor`, or describe several tasks in one directive. Additive “also …” instructions join the same active checklist. Use `/conductor add --paths=<globs> ...` for backlog work, `/conductor idea --paths=<globs> ...` for optional intent, and `/conductor queued` to atomically promote dependency-ready tracked tasks while preserving stable IDs.

### Advanced compatibility controller

The older mode-specific controller remains only for commands with an explicit mode (or a mode-specific alias). It is mutually exclusive with `/develop`/`/goal`; do not use both for one task. These commands are backed by their own persisted controller state:

```text
/engineer --mode=auto|direct|delegate|debug|team|swarm|ui|audit <task>
/engineer-team <task>
/engineer-swarm <task>
/engineer-goal <task>
/engineer-debug <task>
/engineer-ui <task>
/engineer-audit <task>
/team-software <task>
/audit-software <task>
/engineering-status
/engineering-approve-plan
/engineering-resume <resolution evidence>
/engineering-abort <reason>
/approval-mode on|off|status
```

Plain `/engineer <task>`, `/engineer-goal <task>`, and `/engineer --mode=goal <task>` are compatibility entry points for the canonical `/goal` runtime; they create a session-scoped, workspace-bound goal instead of a second controller loop. Engineering goal mode requires either the current Pi cwd or the validated `defaultWorkspace` to be a Git repository.

Press `Alt+Shift+Tab` to toggle plan auto-approval. The footer always shows `approval:AUTO` or `approval:MANUAL`; manual is the safe default. This setting records plan-handling preference and injects a concise system policy for other commands, but it never prevents authorized work or weakens audit/read-only, tool, Git, destructive-operation, or external-effect boundaries.

Manual approval and `plan_ready` are not controller mutation gates. Compatibility controller modes allow bounded source work while requiring recorded planning evidence before implementation-complete or PASS can be accepted. The controller fingerprints repository source around mutation-capable tools, invalidates stale evidence, preserves task/workspace and destructive-operation protections, persists session state, and continues retryable tasks through Pi's `agent_settled` lifecycle. Goal and controller continuations are keyed to the settled session leaf, so replayed events cannot advance one leaf twice and an active goal remains the sole continuation owner.

See [`docs/RUNTIME_CONTROLLER.md`](docs/RUNTIME_CONTROLLER.md).

### Pi-native `/goal`

`/develop <condition>` and `/goal <condition>` persist the original directive before the first model turn and run the same hook-enforced phase machine: intake → research → optional prompt council → plan → execute → validate → independent final review → expanded double-check skill → achieved. Prompt council is skipped unless explicitly required by risk or ambiguity; final-only review is the default. `goal_gate` validates revisions, content-addressed prompt artifacts before delegated dispatch, immutable checklist tasks, documentation impact, source freshness, independent run identity, and completion evidence. Skills explain the workflow; runtime hooks enforce it.

```text
/develop <condition or multiple tasks>
/develop
/goal <condition>
/goal
/goal pause
/goal resume
/goal clear
```

Goal state is session-scoped under `.pi/goal/sessions/`; repository-root goal state and adoption are not supported. If Pi starts outside a Git worktree, `/develop`, `/goal`, the board, and Conductor use the validated `defaultWorkspace` from `~/.pi/agent/engineering-stack-preferences.json`; an actual Git cwd always takes precedence.

Agents can call `goal_start` with a directive, stable request ID, and optional Git `workspace`. It invokes the same canonical constructor as `/goal`, binds the current Pi session to the explicit repository when Pi was launched elsewhere, is idempotent for the same request and refuses silent replacement or competition with an active controller. It creates state but does not recursively enqueue another user turn; normal goal continuation and `goal_gate` own later progress.

Every creation path—`/goal`, `/develop`, queued promotion, `goal_start`, and Conductor routing—persists the same authenticated session-to-workspace binding before publishing it to same-turn consumers. Goal and Conductor restore that binding after reload or a live-cache miss, so later gates never depend on the ambient shell directory. Concurrent Pi sessions keep separate live capabilities, workspaces, kickoffs, goal state, and cleanup. An unavailable binding is reported explicitly and never falls back to mutating an unrelated directory.

Late actionable MUST tasks and `repair_required` findings return to execution without clearing or recreating the goal. Checklist and goal-state publication use a recoverable session-local transaction, so a crash cannot strand a new task behind stale review state. Prompt-receipted single-child workflows are bound to their actual `runs.run` task, child key, reviewer, session, goal, workspace, and host completion; the exact accepted prompt bytes are immutable and revalidated when that receipt is consumed. Text notices, forged lane events or transcript receipts, unrelated script strings, mutated prompt/control data, extra children, and unreceipted workflow claims cannot impersonate review. Genuine native non-workflow receipts remain supported only through one matching durable completed/accepted lane, event key, status, and reviewer identity. Pre-receipt completed workflows migrate once on startup without rerunning them. `blocked` is reserved for a concrete external unlock. Declared targeted Node/npm tests run from the bound goal workspace even when Pi was launched elsewhere.

Research evidence may reference the exact output file assigned to a successfully completed native child even when that file is in Pi's session artifact store rather than the repository. The parent completion record, attested child metadata, bound workspace, first child task's authoritative output contract, canonical path, and stable source bytes must all agree. If a parent supplies a rewritten workspace QA summary while claiming that completed child's reviewer and run ID, the gate ignores the summary bytes, resolves the one authoritative child output, authenticates it, and materializes the original bytes instead of blocking for a manual copy. Missing or ambiguous authoritative paths still fail closed. Accepted bytes are copied into the goal's immutable content-addressed artifact store; failed or foreign children, sibling outputs, arbitrary external files, symlinks, and files changed during verification remain rejected. Caller labels such as `qa-report` are normalized to the gate's internal `research` evidence kind. Software QA artifacts persist every validation receipt—the exact command, exit code, bounded stdout/stderr, or an explicit `NOT RUN` with a concrete reason—inside the authoritative report rather than only in a transcript or final message.

Only explicitly additive interactive or RPC instructions (for example, “also …” or “add another …”) are durably queued as work; status questions, corrections, and ordinary conversation are not converted into tasks. A bare or explicit `stop`, `pause`, `cancel`, or `abort` instruction pauses the goal, while native background completion notices are ignored. Accepted additive directives must be reconciled into immutable checklist tasks through `goal_gate`. Source mutation remains constrained by task/workspace ownership and integrity protections rather than a `plan_ready` workflow gate, source changes invalidate downstream receipts, and `/engineer*` cannot become a competing completion authority while a goal is active. Only an accepted `goal_gate(achieved)` may produce the promise tag.

### Conductor live coordination

Conductor is the recommended coordination command. It projects the goal checklist and native pi-subagents lifecycle without creating another bus or run store:

```text
/conductor <task or multiple tasks>
/conductor status
/conductor queued
/conductor add --paths=src/**,test/** <task>
/conductor idea --paths=docs/** <text>
/conductor pause|resume
/conductor clear
/conductor fleet
```

All installed tools remain available in every session. Conductor recommends the registered tools that fit the current task (goal gate, read/execute, mutation when allowed, skills, bounded native-agent controls, and optional web/memory capabilities) without changing the process-wide tool surface. `/conductor clear` marks an owned goal cleared and preserves durable queued items.

The footer/widget shows phase, open MUST items, active lanes, and attention count. With an owned goal, Conductor projects and appends its canonical checklist; without a goal, compatible `add_task`/`idea` work and `queue_list|queue_enqueue|queue_reconcile` tool actions use the same durable task-manager ledger as the Developer Board. Versioned task additions are applied at safe parent boundaries. Native `/subagents-fleet`, run receipts, handoffs, and supervisor tools remain authoritative for steering, stop, resume, transcripts, and decisions; scheduled runs and missions are disabled in the lean default profile. Routine progress stays UI/event-only, successful async completion is batched once, and only actionable failure/attention wakes the parent. Provider failure fallback is automatic where supported; stalled or rejected writer work is recovered only for the affected lane with lease/retry receipts.

### Developer Board and durable task manager

`/developer-board open` presents tracked work without launching another application. On interactive terminals at least 120 columns and 20 rows, session start shows exactly one full-height, approximately 26%-wide, right-anchored non-capturing dashboard. **Mission Control** on top tracks tasks, goal proof, branch/worktree state, queue depth, agent ownership, and the last refresh time. Its initial state is explicitly `LOADING STATE`; it never claims both loading and no active goal. Repository metadata probes run asynchronously and concurrently, so a slow Git probe cannot freeze the TUI. At the minimum supported size, queue, quality, ownership, selected work, and an omission count remain visible. **Agent Comms** below shows honest native lifecycle percentages, subagent↔orchestrator requests, handoffs, failures, and notifications; returned handoffs remain at 90% until explicitly accepted, while retry-exhausted terminal lanes remain 0% errors. Out-of-order lifecycle events cannot regress a terminal run, and a durable accepted/terminal lane retires matching transient progress and stale notices. Large fleets retain failed/attention agents first and cannot let routine lifecycle chatter displace the priority failure, notification, or handoff row. Theme-native colors, progress rails, and an event-stepped pulse animate only on real state changes; there is no polling or model wakeup. `/developer-board show|hide|toggle|focus|refresh` controls that read-only overlay. It covers rightmost transcript cells rather than reserving or reflowing a pane because Pi's public TUI API does not expose a true split-layout reservation. No-goal, unavailable, canonical-goal-blocked, and ledger/recovery-blocked states have distinct headers and rows. Focused/compact views use the live terminal height, keep the selected row and details in view, accept Unicode filter text with grapheme-safe backspace, and report omitted rows explicitly. Narrow terminals retain focused/compact views; sub-36-column, print/JSON, and RPC sessions receive bounded text/structured results instead of persistent custom UI. The underlying `/developer-queue <mode> <summary>` and `developer_board` compatibility surfaces still work without an active goal, while normal work routes through Conductor.

The portable keybinding profile makes `Enter` and `Ctrl+Shift+Enter` submit the editor; while Pi is busy, Pi's native steering queue receives the message and Pi's built-in queue display confirms it. Mission Control reports the durable tracked queue separately. `Shift+Enter` and `Ctrl+J` insert a multiline newline. A non-agent startup reconciler applies profile changes without installing packages and preserves the configured package-authority list exactly.

The canonical session ledger supports six stable modes with friendly labels: `prompt` (**Ask now**), `steer` (**Guide current turn**), `follow-up` (**After current work**), `task` (**Track as work**), `idea` (**Save for later**), and `control` (**Pause or stop**). Control requires an explicit target and confirmation. Dependency-aware scheduling reports ready intent and blocker explanations but never launches or controls native workers. Opening or selecting a row is non-destructive; `/subagents-fleet` remains the authoritative run-control surface.

The ledger is atomic, versioned, session/repository scoped, and default-deny for payload fields. A local Pi API acceptance is recorded only as an **attempt**, never proof of recipient delivery or processing. A restart with an in-flight dispatch produces **Delivery may have happened**; explicit retry warns that duplication is possible. Corrupt bytes are preserved and state is blocked for recovery rather than reset. Progress is `current-revision PROVEN required tasks / all required tasks`; no task list means planning, and 100% still reports remaining validation/review/final gates. See [`docs/DEVELOPER_BOARD.md`](docs/DEVELOPER_BOARD.md).

### Balanced parent auto-selection and specialist model pools

Use `/model-auto on` to activate parent-session model rotation, `/model-auto next` to draw another candidate, `/model-auto status` to inspect it, and `/model-auto off` to return to explicit `/model` control. Pi's built-in `/model` continues to select real models; the package does not register a fake provider.

Parent auto mode is opt-in and uses a cryptographically shuffled two-model selection bag at `medium`, one appearance per cycle, across GPT-5.6 Terra and Sol. Pi creates one ExtensionRunner per AgentSession and binds `setModel`/`setThinkingLevel` to that runner, so automatic parent selection remains session-scoped; lifecycle generation checks suppress stale post-await runtime updates. The router uses only authenticated models from the configured OpenAI Codex provider; Kimi, Kilo, Cline, free/proxy, and ox-alpha routes are absent from the default and fallback pools. Child launches remain automatically routed with explicit model and fallback fields. Persisted cooldown windows are 30 minutes for HTTP 401 failures, 24 hours for permission or quota failures, 15 minutes for rate limits, 5 minutes for provider failures, and 2 minutes for network failures. Unknown errors remain observable and do not trigger quarantine. `/model-auto cooldowns` inspects active records and `/model-auto clear-cooldowns` clears the current profile; no command probes a live provider. An explicit model selection disables parent auto mode.

For special agents, the router never overrides an explicit per-run model, thinking level, or context. It selects the available primary for direct and statically analyzable `workflowScript` children. Automatic failover remains on pi-subagents' supported per-agent `fallbackModels` configuration, reproduced in `portable/settings.template.json`; unsupported per-run fallback fields are never injected. Dynamic or spread/computed workflow configs retain their configured agent defaults.

- Smart frontier, high: GPT-5.6 Sol with Terra fallback.
- Specialist high: Terra, Sol, or Luna.
- Standard medium: Terra, Sol, or Luna.
- Light/scout: Luna with Terra/Sol fallback at medium/low.

Automatic routing never requests thinking above `high`. See [`profiles/elite-local/model-routing.json`](profiles/elite-local/model-routing.json). Authentication and installed-package settings remain local and are not copied into this repository.

## Worktree policy

The shared workspace is the default.

Use a Git worktree only when the task contract records one of:

1. `parallel-writers` — at least two independent writer lanes with disjoint ownership;
2. `risk-isolation` — a broad/risky change needs an abandonable isolated branch, with a concrete rationale;
3. `explicit-user-request` — the user asked for worktree isolation.

Dirty repository state alone does not justify a worktree. Record and protect existing changes. Read-only parallel auditors normally share the checkout. Every parallel writer receives a managed worktree. Exact disjoint file ownership remains mandatory because worktrees isolate filesystems but do not prevent integration conflicts. Since pi-subagents requires a clean source checkout for managed worktrees, a dirty checkout without explicit checkpoint authority keeps parallel read-only advisers but downgrades mutation to one serial shared-workspace writer.

Use `/subagents-fleet` as the live team board. Run receipts and handoff manifests are the durable assignment record; children use `contact_supervisor` and the parent uses `subagent_supervisor` for blocking messages and decisions. Routine progress remains in the final child result. Pi-subagents automatically removes clean managed temporary worktrees after durable capture. `scripts/audit-worktrees.mjs --check-cleanup --handoff <file>` is audit-only: it validates task/head binding, aggregate/final gates, parent authorization, and owner state, but never deletes. The parent performs explicit cleanup only after that evidence; dirty, active, divergent, unmerged, unauthorized, and owner-unknown work is preserved.

## Active prompt commands

Prompt commands remain for bounded content, marketing, executive, delegation, explicit-worktree, and final-check workflows. Runtime aliases that need controller enforcement are registered by the extension instead of duplicated as prompt templates.

| Command | Purpose |
| --- | --- |
| `/delegate-specialist` | Delegate one bounded specialist task. |
| `/team-content` | Research, draft, review, and package content. |
| `/team-marketing` | Build and review a commercial campaign workflow. |
| `/council-executive` | Produce a bounded cross-functional decision brief. |
| `/engineer-worktree` | Explicitly request justified worktree isolation. |
| `/double-check-task` | Run the final risk-scaled audit after required gates. |
| `/write-gold-prompt` | Run the bounded prompt-engineer/domain-genius council. |

## Reproduce the complete active setup

`portable/manifest.json` retains the last published personal `v4.4.0` install source as release provenance. The candidate records the lean five-package runtime resource graph. `portable/settings.template.json` carries safe global subagent/model policy without credentials or machine state. `policies/work-safe-payload.json` defines the versioned default-deny, bounded lane/display payload projection; credentials, full history/prompts, raw provider errors, and cross-lane payloads are never allowed.

```bash
# Existing compatible Pi base: apply/reconcile the complete stack layer
PI_CODING_AGENT_DIR="$HOME/.pi/agent" ./portable/install.sh

# Inspect/apply/verify separately when desired
PI_CODING_AGENT_DIR="$HOME/.pi/agent" node scripts/bootstrap-pi.mjs --dry-run
PI_CODING_AGENT_DIR="$HOME/.pi/agent" node scripts/bootstrap-pi.mjs --apply
PI_CODING_AGENT_DIR="$HOME/.pi/agent" node scripts/doctor-portable.mjs
node scripts/install-git-hooks.mjs
```

The installer requires Pi `>=0.84.2 <0.85.0` and never installs or upgrades Pi core. Bootstrap replaces the package's superseded top-level dependency entries with the umbrella source, preserves unrelated settings, and never copies provider logins, auth files, sessions, caches, logs, databases, `node_modules`, or absolute machine paths.

## Validation

```bash
npm install
npm test
npm run test:runtime
npm run test:clean-install
npm pack --dry-run
```

Validation covers:

- all 45 agent definitions through Pi-compatible discovery rules;
- parsed tools, aliases, authority, context, complete descriptions, foreground defaults, and progress policy;
- controller state transitions, mutation invalidation, invalid flags, stalls, and mode gates;
- `/goal` command expansion, per-leaf idempotency, CRLF state, session binding, fast turns, user interruption, and budget termination;
- balanced parent model distribution, authentication/availability filtering, failure quarantine, child fallback ordering, explicit overrides, context preservation, and workflow rewriting;
- approval shortcut, persistence, footer state, manual/auto controller behavior, and audit invariants;
- protected Git commands/hooks, worktree cleanup refusal and success paths, portable bootstrap, and two-expert prompt workflow;
- policy/schema consistency, catalog parity, prompt/extension command collisions, and package contents.

## Safety and authority

No agent or automatic loop may infer authorization to deploy, publish, push, force Git operations, contact customers, spend money, place trades, mutate production data, change credentials, or perform destructive external actions. These require explicit user authority. Review, CI, and external receipts are evidence—not authorization.

## Repository map

```text
agents/       45 specialist definitions
extensions/   Git safety, goal loop, engineering controller, model router
skills/       parent orchestration, goal, prompt council, evidence, worktree, review skills
prompts/      active prompt commands without runtime-command collisions
policies/     portable policy examples
profiles/     optional local overlays and model routing documentation
schemas/      task, lane, evidence, handoff, and policy contracts
scripts/      validation, bootstrap, Git/worktree, runtime discovery, eval, and release helpers
portable/     pinned package manifest and sanitized global settings template
.githooks/    repository-local commit and protected-push gates
test/         executable extension, policy, bootstrap, and skill tests
```
