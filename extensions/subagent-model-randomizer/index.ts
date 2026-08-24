import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parse,
  type CallExpression,
  type MemberExpression,
  type Node,
  type ObjectExpression,
  type Property,
} from "acorn";
import { full } from "acorn-walk";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  readRuntimePreferences,
  updateRuntimePreferences,
  updateRuntimePreferencesWith,
  type ModelCooldown,
  type ModelFailureClass,
} from "../shared/runtime-preferences.ts";

type Thinking = "low" | "medium" | "high";
type ModelPool = { models: readonly string[]; thinking: Thinking };
type RandomIndex = (upperExclusive: number) => number;
type TextEdit = { start: number; text: string };
export type ModelFailureEvidence = {
  status?: number;
  error?: string;
};

type RuntimeProfile = "personal" | "work-safe";

type SubagentInput = {
  action?: unknown;
  agent?: unknown;
  model?: unknown;
  thinking?: unknown;
  workflowScript?: unknown;
  control?: unknown;
};

export type ShuffledBag<T> = { next(): T | undefined };

const SMART_FRONTIER = new Set([
  "oracle",
  "advisor",
  "chief-executive-officer",
  "chief-data-officer",
  "chief-financial-officer",
  "chief-legal-officer",
  "chief-operating-officer",
  "chief-product-officer",
  "chief-technology-officer",
  "software-adversary",
  "software-architect",
  "software-security-reviewer",
  "software-worktree-integrator",
  "prompt-engineering-expert",
  "domain-genius",
]);

const SPECIALIST_HIGH = new Set([
  "reviewer",
  "worker",
  "market-analyst",
  "marketing-audience-researcher",
  "marketing-strategist",
  "product-marketer",
  "content-audience-researcher",
  "content-claims-reviewer",
  "content-product-researcher",
  "software-backend-engineer",
  "software-data-engineer",
  "software-debugger",
  "software-frontend-engineer",
  "software-implementer",
  "software-platform-specialist",
  "software-product-manager",
  "software-qa",
  "software-release-engineer",
  "software-researcher",
  "software-ux-designer",
]);

const STANDARD_MEDIUM = new Set([
  "researcher",
  "chief-customer-officer",
  "chief-human-resources-officer",
  "chief-marketing-officer",
  "chief-of-staff",
  "chief-sales-officer",
]);

const LIGHT_MEDIUM = new Set([
  "delegate",
  "art-director",
  "content-brand-guardian",
  "content-copywriter",
  "content-editor-curator",
  "content-performance-reviewer",
  "content-platform-specialist",
  "marketing-content-editor",
  "marketing-copywriter",
  "video-marketer",
]);

export const PARENT_POOL = {
  models: ["openai-codex/gpt-5.6-terra", "openai-codex/gpt-5.6-sol"],
  thinking: "medium",
} as const satisfies ModelPool;

const PARENT_FAILOVER_MODELS = [
  "openai-codex/gpt-5.6-terra",
  "openai-codex/gpt-5.6-sol",
  "openai-codex/gpt-5.6-luna",
] as const;

const POOLS = {
  smart: {
    models: ["openai-codex/gpt-5.6-sol", "openai-codex/gpt-5.6-terra"],
    thinking: "high",
  },
  specialist: {
    models: [
      "openai-codex/gpt-5.6-terra",
      "openai-codex/gpt-5.6-sol",
      "openai-codex/gpt-5.6-luna",
    ],
    thinking: "medium",
  },
  standard: {
    models: [
      "openai-codex/gpt-5.6-terra",
      "openai-codex/gpt-5.6-luna",
    ],
    thinking: "medium",
  },
  light: {
    models: [
      "openai-codex/gpt-5.6-luna",
      "openai-codex/gpt-5.6-terra",
    ],
    thinking: "medium",
  },
  scout: {
    models: [
      "openai-codex/gpt-5.6-luna",
      "openai-codex/gpt-5.6-terra",
    ],
    thinking: "low",
  },
} as const satisfies Record<string, ModelPool>;

export function createShuffledBag<T>(
  values: readonly T[],
  randomIndex: RandomIndex = randomInt,
): ShuffledBag<T> {
  let bag: T[] = [];
  return {
    next(): T | undefined {
      if (bag.length === 0) {
        bag = [...values];
        for (let index = bag.length - 1; index > 0; index -= 1) {
          const swap = randomIndex(index + 1);
          if (!Number.isInteger(swap) || swap < 0 || swap > index)
            throw new Error("Model router produced an invalid shuffle index.");
          [bag[index], bag[swap]] = [bag[swap], bag[index]];
        }
      }
      return bag.shift();
    },
  };
}

function propertyName(property: Property): string | undefined {
  const key = property.key;
  if (key.type === "Identifier") return key.name;
  return key.type === "Literal" && typeof key.value === "string"
    ? key.value
    : undefined;
}

function stringProperty(
  object: ObjectExpression,
  name: string,
): string | undefined {
  const property = object.properties.find(
    (candidate): candidate is Property =>
      candidate.type === "Property" && propertyName(candidate) === name,
  );
  if (!property || property.value.type !== "Literal") return undefined;
  return typeof property.value.value === "string"
    ? property.value.value
    : undefined;
}

function hasProperty(object: ObjectExpression, name: string): boolean {
  return object.properties.some(
    (candidate) =>
      candidate.type === "Property" && propertyName(candidate) === name,
  );
}

function memberName(node: Node): string | undefined {
  if (node.type !== "MemberExpression") return undefined;
  const member = node as MemberExpression;
  if (member.object.type !== "Identifier" || member.object.name !== "runs")
    return undefined;
  if (member.property.type === "Identifier") return member.property.name;
  return member.property.type === "Literal" &&
    typeof member.property.value === "string"
    ? member.property.value
    : undefined;
}

function staticWorkflowConfigs(script: string): ObjectExpression[] {
  const root = parse(script, {
    ecmaVersion: "latest",
    sourceType: "script",
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
  });
  const configs: ObjectExpression[] = [];

  full(root, (node) => {
    if (node.type !== "CallExpression") return;
    const call = node as CallExpression;
    const method = memberName(call.callee);
    if (method === "run") {
      const config = call.arguments[1];
      if (config?.type === "ObjectExpression") configs.push(config);
      return;
    }
    if (method !== "all") return;
    const list = call.arguments[0];
    if (list?.type !== "ArrayExpression") return;
    for (const element of list.elements)
      if (element?.type === "ObjectExpression") configs.push(element);
  });
  return configs;
}

export function poolForAgent(agent: string): ModelPool | undefined {
  if (SMART_FRONTIER.has(agent)) return POOLS.smart;
  if (SPECIALIST_HIGH.has(agent)) return POOLS.specialist;
  if (STANDARD_MEDIUM.has(agent)) return POOLS.standard;
  if (LIGHT_MEDIUM.has(agent)) return POOLS.light;
  if (agent === "scout") return POOLS.scout;
  return undefined;
}

function chooseModel(
  pool: ModelPool,
  available: ReadonlySet<string>,
  randomIndex: RandomIndex,
): string | undefined {
  const candidates = pool.models.filter((model) => available.has(model));
  if (candidates.length === 0) return undefined;
  const index = randomIndex(candidates.length);
  if (!Number.isInteger(index) || index < 0 || index >= candidates.length)
    throw new Error("Model router produced an invalid random index.");
  return candidates[index];
}

export function rewriteWorkflowScript(
  script: string,
  available: ReadonlySet<string>,
  randomIndex: RandomIndex = randomInt,
): { script: string; routed: number } {
  const edits: TextEdit[] = [];
  for (const config of staticWorkflowConfigs(script)) {
    const opaque = config.properties.some(
      (candidate) =>
        candidate.type === "SpreadElement" ||
        (candidate.type === "Property" && candidate.computed),
    );
    if (opaque || hasProperty(config, "model")) continue;
    const agent = stringProperty(config, "agent");
    if (!agent) continue;
    const pool = poolForAgent(agent);
    if (!pool) continue;
    const model = chooseModel(pool, available, randomIndex);
    if (!model) continue;

    const fields = [`model: ${JSON.stringify(model)}`];
    if (!hasProperty(config, "thinking"))
      fields.push(`thinking: ${JSON.stringify(pool.thinking)}`);
    const tail =
      config.properties.length > 0
        ? script.slice(
            config.properties.at(-1)?.end ?? config.start + 1,
            config.end - 1,
          )
        : "";
    const hasTrailingComma = tail.trimStart().startsWith(",");
    let prefix = ", ";
    if (config.properties.length === 0) prefix = "";
    else if (hasTrailingComma) prefix = " ";
    edits.push({
      start: config.end - 1,
      text: `${prefix}${fields.join(", ")}`,
    });
  }

  let rewritten = script;
  for (const edit of edits.sort((left, right) => right.start - left.start)) {
    rewritten = `${rewritten.slice(0, edit.start)}${edit.text}${rewritten.slice(edit.start)}`;
  }
  return { script: rewritten, routed: edits.length };
}

function availableModels(ctx: ExtensionContext): Set<string> {
  const profile = runtimeProfile();
  const cooldowns = activeCooldowns(profile);
  return new Set(
    ctx.modelRegistry
      .getAvailable()
      .filter((model) => {
        const id = `${model.provider}/${model.id}`;
        return (
          ctx.modelRegistry.hasConfiguredAuth(model) &&
          cooldowns[cooldownKey(profile, id)] === undefined &&
          !(profile === "work-safe" && model.provider === "kimi-coding")
        );
      })
      .map((model) => `${model.provider}/${model.id}`),
  );
}

function routeDirectInput(
  input: SubagentInput,
  available: ReadonlySet<string>,
): void {
  if (input.model !== undefined || typeof input.agent !== "string") return;
  const pool = poolForAgent(input.agent);
  if (!pool) return;
  const model = chooseModel(pool, available, randomInt);
  if (!model) return;
  input.model = model;
  if (input.thinking === undefined) input.thinking = pool.thinking;
}

export function classifyModelFailure(
  evidence: ModelFailureEvidence,
): ModelFailureClass | undefined {
  if (evidence.status === 401) return "auth";
  if (evidence.status === 403) return "permission-quota";
  if (evidence.status === 429) return "rate-limit";
  if (evidence.status === 408) return "network";
  if (evidence.status === 409 || evidence.status === 425) return "provider";
  if (typeof evidence.status === "number" && evidence.status >= 500)
    return "provider";
  const error = evidence.error?.toLowerCase() ?? "";
  if (/context.*(?:length|window|token)|content.?filter|invalid.?request/.test(error))
    return undefined;
  if (/auth|credential/.test(error)) return "auth";
  if (/permission|forbidden|quota|billing|usage.?limit/.test(error))
    return "permission-quota";
  if (/rate.?limit|too many requests/.test(error)) return "rate-limit";
  if (/overload|unavailable|\b5\d\d\b/.test(error)) return "provider";
  if (/network|connection|socket|stream|timeout|timed out|eof/.test(error))
    return "network";
  return undefined;
}

export function cooldownDurationMs(classification: ModelFailureClass): number {
  return {
    auth: 30 * 60_000,
    "permission-quota": 24 * 60 * 60_000,
    "rate-limit": 15 * 60_000,
    provider: 5 * 60_000,
    network: 2 * 60_000,
  }[classification];
}

export function cooldownKey(profile: RuntimeProfile, model: string): string {
  return `${profile}:${model}`;
}

function runtimeProfile(): RuntimeProfile {
  if (process.env.PI_DEVELOPER_PROFILE === "work-safe") return "work-safe";
  const packageRoot = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../..",
  );
  return existsSync(join(packageRoot, "policies", "work-safe-endpoints.json"))
    ? "work-safe"
    : "personal";
}

export function createModelCooldown(
  profile: RuntimeProfile,
  model: string,
  classification: ModelFailureClass,
  evidence: string,
  priorAttempts = 0,
  now: () => number = Date.now,
): ModelCooldown {
  const observedAt = now();
  return {
    version: 1,
    profile,
    model,
    classification,
    observedAt,
    expiresAt: observedAt + cooldownDurationMs(classification),
    evidence: evidence.slice(0, 128),
    attempts: priorAttempts + 1,
  };
}

export function filterActiveCooldowns(
  cooldowns: Record<string, ModelCooldown>,
  profile: RuntimeProfile,
  now = Date.now(),
): Record<string, ModelCooldown> {
  return Object.fromEntries(
    Object.entries(cooldowns).filter(
      ([, cooldown]) =>
        cooldown.profile === profile && cooldown.expiresAt > now,
    ),
  );
}

function activeCooldowns(profile: RuntimeProfile): Record<string, ModelCooldown> {
  return filterActiveCooldowns(
    readRuntimePreferences().modelCooldowns,
    profile,
  );
}

export default function subagentModelRandomizer(pi: ExtensionAPI): void {
  const childProcess = process.env.PI_SUBAGENT_CHILD === "1";
  const initialPreferences = readRuntimePreferences();
  let modelAuto = !childProcess && initialPreferences.modelAuto;
  let modelFailover = !childProcess && initialPreferences.modelFailover;
  let selectingInternally = false;
  let activeAutoModel: string | undefined;
  let pendingFailover = false;
  const profile = runtimeProfile();
  let parentBag: ShuffledBag<string> | undefined;
  let parentBagSignature = "";

  function updateAutoStatus(ctx: ExtensionContext): void {
    let suffix = `model:auto ${modelAuto ? "ON" : "OFF"} · failover ${modelFailover ? "ON" : "OFF"}`;
    if (childProcess) suffix = "model routing: PARENT-ONLY";
    else if (modelAuto)
      suffix = `model:auto · ${activeAutoModel ?? "selecting"} · failover ON`;
    ctx.ui.setStatus("model-auto", suffix);
  }

  function parentCandidates(ctx: ExtensionContext) {
    const allowed = new Set(PARENT_POOL.models);
    const cooldowns = activeCooldowns(profile);
    return ctx.modelRegistry.getAvailable().filter((model) => {
      const id = `${model.provider}/${model.id}`;
      return (
        allowed.has(id as (typeof PARENT_POOL.models)[number]) &&
        ctx.modelRegistry.hasConfiguredAuth(model) &&
        cooldowns[cooldownKey(profile, id)] === undefined &&
        !(profile === "work-safe" && model.provider === "kimi-coding")
      );
    });
  }

  async function selectParentModel(ctx: ExtensionContext): Promise<boolean> {
    const candidates = parentCandidates(ctx);
    if (candidates.length === 0) {
      modelAuto = false;
      activeAutoModel = undefined;
      updateRuntimePreferences({ modelAuto: false });
      updateAutoStatus(ctx);
      ctx.ui.notify(
        "Model auto-selection is unavailable: no authenticated pool model is available.",
        "warning",
      );
      return false;
    }
    const byId = new Map(
      candidates.map((model) => [`${model.provider}/${model.id}`, model]),
    );
    const signature = [...byId.keys()].sort().join("\n");
    if (!parentBag || signature !== parentBagSignature) {
      parentBag = createShuffledBag([...byId.keys()]);
      parentBagSignature = signature;
    }

    for (let attempt = 0; attempt < candidates.length; attempt += 1) {
      const id = parentBag.next();
      const model = id ? byId.get(id) : undefined;
      if (!id || !model) continue;
      selectingInternally = true;
      try {
        if (!(await pi.setModel(model))) continue;
        pi.setThinkingLevel("medium");
        activeAutoModel = id;
        pendingFailover = false;
        updateAutoStatus(ctx);
        return true;
      } finally {
        selectingInternally = false;
      }
    }

    modelAuto = false;
    activeAutoModel = undefined;
    updateRuntimePreferences({ modelAuto: false });
    updateAutoStatus(ctx);
    ctx.ui.notify(
      "Model auto-selection is unavailable: every authenticated candidate failed selection.",
      "warning",
    );
    return false;
  }

  async function selectParentFallback(ctx: ExtensionContext): Promise<boolean> {
    const cooldowns = activeCooldowns(profile);
    const current = activeAutoModel ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
    const candidates = PARENT_FAILOVER_MODELS.flatMap((id) => {
      const model = ctx.modelRegistry
        .getAvailable()
        .find((candidate) => `${candidate.provider}/${candidate.id}` === id);
      if (
        !model ||
        id === current ||
        !ctx.modelRegistry.hasConfiguredAuth(model) ||
        cooldowns[cooldownKey(profile, id)] !== undefined
      )
        return [];
      return [{ id, model }];
    });
    for (const { id, model } of candidates) {
      selectingInternally = true;
      try {
        if (!(await pi.setModel(model))) continue;
        pi.setThinkingLevel(id.endsWith("gpt-5.6-sol") ? "high" : "medium");
        activeAutoModel = id;
        pendingFailover = false;
        updateAutoStatus(ctx);
        ctx.ui.notify(`Model failover selected ${id}.`, "warning");
        return true;
      } finally {
        selectingInternally = false;
      }
    }
    pendingFailover = false;
    ctx.ui.notify(
      "Model failover could not find another authenticated, non-cooled-down model.",
      "error",
    );
    return false;
  }

  function armFailover(
    classification: ModelFailureClass | undefined,
    evidence: string,
  ): void {
    if ((!modelAuto && !modelFailover) || !activeAutoModel || !classification) return;
    const key = cooldownKey(profile, activeAutoModel);
    updateRuntimePreferencesWith((preferences) => {
      const prior = preferences.modelCooldowns[key];
      const cooldown = createModelCooldown(
        profile,
        activeAutoModel!,
        classification,
        evidence,
        prior?.attempts ?? 0,
      );
      return {
        ...preferences,
        modelCooldowns: {
          ...preferences.modelCooldowns,
          [key]: cooldown,
        },
      };
    });
    pendingFailover = true;
    parentBag = undefined;
    parentBagSignature = "";
  }

  function assistantFailureClass(event: unknown): ModelFailureClass | undefined {
    if (!event || typeof event !== "object") return undefined;
    const message = (event as { message?: unknown }).message;
    if (!message || typeof message !== "object") return undefined;
    const candidate = message as {
      stopReason?: unknown;
      errorMessage?: unknown;
    };
    if (candidate.stopReason !== "error") return undefined;
    return classifyModelFailure({
      error:
        typeof candidate.errorMessage === "string"
          ? candidate.errorMessage
          : undefined,
    });
  }

  pi.registerCommand("model-auto", {
    description:
      "Control optional parent rotation and always-separate transient failover: on, off, next, failover-on, failover-off, status, cooldowns, clear-cooldowns",
    handler: async (args, ctx) => {
      const action = args.trim().toLowerCase() || "status";
      if (
        !new Set([
          "on",
          "off",
          "next",
          "status",
          "failover-on",
          "failover-off",
          "cooldowns",
          "clear-cooldowns",
        ]).has(action)
      ) {
        ctx.ui.notify(
          "Usage: /model-auto on|off|next|failover-on|failover-off|status|cooldowns|clear-cooldowns",
          "warning",
        );
        return;
      }
      if (childProcess && !["status", "cooldowns"].includes(action)) {
        ctx.ui.notify(
          "Model auto-selection is parent-only; this subagent keeps its orchestrator-assigned model.",
          "warning",
        );
        return;
      }
      if (action === "cooldowns") {
        const cooldowns = Object.values(activeCooldowns(profile)).sort(
          (left, right) => left.expiresAt - right.expiresAt,
        );
        ctx.ui.notify(
          cooldowns.length
            ? cooldowns
                .map(
                  (cooldown) =>
                    `${cooldown.model} · ${cooldown.classification} cooldown until ${new Date(cooldown.expiresAt).toISOString()}`,
                )
                .join("\n")
            : `No active ${profile} model cooldowns.`,
          "info",
        );
        return;
      }
      if (action === "clear-cooldowns") {
        updateRuntimePreferencesWith((preferences) => ({
          ...preferences,
          modelCooldowns: Object.fromEntries(
            Object.entries(preferences.modelCooldowns).filter(
              ([, cooldown]) => cooldown.profile !== profile,
            ),
          ),
        }));
        parentBag = undefined;
        parentBagSignature = "";
        ctx.ui.notify(`Cleared ${profile} model cooldowns.`, "info");
        return;
      }
      if (action === "off") {
        modelAuto = false;
        pendingFailover = false;
        updateRuntimePreferences({ modelAuto: false });
      } else if (action === "on" || action === "next") {
        modelAuto = true;
        modelFailover = true;
        updateRuntimePreferences({ modelAuto: true, modelFailover: true });
        if (!(await selectParentModel(ctx))) return;
      } else if (action === "failover-on") {
        modelFailover = true;
        updateRuntimePreferences({ modelFailover: true });
      } else if (action === "failover-off") {
        modelFailover = false;
        pendingFailover = false;
        updateRuntimePreferences({ modelFailover: false });
      }
      updateAutoStatus(ctx);
      ctx.ui.notify(
        `Model rotation is ${modelAuto ? "ON" : "OFF"}; transient failover is ${modelFailover ? "ON" : "OFF"}.`,
        "info",
      );
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    const preferences = readRuntimePreferences();
    modelAuto = !childProcess && preferences.modelAuto;
    modelFailover = !childProcess && preferences.modelFailover;
    activeAutoModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
    updateAutoStatus(ctx);
    if (modelAuto) await selectParentModel(ctx);
  });

  pi.on("model_select", (event, ctx) => {
    activeAutoModel = `${event.model.provider}/${event.model.id}`;
    if (selectingInternally || event.source === "restore") return;
    pendingFailover = false;
    if (modelAuto) {
      modelAuto = false;
      updateRuntimePreferences({ modelAuto: false });
    }
    updateAutoStatus(ctx);
  });

  pi.on("after_provider_response", (event) => {
    const classification = classifyModelFailure({ status: event.status });
    armFailover(classification, `http-${event.status}`);
  });

  pi.on("turn_end", (event) => {
    const classification = assistantFailureClass(event);
    armFailover(classification, `assistant-${classification ?? "unknown"}`);
  });

  pi.on("turn_start", async (_event, ctx) => {
    if (!pendingFailover) return;
    if (modelAuto) await selectParentModel(ctx);
    else if (modelFailover) await selectParentFallback(ctx);
  });

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "subagent") return;
    // SAFETY: Pi exposes custom-tool input as an unknown schema result. This
    // extension reads and mutates only documented subagent launch fields.
    const input = event.input as unknown as SubagentInput;
    if (input.action === undefined && input.control === undefined)
      input.control = {
        enabled: true,
        needsAttentionAfterMs: 120000,
        activeNoticeAfterMs: 180000,
        activeNoticeAfterTurns: 24,
        activeNoticeAfterTokens: 120000,
        failedToolAttemptsBeforeAttention: 3,
        notifyOn: ["active_long_running", "needs_attention"],
        // One event channel feeds the parent dashboard/Conductor. Async and
        // intercom copies would inject the same progress notice repeatedly.
        notifyChannels: ["event"],
      };
    if (input.action !== undefined || input.model !== undefined) return;

    const available = availableModels(ctx);
    if (typeof input.workflowScript === "string") {
      try {
        const rewritten = rewriteWorkflowScript(
          input.workflowScript,
          available,
        );
        if (rewritten.routed > 0) input.workflowScript = rewritten.script;
      } catch (error) {
        ctx.ui.notify(
          `Model-pool routing skipped an unparseable workflow: ${String(error)}`,
          "warning",
        );
      }
      return;
    }

    routeDirectInput(input, available);
  });
}
