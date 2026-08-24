# Pi Engineering Stack v4.2 Design

**Status:** Parent-approved from the user’s completion contract and bounded two-pass council
**Repository:** `~/Desktop/pi-engineering-stack-elite-v4`
**Baseline:** `f93ae8a24e25827417d0703deb98ab6e0a00493a`

## Problem and verified starting point

The prior five-task release is complete and re-verified: the Desktop checkout, installed global package, and `origin/main` all resolve to `f93ae8a24e25827417d0703deb98ab6e0a00493a`; all 24 unit tests and package/runtime validators pass; Pi RPC reports one `/goal`, one `/skill:goal`, and no duplicate commands. A post-commit Pi formatter pass was token-equivalent except for the intentional checksum-generator fix that now excludes `.pi/` goal state. The current global setup is therefore a clean base rather than an unresolved partial migration.

The expanded requirement adds five product capabilities: trustworthy auto-model selection and failover, system-visible approval mode, native team coordination, enforceable Git/worktree safety, and complete portable reproduction. It also requires a two-expert prompt-writing workflow and deletion of obsolete user-level Cursor state.

The reported duplicate symptom has one concrete package-level hazard even though command discovery is currently unique: both the goal extension and engineering controller independently consume `agent_settled` and can queue follow-ups. Replayed `agent_settled` delivery can also advance either loop more than once because neither continuation is keyed durably to the settled session leaf. The session that received this request contains a raw `/skill:goal …` entry immediately before compaction and an expanded `<skill name="goal">…` user entry after compaction. That is not an exact duplicate entry, but it can duplicate directive semantics. The package will fix its own continuation idempotency and add a regression detector; it will not patch Pi core or suppress messages merely because their text is similar.

## Alternatives considered

### A. One monolithic “elite runtime” extension

A single extension could own model selection, approval, Git guards, collaboration state, goal continuation, and controller gates. This makes cross-feature state easy but creates a large privilege boundary, duplicates `pi-subagents`, and makes failure isolation and testing harder. Rejected.

### B. Thin Pi-native extensions with shared deterministic policy modules — selected

Keep the existing goal, controller, and model-router extensions. Add narrowly scoped shared modules for continuation identity and runtime preferences, plus one Git-safety extension. Treat `/subagents-fleet`, missions, lifecycle receipts, managed worktrees, and native supervisor messaging as the team board and communication system. Package skills and commands teach the orchestrator to use those primitives. This is the lightest design that satisfies the request without patching Pi or creating a competing bus.

### C. Patch Pi core or register a fake `system/auto-choose` provider

A synthetic `/model` entry would need to proxy unrelated providers, auth, streaming, tool semantics, context windows, retry behavior, and usage accounting. Core patches would also be non-portable and contrary to Pi’s extension guidance. Rejected. `/model` continues selecting real models; `/model-auto` controls an extension-owned auto policy.

## Architecture

### 1. Continuation arbiter and duplicate suppression

Create `extensions/shared/continuation.ts` with deterministic helpers for session leaf identity and active-goal detection. Goal state gains `last_continuation_leaf`. The controller state gains `lastSettledLeaf`. A settled leaf may advance each state machine at most once, including after extension reload.

Goal is the continuation owner whenever an active, session-matching goal state exists. The controller still records progress and refreshes status but does not enqueue a second turn. Without an active goal, the controller remains autonomous. Queue failure rolls back the durable continuation marker.

A runtime regression test loads goal and controller together, activates both, emits duplicate `agent_settled` events for the same leaf, and proves exactly one follow-up. A session-history detector reports raw-skill/expanded-skill semantic duplication without deleting content by text hash.

### 2. Parent auto-model mode and specialist routing

Extend `subagent-model-randomizer` into one model-routing extension with two independent policies:

- **Parent mode:** `/model-auto on|off|next|status`; default off; persistent footer `model:auto …`; selecting a real model through `/model` disables parent auto mode. When enabled, choose at `medium` from the available/authenticated intersection of:
  - `openai-codex/gpt-5.6-sol`
  - `kimi-coding/k3`
  - `cline/stealth/ox-alpha`
  - `kilo/stealth/ox-alpha`
- **Subagent mode:** preserve explicit per-run models. Otherwise select the primary from the role pool. Pi-subagents 0.55 does not support per-run fallback fields, so automatic child failover remains in the supported `agentOverrides.<role>.fallbackModels` configuration reproduced by the portable settings template.

Selection uses a cryptographically shuffled bag: every currently available candidate appears once per cycle in random order. This remains random while preventing long provider streaks that look biased. Availability preflight uses registry membership plus auth resolution; failed candidates are quarantined for the session with bounded expiry. HTTP/auth/retryable failures select a remaining candidate before Pi’s next retry when lifecycle timing permits. The extension never replays a completed parent turn, never retries ordinary task failure, and never changes an explicit model choice.

Fresh/fork/profile context remains owned by agent definitions and explicit launch config. Tests assert the intended context for every package agent and that model routing does not rewrite context.

### 3. Approval mode

Integrate approval mode into `engineering-controller`; do not create another controller. Register:

- `/approval-mode on|off|status`
- `Alt+Shift+Tab`
- footer status `approval:AUTO` or `approval:MANUAL`

Default is manual/off. State is stored in a small validated package preference file under Pi’s configured agent directory, never in the repository or auth storage. Session state is restored on reload. When auto is on, every controller-owned command accepts `plan_ready` without a confirm dialog. A `before_agent_start` policy message tells non-controller commands that plans are pre-approved to proceed, but it does not bypass tool or safety gates. Manual mode preserves existing confirmation behavior. Audit/read-only mode is never converted into mutation authority.

### 4. Native team board and ownership

The authoritative board is Pi’s existing `/subagents-fleet`, backed by mission state, run receipts, managed worktree handoffs, and `contact_supervisor`/`subagent_supervisor`. No package event bus or duplicate assignment database will be added.

Enhance `elite-engineering-harness`, `specialist-routing`, and worktree orchestration to require a lane board before multiple writers:

`Lane | repo/cwd | decision | exact file ownership | isolation | authority | gate | handoff | why independent`

After adversarial review, the package adopts the safer enforceable rule: every parallel writer receives a managed worktree, even with declared disjoint files. Exact ownership remains mandatory because worktrees do not prevent integration conflicts. The parent remains sole integrator. `/subagents-fleet` is the board; native supervisor asks and progress updates are the communication channel.

### 5. Git and worktree safety

Add `extensions/git-safety/index.ts`. Its `tool_call` guard applies even outside controlled engineering tasks. It blocks force/mirror/delete pushes to `origin/main`, destructive local operations on checked-out `main`, and ambiguous destructive commands that cannot prove their target. Normal fast-forward `git push origin main` remains possible.

Add repository hooks under `.githooks/`:

- `pre-commit`: staged diff whitespace, forbidden portable-path/secret checks, and generated-artifact freshness.
- `pre-push`: for `refs/heads/main`, reject deletion and require remote SHA to be an ancestor of the local SHA; run the release validation gate before the protected push.

The bootstrap installs repository-local `core.hooksPath`; it does not overwrite a user’s global Git hook policy. Server-side branch protection is inspected and enabled only when GitHub permissions and repository policy permit it; client hooks are defense in depth, not the sole authority.

Managed pi-subagents worktrees remain authoritative. Cleanup occurs only after a durable handoff, no active owner, clean worktree, successful integration, and validation. Dirty or divergent trees are preserved. Temporary merged branches are deleted only after those checks. No stash is created automatically because stashes hide ownership; unresolved work is preserved in its worktree and surfaced on the lane board.

### 6. Portable setup

Create `portable/` as an allowlisted declarative snapshot:

- exact Pi version compatibility
- pinned npm/git package sources
- sanitized settings template
- model-routing and subagent policy
- bootstrap and doctor scripts
- Git hook installation
- migration/removal checks

Do not copy `auth.json`, sessions, caches, databases, installed packages, logs, environment variables, or machine paths. The bootstrap honors `PI_CODING_AGENT_DIR`, installs package sources, merges only owned settings keys, and supports dry-run. An isolated temporary Pi home must discover the same commands, agents, skills, and extensions with no collisions.

The user-level `~/.cursor` contains old goal commands/hooks/skills plus Cursor application data. The active goal implementation already exists in this Pi package. After isolated Pi verification, delete that user-level directory exactly as requested. Do not remove `.cursor` directories inside unrelated repositories.

### 7. Prompt-writing council

Add package agents `prompt-engineering-expert` and `domain-genius`, plus `skills/prompt-writing-council/SKILL.md` and `/write-gold-prompt` prompt template. The domain genius first identifies the requested field, expertise profile, governing knowledge, assumptions, risks, evaluation criteria, and missing information. The prompt engineer drafts the instruction architecture. Each then critiques the other’s artifact through a bounded second pass. The parent synthesizes one final prompt and preserves unresolved assumptions. The skill uses native `workflowScript`; it does not permit nested uncontrolled swarms.

## Error handling and boundaries

- Model availability failure degrades through authenticated candidates and reports exhaustion; it never silently picks outside the configured pool.
- Parent model failover does not replay side-effectful completed turns.
- Explicit model and context choices always win.
- Auto approval never bypasses audit/read-only mode, Git protection, or external-effect authorization.
- Collaboration state is evidence, not merge authority.
- Git safety fails closed for ambiguous destructive main-branch commands and open for ordinary inspection.
- Worktree cleanup preserves dirty/divergent work.
- Portable bootstrap is idempotent and never imports credentials.

## Validation contract

Completion requires executable evidence for:

1. one continuation for duplicate settled delivery with goal and controller both active;
2. shuffled-bag balance and deterministic seeded tests across all four parent models;
3. availability/auth filtering, fallback order, quarantine, explicit-choice preservation, and context preservation;
4. `/model-auto`, `/approval-mode`, `Alt+Shift+Tab`, and footer status through an extension harness;
5. auto/manual controller plan behavior and audit-mode invariants;
6. Git command classification plus pre-push fast-forward/deletion scenarios;
7. managed worktree cleanup policy with dirty/active/unmerged preservation;
8. prompt skill/agent discovery and two-pass contract;
9. isolated portable bootstrap with no secrets and singleton Pi RPC discovery;
10. full package tests, LSP, Pi Lens, `git diff --check`, secret scan, pack inspection, installed-global test, and remote tree equivalence.
