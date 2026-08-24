# Pi Engineering Stack Hardening Implementation Plan

> **REQUIRED SUB-SKILL:** Use the executing-plans skill to implement this plan task-by-task.

**Goal:** Make the local Pi runtime and `Pi-Agent-setup` package Pi-native, collision-free, runtime-loadable, conditionally isolated, rigorously tested, and safely publish the verified result to `origin/main`.

**Architecture:** The Git package becomes the canonical owner of portable goal-loop and model-routing behavior. Machine-specific package installs, authentication, sessions, caches, and user preferences remain outside the repository. The parent session is the only writer; four fresh-context subagents provide independent read-only audits, so no worktrees are needed for this task. Worktrees remain available only for explicit user requests, justified risky isolation, or genuinely parallel writer lanes with disjoint ownership.

**Tech Stack:** Pi extension API, TypeScript, Pi Agent Skills, `pi-subagents`, Node test runner, JSON/Markdown package metadata, Git/GitHub.

---

### Task 1: Repair global discovery and establish the canonical ownership model

**Files:**

- Modify: `~/.pi/agent/settings.json`
- Remove after package installation: `~/.pi/agent/extensions/goal/`
- Remove after package installation: `~/.pi/agent/extensions/subagent-model-randomizer/`
- Preserve outside discovery: `~/.pi/backups/`

**Steps:**

1. Move legacy `~/.agents` skill/command backups outside Pi and `pi-subagents` ancestor discovery.
2. Keep the existing top-level goal/model extensions only until the package replacement is installed and verified.
3. After updating the installed Git package, remove the package goal exclusion and delete the redundant top-level copies.
4. Verify RPC command discovery exposes exactly one `/goal` extension command and exactly one `skill:goal`.

### Task 2: Make every package agent runtime-loadable

**Files:**

- Modify: `agents/**/*.md`
- Modify: `scripts/validate-package.mjs`
- Add/modify: runtime discovery validation scripts/tests

**Steps:**

1. Convert all nested `turnBudget` YAML maps to the JSON scalar format required by `pi-subagents`.
2. Convert multiline descriptions to supported folded scalars so runtime descriptions are complete.
3. Set `inheritSkills: false` by default to preserve explicit parent/child authority boundaries.
4. Strengthen validation to reject unsupported nested maps, truncated descriptions, stale catalog counts, missing agent paths, and malformed budget JSON.
5. Run real `pi-subagents` discovery and require 43 valid package agents with zero diagnostics.

### Task 3: Port and harden the Pi-native goal loop

**Files:**

- Replace: `skills/goal/**`
- Add: `extensions/goal/index.ts`
- Add: goal extension tests
- Modify: `package.json`

**Steps:**

1. Replace Cursor hooks, `.cursor` state, `TodoWrite`, and Task-tool assumptions with Pi-native state, `agent_settled`, `input`, and `sendUserMessage(..., { deliverAs: "followUp" })` behavior.
2. Use Pi's `CONFIG_DIR_NAME` and preserve CRLF/LF line endings when updating state.
3. Eliminate the one-second continuation race; each settled active iteration must queue exactly one next turn.
4. Pause an active goal when a new interactive non-goal user message arrives.
5. Use a real Pi reviewer through `subagent` when available, with an in-session fallback.
6. Test command expansion, session binding, continuation, fast-settle behavior, budgets, CRLF, terminal states, and user interruption.

### Task 4: Make model-pool routing portable and truthful

**Files:**

- Add: `extensions/subagent-model-randomizer/index.ts`
- Add: model-router tests
- Add: `profiles/elite-local/model-routing.json`
- Modify: `package.json`

**Steps:**

1. Preserve explicit per-run model choices.
2. Select only models actually available in the active Pi registry.
3. Keep smart-frontier pools restricted to Sol/K3 high; keep ox-alpha in non-frontier specialist pools.
4. Route direct single-agent launches and statically analyzable `workflowScript` children; leave dynamic scripts unchanged rather than corrupting source.
5. Use cryptographically unbiased random selection and cap automatic effort at high.
6. Document that the profile is recommended portable policy, not a copy of machine-specific settings.

### Task 5: Correct controller logic and conditional-worktree policy

**Files:**

- Modify: `extensions/engineering-controller/index.ts`
- Modify: `policies/*.json`
- Modify: `schemas/task-contract.schema.json`
- Modify: `skills/elite-engineering-harness/SKILL.md`
- Modify: `skills/worktree-orchestration/SKILL.md`
- Modify: `skills/specialist-routing/SKILL.md`
- Modify: `prompts/*.md`
- Modify: `templates/AGENTS.md`
- Modify: `docs/RUNTIME_CONTROLLER.md`
- Expand: controller tests

**Steps:**

1. Make shared workspace the default; dirty state alone must never force a worktree.
2. Permit worktrees only for `parallel-writers`, justified `risk-isolation`, or `explicit-user-request`.
3. Reject parallel writers without disjoint lane contracts and worktree-per-writer.
4. Invalidate evidence after successful edit/write operations and all potentially mutating Bash operations.
5. Track real progress using new evidence/revision/phase changes, not any historical evidence timestamp.
6. Fix continuation deduplication and blocked/approval resume semantics.
7. Make gates mode/risk-aware so audit/direct work does not fake irrelevant integration stages while high-risk swarm work keeps full rigor.
8. Replace static string-presence tests with executable state-transition and negative-path tests.

### Task 6: Synchronize package metadata and release evidence

**Files:**

- Modify: `README.md`, `CATALOG.md`, `catalog.json`, `CHANGELOG.md`
- Modify/regenerate: `VALIDATION_REPORT.md`, `SOURCE_AUDIT.json`, `SHA256SUMS`
- Remove: tracked `.DS_Store`
- Add: `.gitignore`
- Modify: `package.json`, lockfile

**Steps:**

1. Correct stale claims about agent count and executable extension contents.
2. Include all new portable resources in the manifest and package file list.
3. Regenerate catalogs/reports/checksums from source instead of hand-maintaining contradictory counts.
4. Add `.gitignore` coverage for macOS metadata, runtime state, caches, and generated scratch reports.
5. Validate the packed package, not only the working tree.

### Task 7: Validate, review, publish, and resync

**Steps:**

1. Run LSP and Pi Lens diagnostics on changed TypeScript/JavaScript.
2. Run unit, runtime discovery, static eval, policy, package-validation, and packed-package smoke tests.
3. Launch fresh-context review checks, disposition every concrete finding, and rerun affected checks.
4. Inspect the final diff and confirm no secrets, sessions, caches, or machine state are included.
5. Commit to `main`, push the verified commit to `origin/main`, and confirm the remote SHA.
6. Update/reconcile the globally installed Git package to that exact commit.
7. Remove superseded global top-level goal/model extensions and package filter, reload Pi in a fresh process, and prove exactly one goal command/skill plus 43 valid agents.
