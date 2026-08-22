---
description: Run a resumable multi-cycle objective with one goal-state owner and pi-subagents as the worker kernel.
---

Run `$ARGUMENTS` in `goal` mode. The imported goal skill owns lifecycle state, checkpoints, stall detection, retry budget, and termination criteria. It must not create a competing subagent or worktree engine. Every worker is launched through `pi-subagents` with mission disabled and explicit skills. Persist the task contract, cycle result, aggregate diff hash, open defects, and next action. Stop on completion, hard blocker, repeated unchanged failure, exhausted budget, or required approval. Before declaring completion, run aggregate watchdog and `double-check`.
