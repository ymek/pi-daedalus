# Changelog

## Unreleased — package/runtime hardening

- Repaired the remaining `/goal` final-review traps: late MUST tasks now publish checklist and rollback state through a recoverable transaction, `repair_required` provides a nonterminal repair loop while genuine `blocked` remains external/terminal, persisted critical and current MUST state are rechecked at final gates, prompt-receipted workflow children are bound to immutable task bytes plus their actual static child key/reviewer and structured host completion without trusting mutable control metadata, native transcript receipts require one matching durable completed/accepted lane/event/reviewer, pre-upgrade completions and legacy state/lane spellings migrate without reruns, and targeted Node/npm validation executes from the authenticated bound workspace across ambient cwd changes.
- Persisted and restored one authenticated goal-workspace binding across `/goal`, `/develop`, queued promotion, `goal_start`, and Conductor routing; durable publication now precedes live broadcast, same-turn fences survive same-workspace binding, invalid bindings return explicit unavailable results, and concurrent sessions retain separate repositories and kickoffs.
- Allowed completed native-child research reports to be imported directly from the current parent session's artifact store only when the claimed child's authoritative output contract names that exact file. Accepted bytes are captured through a stable no-follow read and copied into goal-local content-addressed storage; foreign, failed, sibling, arbitrary, symlinked, or racing sources remain rejected, and research labels are normalized without caller ceremony.
- Made child QA evidence self-healing: a rewritten workspace summary that claims a completed reviewer/run now resolves to the unique authenticated authoritative child output and materializes those original bytes, while missing or ambiguous output contracts still fail closed. QA agents now persist exact commands, exit codes, bounded stdout/stderr, and concrete `NOT RUN` reasons in the report artifact itself.
- Made `/conductor <task>` the recommended orchestration command. It recommends a bounded task-specific tool/skill/native-agent plan, routes into the one canonical `/goal` state machine, supports queued promotion, and provides safe `clear`/`fleet` controls without hiding installed tools; `/develop`, `/goal`, `/engineer`, board, and native FleetView remain compatible authorities.
- Removed repository-root goal state, adoption, migration code, obsolete tests, and stale live files; all goal control state and artifacts are session-scoped.
- Added a validated `defaultWorkspace` fallback so engineering commands launched outside Git use the intended worktree instead of blocking on unrelated nested repositories.
- Made the final quality loop actually expand the `double-check` skill, reject bypass attempts, and roll confirmed repairs back through current task proof, aggregate validation, and independent review without a terminal review-count or no-progress gate.
- Rebuilt the automatic full-height right dashboard as a single 26%-wide passive Mission Control + Agent Comms projection. The top tracks tasks, proof, branch/worktrees, queue depth, and ownership; the bottom tracks honest subagent lifecycle percentages, supervisor communication, handoffs, failures, and notifications with theme colors and event-stepped animation—without polling or model wakeups. Returned handoffs remain distinct from accepted ones, failed/retry-planned lanes must restart before acceptance, retry-exhausted terminal lanes remain failed and retain display priority, bounded retention and fleet rows preserve priority communication ahead of routine lifecycle chatter, no-goal/canonical-goal/ledger-recovery states render distinctly, focused/text output is centered and row-bounded, and Conductor derives attention from persisted lanes while rebinding listeners and rejecting stale cross-run events across session cycles.
- Repaired the right-panel edge cases found in final QA: truthful loading, asynchronous concurrent Git probes, event-time lifecycle monotonicity, accepted-lane transient retirement, live-height focused viewports, Unicode/grapheme-safe filtering, minimum-size queue/quality/ownership summaries, visible persistent selection, omission counts, and rendered refresh timestamps.
- Reconciled portable keybindings so Enter and Ctrl+Shift+Enter submit queued input while Shift+Enter and Ctrl+J remain multiline newline bindings; activated the non-agent startup reconciler with package installation disabled and exact package-authority preservation.
- Added logical-gap, invariant, integration, scope, SOLID, DRY, and KISS checks to the risk-scaled final audit while keeping unrequested product expansion out of scope.
- Reduced the default runtime to 12 extension entries (including one non-agent startup reconciler) and five nested Pi packages; removed context-mode, adaptive-thinking, Pi Black, Chrome, Defender, pi-free, Superpowers, UI workflow, Ralph, and overlapping utility engines from global loading.
- Made subagents foreground by default with two-way concurrency, hard session/run/async caps, empty child extension inheritance, event-only progress, one completion batch, and disabled missions/scheduled runs.
- Standardized parent and child routing on authenticated GPT-5.6 Terra/Sol/Luna candidates at medium-by-default effort; parent rotation is opt-in while classified transient failover remains enabled.
- Made `/goal` the session-scoped, workspace-bound completion authority, skipped prompt council unless explicitly required, defaulted review to final-only, made no-progress retryable, removed duplicate kickoff context, and enforced scoped mutation across edit/write, AST, LSP rename, and unscoped execution tools.
- Prevented foreign repository goals from starting a controller, stopped unmatched or stale cross-run Conductor events from creating receipts/wakeups, separated native lifecycle event identities, rebound listeners across sessions, and limited successful child progress to UI/event projection.
- Repaired Developer Board overlay startup/cleanup races and passed 100 consecutive lifecycle stress iterations.
- Replaced Git-safety text heuristics with executable-position-aware parsing so search text is allowed while shell-composed protected operations remain fail-closed.
- Made Hermes automation and standing instructions opt-in by safe default, made Pi Lens startup quick/lazy with probes and LSP disabled, and added exact portable config reconciliation/doctor checks.
- Removed incompatible Git dependencies and their hidden Pi Black compatibility patch from the runtime graph; added a reproducible fresh-`npm ci`, full-test, packed-install RPC acceptance script.
- Corrected immutable release-topology validation to compare the published work-safe tag with its matching personal baseline instead of a newer unrelated release, and verify both published lock hashes.
- Bound Hermes anchor and legacy session search to the current project cwd by default; cross-project history search now requires an interactive confirmation.
- Disabled implicit child auth-adapter discovery and raw extension paths; child adapters require exact version-pinned package approvals and in-package canonical entries.
- Hardened Hermes package-owned storage permissions and documented provider routing, data categories, and review opt-in defaults.
- Separated immutable v4.4.0 release-lock provenance from the branch-candidate inventory and added a fail-closed release validation gate.

## 4.4.0 — Durable developer board and work-safe task queue

- Made `/engineer-goal` and `/engineer --mode=goal` create the canonical session-owned `/goal` instead of a competing engineering-controller loop.
- Added an early Git-workspace preflight for engineering goal mode and session-scoped protection for goal control files and runtime artifacts; removed repository-root goal adoption and migration surfaces.
- Added durable additive instruction queues for active goal/controller work, explicit stop-intent handling, and cross-session completion-authority/control-file isolation.
- Forced the aggregate unit-test subprocess into parent mode with `PI_SUBAGENT_CHILD=0` while preserving explicit child-mode fixtures, so tests are deterministic even when launched from a subagent.
- Renamed the personal release identity to **Pi Developer Packages** / `pi-developer-packages` for 4.4.0 while preserving the hosted repository URL, the independently released 4.3.1 work-safe profile, and stable internal compatibility identities.
- Added agent-callable `goal_start` with explicit Git-workspace binding, idempotent request IDs, and active-authority checks.
- Added a versioned atomic six-mode task/message ledger, explicit delivery-uncertain crash recovery, dependency-DAG readiness projection, bounded default-deny work-safe payloads, and a responsive public-API-only in-terminal Developer Board with text/RPC fallback.
- Added durable profile/provider/model cooldown classification, expiry, inspection, and clearing for parent model failover without live provider probes.

## 4.3.1 — Automatic first-launch profile reconciliation

- Added a parent-only setup reconciler so one Pi Git-package install applies the profile's owned settings automatically on first launch/reload without copying auth or invoking another package install.
- Added strict work-profile replacement of unapproved packages/resources/models/proxies, portable PowerShell installation, and fail-closed workflow-alias/provider-override checks.
- Expanded the privacy inventory to the complete bundled payload closure and retained protected immutable personal/work tags.

## 4.3.0 — Umbrella install, adaptive goals, and work-safe profile

- Converted the personal stack into one exact Pi umbrella package: one pinned Git install automatically installs all 16 dependency packages without a user npm command or nested Pi core.
- Replaced skill-only goal completion with a hook-enforced, lock-backed research → prompt council → scoped auto-plan → execution → validation → review → double-check state machine.
- Added content-addressed task prompts, immutable checklist/schema state, native run provenance, documentation impact, source invalidation, and prose-proof completion gates.
- Added Conductor status/task/lane projection over native pi-subagents events, FleetView, missions, handoffs, and supervisor controls with lane-local lease/retry recovery.
- Removed ox-alpha from parent, smart, and dynamic specialist primaries; retained it only as a final eligible personal specialist fallback after reliable candidates.
- Added lock-bound package/privacy inventory, full-history secret audit, normal-install trace disclosure, release topology schema, and a separate Anthropic/GitHub-Copilot-only work profile.

## 4.2.2 — Parent-only model auto-selection

- Prevented parent `/model-auto` preferences from changing orchestrator-assigned subagent models.
- Added explicit `PI_SUBAGENT_CHILD` coverage, eliminating model-verification mismatches and preserving specialist routing/fallback contracts.

## 4.2.1 — Release hardening

- Hardened variable, bundled-option, named-remote, alternate-repository, cleanup, stash, and URL Git command classification.
- Validated native pi-subagents handoff provenance and distinct patch/run bindings before multi-lane integration.
- Added dirty-swarm runtime downgrade, recursive portable settings preservation, and model-auto-aware doctor validation.
- Added manifest-scoped package updates, protected release tags, and pinned CI workflow validation.

## 4.2.0 — Portable agentic runtime

- Fixed all 45 package agent frontmatter lists for the actual pi-subagents parser and added runtime checks for tools, aliases, authority, context, and supervisor access.
- Added per-session-leaf goal/controller continuation idempotency and made an active goal the sole follow-up owner.
- Added `/model-auto` with a balanced four-model shuffled bag at medium, authentication/availability filtering, failure quarantine, and explicit-selection escape.
- Preserved pi-subagents' supported role-aware `agentOverrides.*.fallbackModels` configuration while randomizing only the primary model; unsupported per-run fallback fields are not injected.
- Added `/approval-mode` plus `Alt+Shift+Tab`, persistent AUTO/MANUAL footer state, safe preference persistence, and controller-wide plan handling.
- Standardized `/subagents-fleet`, missions, handoffs, and native supervisor messages as the team board instead of creating a second bus.
- Added exact lane ownership contracts, managed parallel-writer isolation, dirty-checkout serial fallback, per-lane native handoff validation, serial integration, authoritative cleanup-readiness auditing, and dirty-work preservation.
- Added a global Git safety extension and repository-local pre-commit/pre-push gates protecting `origin/main` from force, deletion, mirror, and non-fast-forward publication.
- Added a complete sanitized portable bootstrap with pinned package sources and isolated-home doctor checks.
- Added `domain-genius`, `prompt-engineering-expert`, the bounded two-expert `prompt-writing-council` Agent Skill, and `/write-gold-prompt`.
- Migrated the active package-hardening skill into the package and removed remaining dependence on user-level Cursor resources.

## 4.1.0 — Pi-native hardening

- Repaired all 43 agent definitions for actual `pi-subagents` discovery; 31 invalid budget maps and 43 truncated descriptions are fixed.
- Disabled implicit skill inheritance in child agents and strengthened runtime-compatible validation.
- Replaced the Cursor goal bundle with a tested Pi-native `/goal` skill and lifecycle extension.
- Added availability-aware random model pools for direct and static workflow children, with Sol/K3-only frontier routing and ox-alpha specialist routing.
- Made shared workspace the default; worktrees now require parallel writers, recorded risk isolation, or explicit user request.
- Added mode-sensitive controller gates, source fingerprints, Bash inspection policy, real progress/stall tracking, invalid-option rejection, and safe resume semantics.
- Promoted `/team-software` and `/audit-software` from prompt approximations to runtime controller commands.
- Added executable unit tests, runtime discovery checks, generated catalog parity, release hygiene, and packed-package validation guidance.
- Removed stale vendored goal copies, prompt collisions, macOS metadata, and obsolete validation artifacts.

## 1.0.0 — 2026-08-21

- Read and audited all 41 source agent definitions.
- Repackaged them for Pi Coding Agent and `pi-subagents`.
- Added Pi package discovery for agents, skills, and prompts.
- Preserved every original role-prompt body.
- Removed macOS metadata and nonportable strict tool names.
- Enforced explicit read-only and writer roles.
- Added aliases, routing descriptions, context defaults, progress, thinking levels, and supervisor escalation.
- Added role-overlap boundaries and live-effect safety contracts.
- Added routing skill, prompt templates, catalog, source audit, example project policy, and checksums.

## 4.0.0 — Runtime-enforced engineering loop

- Added a Pi-native `engineering-controller` extension.
- `/engineer`, `/engineer-team`, `/engineer-swarm`, `/engineer-goal`, `/engineer-debug`, `/engineer-ui`, and `/engineer-audit` are extension commands with persistent state.
- Added mandatory `engineering_gate` stage transitions and terminal-state validation.
- Added automatic `agent_settled` continuation until PASS/BLOCKED/REQUIRES_APPROVAL/FAILED/FAILED_BUDGET.
- Added explicit plan approval enforcement before mutation.
- Added source-revision evidence invalidation.
- Added command evidence and reviewer-evidence requirements for validation/watchdog gates.
- Added cycle/time/stall budgets.
- Removed colliding `/engineer*` prompt templates from active prompt discovery and retained them as legacy documentation.
