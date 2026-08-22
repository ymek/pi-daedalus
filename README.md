# Pi Specialist Agents

## Revision 4: runtime-enforced completion

Revision 4 adds `extensions/engineering-controller/index.ts`, a Pi-native lifecycle controller. `/engineer*` commands now start a persisted state machine rather than only expanding a prompt. The controller uses Pi lifecycle hooks, a structured `engineering_gate` tool, session persistence, and automatic `agent_settled` continuation. The task cannot reach PASS until plan approval, implementation, fresh acceptance, integration, aggregate validation, watchdog review, and double-check are all recorded for the current source revision. See `docs/RUNTIME_CONTROLLER.md`.

A data-only package for **Pi Coding Agent** using the **`pi-subagents`** extension.

It contains 41 focused subagents across software, content, marketing, and executive work. The original role instructions were retained in full, then strengthened with deterministic routing metadata, narrower tool permissions, explicit read-only or writer ownership, conflict escalation, validation requirements, and safety boundaries.

## Requirements

Install the subagent runtime:

```bash
pi install npm:pi-subagents
```

Install web access for the agents marked `requiresPiWebAccess: true` in `catalog.json`:

```bash
pi install npm:pi-web-access
```

The package deliberately does not bundle executable extension code.

## Install this package

Unzip the archive, then install the extracted package directory.

Global/user installation:

```bash
pi install /absolute/path/to/pi-specialist-agents
```

Project-local installation:

```bash
cd /path/to/project
pi install -l /absolute/path/to/pi-specialist-agents
```

Reload Pi after installation:

```text
/reload
```

Local-path packages are referenced in settings rather than copied. Keep the extracted directory at a stable path.

## Use it

Pi can route by canonical agent name, alias, or natural-language intent.

Examples:

```text
Use software-researcher to verify the current API and authentication constraints, then return a cited implementation brief.
```

```text
Use software-architect to inspect this repository and design the smallest implementation-ready architecture. Do not edit files.
```

```text
Use software-backend-engineer to implement the approved API slice, then use software-qa and software-security-reviewer as independent read-only validators.
```

```text
Use content-product-researcher and content-audience-researcher in parallel. Then use content-copywriter, followed by content-claims-reviewer and content-brand-guardian.
```

```text
Use chief-of-staff to frame this decision, ask the relevant functional chiefs for independent analysis, then synthesize the tradeoffs.
```

## Included slash-command templates

After installation, these prompt templates are available:

| Command | Purpose |
|---|---|
| `/delegate-specialist` | Delegate a bounded task to one named specialist. |
| `/team-software` | Run a scoped software discovery, implementation, and independent validation workflow. |
| `/audit-software` | Run independent QA, security, and adversarial review without editing. |
| `/team-content` | Run research, drafting, claims/brand review, and final content packaging. |
| `/team-marketing` | Run commercial audience/market work, strategy, production, and campaign review. |
| `/council-executive` | Build a decision brief from the smallest relevant executive council. |

Each template accepts arguments, for example:

```text
/team-software Implement the approved account-status endpoint and tests. Do not deploy.
```

## Routing model

The bundled `specialist-routing` skill instructs the parent Pi session to:

1. Select the smallest set of roles that materially reduces risk.
2. Parallelize independent read-only discovery and review.
3. Assign exactly one writer to any overlapping file set.
4. Sequence discovery or design before implementation.
5. Run independent QA, security, claims, brand, or adversarial checks after the writer finishes.
6. Keep final integration and decision authority in the parent session.
7. Escalate unapproved scope through `contact_supervisor` rather than guessing.

Do not launch all 41 agents. More agents create duplication, conflicting edits, and context noise.

## Tool compatibility

Every agent has a strict tool allowlist.

Portable Pi and `pi-subagents` tools are used directly:

- `read`
- `grep`
- `find`
- `ls`
- `bash` where inspection, tests, or implementation require it
- `edit` and `write` only for writer roles
- `contact_supervisor`

Research roles may additionally use tools from `pi-web-access`:

- `web_search`
- `fetch_content`
- `get_search_content`

The source archive referenced several optional names such as `source_check`, `symbol_search`, `module_report`, `read_symbol`, and `lsp_diagnostics`. They were removed from the default allowlists because strict subagent launches fail when a named provider is not installed. Add them through a project-specific agent override only when their registering extension is actually loaded.

## Read-only enforcement

Most roles are advisory and have no `edit` or `write` tool. Read-only software validators that need to run tests or scanners retain `bash`, with an explicit non-mutation contract. That is not an operating-system sandbox: run Pi in a container or add path/command protection when stronger enforcement is required.

## Context behavior

- Writers default to `defaultContext: fork` so they receive the working conversation branch when available.
- Researchers, reviewers, executives, product managers, architects, and designers default to `defaultContext: fresh` for independent analysis.
- All agents inherit project instructions such as `AGENTS.md`.
- No model is pinned. Agents inherit the configured Pi/subagent model policy.
- Thinking defaults are `medium` or `high` by role.
- All roles maintain progress and support asynchronous execution.

## Files

```text
pi-specialist-agents/
├── package.json
├── agents/
│   ├── content/
│   ├── executive/
│   ├── marketing/
│   └── software/
├── skills/
│   └── specialist-routing/
│       └── SKILL.md
├── prompts/
├── examples/
├── CATALOG.md
├── catalog.json
├── OPTIMIZATION_REPORT.md
└── SOURCE_AUDIT.json
```

## Project instructions

`examples/AGENTS.md` contains a ready-to-copy policy for repositories that should consistently use these specialists.

## References

- [Pi Coding Agent](https://pi.dev/)
- [Pi packages](https://pi.dev/docs/latest/packages)
- [Pi prompt templates](https://pi.dev/docs/latest/prompt-templates)
- [`pi-subagents`](https://github.com/nicobailon/pi-subagents)
- [`pi-subagents` agent format](https://github.com/nicobailon/pi-subagents/blob/main/docs/agents.md)
