---
name: worktree-orchestration
description: Safe single-writer and parallel-writer Git worktree protocol with disjoint ownership, serial integration, conflict handling, evidence refresh, and cleanup controls.
disable-model-invocation: true
---

# Worktree Orchestration

Use worktrees as an isolation mechanism, not as an orchestration engine.

## Valid patterns

### Isolated single writer

Use for a risky or broad change, a dirty primary worktree, or a task that should be abandoned cleanly. One writer receives one worktree and one lane contract. A fresh reviewer inspects the lane before serial integration.

### Parallel writer lanes

Use only when the task graph has two or more independent implementation slices. Each writer receives:

- a unique branch and worktree,
- an immutable baseline SHA,
- explicit owned and forbidden paths,
- dependencies and shared-contract owner,
- lane-specific acceptance criteria and commands,
- a prohibition on nested delegation and scope expansion.

Read-only discovery agents do not need writer worktrees unless test isolation requires them.

## Integration

`software-worktree-integrator` is the only merger. It verifies lane provenance and acceptance, applies lanes in dependency order, handles one conflict at a time, runs affected checks after each lane, then runs aggregate checks. It rejects scope drift rather than normalizing it into the merge.

## Cleanup

Do not remove worktrees, delete branches, or discard commits until the aggregate diff has passed the watchdog and final double-check and the parent has recorded provenance. Clean only resources created by the active task.
