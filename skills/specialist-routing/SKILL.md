---
name: specialist-routing
description: Select and orchestrate the minimum Pi subagents needed for software, content, marketing, or executive work while preventing overlapping writes and requiring independent validation.
---

# Specialist routing

Use this skill when a request names a specialist, asks for a team or council, spans multiple disciplines, or benefits from independent implementation and review.

## Core rule

Use the **smallest role set that materially improves correctness**. Do not summon every available agent. The parent session owns task framing, delegation, integration, user communication, and final decisions.

## Before delegation

Create a compact task contract:

- Objective and observable definition of done.
- In-scope files, systems, audiences, channels, or decisions.
- Explicit non-goals.
- Authoritative inputs and sources.
- Constraints, safety boundaries, and forbidden live effects.
- Required output format.
- Validation or evidence requirements.
- Decisions the child must escalate rather than assume.

Include only context needed by that role. Do not dump the whole conversation when a bounded brief is sufficient.

## Agent selection

### Software

Use roles only when their specialty is actually needed:

- `software-product-manager`: ambiguous product behavior, users, release scope, or acceptance criteria.
- `software-researcher`: current APIs, SDKs, policies, platform constraints, pricing, authentication, or package feasibility.
- `software-architect`: cross-component boundaries, data flow, contracts, migrations, reliability, or implementation sequencing.
- `software-ux-designer`: user flow, screen/state inventory, accessibility, and UX acceptance criteria.
- `software-backend-engineer`: APIs, services, persistence, jobs, queues, integrations, auth boundaries.
- `software-frontend-engineer`: client UI, state, routing, accessibility, responsive behavior, data integration.
- `software-data-engineer`: ingestion, schemas, transformation, reconciliation, analytics, time series, data quality.
- `software-platform-specialist`: native/platform-specific constraints, permissions, packaging, signing preparation, stores, desktop, CLI.
- `software-release-engineer`: CI, builds, environment configuration, packaging, rollback, release readiness.
- `software-implementer`: generalist writer only when no narrower implementation specialist fits.
- `software-qa`: independent acceptance, test, edge-case, and regression validation.
- `software-security-reviewer`: independent security, privacy, auth, secrets, and sensitive-data review.
- `software-adversary`: independent broad red team for hidden assumptions, architecture, UX, operations, and second-order failure modes.

Typical sequence:

1. Research, product clarification, UX, or architecture only when needed.
2. One writer per overlapping file set.
3. Fresh-context QA.
4. Security review when the change touches trust boundaries or sensitive data.
5. Adversarial review for material or high-risk changes.
6. Writer fixes confirmed findings; fresh validator rechecks.

### Content

- `content-product-researcher` and `content-audience-researcher` may run in parallel.
- `content-copywriter` drafts editorial or organic assets.
- `content-claims-reviewer`, `content-brand-guardian`, and `content-performance-reviewer` review independently.
- `content-editor-curator` selects and finalizes.
- `content-platform-specialist` adapts approved substance to the target channel.

Do not let channel adaptation silently alter facts, offers, or legal language.

### Marketing

- `market-analyst` and `marketing-audience-researcher` establish market and buyer evidence.
- `marketing-strategist` defines positioning, channels, sequencing, metrics, and experiments.
- `product-marketer` owns launch narrative, enablement, competition, and objections.
- `art-director` owns visual direction.
- `marketing-copywriter` and `video-marketer` produce conversion-oriented assets.
- `marketing-content-editor` performs final commercial editing and readiness review.

Use content roles rather than marketing roles when the primary objective is editorial value rather than acquisition or conversion.

### Executive

Start with `chief-of-staff` when the decision is poorly framed or cross-functional. Add only the functional chiefs whose domains materially affect the decision. Use `chief-executive-officer` for enterprise-level option comparison, not as a substitute for functional evidence.

The parent synthesizes disagreements and preserves minority views. Do not manufacture consensus.

## Parallelism and team communication

Parallelize only independent read-only tasks or writers with disjoint ownership. Read-only lanes use the shared checkout by default. A single writer also uses the shared checkout unless the user explicitly requests isolation or the task contract records a concrete broad/risky isolation reason.

Before multiple writers launch, publish the lane board defined by `elite-engineering-harness`. Every parallel writer uses its own managed worktree; exact disjoint file ownership remains mandatory. Preflight the source checkout first. If dirty work prevents managed worktrees and the user has not authorized a safe checkpoint, retain parallel read-only specialists and use one serial shared-workspace writer.

`/subagents-fleet` is the team board for live runs, assignments, models, context, activity, and steering. Native run receipts and explicit lifecycle handoffs are the durable record; missions and scheduled runs are disabled in the lean default profile. Children use `contact_supervisor` only for blocking decisions or ownership collisions; routine progress stays in the child result and must not wake the parent. The parent uses `subagent_supervisor` to inspect and reply. Do not create a parallel package message bus or copied agent-state database.

Never run multiple writers against overlapping ownership. When ownership is uncertain, stop mutation and escalate; do not guess. Dirty repository state alone does not justify a worktree and must never be discarded or hidden in an automatic stash.

## Context choice

- Prefer `fresh` for research, architecture, product definition, executive analysis, QA, security, claims, brand, and adversarial review.
- Prefer `fork` for an implementation or editing agent that needs the approved conversation context.
- Pass explicit files, decisions, and acceptance criteria even when using forked context.

## Validation and acceptance

A writer's self-report is not independent validation.

For implementation work:

- Require exact commands and results.
- Verify observable acceptance criteria.
- Distinguish pre-existing failures from introduced failures.
- Re-run focused checks after fixes.
- Do not claim complete when required checks were not run; state the gap.

For research or strategy:

- Require source-grounded facts.
- Separate facts, assumptions, and recommendations.
- Include dates or coverage periods for current claims.
- Preserve unresolved disagreement.

## Safety boundaries

No role may infer authorization for production deployment, publication, customer communication, store submission, signing with production credentials, payments, trades, financial transactions, account access, destructive data changes, or other live external effects.

Advisory roles do not mutate files or systems. Writer roles stay within the assigned scope. Use `contact_supervisor` when a material missing decision would expand scope or create an external effect.

## Final integration

The parent session must:

1. Reconcile conflicting findings.
2. Confirm all required outputs and validations.
3. Reject unsupported claims and vague completion statements.
4. Separate completed work, evidence, residual risk, and open decisions.
5. Return one integrated answer rather than concatenating child outputs.

## Elite software-engineering authority

For software implementation, debugging, review, swarm, worktree, goal, or UI work, `elite-engineering-harness` is authoritative. This routing skill may select specialists, but it must not create a competing worker loop, nested swarm, worktree manager, child-specific mission, acceptance policy, or durable memory path. Keep missions disabled for ordinary workflows; enable one only through an explicit user-requested opt-in profile. Keep `inheritSkills: false` by default and add only explicitly required skills.
