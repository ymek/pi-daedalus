import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { parse } from "acorn";
import {
  parseFrontmatter,
  parseFrontmatterList,
} from "../scripts/lib/pi-subagent-frontmatter.mjs";

const root = new URL("..", import.meta.url).pathname;

async function read(relative: string): Promise<string> {
  return readFile(join(root, relative), "utf8");
}

function frontmatter(source: string): string {
  const match = source.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(match, "resource must have frontmatter");
  return match[1] ?? "";
}

test("two prompt-writing experts have Pi-subagents-compatible contracts", async () => {
  const agents = [
    {
      path: "agents/content/domain-genius.md",
      name: "domain-genius",
      context: "fresh",
      roleTerms: [
        "field",
        "subdomains",
        "governing knowledge",
        "assumptions",
        "risks",
        "evidence",
        "evaluation criteria",
        "missing decisions",
      ],
    },
    {
      path: "agents/content/prompt-engineering-expert.md",
      name: "prompt-engineering-expert",
      context: "fresh",
      roleTerms: [
        "goal",
        "audience",
        "context",
        "authority",
        "constraints",
        "process",
        "tool use",
        "output schema",
        "verification",
        "failure behavior",
      ],
    },
  ];

  for (const agent of agents) {
    const source = await read(agent.path);
    const header = frontmatter(source);
    const parsed = parseFrontmatter(source).frontmatter as Record<
      string,
      string
    >;
    assert.ok(header.split("\n").includes(`name: ${agent.name}`));
    assert.match(header, /^description: >-$/m);
    assert.match(header, /^tools:\n(?:  - .+\n)+/m);
    assert.equal(parsed.name, agent.name);
    assert.equal(parsed.inheritSkills, "false");
    assert.equal(parsed.defaultContext, agent.context);
    assert.equal(parsed.acceptanceRole, "read-only");
    assert.ok(parseFrontmatterList(parsed.tools)?.includes("read"));
    assert.match(header, /^inheritSkills: false$/m);
    assert.ok(header.split("\n").includes(`defaultContext: ${agent.context}`));
    assert.match(header, /^acceptanceRole: read-only$/m);
    for (const term of agent.roleTerms)
      assert.ok(source.toLowerCase().includes(term.toLowerCase()), term);
  }
});

test("prompt-writing council requires independent passes, bounded critique, and parent synthesis", async () => {
  const source = await read("skills/prompt-writing-council/SKILL.md");
  const header = frontmatter(source);
  assert.match(header, /^name: prompt-writing-council$/m);
  assert.match(header, /^description: >-$/m);
  assert.match(source, /workflowScript/);
  assert.match(source, /Promise\.all/);
  assert.match(source, /runs\.run/);
  assert.match(source, /\.catch\(/);
  assert.match(source, /agent: "domain-genius"/);
  assert.match(source, /agent: "prompt-engineering-expert"/);
  assert.match(source, /context: "fresh"/);
  assert.match(source, /exactly one bounded mutual critique pass/i);
  assert.match(source, /parent synthesizes/i);
  assert.match(source, /must not spawn subagents/i);
  assert.match(source, /no nested swarm/i);
  const workflow = source.match(/```ts\n([\s\S]*?)\n```/)?.[1];
  assert.ok(workflow, "skill must include a native workflowScript body");
  parse(workflow, {
    ecmaVersion: "latest",
    sourceType: "script",
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
  });

  const contract = await read(
    "skills/prompt-writing-council/references/output-contract.md",
  );
  for (const heading of [
    "Domain expertise profile",
    "Prompt instruction architecture",
    "Mutual critique",
    "Final prompt",
    "Unresolved assumptions",
  ])
    assert.ok(contract.split("\n").includes(`## ${heading}`), heading);
});

test("prompt council workflow survives one failed expert and bounds dependent critique", async () => {
  const source = await read("skills/prompt-writing-council/SKILL.md");
  const workflow = source.match(/```ts\n([\s\S]*?)\n```/)?.[1];
  assert.ok(workflow);
  const execute = new Function(
    "runs",
    `return (async () => { ${workflow} })();`,
  ) as (runs: {
    run: (key: string, params: Record<string, unknown>) => Promise<unknown>;
  }) => Promise<{
    firstPasses: Array<{ ok: boolean }>;
    critiques: Array<{ ok: boolean; skipped?: string }>;
    unresolvedAssumptions: string[];
  }>;

  const launched: Array<{ key: string; task: string }> = [];
  const result = await execute({
    run: async (key, params) => {
      launched.push({ key, task: String(params.task ?? "") });
      if (key === "instruction-architecture")
        return {
          ok: false,
          error: "prompt expert unavailable",
          output: "failed child output",
        };
      return { ok: true, output: `report:${key}` };
    },
  });
  assert.equal(result.firstPasses.length, 2);
  assert.equal(result.firstPasses.filter((pass) => pass.ok).length, 1);
  assert.equal(result.critiques.length, 2);
  assert.equal(
    launched.some((item) => item.key === "domain-critiques-architecture"),
    false,
  );
  assert.equal(
    launched.some((item) => item.key === "engineer-critiques-domain"),
    true,
  );
  assert.match(result.unresolvedAssumptions.join("\n"), /unavailable/);
});

test("write-gold-prompt template invokes the native two-expert workflow", async () => {
  const source = await read("prompts/write-gold-prompt.md");
  assert.match(frontmatter(source), /^description: \S+/m);
  assert.match(source, /prompt-writing-council/);
  assert.match(source, /\$ARGUMENTS/);
  assert.match(source, /domain-genius/);
  assert.match(source, /prompt-engineering-expert/);
});
