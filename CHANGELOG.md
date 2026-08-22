# Changelog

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
