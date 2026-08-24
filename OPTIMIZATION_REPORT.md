# Revision 4.2 Portable Agentic Runtime Report

> Historical report: this records the 4.2 design and is not the active lean-runtime policy. See `README.md`, `CHANGELOG.md`, and `VALIDATION_REPORT.md` for the post-4.4 repair candidate (Codex-only automatic pools, foreground defaults, disabled missions, and the five-package runtime graph).

## Objective

Make the package Pi-native, runtime-loadable, collision-free, portable, and honest about its enforcement boundaries.

## Material fixes

### Agent discovery

- Repaired all 31 invalid nested `turnBudget` blocks using the JSON scalar format required by `pi-subagents`.
- Converted all 45 descriptions to supported folded scalars so runtime routing text is complete.
- Fixed all tool and alias block lists to the indentation semantics actually used by pi-subagents; generic YAML validity alone had left all 43 prior tool lists undiscovered.
- Set `inheritSkills: false` on every child agent to preserve parent-owned orchestration and explicit authority.
- Added exact runtime-compatible validation for names, descriptions, budgets, parsed aliases/tools, writer/read-only authority, fresh/fork context, supervisor access, catalog parity, and resource paths.

### Goal lifecycle

- Replaced the vendored Cursor/Python hook implementation with a Pi-native extension and skill.
- Added session binding, LF/CRLF-safe state updates, deterministic iteration budgets, fast-turn continuation, user-interruption pause behavior, and Pi `subagent` review guidance.
- Persisted settled-leaf idempotency so duplicate lifecycle delivery and extension reload cannot advance one leaf twice; active goals arbitrate controller follow-ups.
- Removed duplicate vendored goal sources and prompt/extension command collisions.

### Model routing

- Added `/model-auto` parent routing with a balanced shuffled bag across Sol, K3, Cline ox-alpha, and Kilo ox-alpha at medium.
- Added availability/authentication filtering, bounded failure quarantine, and user-visible footer state.
- Added availability-aware random primary routing for direct children and statically analyzable `workflowScript` children; supported ordered failover remains in pi-subagents per-agent overrides.
- Preserved explicit model, thinking, and fresh/fork/profile context choices, and skipped opaque spread/computed configs.
- Restricted smart-frontier routing to GPT-5.6 Sol and Kimi K3 at high thinking.
- Kept ox-alpha in non-frontier specialist pools and capped automatic effort at high.
- Left dynamic workflow expressions unchanged instead of rewriting opaque code.

### Controller correctness

- Added mode-sensitive gate policies; audit/direct work no longer fabricates irrelevant integration stages.
- Added repository source fingerprints around mutation-capable tool calls, including Bash.
- Added a fail-closed planning/read-only Bash inspection policy.
- Fixed stall detection to require new phase, evidence, or source revision.
- Rejected invalid options visibly and prevented `/engineering-resume` from bypassing plan approval.
- Registered `/team-software` and `/audit-software` as real extension commands.
- Added `/approval-mode` and `Alt+Shift+Tab` with persistent AUTO/MANUAL footer state; audit/read-only and safety authority remain unchanged.

### Worktree policy

- Made shared workspace the default.
- Worktrees now require one recorded reason: parallel writers, concrete risk isolation, or explicit user request.
- Dirty state alone never forces a worktree.
- Read-only parallel lanes remain shared unless a named validation requires mutable isolation.
- Standardized `/subagents-fleet`, missions, handoffs, and native supervisor messages as the team board rather than duplicating Pi's orchestration state.
- Added exact ownership contracts, safe same-branch conditions, serial integration, and executable clean/merged/accepted/unowned worktree cleanup.

### Release hygiene

- Removed tracked macOS metadata and stale validation artifacts.
- Added `.gitignore`, executable extension tests, generated catalog checks, packed-package checks, and current documentation.
- Added a protected Git extension plus repository-local commit/push hooks that reject destructive or non-fast-forward `origin/main` publication.
- Added a sanitized portable package/settings manifest and idempotent bootstrap/doctor scripts. Authentication, sessions, caches, databases, installed dependencies, and machine-specific state remain excluded.
- Added two prompt-writing experts and a bounded mutual-critique Agent Skill.
