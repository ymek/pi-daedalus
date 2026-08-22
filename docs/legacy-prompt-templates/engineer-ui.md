---
description: Run UI specification as a sealed phase, then implement and validate from a typed handoff.
---

Run `$ARGUMENTS` in `ui` mode. Use `pi-ui-workflow` only for the sealed discovery/specification phase. Require output conforming to `schemas/ui-handoff.schema.json`. Then assign implementation to `pi-frontend-create` or `software-frontend-engineer` in one owned writer lane. Validate rendered states and interactions with `pi-chrome` in a restricted test profile, plus accessibility, responsive breakpoints, type/lint/test/build gates, fresh acceptance, aggregate watchdog, and final `double-check`. Do not nest the UI workflow inside a general swarm.
