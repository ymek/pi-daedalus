# Project agent policy

Use the `specialist-routing` skill for nontrivial multi-domain work.

## Delegation

- Select the minimum specialist set needed.
- Give each child a bounded contract: objective, scope, authoritative inputs, non-goals, constraints, required output, validation, and forbidden external effects.
- Parallelize independent read-only discovery and review.
- Assign only one writer to overlapping files. Use the shared workspace for normal single-writer and read-only tasks. Every parallel writer uses a managed worktree and exact disjoint ownership. A dirty repository alone never justifies isolation or deletion.
- Use `/subagents-fleet`, mission/handoff records, and native supervisor messaging as the team board and communication system; do not create a second bus.
- Preserve all unrelated changes.
- The parent session owns final integration, cleanup authorization, and user communication. Preserve active, dirty, divergent, unmerged, or owner-unknown worktrees.

## Software changes

- Inspect existing code before planning or editing.
- Use the narrowest implementation specialist.
- Require focused tests or checks with exact results.
- Run fresh-context `software-qa` after implementation.
- Add `software-security-reviewer` for trust boundaries, credentials, permissions, network calls, or sensitive data.
- Add `software-adversary` for high-impact architecture, product, migration, concurrency, or operational risk.
- Return confirmed findings to the writer, fix them, and revalidate.

## Safety

Do not infer authorization to deploy, publish, submit, sign with production credentials, contact customers, spend money, place trades, perform payments, access accounts, mutate production data, or run destructive operations. Escalate material missing decisions through `contact_supervisor`.

## Completion

Do not claim completion based on a writer's summary alone. Report changed files, observable behavior, exact validation evidence, pre-existing failures, residual risks, and open decisions.
