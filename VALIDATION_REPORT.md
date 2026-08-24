# Validation Report — lean-runtime repair candidate

## Scope and release status

This report covers the post-`v4.4.0` branch-publication candidate prepared on `repair/lean-runtime-20260824`. The immutable `v4.4.0` tag is unchanged. Branch publication was explicitly authorized and requires fresh remote-ref verification after push.

The candidate targets the global repetition, unnecessary-agent, provider-failure, Git-safety, Pi Lens, Developer Board, package-divergence, and stale-runtime-state findings from the August 24 audit.

## Final automated evidence

- Root unit/integration suite: **195/195 passed**.
- Full `npm test`: passed, including every static/runtime/package/checksum gate.
- Agent discovery: **45/45** unique agents with complete descriptions, explicit authority, foreground defaults, no routine progress wakes, scoped context, and no ambient web tools.
- Static policy evaluations: **32/32 passed**.
- Controller static invariants: **18/18 passed**.
- Isolated package RPC: **83 commands**, **33 required singleton commands**, zero duplicates, zero load failures.
- Live global RPC from the canonical local package: **88 commands**, **78 package-provenance commands**, zero duplicates, zero load diagnostics.
- Developer Board lifecycle stress: **100/100 consecutive runs passed**.
- Clean-install acceptance (`npm run test:clean-install`): fresh `npm ci`, full test suite, packed npm install, dependency-boundary checks, and packed Pi RPC all passed; packed artifact size was approximately **42.2 MB**.
- Package graph: **five nested Pi packages**, **138 payload packages**, no Git dependency, no nested Pi core in the production graph, and zero npm audit vulnerabilities at validation time.
- Generated catalog, personal inventory, and **282-file** `SHA256SUMS`: current.
- Immutable release topology: passed after binding `v4.3.1-work-safe` to its matching `v4.3.1` personal delta baseline; both published lock hashes match the manifest.
- `git diff --check`: passed.
- Portable doctor against the live global profile: zero failures and provenance `<local-candidate>`.

## Runtime behavior proved

### One bounded completion authority

- `/develop`, plain `/engineer <task>`, and `/goal` enter the same canonical state machine; the compatibility controller requires an explicit mode, and `/develop queued` atomically promotes only dependency-ready tracked tasks and never creates a background scheduler.
- Repository-root goal state, adoption, migration hooks, and their obsolete tests are absent; only session-scoped state can own work.
- When Pi starts from `$HOME`, a validated `defaultWorkspace` selects the intended Git root, while an actual Git cwd always takes precedence.
- One active session-owned goal may own a repository at a time.
- A foreign repository goal blocks a controller start.
- Goal/controller settled-leaf delivery is idempotent.
- One evidence-free settled increment blocks immediately instead of generating another turn.
- Goal kickoff no longer duplicates the authoritative directive in both user and system context.
- Prompt council is optional and skipped for ordinary work; final-only review is the default.
- The final stage automatically expands the dedicated `double-check` skill. Direct bypass is rejected; a confirmed repair invalidates task proof and returns through execution proof, validation, and independent review, with a three-clean-review-round cap.
- Current-revision checklist evidence is required at execution, validation, and atomic achievement boundaries.
- Status questions, corrections, extension notices, and ordinary messages do not become additive tasks.

### Bounded subagents and wakeups

- `asyncByDefault=false`, top-level forced async is off, and all 45 agent definitions declare foreground execution.
- Limits are 12 spawns/session, six spawns/run, two active async runs/session, and concurrency two.
- Missions and scheduled runs are disabled.
- Child extension inheritance is empty.
- Routine progress uses one native event channel; successful async completion is batched once; only actionable failure/attention can wake the parent.
- Parent model rotation is off by default. Transient failover remains enabled independently.

### Models and providers

- Parent default: `openai-codex/gpt-5.6-terra`, medium thinking, SSE.
- Automatic pools and fallbacks use GPT-5.6 Terra/Sol/Luna only.
- Kimi, Kilo, Cline, ox-alpha, pi-free, and Pi Black are absent from the default/fallback runtime graph.
- Explicit per-run model, thinking, context, and control choices remain authoritative.

### Tool and repository safety

- Goal mutation gates cover edit/write/patch, AST replacement, LSP rename/execute-command apply, and unscoped context/UI execution tools.
- Controller read-only/planning tests cover Bash, AST replacement, LSP navigation versus rename, and unscoped execution.
- Task-owned path checks reject out-of-scope and symlink-escape writes.
- Git safety allows literal search text such as `rg git` while retaining fail-closed shell-composed protected push/cleanup handling.
- Existing dirty work was preserved. The candidate is committed for authorized branch publication; immutable release tags were not moved or replaced.

### Pi Lens, Hermes, and UI lifecycle

- Pi Lens starts in quick/lazy mode, skips slow probes/scans/preinstall, and reports LSP as disabled by opt-in policy.
- Hermes review, compact/shutdown flush, correction detection, failure injection, consolidation, warnings, and standing instructions are disabled by default.
- Developer Board startup rejection and exact-overlay-handle cleanup paths are covered and stress-stable.
- Wide TUI sessions mount exactly one passive full-height right dashboard. Mission Control tracks task proof, branches/worktrees, durable queue depth, and ownership; Agent Comms tracks labeled lifecycle percentages, supervisor communication, handoffs, failures, and bounded notifications.
- Theme-native colors, progress rails, and the pulse frame advance only on real state events—without timers, polling, or model wakeups.
- Enter and Ctrl+Shift+Enter submit input; Shift+Enter and Ctrl+J remain multiline newline. Bootstrap and doctor reconcile the exact portable keybindings.

## Live profile reconciliation

The canonical development checkout is:

```text
/Users/jacobfox/Developer/Pi-Agent-setup
```

Global settings load its production-only, lockfile-backed runtime snapshot (no development Pi-core copy) at:

```text
/Users/jacobfox/.pi/agent/local-packages/lean-runtime/node_modules/pi-developer-packages
```

Both locations are outside Pi's mutable Git cache as source-control authorities; the runtime snapshot is generated from the canonical checkout and is not a second development repository. Portable doctor verifies the reconciled settings, subagent limits, Pi Lens profile, Hermes profile, and model-failover preferences. Authentication and unrelated settings were not copied into the package or backup.

Obsolete repository-root goal files were permanently removed under explicit operator instruction. Ralph loops, missions, child-run directories, old session files, Hermes recovery debris, Pi Lens logs/indexes, stale npm/package caches, provider clones, and unrelated obsolete source trees remain in the timestamped repair archive. The current conversation session and canonical Hermes memory remained live.

## Remaining publication boundary

The repaired runtime is active for new Pi processes through the local package source. Publishing a new immutable Git tag remains a separate external action requiring explicit review and push authority. Until then, do not replace the local package with the older `v4.4.0` tag.
