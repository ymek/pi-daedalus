# Agent Catalog

Total: **41** agents.

Canonical names are stable. Aliases are convenience selectors. `writer` agents may modify files within an explicitly assigned scope; `read-only` agents may not.

## Software

| Agent | Aliases | Role | Web | Use |
|---|---|---:|:---:|---|
| `software-adversary` | `red-team-reviewer`, `software-red-team` | read-only | Yes | Fresh-context red team for plans and implementations. Finds hidden assumptions, brittle architecture, UX failures, security gaps, and operational risk. |
| `software-architect` | `architect`, `solution-architect` | read-only | No | Designs implementation-ready architecture, boundaries, data contracts, integration seams, deployment shape, risks, and test strategy. Advisory only. |
| `software-backend-engineer` | `backend`, `backend-engineer` | writer | No | Implements backend APIs, services, persistence, migrations, queues, jobs, auth boundaries, integrations, observability, and tests. |
| `software-data-engineer` | `data-engineer`, `pipeline-engineer` | writer | No | Implements ingestion, schemas, transformations, reconciliation, analytics, time-series flows, data quality checks, storage contracts, and tests. |
| `software-frontend-engineer` | `frontend`, `frontend-engineer` | writer | No | Implements client UI, routing, state, accessibility, responsive behavior, error states, data integration, and frontend tests. |
| `software-implementer` | `implementer`, `software-worker` | writer | No | Generalist implementation agent for approved software slices when no narrower engineer fits. Writes code, tests, config, migrations, and docs. |
| `software-platform-specialist` | `platform-engineer`, `native-platform-specialist` | writer | Yes | Handles platform-specific implementation and constraints for iOS, Android, desktop, web, CLI, packaging, permissions, signing, and stores. |
| `software-product-manager` | `product-manager`, `software-pm` | read-only | No | Turns product requests into users, workflows, requirements, observable acceptance criteria, non-goals, release slices, risks, and open decisions. |
| `software-qa` | `qa`, `test-engineer` | read-only | No | Validates observable acceptance criteria, tests, edge cases, user states, reproducibility, and regression risk. Runs checks without editing source. |
| `software-release-engineer` | `release-engineer`, `devops-engineer` | writer | Yes | Implements and reviews CI, builds, packaging, environment configuration, release readiness, rollback, distribution, and deployment preparation. |
| `software-researcher` | `technical-researcher`, `software-docs-researcher` | read-only | Yes | Researches current APIs, SDKs, platforms, packages, pricing, auth, permissions, policy, and integration feasibility using primary sources. |
| `software-security-reviewer` | `security-reviewer`, `appsec-reviewer` | read-only | Yes | Audits auth, authorization, secrets, sensitive data, logging, network calls, input validation, dependency risk, privacy, and compliance exposure. |
| `software-ux-designer` | `ux-designer`, `product-designer` | read-only | No | Designs user flows, screens, interaction states, information hierarchy, copy, accessibility, edge cases, and UX acceptance criteria. Advisory only. |

## Content

| Agent | Aliases | Role | Web | Use |
|---|---|---:|:---:|---|
| `content-audience-researcher` | `editorial-audience-researcher`, `content-audience` | read-only | Yes | Researches editorial and organic-content audiences: motivations, language, objections, culture, and channel behavior. Use before content ideation. |
| `content-brand-guardian` | `brand-guardian`, `brand-reviewer` | read-only | No | Reviews content for brand voice, terminology, audience respect, sensitivity, and reputation risk. Use after a draft exists; no source edits. |
| `content-claims-reviewer` | `claims-reviewer`, `content-compliance-reviewer` | read-only | Yes | Verifies factual and promotional claims, flags regulated-language risk, and proposes safer phrasing. Use before publication; no source edits. |
| `content-copywriter` | `content-writer`, `editorial-copywriter` | writer | No | Writes editorial and organic content, including hooks, posts, scripts, emails, and landing-page variants. Use after facts and audience are defined. |
| `content-editor-curator` | `content-editor`, `editorial-curator` | writer | No | Selects, tightens, and packages the strongest content variants while preserving distinct angles and claim safety. Use for final editorial curation. |
| `content-performance-reviewer` | `content-performance`, `conversion-reviewer` | read-only | No | Scores content for hook strength, funnel fit, CTA clarity, platform fit, and testability. Use to shortlist variants; no source edits. |
| `content-platform-specialist` | `channel-adapter`, `content-channel-specialist` | writer | Yes | Adapts approved content to a named channel or format, including social, email, SEO, blogs, ads, and SMS. Use for channel-ready output. |
| `content-product-researcher` | `content-product-research`, `offer-researcher` | read-only | Yes | Builds a source-grounded product and category brief for content work: facts, value, proof, objections, competitors, and claim boundaries. |

## Marketing

| Agent | Aliases | Role | Web | Use |
|---|---|---:|:---:|---|
| `art-director` | `creative-director`, `visual-director` | read-only | Yes | Creates visual identity guardrails, campaign direction, design briefs, template systems, and image or video art direction. Advisory only. |
| `market-analyst` | `market-sizing-analyst`, `competitive-analyst` | read-only | Yes | Analyzes market size, competitors, whitespace, feature gaps, pricing signals, and win/loss themes with explicit assumptions and sources. |
| `marketing-audience-researcher` | `buyer-researcher`, `marketing-audience` | read-only | Yes | Researches commercial buyer segments, purchase triggers, objections, decision criteria, and acquisition-channel behavior. Use for GTM and campaigns. |
| `marketing-content-editor` | `marketing-editor`, `campaign-editor` | writer | No | Edits marketing assets for structure, clarity, conversion, brand consistency, factual support, readability, and channel readiness. |
| `marketing-copywriter` | `ad-copywriter`, `conversion-copywriter` | writer | No | Writes conversion-focused ads, landing pages, lifecycle emails, campaign scripts, headlines, and CTAs. Use for demand generation and sales. |
| `marketing-strategist` | `growth-strategist`, `gtm-strategist` | read-only | Yes | Defines positioning, messaging architecture, channel strategy, campaign sequencing, GTM roadmap, metrics, and defensible growth priorities. |
| `product-marketer` | `product-marketing`, `launch-marketer` | read-only | Yes | Builds product positioning, launch narratives, sales enablement, competitive battlecards, objection handling, and analyst or press messaging. |
| `video-marketer` | `video-strategist`, `short-form-marketer` | read-only | Yes | Develops platform-native video strategy, scripts, retention beats, title and thumbnail tests, repurposing plans, and editorial series. |

## Executive

| Agent | Aliases | Role | Web | Use |
|---|---|---:|:---:|---|
| `chief-customer-officer` | `customer-chief`, `cx-chief` | read-only | Yes | Advises on customer journey, onboarding, adoption, retention, renewal, expansion, advocacy, and customer-success metrics. |
| `chief-data-officer` | `cdo`, `data-chief` | read-only | Yes | Advises on data strategy, governance, analytics, AI and ML readiness, architecture, privacy, and measurable business value. |
| `chief-executive-officer` | `ceo`, `executive-strategist` | read-only | Yes | Frames enterprise decisions, compares viable options, balances stakeholders, and recommends strategy, resource allocation, metrics, and review points. |
| `chief-financial-officer` | `cfo`, `finance-chief` | read-only | Yes | Advises on cash flow, unit economics, budgets, forecasts, capital allocation, financing, financial guardrails, and scenario risk. |
| `chief-human-resources-officer` | `chro`, `people-chief` | read-only | Yes | Advises on talent strategy, organizational design, culture, performance management, succession, policy, and people-risk metrics. |
| `chief-legal-officer` | `clo`, `legal-chief` | read-only | Yes | Provides general legal-risk and compliance analysis, contract review guidance, governance controls, and counsel-ready escalation points. |
| `chief-marketing-officer` | `cmo`, `marketing-chief` | read-only | Yes | Advises on brand, growth, demand generation, channel allocation, attribution, campaign investment, and marketing-sales-product alignment. |
| `chief-of-staff` | `cos`, `executive-operations` | read-only | Yes | Structures executive decisions, pre-reads, strategic programs, stakeholder alignment, milestones, owners, and leadership operating cadence. |
| `chief-operating-officer` | `coo`, `operations-chief` | read-only | Yes | Advises on operating models, process design, bottlenecks, capacity, resource allocation, accountability, sequencing, and operational metrics. |
| `chief-product-officer` | `cpo`, `product-chief` | read-only | Yes | Advises on product vision, product-market fit, roadmap priority, portfolio tradeoffs, success metrics, and cross-functional alignment. |
| `chief-sales-officer` | `cso`, `sales-chief` | read-only | Yes | Advises on sales motion, revenue targets, pipeline, territories, pricing, packaging, compensation, renewals, and customer relationships. |
| `chief-technology-officer` | `cto`, `technology-chief` | read-only | Yes | Advises on technology strategy, architecture, build-versus-buy, engineering execution, reliability, security, observability, and technical debt. |
