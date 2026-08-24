---
name: harden-pi-package-runtime
description: Audit and ship a Pi package whose agents, skills, extensions, commands, and installed global copy must stay collision-free and runtime-valid.
disable-model-invocation: true
---

# Harden a Pi package runtime

## When to use

Use when changing a Pi package that is also installed globally, especially when it contributes pi-subagents definitions, lifecycle extensions, skills, or prompt commands.

## Procedure

1. Inventory global top-level resources and package-owned resources separately; keep auth, sessions, caches, databases, and machine settings out of the repository.
2. Run distinct read-only audit angles when the surface is broad: global runtime, package discovery/frontmatter, command/worktree authority, and release synchronization.
3. Validate pi-subagents definitions with its actual frontmatter semantics: indent block-list items, use folded descriptions, and encode object-valued fields such as `turnBudget` as inline JSON.
4. Make one canonical owner for each command and Agent Skill. Test a fresh Pi RPC process and require one registration per command with no collision diagnostics.
5. Use executable extension tests for lifecycle state, continuation idempotency, interruption, budgets, source invalidation, UI modes, and terminal gates; do not rely on static string-presence tests alone.
6. Use the shared workspace for one writer and read-only fanout. Create worktrees only for disjoint parallel writers, recorded risk isolation, or explicit user request.
7. Run `npm test`, package-content inspection, `git diff --check`, secret scanning, LSP/Pi Lens checks, and an isolated Pi RPC smoke test before committing.
8. Push the verified commit normally, pin the installed Git package to the exact value returned by `git rev-parse HEAD`, reconcile with `pi update --extensions`, remove superseded top-level copies, and verify the installed package again.

## Pitfalls

- Renaming a directory under `~/.agents` does not disable legacy ancestor discovery; move obsolete resources outside discovery or delete them.
- Valid generic YAML can still be invalid for pi-subagents' frontmatter parser. Test the real parsed tools, aliases, descriptions, and object fields.
- Pi package filters may hide a collision locally while leaving the package broken for fresh installs.
- Fallback models are not load balancing; random routing must respect explicit choices, authentication, availability, role pools, and context mode.
- Lifecycle events may be replayed. Persist a session-leaf idempotency marker before queueing continuation and roll it back if queueing fails.
- Checksums must exclude runtime state and be regenerated after the final source revision, then the full validation command must run on that exact revision.

## Verification

1. Pi RPC `get_commands` reports exactly one owner for every critical command and no duplicates.
2. pi-subagents discovery reports the expected package agent count, complete descriptions, and the expected tool/alias lists.
3. The Desktop checkout, `origin/main`, and installed global Git package resolve to the same exact commit.
4. The installed package's `npm test` passes and global settings pin the package to that verified commit.
