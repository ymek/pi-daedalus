# Pi Global Package/Runtime Hardening Implementation Plan

> **REQUIRED SUB-SKILL:** Use the executing-plans skill to implement this plan task-by-task.

**Goal:** Repair every confirmed in-scope correctness, authority, security, privacy, discovery, installation, and validation defect in the package-owned Pi global runtime while preserving the pre-existing dirty work.

**Architecture:** Keep one serial writer in the canonical shared checkout because the repository started dirty. Harden trust boundaries first, then package/runtime discovery, then installer and Hermes privacy behavior; each milestone starts with failing regression tests, applies the smallest coherent repair, and receives fresh independent review before aggregate validation.

**Tech Stack:** TypeScript/ESM Pi extensions, Node.js scripts and test runner, TypeBox/StringEnum schemas, Pi 0.84.2 extension/RPC APIs, pi-subagents 0.55.0, JSON schemas/manifests, Git.

---

## Baseline and boundaries

- Repository: `<repo-root>`
- Baseline commit: `74e271d47730330b9920f969c3cd8c8caee0ba4a`
- Pre-existing dirty patch: `<temporary-dir>/pi-audit-preexisting-74e271d.patch`
- Pre-existing patch SHA-256: `63892ca2d17132865593a58b348f74d0b291b0e48bdb602f3d4e770bfa1f0724`
- Task contract: `<temporary-dir>/pi-package-runtime-audit-contract.json`
- Do not reset, stash, clean, stage, commit, push, publish, install, or mutate `~/.pi/agent/settings.json`, auth, trust, sessions, caches, or databases.
- The release source cannot be pinned to the final repair commit until that commit exists. Improve validation/provenance now, but leave publication/ref movement as an explicitly blocked external release step.

## Task 1: Authenticate Conductor receipts and terminal ordering

**Files:**
- Modify: `extensions/conductor/index.ts`
- Modify: `extensions/conductor/lane-reducer.ts` only if transition output is needed
- Test: `test/conductor.test.mts`
- Test: `test/goal-gate.test.mts`

**Steps:**
1. Add a failing test proving caller-supplied `lane_event` started/terminal IDs cannot satisfy any native-run goal gate.
2. Add a failing test for native failure followed by stale success; no complete receipt may be emitted or appended.
3. Remove trusted receipt emission from agent-callable lane events.
4. Reduce/validate trusted native completion before emitting a receipt; emit only for matching lanes whose transition succeeded.
5. Preserve same-turn genuine native receipt behavior and failure revocation.
6. Run focused Conductor and goal-gate tests.

## Task 2: Close paused-goal and mutation-scope bypasses

**Files:**
- Modify: `extensions/goal/index.ts`
- Test: `test/goal-extension.test.mts`
- Test: `test/goal-gate.test.mts`

**Steps:**
1. Add failing tests that paused goals reject phase/completion gates and all source mutation tools.
2. Persist a source fingerprint when pausing; on resume, detect external changes, increment `source_revision`, and invalidate validation/review/double-check evidence.
3. Reject symlinked mutation/artifact paths whose canonical location escapes the workspace or artifact root.
4. Block inline interpreters/shell wrappers and other non-verifiable Bash mutation paths during active goal execution; retain only argument-aware inspection, declared build/test commands, and the already-scoped package install exception.
5. Add symlink, inline-interpreter, pause/resume, and stale-evidence tests.
6. Run focused goal tests.

## Task 3: Harden controller and Git command classification

**Files:**
- Modify: `extensions/engineering-controller/index.ts`
- Modify: `extensions/git-safety/policy.ts`
- Test: `test/controller.test.mts`
- Test: `test/git-safety.test.mts`

**Steps:**
1. Add failing audit/pre-plan tests for `git branch -d/-D/-m/-M`, tag deletion/creation/force, and ambiguous option forms.
2. Replace subcommand-only inspection checks with argument-aware branch/tag/remote allowlists.
3. Add a busy-controller test; `/engineer*` must queue a follow-up rather than call `sendUserMessage` without `deliverAs` while streaming.
4. Add indirect inline interpreter/process-spawn Git cases and fail closed where the wrapper cannot be proven safe.
5. Preserve ordinary read-only Git status/diff/log/show/rev-parse/ls-files/branch-list/tag-list/remote-list behavior.
6. Run focused controller and Git-safety tests.

## Task 4: Fix command, schema, alias, and RPC compatibility

**Files:**
- Modify: `extensions/conductor/index.ts`
- Modify: `extensions/goal/index.ts`
- Modify: `extensions/engineering-controller/index.ts`
- Modify: `extensions/developer-board/index.ts`
- Modify: `agents/software/software-implementer.md`
- Modify: `packages/pi-hermes-memory/src/handlers/skills-command.ts`
- Modify: `packages/pi-hermes-memory/src/tools/memory-tool.ts`
- Modify: `package.json`
- Modify: `package-lock.json` if peer metadata changes it
- Modify tests under `test/`

**Steps:**
1. Add schema tests requiring Google-compatible `enum` serialization rather than literal-union `anyOf` shapes.
2. Replace package-owned string literal unions with `StringEnum` from `@earendil-works/pi-ai`.
3. Declare required Pi host peers `@earendil-works/pi-ai` and `@earendil-works/pi-tui` and keep Pi core packages unbundled.
4. Remove the ambiguous `implementer` alias from `software-implementer`; add builtin-plus-package alias resolution coverage.
5. Use a collision-resistant request ID for `/developer-queue` command enqueues.
6. Make `/memory-skills` use text fallback in RPC/JSON/print and custom UI only in TUI.
7. Ensure every custom-tool guideline names its tool explicitly.
8. Expand isolated Pi RPC validation to assert every package-owned extension command and required prompt/skill command is present exactly once.
9. Run focused command/discovery/RPC tests.

## Task 5: Repair portable installer, doctor, and release metadata validation

**Files:**
- Modify: `scripts/bootstrap-pi.mjs`
- Modify: `scripts/doctor-portable.mjs`
- Modify: `extensions/setup-reconciler/index.ts`
- Modify: `scripts/test-portable-runtime.mjs`
- Modify: `scripts/validate-package.mjs` and/or release validation scripts
- Modify: `portable/release-manifest.json`
- Modify tests: `test/portable-bootstrap.test.mts`, `test/setup-reconciler.test.mts`, package/release tests

**Steps:**
1. Add failing doctor test where settings advertise the package but the managed checkout is absent; doctor must fail instead of validating the source checkout.
2. Validate managed package identity/version/resources and, when an immutable expected ref is available, its commit.
3. Fail closed on symlinked `settings.json` rather than replacing the link.
4. Make package install/reconciliation transactional: a failed update must not promote misleading settings state; preserve prior settings or emit a durable pending/failure receipt that doctor rejects.
5. Retry setup reconciliation after transient failure; deduplicate only successful/in-flight runs.
6. Correct the personal release lock hash to the actual v4.4.0/HEAD lock bytes and enforce release-manifest-to-lock consistency.
7. Add release topology validation to checked validation where it can run deterministically; keep remote publication checks explicit and non-mutating.
8. Expand portable RPC expected-command coverage.
9. Run focused portable/setup/release tests.

## Task 6: Harden Hermes privacy, permissions, and child extension loading

**Files:**
- Modify package-owned Hermes files under `packages/pi-hermes-memory/src/`
- Test under `packages/pi-hermes-memory/test/` or root `test/` according to existing conventions
- Update privacy/config documentation where behavior changes

**Steps:**
1. Add umask-022 tests proving memory roots are `0700` and Markdown/SQLite/temp/recovery files are `0600`.
2. Centralize secure directory/file creation and safely repair package-owned existing permissions where supported.
3. Bind `session_search` to the current canonical project by default; require explicit confirmed cross-project scope rather than an omitted project wildcard.
4. Default automatic background LLM review to disabled until explicit opt-in; document data categories and provider routing.
5. Replace generic `*-auth-adapter` package discovery with explicit/version-pinned approved adapter sources plus explicit configured allowlists; canonicalize and constrain paths.
6. Add runtime-level command/tool tests for malformed input, isolation, cancellation/failure, concurrent writes, project switching, and shutdown flush where practical.
7. Run focused Hermes tests and privacy inventory validation.

## Task 7: Regenerate and validate exact final bytes

**Files:**
- Regenerate: `catalog.json`, `CATALOG.md`, portable inventories/manifests as applicable, `SOURCE_AUDIT.json`, `SHA256SUMS`
- Update: `README.md`, `CHANGELOG.md`, `VALIDATION_REPORT.md` when behavior/evidence changes

**Steps:**
1. Run focused tests after every source change.
2. Run `npm run generate:catalog`, `npm run generate:inventory`, and `npm run generate:checksums` only after source stabilizes.
3. Run LSP diagnostics before builds and Pi Lens diagnostics on all edited files.
4. Run `npm run test:unit`, `npm run validate:all`, `npm test`, and `git diff --check` on the exact final tree.
5. Run isolated Pi RPC and portable-runtime smoke tests and inspect command provenance/duplicates.
6. Run secret/privacy checks and package-content inspection.
7. Compute the final diff hash and compare the task-owned additions against the preserved baseline patch.

## Task 8: Independent review and final convergence

**Steps:**
1. Commission fresh correctness/regression, QA, security/privacy, release/runtime, and Pi API compatibility reviews.
2. Disposition every finding as fixed, invalid/stale, deferred external release work, or decision-required.
3. Send confirmed defects to one serial fix writer and rerun affected tests.
4. Repeat focused review after material repairs.
5. Perform the parent-owned double-check against the task contract and exact final evidence.
6. Report the immutable release-pin/publication step as blocked until an approved final commit/ref exists; do not commit, push, publish, or alter global settings automatically.
