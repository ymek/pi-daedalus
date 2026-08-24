---
description: Explicitly request runtime-controlled worktree isolation for a broad/risky task or parallel writer lanes.
---

The user invoked the explicit worktree command. Start `/engineer-team $ARGUMENTS`, record `workspaceReason: explicit-user-request`, and select `isolated-worktree` for one writer or `worktree-per-writer` only for disjoint parallel writer lanes. Before mutation, publish exact lane ownership and isolation paths; use `/subagents-fleet` plus native run/handoff receipts as the team board. Read-only lanes remain shared. The Pi-native engineering controller owns continuation, and the parent-appointed integrator owns serial integration. When all gates pass, clean only task-created, clean, merged, unowned worktrees and branches; preserve and report every dirty, active, divergent, unmerged, or owner-unknown resource.
