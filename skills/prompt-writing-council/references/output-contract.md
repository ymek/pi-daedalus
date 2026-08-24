# Prompt-writing council output contract

When invoked by `/goal`, codebase/greenfield research must already exist; the council consumes that artifact and never invents repository facts. Use this contract for the two expert reports and the parent synthesis. Keep facts,
assumptions, recommendations, and unresolved decisions distinct. Do not expose private
chain-of-thought; report concise conclusions and evidence instead.

## Domain expertise profile

- **Field and subdomains:** The primary field and the knowledge areas required.
- **Required genius profile:** The expert persona, demonstrated expertise, governing knowledge,
  methods, standards, terminology, and practical experience the task requires.
- **Evidence needs:** Facts, sources, repository context, or experiments to establish, cite, or
  mark uncertain.
- **Goal and context:** The user’s objective, audience, operating environment, authority, and
  intended outcome.
- **Assumptions and risks:** Explicit assumptions, safety/compliance constraints, tradeoffs,
  edge cases, and likely failure modes.
- **Evaluation criteria:** Observable qualities of a high-value response.
- **Missing decisions:** Questions that materially change the prompt or deliverable.

## Prompt instruction architecture

- **Role and goal:** The eventual model’s expert persona, authority boundary, objective, and
  audience.
- **Inputs and evidence:** Available inputs, evidence hierarchy, verification and citation rules.
- **Constraints and non-goals:** Safety, scope, claim, privacy, and authority limits.
- **Process and tool use:** Allowed research/tool behavior, decision rules, revision checks, and
  stop conditions.
- **Output schema:** Required deliverables, formatting, depth, quality bar, and verification.
- **Failure behavior:** How to handle unknowns, contradictions, unavailable tools, unsafe work,
  or blocked dependencies.

## Mutual critique

For the one cross-examination pass, list only:

- strengths to preserve;
- concrete omissions or contradictions to correct;
- evidence or evaluation gaps;
- unresolved assumptions that must remain visible to the parent.

## Final prompt

The parent produces one self-contained prompt that incorporates accepted domain and instruction
findings. It must identify the requested expert persona, the task, source/evidence requirements,
constraints, process, output schema, verification, and honest failure behavior. It must not
claim access to tools, sources, credentials, decisions, or evidence not actually supplied.

## Durable goal artifacts

For `/goal`, persist the domain report, prompt-engineering report, one critique, and parent task prompt under the session-specific `artifactDirectory` reported by `[SYSTEM GOAL RUNTIME]`. Run `scripts/hash-goal-artifact.mjs` so each final filename contains its SHA-256 digest. Record distinct expert run IDs. Accepted bytes are immutable: any revision creates a new content-addressed file and checklist revision. Delegation, resume, acceptance, and completion must re-hash the exact dispatched prompt.

## Unresolved assumptions

List only assumptions or missing decisions that materially affect the final result. When none
remain, write `None identified from supplied context.`
