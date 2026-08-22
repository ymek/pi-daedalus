# Optimization Report

## Source audit

- Source archive: `agents.zip`
- Archive SHA-256: `3fac5725494c8308024f0d64c7c238ef6cbfb8ce77b6c8cb12d2534ec7a5658e`
- Archive entries: 94
- Agent Markdown definitions read in full: 41
- macOS metadata entries removed: 48
- Directory entries: 5
- Original role-prompt bodies retained verbatim: **yes**
- Output agent count: 41

Per-file source and output hashes are recorded in `SOURCE_AUDIT.json`.

## Correct runtime target

The source frontmatter is already designed for the `pi-subagents` extension: Markdown agent files with YAML metadata such as `systemPromptMode`, `defaultContext`, `turnBudget`, and `acceptanceRole`. Converting the files into ordinary Pi skills would have removed the child-agent runtime behavior. The optimized package therefore exposes `agents/` through:

```json
{
  "pi": {
    "subagents": {
      "agents": ["./agents"]
    }
  }
}
```

One parent-only Pi skill, `specialist-routing`, was added for selection and orchestration.

## Changes made

### 1. Installable package structure

Added:

- `package.json` with Pi resource discovery.
- `skills/specialist-routing/SKILL.md`.
- Six reusable prompt templates.
- `CATALOG.md` and `catalog.json`.
- A copy-ready project `AGENTS.md`.
- Machine-readable source audit and checksums.

### 2. Portable strict tool profiles

Removed nonportable names from default strict allowlists:

- `source_check`
- `symbol_search`
- `module_report`
- `read_symbol`
- `lsp_diagnostics`

Those names require separate registering extensions. A strict `pi-subagents` allowlist fails before the first model turn when a named provider is absent. The optimized defaults use standard Pi tools, `contact_supervisor`, and the documented `pi-web-access` tool set for research agents.

### 3. Actual writer/read-only separation

The source mixed `write` and `edit` tools into several roles labeled read-only. The package now gives mutation tools only to 11 explicit writer roles:

- `content-copywriter`
- `content-editor-curator`
- `content-platform-specialist`
- `marketing-copywriter`
- `marketing-content-editor`
- `software-backend-engineer`
- `software-data-engineer`
- `software-frontend-engineer`
- `software-implementer`
- `software-platform-specialist`
- `software-release-engineer`

All other roles are `acceptanceRole: read-only`.

Read-only software validators retain `bash` only where running tests, scanners, or local inspection is central to the role. Their prompts prohibit file and external-system mutation. This is contractual control, not an OS sandbox.

### 4. Context strategy

- Writers: `defaultContext: fork`.
- Researchers, reviewers, executives, PM, architecture, and UX: `defaultContext: fresh`.
- All agents: `inheritProjectContext: true` and `inheritSkills: true`.
- No hardcoded model or provider.
- `thinking`: `medium` or `high` by role.
- `defaultProgress: true`, asynchronous execution, and retained role-specific time/turn budgets.

### 5. Better routing descriptions and aliases

Every description now states the role's concrete responsibility and intended selection point. Unique aliases make direct invocation shorter without creating ambiguous collisions.

Examples:

- `backend` → `software-backend-engineer`
- `qa` → `software-qa`
- `cto` → `chief-technology-officer`
- `brand-guardian` → `content-brand-guardian`
- `gtm-strategist` → `marketing-strategist`

### 6. Overlap resolution

The most similar source roles were separated explicitly:

- `content-audience-researcher`: editorial, educational, community, and organic-content audiences.
- `marketing-audience-researcher`: commercial buyers, purchase triggers, acquisition, and conversion.
- `content-copywriter`: editorial and organic assets.
- `marketing-copywriter`: conversion, campaign, demand-generation, and sales assets.
- `content-editor-curator`: editorial curation.
- `marketing-content-editor`: commercial and campaign editing.
- `software-adversary`: broad product, architecture, UX, and operational red team.
- `software-security-reviewer`: security, privacy, abuse, auth, secrets, and sensitive data.
- `software-implementer`: generalist fallback, not the default over narrower specialists.

### 7. Stronger child contracts

Every agent now receives an explicit contract covering:

- Instruction and evidence authority.
- Scope boundaries.
- File ownership and parallel-writer conflict.
- Read-only or writer behavior.
- Exact validation reporting.
- Non-fabrication.
- Secret and sensitive-data protection.
- Prohibited live external effects.
- `contact_supervisor` escalation.
- Direct, structured completion output.

The original role-specific instructions follow the common contract in full.

### 8. Parent orchestration

The `specialist-routing` skill defines:

- Minimum-role selection.
- Parallel read-only discovery.
- One writer per overlapping file set.
- Discovery/design → implementation → fresh independent validation.
- Software, content, marketing, and executive role maps.
- Fix-and-revalidate loops.
- Parent ownership of integration and final decisions.
- Explicit external-effect boundaries.

### 9. Reusable prompt templates

Added:

- `/delegate-specialist`
- `/team-software`
- `/audit-software`
- `/team-content`
- `/team-marketing`
- `/council-executive`

They use Pi's argument expansion and avoid hardcoded models or brittle workflow scripts.

## Requirements and limitations

1. `pi-subagents` is required.
2. `pi-web-access` is required for roles marked in `catalog.json`.
3. The package contains no executable extension code.
4. Strict tool allowlists improve determinism but require every listed provider to be installed.
5. Shell access is not a security sandbox. Use containers, path protection, or command controls for stronger enforcement.
6. Executive, legal, financial, HR, security, and claims outputs remain advisory and identify qualified-review boundaries.
