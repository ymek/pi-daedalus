# Validation Report

Validation was run against the rebuilt package before archiving.

## Results

- Agent files parsed as Markdown plus YAML frontmatter: **41/41**
- Original role-prompt bodies retained verbatim: **41/41**
- Canonical agent names unique: **41/41**
- Canonical names plus aliases unique: **123/123**
- Read-only agents: **30**
- Writer agents: **11**
- Category counts:
  - Software: **13**
  - Executive: **12**
  - Content: **8**
  - Marketing: **8**
- Strict allowlists containing unsupported default tool names: **0**
- Read-only agents with `edit` or `write`: **0**
- Writer agents missing `bash`, `edit`, or `write`: **0**
- Web roles missing the documented `pi-web-access` tool set: **0**
- Manifest resource paths missing: **0**
- Skill frontmatter parse failures: **0**
- Prompt-template frontmatter parse failures: **0**
- Alias collisions: **0**
- macOS metadata retained: **0**

## Validated invariants

1. Every agent filename matches its canonical `name`.
2. Every agent has a nonempty routing description.
3. Every agent includes `contact_supervisor`.
4. Every writer defaults to forked context.
5. Every read-only role defaults to fresh context.
6. Every read-only role with shell access disables implementation completion inference and contains a non-mutation contract.
7. Every web-enabled role includes `web_search`, `fetch_content`, and `get_search_content`.
8. No agent hardcodes a model or provider.
9. The package manifest exposes agents, skills, and prompt templates from existing paths.
10. Every source prompt body appears intact in its optimized counterpart.
