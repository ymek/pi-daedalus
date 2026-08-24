---
name: prompt-writing-council
description: >-
  Create a high-value prompt for a user task by coordinating one prompt-engineering expert and
  one task-specific domain genius through independent analysis, one bounded mutual critique, and
  parent synthesis. Use when a request needs more than generic prompt polishing.
disable-model-invocation: true
---

# Prompt-writing council

Use this skill only in the parent Pi session when the user explicitly asks for a reusable prompt/council, or when a high-risk ambiguous goal explicitly marks its prompt council required. Do not invoke it for ordinary implementation, test repair, planning, or routine `/goal` work. This is a bounded collaboration pattern, not a general agent swarm.

## Outcome

Produce one self-contained final prompt that lets the eventual model act as the appropriate
task-specific expert while following clear evidence, authority, safety, process, output, and
failure rules. Preserve unresolved assumptions instead of silently inventing them.

## Roles

- `domain-genius` identifies the exact field, relevant subdomains, expert persona, governing
  knowledge, evidence needs, assumptions, risks, evaluation criteria, and missing decisions.
- `prompt-engineering-expert` independently designs the instruction architecture: goal,
  audience, context, authority, inputs, constraints, process, tool use, output schema,
  verification, and failure behavior.
- The parent remains the only orchestrator and synthesizer. It decides which critique findings
  belong in the final prompt and does not delegate that judgment.

Read `references/output-contract.md` before launching either expert. Inline the applicable contract sections in each child task; children must not resolve this package-relative path from an unrelated project cwd. It is the report and synthesis contract.

## Required workflow

1. Extract the user’s task verbatim-ish. State the intended recipient of the final prompt,
   supplied evidence, non-goals, and material unknowns. Ask the user only when an unknown makes
   every safe prompt materially different.
2. Launch **exactly two** independent, fresh-context, read-only first passes. Do not give either
   expert the other’s conclusions, and do not ask either to write files or spawn subagents.
3. Run **exactly one bounded mutual critique pass**. Give each expert a compact packet containing
   the other report, not the entire parent transcript. They may identify corrections and
   unresolved assumptions only; they must not write the final prompt.
4. The parent synthesizes the final prompt. Reconcile disagreements against supplied evidence,
   carry unresolved assumptions forward, and remove unsupported authority/tool/source claims.
5. Before returning it, check the final prompt against every section of the output contract.

Use one native Pi `workflowScript` with top-level `async: false`. Launch the two independent experts concurrently inside that foreground workflow with observed `runs.run` promises and `Promise.all`, wrapping every child result so one provider failure does not abort the workflow. No nested swarm is permitted. Do not create a mission store, worktree, message bus, or separate persistence loop. The experts must not spawn subagents. Use `context: "fresh"` for first passes and critiques so each evaluates the provided packet rather than unrelated conversation history.

```ts
const task = "<user task, sources, constraints, and intended prompt recipient>";
function settle(promise) {
  return promise
    .then((result) => {
      if (!result || result.ok === false || typeof result.output !== "string") {
        return {
          ok: false,
          error: String(result?.error ?? "expert returned no usable output"),
        };
      }
      return { ok: true, result };
    })
    .catch((error) => ({ ok: false, error: String(error) }));
}
const firstPasses = await Promise.all([
  settle(runs.run("domain-profile", {
    agent: "domain-genius",
    context: "fresh",
    task: "Independently produce the Domain expertise profile from the output contract. " +
      "Adopt the required task-specific expert persona. Do not write files or spawn subagents.\n\n" + task,
    output: false,
  })),
  settle(runs.run("instruction-architecture", {
    agent: "prompt-engineering-expert",
    context: "fresh",
    task: "Independently produce the Prompt instruction architecture from the output contract. " +
      "Do not write files or spawn subagents.\n\n" + task,
    output: false,
  })),
]);
const critiqueLaunches = [];
const critiques = [];
if (firstPasses[1].ok) {
  critiqueLaunches.push(settle(runs.run("domain-critiques-architecture", {
    agent: "domain-genius",
    context: "fresh",
    task: "Perform the one bounded Mutual critique pass from the output contract. " +
      "Do not write the final prompt, write files, or spawn subagents.\n\nTask:\n" + task +
      "\n\nPrompt-engineer architecture:\n" + firstPasses[1].result.output,
    output: false,
  })));
} else critiques.push({ ok: false, skipped: "prompt architecture unavailable" });
if (firstPasses[0].ok) {
  critiqueLaunches.push(settle(runs.run("engineer-critiques-domain", {
    agent: "prompt-engineering-expert",
    context: "fresh",
    task: "Perform the one bounded Mutual critique pass from the output contract. " +
      "Do not write the final prompt, write files, or spawn subagents.\n\nTask:\n" + task +
      "\n\nDomain-genius profile:\n" + firstPasses[0].result.output,
    output: false,
  })));
} else critiques.push({ ok: false, skipped: "domain profile unavailable" });
critiques.push(...await Promise.all(critiqueLaunches));
const unresolvedAssumptions = firstPasses
  .filter((pass) => !pass.ok)
  .map((pass) => pass.error);
return { firstPasses, critiques, unresolvedAssumptions };
```

The parent then writes the **Final prompt** and **Unresolved assumptions** sections. A workflow
receipt is evidence for the expert passes; it is not authority to publish, use credentials,
perform live actions, or overrule user constraints.

## Quality bar

Reject a draft that only says “act as an expert” or “be detailed.” A usable final prompt:

- identifies a concrete expert persona and the knowledge required for this exact task;
- distinguishes supplied facts from research targets and unsupported assumptions;
- specifies who the answer serves and what decision or deliverable it must support;
- names real constraints, authority limits, safety/claim boundaries, and failure behavior;
- permits tools only when they are actually available and appropriate;
- provides an observable output schema and a verification/quality check;
- avoids false certainty, hidden generic defaults, private chain-of-thought requests, and
  hallucinated sources.

## Examples

- **Code:** a principal security engineer prompt that requires a threat model, changed-path
  tests, compatibility risks, and an evidence-backed remediation plan.
- **Research:** a domain scientist prompt that separates primary evidence, confidence, gaps,
  competing explanations, and citations.
- **Strategy:** a market expert prompt that defines market scope, audience, assumptions,
  options, measurements, and decision criteria.
- **Creative:** a genre specialist prompt that specifies audience, format constraints, artistic
  references supplied by the user, evaluation criteria, and revision boundaries.

## Stop rules

Stop after the first-pass reports, exactly one mutual critique pass, parent synthesis, and the
quality check. Do not add rounds for polish. If essential context is unavailable, return the
best bounded prompt plus explicit unresolved assumptions rather than inventing expertise or
claiming a source was checked.
