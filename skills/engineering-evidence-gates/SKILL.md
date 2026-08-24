---
name: engineering-evidence-gates
description: Requirement-to-evidence validation protocol for writer lanes and aggregate software changes. Prevents stale tests, self-approval, weakened checks, and unsupported PASS claims.
disable-model-invocation: true
---

# Engineering Evidence Gates

A test result proves only the exact code and environment it covered. Every source change invalidates affected evidence.

## Per-lane gate

A writer returns a handoff conforming to `schemas/handoff.schema.json`. A fresh read-only acceptance agent verifies owned paths, mapped requirements, tests, runtime wiring, docs, and absence of scope drift. The writer never approves its own lane.

## Aggregate gate

After serial integration, compute an aggregate diff hash and run all required aggregate commands. Commission independent QA plus an adversarial watchdog. For high or critical risk, also commission security and architecture review.

## Defect loop

Reviewers return `defect-manifest.schema.json`. The parent assigns each confirmed defect to the original owner or the integrator, never to another overlapping writer. After repair, rerun affected checks and a fresh reviewer. Cap retries and escalate repeated or contradictory failures.

## Forbidden success manufacture

Never pass by deleting or weakening tests, suppressing errors, broadening ignores, reducing type safety, skipping required commands, adding silent fallbacks, or relabeling an unmet requirement as optional.
