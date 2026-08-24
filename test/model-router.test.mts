import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "acorn";
import {
  PARENT_POOL,
  poolForAgent,
  rewriteWorkflowScript,
} from "../extensions/subagent-model-randomizer/index.ts";

const allModels = new Set([
  "openai-codex/gpt-5.6-sol",
  "openai-codex/gpt-5.6-terra",
  "openai-codex/gpt-5.6-luna",
  "kimi-coding/k3",
  "kimi-coding/k3-256k",
  "kimi-coding/kimi-for-coding",
  "kimi-coding/kimi-for-coding-highspeed",
  "kilo/stealth/ox-alpha",
  "cline/stealth/ox-alpha",
]);

function assertParses(script: string): void {
  parse(script, {
    ecmaVersion: "latest",
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
  });
}

test("parent and smart frontier exclude ox-alpha", () => {
  assert.deepEqual([...PARENT_POOL.models], [
    "openai-codex/gpt-5.6-terra",
    "openai-codex/gpt-5.6-sol",
  ]);
  assert.deepEqual(poolForAgent("oracle"), {
    models: ["openai-codex/gpt-5.6-sol", "openai-codex/gpt-5.6-terra"],
    thinking: "high",
  });
  assert.equal(
    poolForAgent("oracle")?.models.some((model) => model.includes("ox-alpha")),
    false,
  );
});

test("every package agent has role routing and supported configured fallbacks", async () => {
  const root = new URL("..", import.meta.url);
  const catalog = JSON.parse(
    await readFile(new URL("catalog.json", root), "utf8"),
  );
  const settings = JSON.parse(
    await readFile(new URL("portable/settings.template.json", root), "utf8"),
  );
  for (const agent of catalog.agents) {
    const pool = poolForAgent(agent.name);
    const fallbacks = settings.subagents.agentOverrides[agent.name]?.fallbackModels ?? [];
    assert.ok(pool, `missing role pool: ${agent.name}`);
    assert.ok(fallbacks.length, `missing supported fallback config: ${agent.name}`);
    assert.equal(
      fallbacks.every((model: string) => model.startsWith("openai-codex/")),
      true,
      `${agent.name} contains an ambient-provider fallback`,
    );
    assert.equal(
      fallbacks.some((model: string) => model.includes("ox-alpha") || model.includes("kimi")),
      false,
    );
    for (const primary of pool?.models ?? []) {
      const resolved = [...new Set([primary, ...fallbacks])];
      assert.equal(
        resolved.length >= 2,
        true,
        `${agent.name}/${primary} lacks one reliable fallback: ${resolved.join(", ")}`,
      );
    }
  }
});

test("specialist dynamic pool has reliable primaries only", () => {
  const models = poolForAgent("reviewer")?.models ?? [];
  assert.deepEqual(models, [
    "openai-codex/gpt-5.6-terra",
    "openai-codex/gpt-5.6-sol",
    "openai-codex/gpt-5.6-luna",
  ]);
  assert.equal(models.some((model) => model.includes("ox-alpha")), false);
});

test("rewrites runs.run static child without touching explicit choices", () => {
  const source = `
    const first = await runs.run("one", { agent: "oracle", task: "Review" });
    const second = await runs.run("two", { agent: "reviewer", model: "custom/model", task: "Review" });
    return [first, second];
  `;
  const result = rewriteWorkflowScript(source, allModels, () => 0);
  assert.equal(result.routed, 1);
  assert.match(
    result.script,
    /agent: "oracle"[\s\S]*model: "openai-codex\/gpt-5\.6-sol", thinking: "high"/,
  );
  assert.match(result.script, /model: "custom\/model"/);
  assert.doesNotMatch(result.script, /fallbackModels:/);
  assertParses(result.script);
});

test("rewrites each static runs.all child according to role", () => {
  const source = `return runs.all([
    { key: "smart", agent: "oracle", task: "Advise" },
    { key: "specialist", agent: "reviewer", task: "Review" },
    { key: "light", agent: "scout", task: "Map" }
  ]);`;
  const result = rewriteWorkflowScript(source, allModels, (upper) => upper - 1);
  assert.equal(result.routed, 3);
  assert.match(
    result.script,
    /key: "smart"[\s\S]*model: "openai-codex\/gpt-5\.6-terra"/,
  );
  assert.match(
    result.script,
    /key: "specialist"[\s\S]*model: "openai-codex\/gpt-5\.6-luna"/,
  );
  assert.match(
    result.script,
    /key: "light"[\s\S]*model: "openai-codex\/gpt-5\.6-terra"/,
  );
  assertParses(result.script);
});

test("uses only reliable specialist primaries available in the registry", () => {
  const source = `return runs.run("main", { agent: "reviewer", task: "Review" });`;
  const unavailableFallbackOnly = rewriteWorkflowScript(
    source,
    new Set(["kilo/stealth/ox-alpha"]),
    () => 0,
  );
  assert.equal(unavailableFallbackOnly.routed, 0);
  const result = rewriteWorkflowScript(
    source,
    new Set(["openai-codex/gpt-5.6-sol"]),
    () => 0,
  );
  assert.match(result.script, /model: "openai-codex\/gpt-5\.6-sol"/);
});

test("skips opaque spread or computed configs that may hide explicit choices", () => {
  const spread = `const opts = { model: "custom/model", context: "fork" }; return runs.run("main", { agent: "reviewer", ...opts, task: "Work" });`;
  const computed = `return runs.run("main", { agent: "reviewer", [selectedKey]: selectedValue, task: "Work" });`;
  assert.deepEqual(
    rewriteWorkflowScript(spread, allModels, () => 0),
    {
      script: spread,
      routed: 0,
    },
  );
  assert.deepEqual(
    rewriteWorkflowScript(computed, allModels, () => 0),
    {
      script: computed,
      routed: 0,
    },
  );
  assertParses(spread);
  assertParses(computed);
});

test("leaves dynamic agents and unavailable pools unchanged", () => {
  const dynamic = `return runs.run("main", { agent: selectedAgent, task: "Work" });`;
  const unavailable = `return runs.run("main", { agent: "oracle", task: "Work" });`;
  assert.deepEqual(
    rewriteWorkflowScript(dynamic, allModels, () => 0),
    { script: dynamic, routed: 0 },
  );
  assert.deepEqual(
    rewriteWorkflowScript(unavailable, new Set(), () => 0),
    { script: unavailable, routed: 0 },
  );
});

test("preserves valid syntax when a child object has a trailing comma", () => {
  const source = `return runs.run("main", { agent: "reviewer", task: "Review", });`;
  const result = rewriteWorkflowScript(source, allModels, () => 0);
  assert.equal(result.routed, 1);
  assertParses(result.script);
});

test("preserves an explicit fallback list while adding an automatic model", () => {
  const source = `return runs.run("main", { agent: "reviewer", fallbackModels: ["custom/fallback"], task: "Review" });`;
  const result = rewriteWorkflowScript(source, allModels, () => 0);
  assert.match(result.script, /model: "openai-codex\/gpt-5\.6-terra"/);
  assert.match(result.script, /fallbackModels: \["custom\/fallback"\]/);
  assert.equal(result.script.match(/fallbackModels:/g)?.length, 1);
  assertParses(result.script);
});

test("preserves explicit thinking while adding an automatic model", () => {
  const source = `return runs.run("main", { agent: "reviewer", thinking: "low", task: "Review" });`;
  const result = rewriteWorkflowScript(source, allModels, () => 0);
  assert.match(result.script, /thinking: "low"/);
  assert.doesNotMatch(result.script, /thinking: "high"/);
  assertParses(result.script);
});
