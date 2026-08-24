# Pi Engineering Stack v4.2 Implementation Plan

> **REQUIRED SUB-SKILL:** Use the subagent-driven-development workflow with explicit lane ownership, managed worktree isolation for concurrent writers, fresh review, parent integration, and final verification.

**Goal:** Ship a portable, Pi-native v4.2 stack with idempotent continuation, balanced model auto-selection and failover, integrated approval mode, native team coordination, Git/worktree safety, reproducible bootstrap, and a two-expert prompt-writing skill.

**Architecture:** Keep goal, controller, and model-router responsibilities separate but share deterministic continuation and preference modules. Use Pi’s public extension events, shortcuts, status API, model registry, package manifest, and pi-subagents mission/fleet/supervisor/worktree primitives. Add one global Git-safety extension and declarative portable bootstrap; do not patch Pi core or create a competing agent bus.

**Tech Stack:** TypeScript extensions loaded by Pi, Node test runner, TypeBox, Acorn, Pi RPC, shell Git hooks, npm package manifest, pi-subagents workflows.

---

## Lane board

| Lane | Repo/cwd | Decision | Claimed files | Isolation | Authority | Next gate | Handoff | Why independent |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| runtime | Desktop repo | continuation, model, approval runtime | `extensions/**`, `test/*runtime*.test.mts`, `test/controller.test.mts`, `test/goal-extension.test.mts`, `test/model-router.test.mts` | managed worktree | edit/test only; no commit/push | focused unit + LSP | managed patch | one cohesive runtime seam |
| portability | Desktop repo | Git/worktree/bootstrap safety | `.githooks/**`, `portable/**`, `scripts/**` except catalog parser, `policies/**`, `schemas/**`, related tests | managed worktree | edit/test only; no commit/push | script tests + isolated smoke | managed patch | no runtime-extension overlap |
| prompt | Desktop repo | two-expert prompt workflow | `agents/prompt-*.md`, `agents/domain-genius.md`, `skills/prompt-writing-council/**`, `prompts/write-gold-prompt.md`, prompt-skill tests | managed worktree | edit/test only; no commit/push | skill/frontmatter validation | managed patch | independent package resources |
| parent integration | primary checkout | manifest, docs, catalogs, version, integration | `package.json`, `package-lock.json`, `README.md`, `CHANGELOG.md`, generated catalogs/checksums/reports, design/plan docs | shared parent only after lanes finish | sole commit/push authority | full aggregate validation | Git commits/remote receipts | shared generated/release files |

No writer may touch another lane’s claimed files. If a discovered fix crosses a seam, the child must ask the supervisor; the parent reassigns it serially.

## Task 1: Continuation idempotency and duplicate regression

**Files:**

- Create: `extensions/shared/continuation.ts`
- Modify: `extensions/goal/index.ts`
- Modify: `extensions/engineering-controller/index.ts`
- Modify: `skills/goal/references/state-template.md`
- Test: `test/continuation-integration.test.mts`
- Test: `test/goal-extension.test.mts`
- Test: `test/controller.test.mts`

**Steps:**

1. Write a failing test that loads goal and controller together, emits the same settled leaf twice, and expects one follow-up.
2. Write a failing reload test where the goal state already records that leaf.
3. Add `last_continuation_leaf` to goal state parsing/replacement and `lastSettledLeaf` to controller state validation.
4. Add shared helpers for leaf identity and active session-matching goal detection.
5. Make goal the only queue owner while a goal is active; controller still records progress.
6. Roll back the leaf marker when queueing fails.
7. Add a session-history diagnostic for raw `/skill:goal` followed by expanded goal content; do not dedupe by text alone.
8. Run focused tests and LSP. Expected: one follow-up and one cycle increment per leaf.

## Task 2: Parent `/model-auto` and child fallback routing

**Files:**

- Modify: `extensions/subagent-model-randomizer/index.ts`
- Create: `extensions/shared/runtime-preferences.ts`
- Test: `test/model-router.test.mts`
- Test: `test/model-auto-extension.test.mts`
- Modify: `profiles/elite-local/model-routing.json`

**Steps:**

1. Add failing shuffled-bag tests proving each of the four parent models appears once per cycle and explicit random seeds produce repeatable permutations.
2. Add failing tests for auth/registry filtering, no-candidate exhaustion, quarantine expiry, and explicit `/model` override.
3. Add failing workflow tests for randomized primary plus ordered `fallbackModels`; verify explicit `model`, `fallbackModels`, `thinking`, and `context` are preserved.
4. Implement `/model-auto on|off|next|status`, default off, footer status, and `model_select` handling.
5. Use `pi.setModel` and `pi.setThinkingLevel("medium")`; never register a fake provider.
6. Detect retryable HTTP/assistant failures before retry and switch only to a remaining candidate. Do not replay completed turns.
7. Validate public pi-subagents fallback support in an isolated run; if unsupported, keep configured agent fallbacks and report degraded behavior rather than mutating an unknown field.
8. Add a distribution test with at least 4,000 selections and a strict per-bag invariant.

## Task 3: Integrated approval mode

**Files:**

- Modify: `extensions/engineering-controller/index.ts`
- Modify: `extensions/shared/runtime-preferences.ts`
- Test: `test/controller.test.mts`
- Create: `test/approval-mode.test.mts`
- Modify: `docs/RUNTIME_CONTROLLER.md`

**Steps:**

1. Add failing tests for default manual, persisted auto, malformed preference fallback, shortcut toggle, command toggle, and footer text.
2. Add failing controller tests proving auto mode accepts `plan_ready`, manual mode still confirms, and audit mode never gains mutation authority.
3. Register `/approval-mode on|off|status` and `alt+shift+tab` in the controller extension.
4. Restore the preference on `session_start`, persist atomically under `getAgentDir()`, and refresh footer status.
5. Inject a concise auto-approval system policy for commands outside the controller without weakening tool/Git/external-effect gates.
6. Run tests with UI and headless harnesses.

## Task 4: Native team board and ownership contracts

**Files:**

- Modify: `skills/elite-engineering-harness/SKILL.md`
- Modify: `skills/specialist-routing/SKILL.md`
- Modify: `skills/worktree-orchestration/SKILL.md`
- Modify: `prompts/delegate-specialist.md`
- Modify: `prompts/engineer-worktree.md`
- Modify: `templates/task-contract.json`
- Modify: `schemas/task-contract.schema.json`
- Test: `evals/routing-scenarios.jsonl`

**Steps:**

1. Add failing policy scenarios for overlapping files, shared lockfiles/generated outputs, same-branch disjoint ownership, supervisor escalation, and native FleetView usage.
2. Make the lane-board contract mandatory before multiple writers.
3. Name `/subagents-fleet` as the board and native `contact_supervisor`/`subagent_supervisor` as communication.
4. Forbid a second package message bus, duplicate mission store, or unowned worktree manager.
5. Require parent-only integration and durable handoffs.
6. Run policy and routing validation.

## Task 5: Git protection and worktree lifecycle

**Files:**

- Create: `extensions/git-safety/index.ts`
- Create: `extensions/git-safety/policy.ts`
- Create: `.githooks/pre-commit`
- Create: `.githooks/pre-push`
- Create: `scripts/install-git-hooks.mjs`
- Create: `scripts/audit-worktrees.mjs`
- Create: `test/git-safety.test.mts`
- Create: `test/worktree-policy.test.mts`
- Modify: `policies/tool-ownership.json`
- Modify: `schemas/engineering-policy.schema.json`

**Steps:**

1. Add table-driven failing tests for normal fast-forward push, force/lease/mirror/delete main push, ambiguous refspecs, destructive local main operations, non-main operations, and inspection.
2. Implement token-aware Git command classification rather than substring-only matching.
3. Register the global `tool_call` guard and clear block reasons.
4. Implement repository-local pre-commit and pre-push hooks. Pre-push verifies main fast-forward ancestry from the hook’s stdin refs.
5. Implement read-only worktree audit output: active/dirty/unmerged/merged/owner-unknown. Cleanup is refused unless clean, merged, unowned, and handoff-complete.
6. Install hooks only through repository-local `core.hooksPath` after validation.
7. Inspect GitHub branch protection. Enable no-force/no-delete controls if supported without preventing the approved release path.

## Task 6: Portable complete setup

**Files:**

- Create: `portable/manifest.json`
- Create: `portable/settings.template.json`
- Create: `portable/README.md`
- Create: `scripts/bootstrap-pi.mjs`
- Create: `scripts/doctor-portable.mjs`
- Create: `test/portable-bootstrap.test.mts`
- Modify: `.gitignore`

**Steps:**

1. Inventory active global package specs and package-owned config. Add only allowlisted declarative fields.
2. Add forbidden-name tests for auth, tokens, sessions, caches, databases, logs, `node_modules`, absolute home paths, and Cursor state.
3. Implement dry-run and apply modes honoring `PI_CODING_AGENT_DIR`.
4. Merge only owned settings keys; preserve existing auth/providers and unrelated resources.
5. Install pinned packages, repository hooks, and package resources.
6. Run isolated-home bootstrap and fresh Pi RPC discovery; require singleton commands and expected agent/skill counts.
7. Run doctor against the actual global install and prove it matches the Desktop package.
8. After proof, delete user-level `~/.cursor`; do not touch unrelated repository `.cursor` directories.

## Task 7: Two-expert prompt-writing Agent Skill

**Files:**

- Create: `agents/content/prompt-engineering-expert.md`
- Create: `agents/content/domain-genius.md`
- Create: `skills/prompt-writing-council/SKILL.md`
- Create: `skills/prompt-writing-council/references/output-contract.md`
- Create: `prompts/write-gold-prompt.md`
- Create: `test/prompt-writing-skill.test.mts`

**Steps:**

1. Add failing frontmatter/discovery tests for both agents and the skill.
2. Define the domain-genius expertise profile contract: field, subdomains, principles, evidence needs, risks, assumptions, evaluation rubric, and missing decisions.
3. Define the prompt-engineer contract: goal, audience, context, authority, constraints, process, tool use, output schema, verification, and failure behavior.
4. Require independent first pass, bounded mutual critique, and parent synthesis.
5. Add an explicit prompt template and examples for code, research, strategy, and creative tasks.
6. Validate the skill with Pi’s skill validator and runtime discovery.

## Task 8: Parent integration and release metadata

**Files:**

- Modify: `package.json` and `package-lock.json`
- Modify: `README.md`, `CHANGELOG.md`, `docs/RUNTIME_CONTROLLER.md`
- Modify/generated: `CATALOG.md`, `catalog.json`, `SOURCE_AUDIT.json`, `VALIDATION_REPORT.md`, `SHA256SUMS`

**Steps:**

1. Review each worktree handoff and patch. Reject changes outside lane ownership.
2. Integrate one lane at a time into the parent checkout; run focused tests after each.
3. Add the Git-safety extension to the package manifest and `portable/`/`.githooks/` to package files.
4. Bump version to `4.2.0` and regenerate lockfile.
5. Regenerate catalogs/reports/checksums only after the final source revision.
6. Confirm no lane worktree is dirty or still owned before cleanup.

## Task 9: Independent review and full verification

**Checks:**

```bash
npm test
npm pack --dry-run --json
git diff --check
gitleaks detect --source . --no-git --redact --exit-code 1
```

Additional checks:

- LSP diagnostics for every changed TypeScript/JavaScript file.
- Pi Lens project scan from the repository root.
- Fresh reviewers for correctness, model/failure semantics, security/Git safety, portability, prompt quality, and simplicity.
- Focused fix worker for accepted findings, followed by re-review.
- Isolated `PI_CODING_AGENT_DIR` bootstrap and RPC command discovery.
- Installed global package `npm test` after final sync.

Expected: all tests pass, zero discovery collisions, no packaged forbidden files/secrets, no must-fix review findings.

## Task 10: Publish and reconcile

**Steps:**

1. Commit release changes to local `main`.
2. Push normally to `TradeWithCash2025/Pi-Agent-setup` `origin/main`; never force.
3. Tag `v4.2.0` if the final manifest uses that immutable release reference.
4. Pin global settings to the exact `git rev-parse HEAD` value and run `pi update --extensions`.
5. Re-run global RPC discovery and installed-package validation.
6. Create a new non-conflicting branch in `https://github.com/ymek/pi-daedalus` (default name `pi-engineering-stack-elite-v4.2`) from that repository’s remote state, then commit/push the v4 package content without force and without modifying its default branch.
7. Verify the destination branch tree matches the released package tree, accounting only for destination-repository metadata required to preserve its history.
8. Close the mission and mark the `/goal` state achieved only after all evidence passes.
