---
description: Reproduce and localize a defect read-only, then assign one bounded repair and fresh verification.
---

Run `$ARGUMENTS` in `debug` mode. First launch `software-debugger` in fresh read-only context. Do not assign a writer until the defect brief establishes a reproducible symptom, evidence-backed root cause, minimal repair boundary, and regression tests. Then use exactly one appropriate writer, preferably in an isolated worktree for medium-or-higher risk. Require fresh verification, aggregate watchdog when integration surfaces changed, and final `double-check`.
