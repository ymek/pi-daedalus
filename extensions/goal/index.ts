import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
} from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  InputEvent,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { parse } from "acorn";
import { Type, type Static } from "typebox";
import {
  additiveWorkInstruction,
  isExplicitStopInstruction,
} from "../shared/additive-work.ts";
import { DEVELOPER_STATE_CHANGED_EVENT } from "../shared/runtime-events.ts";
import { contextAtPreferredWorkspace } from "../shared/runtime-preferences.ts";
import {
  completePromotedTaskItems,
  promoteTaskItemsToGoal,
  readTaskLedger,
  readyTaskItems,
} from "../shared/task-manager.ts";
import {
  activeGoalForSession,
  authenticatesLiveSessionCapability,
  CONDUCTOR_NATIVE_RECEIPT_EVENT,
  extractGoalSection,
  GOAL_WORKSPACE_BOUND_EVENT,
  goalBelongsToSession,
  goalIdentity,
  goalRootPath,
  goalStatePath,
  goalWorkspaceRoot,
  goalWorkspaceBinding,
  goalWorkspaceBindingRecord,
  type GoalWorkspaceBindingRecord,
  activateLiveSessionCapability,
  liveSessionCapability,
  liveSessionFence,
  liveSessionIdentity,
  retireLiveSessionCapability,
  sessionIdentity,
  settledLeaf,
} from "../shared/continuation.ts";
import {
  acceptGoalDirective,
  achieveGoalAtomically,
  appendGoalDirective,
  appendGoalTasks,
  appendGoalTasksAndUpdateState,
  artifactDigest,
  materializeGoalArtifact,
  readStableRegularFile,
  readStableRegularFilePrefix,
  completeGoalContract,
  contentAddressedArtifact,
  createOrReadGoal,
  goalChecklistPath,
  readGoalChecklist,
  readGoalInbox,
  readGoalSnapshot,
  updateGoalChecklist,
  updateGoalFields,
  withGoalMutationFence,
  type GoalPhase,
  type GoalTask,
} from "./state.ts";

export {
  extractGoalSection,
  parseGoalFrontmatter,
  replaceGoalField,
} from "../shared/continuation.ts";

const GoalActionSchema = StringEnum([
  "contract_ready",
  "research_ready",
  "prompts_ready",
  "plan_ready",
  "increment_complete",
  "execution_complete",
  "validation_passed",
  "review_passed",
  "double_check_passed",
  "add_tasks",
  "accept_directive",
  "revise_task_prompt",
  "achieved",
  "repair_required",
  "blocked",
  "impossible",
  "budget",
] as const);

const GoalEvidenceSchema = Type.Object(
  {
    summary: Type.String({ minLength: 1 }),
    kind: Type.Optional(Type.String()),
    command: Type.Optional(Type.String()),
    exitCode: Type.Optional(Type.Integer()),
    artifact: Type.Optional(Type.String()),
    content: Type.Optional(Type.String({ minLength: 1 })),
    digest: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$" })),
    reviewer: Type.Optional(Type.String()),
    runId: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const GoalTaskSchema = Type.Object(
  {
    id: Type.String({
      minLength: 1,
      maxLength: 128,
      pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
    }),
    text: Type.String({ minLength: 1 }),
    priority: StringEnum(["MUST", "SHOULD", "OPTIONAL"] as const),
    source: StringEnum([
      "original",
      "derived",
      "user",
      "scope-change",
    ] as const),
    allowedPaths: Type.Array(Type.String({ minLength: 1 }), {
      minItems: 1,
      maxItems: 100,
      uniqueItems: true,
    }),
    promptArtifact: Type.Optional(Type.String()),
    promptDigest: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$" })),
  },
  { additionalProperties: false },
);

const GoalStartInputSchema = Type.Object(
  {
    directive: Type.String({ minLength: 1 }),
    requestId: Type.String({
      minLength: 1,
      maxLength: 128,
      pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
    }),
    workspace: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);

const GoalContractSchema = Type.Object(
  {
    condition: Type.String({ minLength: 1 }),
    verification: Type.String({ minLength: 1 }),
    constraints: Type.String({ minLength: 1 }),
    boundaries: Type.String({ minLength: 1 }),
    blockedStop: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

const GoalGateInputSchema = Type.Object(
  {
    action: GoalActionSchema,
    summary: Type.String({ minLength: 1 }),
    contract: Type.Optional(GoalContractSchema),
    expectedRevision: Type.Optional(Type.Integer({ minimum: 1 })),
    sourceRevision: Type.Optional(Type.Integer({ minimum: 0 })),
    unresolvedCritical: Type.Optional(Type.Integer({ minimum: 0 })),
    taskIds: Type.Optional(Type.Array(Type.String(), { uniqueItems: true })),
    directiveId: Type.Optional(Type.String({ minLength: 1 })),
    strategy: Type.Optional(StringEnum(["sequential", "parallel"] as const)),
    promptCouncil: Type.Optional(StringEnum(["skip", "required"] as const)),
    reviewMode: Type.Optional(StringEnum(["final-only", "per-increment"] as const)),
    tasks: Type.Optional(Type.Array(GoalTaskSchema, { maxItems: 100 })),
    evidence: Type.Optional(Type.Array(GoalEvidenceSchema, { maxItems: 100 })),
    docsImpact: Type.Optional(
      Type.Object(
        {
          kind: StringEnum(["updated", "not-needed"] as const),
          paths: Type.Optional(Type.Array(Type.String(), { maxItems: 100 })),
          reason: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

type GoalStartInput = Static<typeof GoalStartInputSchema>;
type GoalGateInput = Static<typeof GoalGateInputSchema>;
type GoalEvidence = Static<typeof GoalEvidenceSchema>;
type QueueState = { active: boolean };
type Fingerprint = { before: string; mutationPossible: boolean };

const STATUS_KEY = "goal-runtime";
const GOAL_BINDING_ENTRY = "goal-workspace-binding";
const GOAL_PROMPT_DISPATCH_ENTRY = "goal-subagent-prompt-dispatch";
const GOAL_WORKFLOW_MIGRATION_ENTRY =
  "goal-workflow-receipt-migration-boundary";

type GoalPromptDispatchReceipt = Readonly<{
  version: 1;
  sessionId: string;
  goalId: string;
  workspace: string;
  toolCallId: string;
  taskId: string;
  promptArtifact: string;
  promptDigest: string;
  inputDigest: string;
  mode: "workflow" | "single" | "follow-up";
  workflowKey?: string;
  reviewer?: string;
  createdAt: string;
}>;
type GoalPromptDispatchValidation = Readonly<{
  error?: string;
  task?: GoalTask;
  mode?: GoalPromptDispatchReceipt["mode"];
  workflowKey?: string;
  reviewer?: string;
}>;
const MUTATING_TOOLS = new Set([
  "edit",
  "write",
  "apply_patch",
  "patch",
  "ast_grep_replace",
  "ctx_execute",
  "ctx_batch_execute",
  "ctx_execute_file",
  "ui_workflow_subagent",
]);
const SAFE_GIT = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "branch",
  "tag",
  "remote",
  "describe",
]);
const SAFE_SHELL_COMMANDS = new Set([
  "pwd",
  "ls",
  "find",
  "rg",
  "grep",
  "cat",
  "head",
  "tail",
  "wc",
  "stat",
  "file",
  "sha256sum",
  "shasum",
  "which",
  "type",
]);
// Bash receives a shell string, not an argv vector. Treat every shell grammar
// feature as unsafe so a permitted inspection/build prefix cannot smuggle a
// second command, expansion, redirect, or inline interpreter payload.
function singleArgv(command: string): string[] | undefined {
  if (!command) return;
  const argv: string[] = [];
  let token = "";
  let tokenStarted = false;
  let quote: "'" | '"' | undefined;
  for (const character of command) {
    if (quote) {
      if (character === quote) {
        quote = undefined;
        tokenStarted = true;
        continue;
      }
      if (character === "\r" || character === "\n") return;
      // Double quotes still perform expansion and escaping in the shell.
      // Single quotes are literal and may safely contain shell metacharacters.
      if (quote === '"' && ["$", "`", "\\"].includes(character))
        return;
      token += character;
      tokenStarted = true;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      tokenStarted = true;
      continue;
    }
    if (/\s/.test(character)) {
      if (tokenStarted) {
        argv.push(token);
        token = "";
        tokenStarted = false;
      }
      continue;
    }
    if (["\r", "\n", ";", "|", "&", "<", ">", "`", "$", "(", ")", "\\"].includes(character))
      return;
    token += character;
    tokenStarted = true;
  }
  if (quote || !tokenStarted && argv.length === 0) return;
  if (tokenStarted) argv.push(token);
  if (argv.some((arg) => arg === "--eval")) return;
  return argv;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map(
      (key) =>
        `${JSON.stringify(key)}:${canonicalJson(record[key])}`,
    )
    .join(",")}}`;
}

function toolInputDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

type PromptDispatchBinding = Readonly<{
  mode: GoalPromptDispatchReceipt["mode"];
  promptText: string;
  workflowKey?: string;
  reviewer?: string;
}>;

function astStaticString(value: unknown): string | undefined {
  const node = objectRecord(value);
  if (node?.type === "Literal" && typeof node.value === "string")
    return node.value;
  if (
    node?.type === "TemplateLiteral" &&
    Array.isArray(node.expressions) &&
    node.expressions.length === 0 &&
    Array.isArray(node.quasis) &&
    node.quasis.length === 1
  ) {
    const cooked = objectRecord(objectRecord(node.quasis[0])?.value)?.cooked;
    return typeof cooked === "string" ? cooked : undefined;
  }
  return;
}

function astMemberName(value: unknown): string | undefined {
  const member = objectRecord(value);
  if (member?.type !== "MemberExpression") return;
  const property = objectRecord(member.property);
  if (member.computed === true) return astStaticString(property);
  return property?.type === "Identifier" && typeof property.name === "string"
    ? property.name
    : undefined;
}

function astObjectStaticString(
  value: unknown,
  name: string,
): string | undefined {
  const object = objectRecord(value);
  if (object?.type !== "ObjectExpression" || !Array.isArray(object.properties))
    return;
  if (
    object.properties.some((candidate) => {
      const property = objectRecord(candidate);
      return (
        property?.type !== "Property" ||
        property.kind !== "init" ||
        property.computed === true
      );
    })
  )
    return;
  const matches = object.properties.filter((candidate) => {
    const property = objectRecord(candidate);
    if (property?.type !== "Property" || property.kind !== "init") return false;
    const key = objectRecord(property.key);
    return property.computed === true
      ? astStaticString(key) === name
      : (key?.type === "Identifier" && key.name === name) ||
          astStaticString(key) === name;
  });
  if (matches.length !== 1) return;
  return astStaticString(objectRecord(matches[0])?.value);
}

function authenticatedWorkflowChildConfig(value: unknown): boolean {
  const object = objectRecord(value);
  if (object?.type !== "ObjectExpression" || !Array.isArray(object.properties))
    return false;
  const allowed = new Set(["agent", "task", "model", "thinking"]);
  const names = new Set<string>();
  for (const candidate of object.properties) {
    const property = objectRecord(candidate);
    if (
      property?.type !== "Property" ||
      property.kind !== "init" ||
      property.computed === true
    )
      return false;
    const key = objectRecord(property.key);
    const name =
      key?.type === "Identifier" && typeof key.name === "string"
        ? key.name
        : astStaticString(key);
    if (!name || !allowed.has(name) || names.has(name)) return false;
    names.add(name);
    if (
      ["agent", "task", "model", "thinking"].includes(name) &&
      astStaticString(property.value) === undefined
    )
      return false;
  }
  return names.has("agent") && names.has("task");
}

function workflowPromptDispatchBinding(
  workflowScript: string,
): PromptDispatchBinding | undefined {
  let program: unknown;
  try {
    program = parse(workflowScript, {
      ecmaVersion: "latest",
      allowReturnOutsideFunction: true,
    });
  } catch {
    return;
  }
  const runCalls: SessionEntryRecord[] = [];
  let invalidRunReference = false;
  const visit = (value: unknown, parent?: SessionEntryRecord): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, parent);
      return;
    }
    const node = objectRecord(value);
    if (!node || typeof node.type !== "string") return;
    if (node.type === "MemberExpression") {
      const owner = objectRecord(node.object);
      if (owner?.type === "Identifier" && owner.name === "runs") {
        const member = astMemberName(node);
        if (member === "all") invalidRunReference = true;
        if (
          member === "run" &&
          !(
            parent?.type === "CallExpression" &&
            parent.callee === value
          )
        )
          invalidRunReference = true;
      }
    }
    if (node.type === "CallExpression") {
      const callee = objectRecord(node.callee);
      const owner = objectRecord(callee?.object);
      if (
        callee?.type === "MemberExpression" &&
        owner?.type === "Identifier" &&
        owner.name === "runs" &&
        astMemberName(callee) === "run"
      )
        runCalls.push(node);
    }
    for (const [key, child] of Object.entries(node)) {
      if (["start", "end", "loc", "range"].includes(key)) continue;
      if (child && typeof child === "object") visit(child, node);
    }
  };
  visit(program);
  if (invalidRunReference || runCalls.length !== 1) return;
  const args = runCalls[0].arguments;
  if (!Array.isArray(args) || args.length !== 2) return;
  if (!authenticatedWorkflowChildConfig(args[1])) return;
  const workflowKey = astStaticString(args[0]);
  const reviewer = astObjectStaticString(args[1], "agent");
  const promptText = astObjectStaticString(args[1], "task");
  if (!workflowKey || !reviewer || !promptText) return;
  return { mode: "workflow", workflowKey, reviewer, promptText };
}

function promptDispatchBinding(
  input: Record<string, unknown>,
): PromptDispatchBinding | undefined {
  if (typeof input.workflowScript === "string")
    return workflowPromptDispatchBinding(input.workflowScript);
  if (typeof input.action === "string") {
    if (
      ["resume", "steer"].includes(input.action) &&
      typeof input.message === "string"
    )
      return { mode: "follow-up", promptText: input.message };
    return;
  }
  if (typeof input.agent === "string" && typeof input.task === "string")
    return {
      mode: "single",
      promptText: input.task,
      reviewer: input.agent,
    };
  return;
}

function promptDispatchInputDigest(value: unknown): string {
  const input = objectRecord(value);
  const binding = input ? promptDispatchBinding(input) : undefined;
  if (!input || !binding) return toolInputDigest(value);
  // Model routing may add model/thinking or rewrite those same static fields
  // into a workflow after this extension's hook. The absent and exact standard
  // control policy are semantically identical; every other control value stays
  // in the digest so a later hook cannot mutate it behind the receipt.
  const normalizedInput: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(input)) {
    if (["workflowScript", "model", "thinking", "control"].includes(key))
      continue;
    normalizedInput[key] = item;
  }
  normalizedInput.control = validGoalSubagentControl(input.control)
    ? "goal-standard-control-v1"
    : input.control;
  return toolInputDigest({
    input: normalizedInput,
    binding,
  });
}

const LOCAL_RUNNERS = new Set([
  "ava",
  "biome",
  "eslint",
  "jest",
  "mocha",
  "prettier",
  "stylelint",
  "tap",
  "tsc",
  "vitest",
]);
const GENERIC_RUNNER_WRAPPERS = new Set(["c8", "istanbul", "nyc"]);
const EXPECTED_LOCAL_RUNNER_PACKAGES: Readonly<Record<string, readonly string[]>> = {
  ava: ["ava"],
  biome: ["@biomejs/biome"],
  c8: ["c8"],
  eslint: ["eslint"],
  istanbul: ["istanbul"],
  jest: ["jest", "jest-cli"],
  mocha: ["mocha"],
  nyc: ["nyc"],
  prettier: ["prettier"],
  stylelint: ["stylelint"],
  tap: ["tap"],
  tsc: ["typescript"],
  vitest: ["vitest"],
};
const VALIDATION_SCRIPT_PATH =
  /(?:^|[._/-])(?:audit|build|check|evals?|lint|tests?|typecheck|validate|validation|verify)(?:[._/-]|$)/i;
const MAX_SCRIPT_DEPTH = 12;

function packageScripts(cwd: string): Record<string, string> | undefined {
  try {
    const manifestPath = join(cwd, "package.json");
    const metadata = lstatSync(manifestPath);
    if (!metadata.isFile() || metadata.isSymbolicLink()) return;
    const manifest = JSON.parse(
      readFileSync(manifestPath, "utf8"),
    ) as unknown;
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
      return;
    const raw = (manifest as { scripts?: unknown }).scripts;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const scripts: Record<string, string> = {};
    for (const [name, body] of Object.entries(raw)) {
      if (typeof body !== "string") return;
      scripts[name] = body;
    }
    return scripts;
  } catch {
    // Package commands must never search a parent manifest or assume defaults.
    return;
  }
}

function scriptArgv(command: string): string[] | undefined {
  if (!command || /[\r\n<>`$()\\]/.test(command)) return;
  const quoted = command.match(/"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]+/g);
  if (!quoted?.length) return;
  return quoted.map((token) => {
    if (
      (token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'"))
    )
      return token.slice(1, -1);
    return token;
  });
}

function localNodeValidation(argv: readonly string[], cwd: string): boolean {
  if (
    argv.some((arg) =>
      ["-e", "--eval", "-r", "--require", "--import"].some(
        (flag) => arg === flag || arg.startsWith(`${flag}=`),
      ),
    )
  )
    return false;
  const testIndex = argv.indexOf("--test", 1);
  if (
    testIndex >= 1 &&
    argv
      .slice(1, testIndex)
      .every((arg) => arg === "--experimental-strip-types") &&
    argv
      .slice(testIndex + 1)
      .every(
        (arg) =>
          arg === "--experimental-strip-types" || !arg.startsWith("-"),
      )
  )
    return true;
  let scriptIndex = 1;
  while (argv[scriptIndex] === "--experimental-strip-types")
    scriptIndex += 1;
  const script = argv[scriptIndex];
  if (!script || script.startsWith("-")) return false;
  const absolute = resolve(cwd, script);
  const root = `${resolve(cwd)}${sep}`;
  if (absolute !== resolve(cwd) && !absolute.startsWith(root)) return false;
  return (
    VALIDATION_SCRIPT_PATH.test(script) ||
    argv.slice(scriptIndex + 1).includes("--check")
  );
}

function exactWorkspacePrefix(
  prefix: string,
  cwd: string,
): string | undefined {
  try {
    const requested = resolve(cwd, prefix);
    const metadata = lstatSync(requested);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) return;
    const canonicalRequested = realpathSync(requested);
    const canonicalWorkspace = realpathSync(resolve(cwd));
    if (
      requested !== canonicalRequested ||
      canonicalRequested !== canonicalWorkspace
    )
      return;
    return canonicalRequested;
  } catch {
    return;
  }
}

function npmCommandContext(
  argv: readonly string[],
  cwd: string,
): { args: readonly string[]; cwd: string } | undefined {
  const args = argv.slice(1);
  const retained: string[] = [];
  let prefix: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      retained.push(...args.slice(index));
      break;
    }
    if (arg === "--prefix") {
      if (prefix !== undefined || !args[index + 1]) return;
      prefix = args[index + 1];
      index += 1;
      continue;
    }
    if (arg.startsWith("--prefix=")) {
      if (prefix !== undefined) return;
      prefix = arg.slice("--prefix=".length);
      if (!prefix) return;
      continue;
    }
    if (arg === "--silent" || arg === "-s") continue;
    retained.push(arg);
  }
  if (prefix === undefined) return { args: retained, cwd };
  const exact = exactWorkspacePrefix(prefix, cwd);
  return exact ? { args: retained, cwd: exact } : undefined;
}

function authenticatedRunnerCommand(
  command: string,
  executable: string,
  cwd: string,
): boolean {
  // A bare executable inside a declared package-manager script is resolved by
  // the package manager's local-bin context. Paths must authenticate the exact
  // node_modules/.bin entry and its expected dependency target instead of
  // borrowing a trusted basename from an arbitrary workspace executable.
  const packages = EXPECTED_LOCAL_RUNNER_PACKAGES[executable];
  if (!packages) return false;
  try {
    const candidate =
      command === executable
        ? resolve(cwd, "node_modules", ".bin", executable)
        : resolve(cwd, command);
    const binRoot = `${resolve(cwd, "node_modules", ".bin")}${sep}`;
    if (!candidate.startsWith(binRoot)) return false;
    const target = realpathSync(candidate);
    const targetMetadata = lstatSync(target);
    if (!targetMetadata.isFile() || (targetMetadata.mode & 0o111) === 0)
      return false;
    return packages.some((packageName) => {
      const packageRoot = resolve(cwd, "node_modules", packageName);
      return target === packageRoot || target.startsWith(`${packageRoot}${sep}`);
    });
  } catch {
    return false;
  }
}

function classifyLocalCommand(
  argv: readonly string[],
  cwd: string,
  scripts: Record<string, string>,
  stack: ReadonlySet<string>,
  depth: number,
): boolean {
  let offset = 0;
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[offset] ?? "")) {
    const assignment = argv[offset]!;
    const separator = assignment.indexOf("=");
    const name = assignment.slice(0, separator);
    const value = assignment.slice(separator + 1);
    if (
      !["CI", "NODE_ENV"].includes(name) ||
      !/^[A-Za-z0-9_.-]+$/.test(value)
    )
      return false;
    offset += 1;
  }
  const command = argv[offset];
  const args = argv.slice(offset + 1);
  if (!command) return false;
  const executable = command.replace(/^\.\//, "").split("/").at(-1) ?? "";
  if (GENERIC_RUNNER_WRAPPERS.has(executable)) {
    if (!authenticatedRunnerCommand(command, executable, cwd)) return false;
    let commandIndex = 0;
    while (args[commandIndex] === "--") commandIndex += 1;
    // Wrapper flags can load hooks/configuration before the child command.
    // Unknown options are not safe to ignore or guess about.
    if (args[commandIndex]?.startsWith("-")) return false;
    if (commandIndex >= args.length) return false;
    return classifyLocalCommand(
      args.slice(commandIndex),
      cwd,
      scripts,
      stack,
      depth + 1,
    );
  }
  if (LOCAL_RUNNERS.has(executable)) {
    if (!authenticatedRunnerCommand(command, executable, cwd)) return false;
    return executable !== "prettier" || args.includes("--check");
  }
  if (["mypy", "pytest", "ruff"].includes(executable))
    return command === executable;
  if (executable === "node") return localNodeValidation([command, ...args], cwd);
  if (executable === "python" || executable === "python3")
    return args[0] === "-m" && ["mypy", "pytest", "ruff"].includes(args[1] ?? "");
  if (executable === "cargo")
    return ["build", "check", "clippy", "test"].includes(args[0] ?? "");
  if (executable === "go")
    return ["build", "test", "vet"].includes(args[0] ?? "");
  if (executable === "swift") return ["build", "test"].includes(args[0] ?? "");
  if (executable === "dotnet") return ["build", "test"].includes(args[0] ?? "");
  if (!["npm", "pnpm", "yarn", "bun"].includes(executable)) return false;
  const commandContext =
    executable === "npm"
      ? npmCommandContext([command, ...args], cwd)
      : { args, cwd };
  if (!commandContext) return false;
  const packageArgs = commandContext.args;
  let scriptName: string | undefined;
  if (packageArgs[0] === "run") scriptName = packageArgs[1];
  else if (packageArgs[0] === "test") scriptName = "test";
  else if (["pnpm", "yarn", "bun"].includes(executable))
    scriptName = packageArgs[0];
  if (!scriptName || !/^[A-Za-z0-9:._-]+$/.test(scriptName)) return false;
  return declaredPackageScript(
    commandContext.cwd,
    scriptName,
    commandContext.cwd === cwd ? scripts : packageScripts(commandContext.cwd),
    stack,
    depth + 1,
  );
}

function classifyScriptBody(
  cwd: string,
  body: string,
  scripts: Record<string, string>,
  stack: ReadonlySet<string>,
  depth: number,
): boolean {
  if (depth > MAX_SCRIPT_DEPTH || /(^|[^|])\|([^|]|$)|(^|[^&])&([^&]|$)/.test(body))
    return false;
  const commands = body.split(/\s*(?:&&|\|\||;)\s*/).filter(Boolean);
  return commands.length > 0 && commands.every((command) => {
    const argv = scriptArgv(command);
    return Boolean(
      argv && classifyLocalCommand(argv, cwd, scripts, stack, depth),
    );
  });
}

function declaredPackageScript(
  cwd: string,
  name: string,
  scripts = packageScripts(cwd),
  stack: ReadonlySet<string> = new Set(),
  depth = 0,
): boolean {
  if (!scripts || depth > MAX_SCRIPT_DEPTH || stack.has(name)) return false;
  const body = scripts[name];
  if (typeof body !== "string" || !body.trim()) return false;
  const nextStack = new Set(stack).add(name);
  for (const lifecycleName of [`pre${name}`, name, `post${name}`]) {
    const lifecycleBody = scripts[lifecycleName];
    if (
      lifecycleBody !== undefined &&
      !classifyScriptBody(cwd, lifecycleBody, scripts, nextStack, depth + 1)
    )
      return false;
  }
  return true;
}

function safeBuildCommand(command: string, cwd: string): boolean {
  const argv = singleArgv(command);
  if (!argv) return false;
  if (argv[0] === "node") return localNodeValidation(argv, cwd);
  if (["npm", "pnpm", "yarn", "bun"].includes(argv[0])) {
    const commandContext =
      argv[0] === "npm"
        ? npmCommandContext(argv, cwd)
        : { args: argv.slice(1), cwd };
    if (!commandContext) return false;
    const args = commandContext.args;
    if (args[0] === "test") {
      return declaredPackageScript(commandContext.cwd, "test");
    }
    if (args[0] === "run" && args[1])
      return declaredPackageScript(commandContext.cwd, args[1]);
    if (["pnpm", "yarn", "bun"].includes(argv[0]) && args[0])
      return declaredPackageScript(commandContext.cwd, args[0]);
    return false;
  }
  if (argv[0] === "cargo")
    return ["build", "check", "clippy", "test"].includes(argv[1] ?? "");
  if (argv[0] === "go") return ["build", "test", "vet"].includes(argv[1] ?? "");
  if (argv[0] === "swift") return ["build", "test"].includes(argv[1] ?? "");
  if (argv[0] === "dotnet") return ["build", "test"].includes(argv[1] ?? "");
  return (
    ["pytest", "ruff", "mypy"].includes(argv[0]) ||
    (argv[0] === "python" && argv[1] === "-m" &&
      ["pytest", "ruff", "mypy"].includes(argv[2] ?? ""))
  );
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function sameCanonicalDirectory(left: string, right: string): boolean {
  try {
    return realpathSync(resolve(left)) === realpathSync(resolve(right));
  } catch {
    return false;
  }
}

function extensionRuntimePath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/").replace(/^\.\//, "");
  return [".pi/goal/", ".pi/developer/", ".pi/subagents/", ".pi/runs/"].some(
    (prefix) =>
      normalized === prefix.slice(0, -1) || normalized.startsWith(prefix),
  );
}

function hashFileInto(hash: ReturnType<typeof createHash>, path: string): void {
  const descriptor = openSync(path, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const bytes = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytes === 0) break;
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    closeSync(descriptor);
  }
}

function parsePositiveInteger(
  value: string | undefined,
  fallback: number,
): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function sessionId(ctx: ExtensionContext): string {
  return sessionIdentity(ctx);
}

function liveSessionId(ctx: ExtensionContext): string {
  return liveSessionIdentity(ctx);
}

function contextAtWorkspace<T extends { cwd: string }>(ctx: T, cwd: string): T {
  if (resolve(ctx.cwd) === resolve(cwd)) return ctx;
  return new Proxy(ctx, {
    get(target, property, receiver) {
      if (property === "cwd") return cwd;
      return Reflect.get(target, property, receiver);
    },
  });
}

function resolveGitWorkspace(cwd: string, requested?: string): string {
  const candidate = realpathSync(resolve(cwd, requested ?? "."));
  try {
    return realpathSync(
      execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd: candidate,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim(),
    );
  } catch {
    throw new Error(
      "goal_start requires an existing Git repository workspace. Pass workspace with the repository path.",
    );
  }
}

function directiveDigest(directive: string): string {
  return createHash("sha256").update(directive.trim()).digest("hex");
}

const GIT_FINGERPRINT_MAX_BUFFER = 64 * 1024 * 1024;

type GitWorkspaceDetection =
  | { kind: "git"; root: string }
  | { kind: "non-git" }
  | { kind: "unavailable" };

function gitFailureText(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const candidate = error as { message?: unknown; stderr?: unknown };
  const stderr =
    typeof candidate.stderr === "string"
      ? candidate.stderr
      : Buffer.isBuffer(candidate.stderr)
        ? candidate.stderr.toString("utf8")
        : "";
  return `${typeof candidate.message === "string" ? candidate.message : ""}\n${stderr}`;
}

function detectGitWorkspace(cwd: string): GitWorkspaceDetection {
  try {
    return {
      kind: "git",
      root: execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    };
  } catch (error) {
    return /not a git repository/i.test(gitFailureText(error))
      ? { kind: "non-git" }
      : { kind: "unavailable" };
  }
}

function gitSourceFingerprint(root: string): string | undefined {
  try {
    const current = execFileSync(
      "git",
      [
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        ".",
      ],
      {
        cwd: root,
        encoding: "utf8",
        maxBuffer: GIT_FINGERPRINT_MAX_BUFFER,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    // Staged deletions disappear from the index, so keep their baseline paths
    // in the fingerprint and represent their current bytes as deterministically
    // missing, just like an unstaged deletion of a tracked path.
    const stagedDeletions = execFileSync(
      "git",
      ["diff", "--cached", "--name-only", "--diff-filter=D", "-z", "--", "."],
      {
        cwd: root,
        encoding: "utf8",
        maxBuffer: GIT_FINGERPRINT_MAX_BUFFER,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const listed = `${current}${stagedDeletions}`
      .split("\0")
      .filter(Boolean)
      .filter((relative) => !extensionRuntimePath(relative));
    const sourcePaths = [...new Set(listed)].sort((left, right) =>
      left.localeCompare(right),
    );
    const hash = createHash("sha256");
    for (const relative of sourcePaths) {
      const path = join(root, relative);
      hash.update(relative);
      let metadata: ReturnType<typeof lstatSync>;
      try {
        metadata = lstatSync(path);
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          hash.update("missing");
          continue;
        }
        throw error;
      }
      hash.update(`${metadata.mode}:${metadata.size}`);
      if (metadata.isSymbolicLink()) hash.update(readlinkSync(path));
      else if (metadata.isFile()) hashFileInto(hash, path);
    }
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

function localSourceFingerprint(cwd: string): string | undefined {
  try {
    const root = resolve(cwd);
    const hash = createHash("sha256");
    const walk = (directory: string, prefix = "") => {
      const entries = readdirSync(directory, { withFileTypes: true }).sort(
        (left, right) => left.name.localeCompare(right.name),
      );
      for (const entry of entries) {
        if (!prefix && [".git", "node_modules"].includes(entry.name)) continue;
        const path = join(directory, entry.name);
        const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (extensionRuntimePath(relativePath)) continue;
        const metadata = lstatSync(path);
        if (metadata.isDirectory()) walk(path, relativePath);
        else {
          hash.update(relativePath);
          hash.update(`${metadata.mode}:${metadata.size}`);
          if (metadata.isSymbolicLink()) hash.update(readlinkSync(path));
          else if (metadata.isFile()) hashFileInto(hash, path);
        }
      }
    };
    walk(root);
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

export function sourceFingerprint(cwd: string): string | undefined {
  const workspace = detectGitWorkspace(cwd);
  if (workspace.kind === "unavailable") return undefined;
  if (workspace.kind === "non-git") return localSourceFingerprint(cwd);
  return gitSourceFingerprint(workspace.root);
}

export async function transitionGoalPause(
  cwd: string,
  snapshot: Awaited<ReturnType<typeof readGoalSnapshot>>,
  currentSession: string,
  action: "pause" | "resume",
  reason: string,
  mutationAllowed?: () => boolean,
): Promise<void> {
  if (action === "pause") {
    const fingerprint = sourceFingerprint(cwd);
    await updateGoalFields(
      cwd,
      snapshot.revision,
      {
        status: "paused",
        pause_fingerprint: fingerprint ?? "unavailable",
        pause_source_unavailable: !fingerprint,
        last_reason: fingerprint ? reason : `${reason}; source fingerprint unavailable`,
      },
      currentSession,
      mutationAllowed,
    );
    return;
  }
  if (!new Set(["paused", "blocked", "budget"]).has(snapshot.status))
    throw new Error(
      `Only paused, blocked, or budget-attention goals can resume; current status is ${snapshot.status}.`,
    );
  const currentFingerprint = sourceFingerprint(cwd);
  const resumeFingerprint =
    snapshot.status === "paused"
      ? snapshot.fields.pause_fingerprint
      : snapshot.fields.source_fingerprint;
  const changedWhilePaused =
    !currentFingerprint ||
    !resumeFingerprint ||
    resumeFingerprint === "unavailable" ||
    snapshot.fields.pause_source_unavailable === "true" ||
    resumeFingerprint !== currentFingerprint;
  const sourceRevision =
    Number(snapshot.fields.source_revision ?? "0") +
    (changedWhilePaused ? 1 : 0);
  const resumedPhase = ["validate", "review", "double-check", "complete"].includes(
    snapshot.phase,
  )
    ? "execute"
    : snapshot.phase;
  await updateGoalFields(
    cwd,
    snapshot.revision,
    {
      status: "active",
      iteration: 1,
      last_continuation_leaf: "",
      last_progress_gate: "",
      last_gate: "resumed",
      last_verdict: "not_yet",
      ...(changedWhilePaused
        ? {
            phase: resumedPhase,
            source_revision: sourceRevision,
            validated_revision: -1,
            reviewed_revision: -1,
            double_checked_revision: -1,
            double_check_started: false,
            source_fingerprint: currentFingerprint ?? "",
            last_reason: `resumed after source changed or became unverifiable; downstream evidence invalidated at revision ${sourceRevision}`,
          }
        : { last_reason: reason }),
      stall_count: 0,
    },
    currentSession,
    mutationAllowed,
  );
}

function queueFollowUp(
  pi: ExtensionAPI,
  queue: QueueState,
  prompt: string,
  expandPromptTemplates = false,
): void {
  if (queue.active) return;
  queue.active = true;
  try {
    pi.sendUserMessage(prompt, {
      deliverAs: "followUp",
      ...(expandPromptTemplates ? { expandPromptTemplates: true } : {}),
    });
  } catch (error) {
    queue.active = false;
    throw error;
  }
}

function goalContext(
  snapshot: Awaited<ReturnType<typeof readGoalSnapshot>>,
): string {
  const directive =
    snapshot.originalRequest.length <= 2000
      ? snapshot.originalRequest
      : `${snapshot.originalRequest.slice(0, 1600)}\n… [directive truncated; canonical bytes remain in ${snapshot.path}]`;
  return `[SYSTEM GOAL RUNTIME]\nAuthoritative directive:\n${directive}\n\nphase=${snapshot.phase} · revision=${snapshot.revision} · sourceRevision=${snapshot.fields.source_revision ?? "0"} · checklistRevision=${snapshot.fields.checklist_revision ?? "0"} · planApproved=${snapshot.fields.plan_approved ?? "false"} · promptCouncil=${snapshot.fields.prompt_council ?? "optional"} · reviewMode=${snapshot.fields.review_mode ?? "final-only"} · qualityRound=${snapshot.fields.review_round ?? "0"} · doubleCheckStarted=${snapshot.fields.double_check_started ?? "false"} · artifactDirectory=${join(dirname(snapshot.path), "artifacts")}.\nUse goal_gate for transitions; prose cannot complete the goal. When a completed child returns an authoritative output path, supply that exact path directly to goal_gate. Never copy, rewrite, or summarize child evidence before supplying it. Derive missing MUST requirements only when they are necessary for the requested observable result or safety; do not broaden product scope. Inspect logical invariants, callers, negative paths, integration wiring, and relevant simplicity/cohesion/duplication risks. Prompt council is skipped unless research_ready explicitly marks it required. Source edits remain available throughout the workflow; every byte change invalidates downstream proof. Do not relaunch completed work or create a second controller. Final-only review is the default. Use repair_required for a repairable review finding and reserve blocked for a concrete external unlock. The double-check phase must run the expanded double-check skill; any repair rolls the phase back to fresh validation and review.`;
}

async function continueActiveGoal(
  pi: ExtensionAPI,
  queue: QueueState,
  ctx: ExtensionContext,
  leaseCurrent: () => boolean = () => true,
  deliveryAllowed: () => boolean = leaseCurrent,
): Promise<void> {
  if (!leaseCurrent() || !ctx.isIdle()) return;
  queue.active = false;
  try {
    const snapshot = await readGoalSnapshot(ctx.cwd, sessionId(ctx));
    if (!leaseCurrent()) return;
    if (snapshot.status !== "active") return;
    const fields = snapshot.fields;
    const currentSession = sessionId(ctx);
    if (!goalBelongsToSession(fields, currentSession)) return;
    const leaf = settledLeaf(ctx);
    if (fields.last_continuation_leaf === leaf) return;
    if (!deliveryAllowed()) {
      ctx.ui.notify(
        "/goal continuation remains pending for this session and will resume on its next safe foreground turn.",
        "info",
      );
      return;
    }

    const iteration = parsePositiveInteger(fields.iteration, 1);
    const maxIterations = parsePositiveInteger(fields.max_iterations, 25);
    if (iteration >= maxIterations) {
      await updateGoalFields(
        ctx.cwd,
        snapshot.revision,
        {
          status: "budget",
          last_verdict: "budget",
          last_reason: `iteration budget reached (${iteration}/${maxIterations})`,
          last_gate: "budget",
        },
        sessionId(ctx),
        deliveryAllowed,
      );
      if (!leaseCurrent()) return;
      ctx.ui.notify("/goal stopped: iteration budget reached", "warning");
      return;
    }

    const lastGate = fields.last_gate ?? "start";
    const lastProgressGate = fields.last_progress_gate ?? "";
    const stallCount =
      lastGate === lastProgressGate
        ? parsePositiveInteger(fields.stall_count, 0) + 1
        : 0;
    if (stallCount >= 1) {
      await updateGoalFields(
        ctx.cwd,
        snapshot.revision,
        {
          status: "active",
          stall_count: stallCount,
          last_continuation_leaf: leaf,
          last_verdict: "not_yet",
          last_reason:
            "continuation paused after one evidence-free increment; provide new evidence, a source change, or a concrete recovery instruction to resume",
        },
        sessionId(ctx),
        deliveryAllowed,
      );
      if (!leaseCurrent()) return;
      ctx.ui.notify(
        "/goal continuation paused after one evidence-free increment; the goal remains active",
        "warning",
      );
      return;
    }

    const nextIteration = iteration + 1;
    const next = await updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        iteration: nextIteration,
        conversation_id: fields.conversation_id || currentSession,
        last_continuation_leaf: leaf,
        stall_count: stallCount,
        last_progress_gate: lastGate,
      },
      sessionId(ctx),
      deliveryAllowed,
    );
    if (!deliveryAllowed()) {
      await updateGoalFields(
        ctx.cwd,
        next.revision,
        {
          iteration,
          conversation_id: fields.conversation_id ?? "",
          last_continuation_leaf: fields.last_continuation_leaf ?? "",
          stall_count: fields.stall_count ?? 0,
          last_progress_gate: fields.last_progress_gate ?? "",
          last_reason:
            "continuation remains pending until this session can resume safely",
        },
        sessionId(ctx),
        leaseCurrent,
      );
      if (leaseCurrent())
        ctx.ui.notify(
          "/goal continuation remains pending for this session and will resume on its next safe foreground turn.",
          "info",
        );
      return;
    }
    const condition =
      extractGoalSection(next.text, "Condition") || "Continue the active goal.";
    const reason = next.fields.last_reason || "not yet";
    const launchDoubleCheck =
      next.phase === "double-check" &&
      next.fields.double_check_started !== "true";
    const prompt = launchDoubleCheck
      ? `/skill:double-check Audit the active canonical /goal against its persisted directive, current checklist, actual diff, and current source revision. Repair only confirmed in-scope defects through the existing writer authority. If source changes, return to fresh validation and independent review; otherwise record the final verdict with goal_gate.`
      : `[ /goal iteration ${nextIteration}/${maxIterations} | phase=${next.phase} | not yet: ${reason} ]\nCondition:\n${condition}\n\nContinue through exactly one next missing runtime gate. Do not relaunch completed work. If no measurable gate or evidence can advance, block with the concrete reason.`;
    try {
      if (!deliveryAllowed()) return;
      queueFollowUp(pi, queue, prompt, launchDoubleCheck);
    } catch (error) {
      if (!deliveryAllowed()) return;
      await updateGoalFields(
        ctx.cwd,
        next.revision,
        {
          // A local Pi enqueue failure proves no workflow or evidence defect.
          // Roll back this exact continuation receipt so a later settled turn
          // can retry, rather than manufacturing a terminal blocker.
          status: "active",
          iteration,
          last_continuation_leaf: fields.last_continuation_leaf ?? "",
          stall_count: fields.stall_count ?? 0,
          last_progress_gate: "",
          last_verdict: "not_yet",
          last_reason: `continuation queue failed; retry remains available: ${String(error)}`,
        },
        sessionId(ctx),
        deliveryAllowed,
      );
      if (!leaseCurrent()) return;
      throw error;
    }
  } catch (error) {
    if (!leaseCurrent()) return;
    if (!deliveryAllowed()) {
      ctx.ui.notify(
        "/goal continuation remains pending for this session and will resume on its next safe foreground turn.",
        "info",
      );
      return;
    }
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      ctx.ui.notify(`/goal continuation failed: ${String(error)}`, "error");
  }
}

function messageText(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const message = value as { role?: unknown; content?: unknown };
  if (message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((item): item is { type: "text"; text: string } =>
      Boolean(
        item &&
          typeof item === "object" &&
          (item as { type?: unknown }).type === "text" &&
          typeof (item as { text?: unknown }).text === "string",
      ),
    )
    .map((item) => item.text)
    .join("\n");
}

export function detectExpandedGoalDuplicate(
  entries: readonly unknown[],
): boolean {
  const userTexts = entries
    .map((entry) =>
      entry && typeof entry === "object" && "message" in entry
        ? messageText((entry as { message?: unknown }).message)
        : "",
    )
    .filter(Boolean);
  for (let index = 1; index < userTexts.length; index += 1) {
    const raw = userTexts[index - 1].trim();
    const expanded = userTexts[index];
    if (!raw.startsWith("/skill:goal")) continue;
    const directive = raw.slice("/skill:goal".length).trim();
    if (
      expanded.includes('<skill name="goal"') &&
      (!directive || expanded.includes(directive))
    )
      return true;
  }
  return false;
}

function isGoalInput(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed === "/goal" ||
    trimmed.startsWith("/goal ") ||
    trimmed === "/skill:goal" ||
    trimmed.startsWith("/skill:goal ")
  );
}

async function handleInteractiveInput(
  event: InputEvent,
  ctx: ExtensionContext,
): Promise<void> {
  if (
    !additiveWorkInstruction(event.source, event.text, isGoalInput(event.text))
  )
    return;
  const currentSession = sessionId(ctx);
  let snapshot;
  try {
    snapshot = await readGoalSnapshot(ctx.cwd, currentSession);
  } catch {
    return;
  }
  if (
    snapshot.status !== "active" ||
    !goalBelongsToSession(snapshot.fields, currentSession)
  )
    return;

  if (isExplicitStopInstruction(event.text)) {
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const current = await readGoalSnapshot(ctx.cwd, currentSession);
      try {
        await transitionGoalPause(
          ctx.cwd,
          current,
          currentSession,
          "pause",
          "paused by explicit stop instruction",
        );
        ctx.ui.notify(
          "Active /goal paused by explicit stop instruction. Use /goal resume to continue.",
          "info",
        );
        return;
      } catch (error) {
        if (!String(error).includes("Stale goal revision")) throw error;
      }
    }
    throw new Error(
      "Could not apply explicit stop after repeated goal updates.",
    );
  }

  const inbox = await appendGoalDirective(ctx.cwd, currentSession, event.text);
  const directive = inbox.items.find(
    (item) => item.status === "pending" && item.text === event.text.trim(),
  );
  let requiresReplan = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const current = await readGoalSnapshot(ctx.cwd, currentSession);
    if (current.status !== "active") return;
    requiresReplan = new Set<GoalPhase>([
      "execute",
      "validate",
      "review",
      "double-check",
      "complete",
    ]).has(current.phase);
    try {
      await updateGoalFields(
        ctx.cwd,
        current.revision,
        {
          ...(requiresReplan ? { phase: "plan", plan_approved: false } : {}),
          validated_revision: -1,
          reviewed_revision: -1,
          double_checked_revision: -1,
          last_gate: "user_instruction_queued",
          last_verdict: "not_yet",
          last_reason: `queued additive instruction ${directive?.id ?? "pending"}`,
        },
        currentSession,
      );
      ctx.ui.notify(
        `Queued additive /goal instruction ${directive?.id ?? ""}. Current work remains active; it will be reconciled ${requiresReplan ? "through a refreshed plan" : "into the current plan"}.`,
        "info",
      );
      return;
    } catch (error) {
      if (!String(error).includes("Stale goal revision")) throw error;
    }
  }
  throw new Error(
    "Could not reconcile additive input after repeated goal updates.",
  );
}

function activeControllerState(
  entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>,
): Record<string, unknown> | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (
      entry.type !== "custom" ||
      entry.customType !== "elite-engineering-controller-state"
    )
      continue;
    const data = entry.data as Record<string, unknown> | undefined;
    const status = data?.status;
    return typeof status === "string" &&
      !["pass", "failed", "failed_budget"].includes(status)
      ? data
      : undefined;
  }
  return undefined;
}

function activeController(
  entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>,
): boolean {
  return Boolean(activeControllerState(entries));
}

function missingGoalState(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function createCanonicalGoal(
  cwd: string,
  directive: string,
  currentSession: string,
  options: {
    requestId?: string;
    allowReplaceOwned?: boolean;
  } = {},
): Promise<{
  snapshot: Awaited<ReturnType<typeof readGoalSnapshot>>;
  created: boolean;
}> {
  const value = directive.trim();
  if (!value) throw new Error("A non-empty goal directive is required.");
  if (!currentSession.trim())
    throw new Error(
      "A stable Pi session identity is required to create a goal.",
    );

  const workspace = realpathSync(goalWorkspaceRoot(cwd));
  const terminal = new Set(["achieved", "cleared", "impossible"]);
  let existing: Awaited<ReturnType<typeof readGoalSnapshot>> | undefined;
  try {
    existing = await readGoalSnapshot(workspace, currentSession);
  } catch (error) {
    if (!missingGoalState(error)) throw error;
    // No session-owned goal exists yet.
  }
  if (existing && !terminal.has(existing.status)) {
    if (!goalBelongsToSession(existing.fields, currentSession))
      throw new Error(
        "This repository already has an active goal owned by another Pi session.",
      );
    if (
      options.requestId &&
      existing.fields.creation_request_id === options.requestId &&
      existing.fields.original_request_sha256 === directiveDigest(value)
    )
      return { snapshot: existing, created: false };
    if (!options.allowReplaceOwned)
      throw new Error(
        "This session already has an active goal; goal_start will not silently replace it.",
      );
  }

  return createOrReadGoal(workspace, value, currentSession, {
    requestId: options.requestId,
    workspaceRoot: workspace,
    allowReplaceOwned: options.allowReplaceOwned,
  });
}

export type GoalOperationFence = Readonly<{
  live: () => boolean;
  deliveryAllowed?: () => boolean;
}>;

function defaultGoalOperationFence(ctx: ExtensionContext): GoalOperationFence {
  // Goal's exported command paths can be called by compatibility extensions
  // that do not own a verified recipient lease. Persist safely, but never
  // deliver through Pi without an explicit current-session proof.
  const live = liveSessionFence(ctx);
  return { live, deliveryAllowed: live };
}

function requireLiveGoalOperation(fence: GoalOperationFence): void {
  if (!fence.live())
    throw new Error("The goal session has shut down; its operation was cancelled.");
}

function createGoalWorkspaceBinding(
  ctx: ExtensionContext,
  snapshot: Awaited<ReturnType<typeof readGoalSnapshot>>,
): GoalWorkspaceBindingRecord {
  const currentSession = sessionId(ctx);
  const requestId = goalIdentity(snapshot.fields);
  if (!currentSession || !requestId || !snapshot.fields.workspace_root)
    throw new Error(
      "The created goal is missing its authenticated session/workspace identity.",
    );
  const workspace = realpathSync(resolve(snapshot.fields.workspace_root));
  const record: GoalWorkspaceBindingRecord = {
    version: 1,
    sessionId: currentSession,
    liveSessionId: liveSessionId(ctx),
    liveSessionCapability: liveSessionCapability(ctx),
    workspace,
    requestId,
  };
  return record;
}

function appendGoalWorkspaceBinding(
  pi: ExtensionAPI,
  record: GoalWorkspaceBindingRecord,
  fence: GoalOperationFence,
): boolean {
  requireLiveGoalOperation(fence);
  if (fence.deliveryAllowed?.() === false) return false;
  pi.appendEntry(GOAL_BINDING_ENTRY, {
    version: 1,
    sessionId: record.sessionId,
    workspace: record.workspace,
    requestId: record.requestId,
    createdAt: new Date().toISOString(),
  });
  return true;
}

function persistAndPublishGoalWorkspaceBinding(
  pi: ExtensionAPI,
  record: GoalWorkspaceBindingRecord,
  fence: GoalOperationFence,
): boolean {
  if (!appendGoalWorkspaceBinding(pi, record, fence)) return false;
  requireLiveGoalOperation(fence);
  pi.events?.emit?.(GOAL_WORKSPACE_BOUND_EVENT, record);
  return true;
}

export async function runDevelopCommand(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionCommandContext,
  fence = defaultGoalOperationFence(ctx),
): Promise<void> {
  return withGoalMutationFence(fence.live, async () => {
    requireLiveGoalOperation(fence);
    const value = args.trim();
    if (!new Set(["queue", "queued"]).has(value.toLowerCase())) {
      await runGoalCommand(pi, args, ctx, fence);
      return;
    }
  const currentSession = sessionId(ctx);
  if (!currentSession) {
    ctx.ui.notify(
      "/develop queued requires a stable Pi session identity.",
      "error",
    );
    return;
  }
  try {
    const existing = await readGoalSnapshot(ctx.cwd, currentSession);
    requireLiveGoalOperation(fence);
    if (!new Set(["achieved", "cleared", "impossible"]).has(existing.status)) {
      ctx.ui.notify(
        "An owned goal is already nonterminal. Add work to that goal explicitly instead of replacing it from the queue.",
        "warning",
      );
      return;
    }
  } catch (error) {
    if (!missingGoalState(error)) throw error;
    // No session goal exists yet.
  }
  if (activeController(ctx.sessionManager.getEntries())) {
    ctx.ui.notify(
      "A controlled engineering task is active. Finish or abort it before promoting queued work.",
      "warning",
    );
    return;
  }
  const ledger = await readTaskLedger(ctx.cwd, currentSession);
  requireLiveGoalOperation(fence);
  const queued = readyTaskItems(ledger).filter((item) => item.mode === "task");
  if (queued.length === 0) {
    ctx.ui.notify(
      "No dependency-ready tracked tasks are queued. Add them with /developer-queue task <summary>.",
      "info",
    );
    return;
  }
  const directive = [
    "Execute the following explicitly queued engineering tasks as one canonical goal.",
    "Preserve each bracketed queue ID as the corresponding immutable goal task ID. Derive only integration, validation, review, documentation, or safety work necessary to make the requested result complete and provable.",
    "",
    ...queued.map((item) => `- [${item.id}] ${item.payload.summary}`),
  ].join("\n");
  let snapshot: Awaited<ReturnType<typeof readGoalSnapshot>> | undefined;
  let created = false;
  try {
    ({ snapshot, created } = await createCanonicalGoal(
      ctx.cwd,
      directive,
      currentSession,
      { allowReplaceOwned: false },
    ));
    requireLiveGoalOperation(fence);
    if (created) {
      const binding = createGoalWorkspaceBinding(ctx, snapshot);
      persistAndPublishGoalWorkspaceBinding(pi, binding, fence);
    }
    retainCurrentGoalNativeReceipts(
      liveSessionId(ctx),
      goalIdentity(snapshot.fields),
    );
    await promoteTaskItemsToGoal(
      ctx.cwd,
      currentSession,
      queued.map((item) => item.id),
      `promoted to goal ${snapshot.fields.original_request_sha256}`,
      { mutationAllowed: fence.live },
    );
    requireLiveGoalOperation(fence);
  } catch (error) {
    if (snapshot)
      await updateGoalFields(
        ctx.cwd,
        snapshot.revision,
        {
          // Promotion did not establish ownership in the ledger. Clear this
          // just-created shell so /develop queued can retry from the original
          // durable queue instead of leaving a terminal workflow blocker.
          status: "cleared",
          last_gate: "queue_promotion_failed",
          last_verdict: "not_yet",
          last_reason: `queued task promotion failed; retry remains available: ${String(error)}`,
        },
        currentSession,
        fence.live,
      ).catch(() => undefined);
    ctx.ui.notify(`Could not promote queued work safely: ${String(error)}`, "error");
    return;
  }
  requireLiveGoalOperation(fence);
  pi.events.emit(DEVELOPER_STATE_CHANGED_EVENT, {
    source: "queue",
    reason: "ready tasks promoted to canonical goal",
    sessionId: currentSession,
    workspace: ctx.cwd,
  });
  const kickoff = `[ /goal started from queue | phase=${snapshot.phase} | revision=${snapshot.revision} ]\nComplete the intake contract from the persisted queued directive, preserve every bracketed queue ID in the goal checklist, then call goal_gate(action="contract_ready").`;
  if (fence.deliveryAllowed?.() === false) {
    ctx.ui.notify(
      "/develop created the owned goal, but its kickoff remains pending until this session is live again.",
      "info",
    );
    return;
  }
  if (ctx.isIdle()) pi.sendUserMessage(kickoff);
  else pi.sendUserMessage(kickoff, { deliverAs: "followUp" });
  });
}

export async function runGoalCommand(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionCommandContext,
  fence = defaultGoalOperationFence(ctx),
): Promise<void> {
  return withGoalMutationFence(fence.live, async () => {
  requireLiveGoalOperation(fence);
  const value = args.trim();
  const currentSession = sessionId(ctx);
  if (!currentSession) {
    ctx.ui.notify(
      "/goal requires a stable Pi session identity.",
      "error",
    );
    return;
  }
  if (!value) {
    try {
      const snapshot = await readGoalSnapshot(ctx.cwd, sessionId(ctx));
      requireLiveGoalOperation(fence);
      if (!goalBelongsToSession(snapshot.fields, currentSession))
        throw new Error("foreign goal");
      ctx.ui.notify(
        `/goal ${snapshot.status} · phase=${snapshot.phase} · revision=${snapshot.revision} · reason=${snapshot.fields.last_reason ?? "none"}`,
        "info",
      );
    } catch (error) {
      if (!missingGoalState(error)) throw error;
      ctx.ui.notify(
        "No /goal state belongs to this session. Use /goal <directive>.",
        "info",
      );
    }
    return;
  }
  if (
    [
      "pause",
      "resume",
      "clear",
      "stop",
      "off",
      "reset",
      "none",
      "cancel",
    ].includes(value)
  ) {
    let snapshot;
    try {
      snapshot = await readGoalSnapshot(ctx.cwd, currentSession);
      requireLiveGoalOperation(fence);
    } catch (error) {
      if (!missingGoalState(error)) throw error;
      ctx.ui.notify(
        "No /goal state belongs to this session. Use /goal <directive>.",
        "info",
      );
      return;
    }
    if (!goalBelongsToSession(snapshot.fields, currentSession)) {
      ctx.ui.notify(
        "This repository's /goal belongs to another Pi session.",
        "warning",
      );
      return;
    }
    requireLiveGoalOperation(fence);
    if (value === "pause")
      await transitionGoalPause(
        ctx.cwd,
        snapshot,
        sessionId(ctx),
        "pause",
        "paused by explicit /goal command",
      );
    else if (value === "resume")
      await transitionGoalPause(
        ctx.cwd,
        snapshot,
        sessionId(ctx),
        "resume",
        "resumed by explicit /goal command",
      );
    else
      await updateGoalFields(
        ctx.cwd,
        snapshot.revision,
        {
          status: "cleared",
          last_reason: "cleared by explicit /goal command",
        },
        sessionId(ctx),
      );
    ctx.ui.notify(
      `/goal ${value === "resume" ? "resumed" : value === "pause" ? "paused" : "cleared"}`,
      "info",
    );
    return;
  }
  if (activeController(ctx.sessionManager.getEntries())) {
    ctx.ui.notify(
      "A controlled engineering task is active. Finish or abort it before starting /goal.",
      "warning",
    );
    return;
  }
  let snapshot;
  let created = false;
  try {
    ({ snapshot, created } = await createCanonicalGoal(ctx.cwd, value, currentSession, {
      allowReplaceOwned: false,
    }));
    requireLiveGoalOperation(fence);
    if (created) {
      const binding = createGoalWorkspaceBinding(ctx, snapshot);
      persistAndPublishGoalWorkspaceBinding(pi, binding, fence);
    }
    retainCurrentGoalNativeReceipts(
      liveSessionId(ctx),
      goalIdentity(snapshot.fields),
    );
  } catch (error) {
    ctx.ui.notify(String(error), "warning");
    return;
  }
  // before_agent_start injects the authoritative runtime context once. Keep the
  // kickoff message concise so the first turn does not receive the same goal
  // directive as both a user follow-up and a system-prompt addition.
  const kickoff = `[ /goal started | phase=${snapshot.phase} | revision=${snapshot.revision} ]\nComplete the intake contract from the persisted original directive, ask only safety-critical clarifying questions, then call goal_gate(action="contract_ready").`;
  if (fence.deliveryAllowed?.() === false) {
    ctx.ui.notify(
      "/goal created the owned state, but its kickoff remains pending until this session is live again.",
      "info",
    );
    return;
  }
  if (ctx.isIdle()) pi.sendUserMessage(kickoff);
  else pi.sendUserMessage(kickoff, { deliverAs: "followUp" });
  });
}

function evidenceOfKind(
  evidence: readonly GoalEvidence[],
  kind: string,
): GoalEvidence[] {
  return evidence.filter((item) => item.kind === kind);
}

function requireSuccessfulCommand(evidence: readonly GoalEvidence[]): void {
  if (!evidence.some((item) => item.command && item.exitCode === 0))
    throw new Error("Current successful command/runtime evidence is required.");
}

const liveNativeRunStatus = new Map<
  string,
  Map<string, "complete" | "failed">
>();
const MAX_LIVE_NATIVE_RECEIPTS_PER_SESSION = 256;

function retainCurrentGoalNativeReceipts(
  currentLiveSession: string,
  goalId: string,
): void {
  const statuses = liveNativeRunStatus.get(currentLiveSession);
  if (!statuses) return;
  const prefix = `${goalId}\u0000`;
  for (const key of [...statuses.keys()])
    if (!key.startsWith(prefix)) statuses.delete(key);
  for (const key of [...statuses.keys()].slice(
    0,
    -MAX_LIVE_NATIVE_RECEIPTS_PER_SESSION,
  ))
    statuses.delete(key);
  if (statuses.size === 0) liveNativeRunStatus.delete(currentLiveSession);
}

function nativeReceiptGoalId(ctx: ExtensionContext): string {
  const goal = activeGoalForSession(ctx.cwd, sessionIdentity(ctx));
  return goal ? goalIdentity(goal.fields) : "";
}

function nativeReceiptKey(goalId: string, runId: string): string {
  return `${goalId}\u0000${runId}`;
}

function recordLiveNativeReceipt(value: unknown): void {
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (
    typeof record.sessionId !== "string" ||
    typeof record.liveSessionId !== "string" ||
    record.liveSessionId.length === 0 ||
    !authenticatesLiveSessionCapability(
      record.liveSessionId,
      record.liveSessionCapability,
    ) ||
    typeof record.eventKey !== "string" ||
    record.eventKey.length === 0 ||
    typeof record.goalId !== "string" ||
    record.goalId.length === 0 ||
    typeof record.workspace !== "string" ||
    record.workspace.length === 0 ||
    !["complete", "failed"].includes(String(record.status)) ||
    !Array.isArray(record.runIds)
  )
    return;
  const runIds = record.runIds.filter(
    (runId): runId is string => typeof runId === "string" && Boolean(runId),
  );
  if (runIds.length === 0 || new Set(runIds).size !== record.runIds.length) return;
  let durable: {
    lanes?: Array<{
      nativeRunId?: unknown;
      nativeReceiptStatus?: unknown;
      nativeReceiptEventKey?: unknown;
      state?: unknown;
      eventKeys?: unknown;
    }>;
  };
  try {
    const workspace = resolve(record.workspace);
    const goal = activeGoalForSession(workspace, record.sessionId);
    if (!goal || goalIdentity(goal.fields) !== record.goalId) return;
    durable = JSON.parse(
      readFileSync(goalChecklistPath(workspace, record.sessionId), "utf8"),
    ) as typeof durable;
  } catch {
    return;
  }
  const status = record.status === "complete" ? "complete" : "failed";
  if (
    !Array.isArray(durable.lanes) ||
    !runIds.every((runId) =>
      durable.lanes!.some(
        (lane) =>
          lane.nativeRunId === runId &&
          lane.nativeReceiptStatus === status &&
          lane.nativeReceiptEventKey === record.eventKey &&
          Array.isArray(lane.eventKeys) &&
          lane.eventKeys.includes(record.eventKey) &&
          (status === "complete"
            ? lane.state === "terminal"
            : lane.state === "failed"),
      ),
    )
  )
    return;
  const statuses =
    liveNativeRunStatus.get(record.liveSessionId) ??
    new Map<string, "complete" | "failed">();
  for (const runId of runIds) {
    statuses.set(
      nativeReceiptKey(record.goalId, runId),
      status,
    );
  }
  liveNativeRunStatus.set(record.liveSessionId, statuses);
  retainCurrentGoalNativeReceipts(record.liveSessionId, record.goalId);
}

async function nativeRunRecorded(
  ctx: ExtensionContext,
  runId: string,
  reviewer?: string,
): Promise<boolean> {
  const currentSession = sessionIdentity(ctx);
  const goal = activeGoalForSession(ctx.cwd, currentSession);
  const goalId = goal ? goalIdentity(goal.fields) : "";
  if (!goalId) return false;
  const liveStatus = liveNativeRunStatus
    .get(liveSessionId(ctx))
    ?.get(nativeReceiptKey(goalId, runId));
  if (liveStatus === "failed") return false;
  let tasks: GoalTask[] = [];
  try {
    const checklist = await readGoalChecklist(ctx.cwd, currentSession);
    tasks = checklist.items;
    const receiptLanes = checklist.lanes.filter(
      (lane) => lane.nativeRunId === runId && lane.nativeReceiptEventKey,
    );
    if (receiptLanes.length > 0) {
      const authenticatedReceipts = receiptLanes.filter(
        (lane) =>
          lane.eventKeys.includes(lane.nativeReceiptEventKey!) &&
          ((lane.nativeReceiptStatus === "complete" &&
            ["terminal", "accepted"].includes(lane.state)) ||
            (lane.nativeReceiptStatus === "failed" &&
              lane.state === "failed")),
      );
      if (
        authenticatedReceipts.some(
          (lane) => lane.nativeReceiptStatus === "failed",
        )
      )
        return false;
      if (receiptLanes.length !== 1 || authenticatedReceipts.length !== 1)
        return false;
      const [receipt] = authenticatedReceipts;
      return (
        receipt!.nativeReceiptStatus === "complete" &&
        (!reviewer || receipt!.agent === reviewer)
      );
    }
  } catch {
    // A missing or invalid checklist cannot authenticate a native run. A
    // prompt-bound workflow receipt may still be independently provable below.
  }
  if (!reviewer) return false;
  let workspace: string;
  try {
    workspace = realpathSync(ctx.cwd);
  } catch {
    return false;
  }
  return (
    (await completedWorkflowChildRunStatus(
      ctx.sessionManager.getEntries(),
      goal.fields.started_at,
      currentSession,
      goalId,
      workspace,
      tasks,
      runId,
      reviewer,
    )) === true
  );
}

async function requireIndependentReview(
  evidence: readonly GoalEvidence[],
  ctx: ExtensionContext,
): Promise<void> {
  let review: GoalEvidence | undefined;
  for (const item of evidence) {
    if (
      item.reviewer &&
      item.runId &&
      !["parent", "self", "writer"].includes(item.reviewer.toLowerCase()) &&
      (await nativeRunRecorded(ctx, item.runId, item.reviewer))
    ) {
      review = item;
      break;
    }
  }
  if (!review)
    throw new Error(
      "Independent reviewer identity must reference a completed native run receipt.",
    );
}

type SessionEntryRecord = Record<string, unknown>;

function objectRecord(value: unknown): SessionEntryRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as SessionEntryRecord)
    : undefined;
}

function sessionEntryMessage(entry: unknown): SessionEntryRecord | undefined {
  return objectRecord(objectRecord(entry)?.message);
}

function sessionEntryTimestamp(entry: unknown): number | undefined {
  const record = objectRecord(entry);
  const message = sessionEntryMessage(entry);
  const value = record?.timestamp ?? message?.timestamp;
  const timestamp =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Date.parse(value)
        : Number.NaN;
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function workflowMigrationBoundaryTime(
  entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>,
  goalStartedAt: string | undefined,
  currentSession: string,
  goalId: string,
  workspace: string,
): number | undefined {
  const startedAt = Date.parse(goalStartedAt ?? "");
  if (!Number.isFinite(startedAt)) return;
  let boundary: number | undefined;
  for (const entry of entries) {
    const record = objectRecord(entry);
    if (
      record?.type !== "custom" ||
      record.customType !== GOAL_WORKFLOW_MIGRATION_ENTRY
    )
      continue;
    const data = objectRecord(record.data);
    const entryCreatedAt = sessionEntryTimestamp(entry);
    const declaredCreatedAt =
      typeof data?.createdAt === "string"
        ? Date.parse(data.createdAt)
        : Number.NaN;
    if (
      data?.version !== 1 ||
      data.sessionId !== currentSession ||
      data.goalId !== goalId ||
      data.workspace !== workspace ||
      !Number.isFinite(entryCreatedAt) ||
      !Number.isFinite(declaredCreatedAt) ||
      Math.abs(entryCreatedAt - declaredCreatedAt) > 5_000
    )
      continue;
    const createdAt = Math.min(entryCreatedAt, declaredCreatedAt);
    if (createdAt < startedAt) continue;
    boundary = boundary === undefined ? createdAt : Math.min(boundary, createdAt);
  }
  return boundary;
}

async function completedWorkflowChildRunStatus(
  entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>,
  goalStartedAt: string | undefined,
  currentSession: string,
  goalId: string,
  workspace: string,
  tasks: readonly GoalTask[],
  childRunId: string,
  reviewer: string,
): Promise<boolean | undefined> {
  const startedAt = Date.parse(goalStartedAt ?? "");
  if (!Number.isFinite(startedAt)) return;
  const migrationBoundary = workflowMigrationBoundaryTime(
    entries,
    goalStartedAt,
    currentSession,
    goalId,
    workspace,
  );
  const launchCalls = new Map<
    string,
    { input: SessionEntryRecord; digest: string; timestamp: number }
  >();
  const ambiguousCalls = new Set<string>();
  for (const entry of entries) {
    const record = objectRecord(entry);
    const timestamp = sessionEntryTimestamp(entry);
    const message = sessionEntryMessage(entry);
    if (
      timestamp === undefined ||
      timestamp < startedAt ||
      record?.type !== "message" ||
      message?.role !== "assistant" ||
      !Array.isArray(message.content)
    )
      continue;
    for (const value of message.content) {
      const call = objectRecord(value);
      if (
        call?.type !== "toolCall" ||
        call.name !== "subagent" ||
        typeof call.id !== "string" ||
        !objectRecord(call.arguments)
      )
        continue;
      if (launchCalls.has(call.id)) {
        ambiguousCalls.add(call.id);
        launchCalls.delete(call.id);
        continue;
      }
      if (!ambiguousCalls.has(call.id))
        launchCalls.set(call.id, {
          input: objectRecord(call.arguments)!,
          digest: promptDispatchInputDigest(call.arguments),
          timestamp,
        });
    }
  }
  const approvedCalls = new Map<
    string,
    {
      timestamp: number;
      workflowKey: string;
      reviewer: string;
      taskId: string;
      promptArtifact: string;
      promptDigest: string;
    }
  >();
  for (const entry of entries) {
    const record = objectRecord(entry);
    if (
      record?.type !== "custom" ||
      record.customType !== GOAL_PROMPT_DISPATCH_ENTRY
    )
      continue;
    const data = objectRecord(record.data);
    const receiptTimestamp = sessionEntryTimestamp(entry);
    const call =
      typeof data?.toolCallId === "string"
        ? launchCalls.get(data.toolCallId)
        : undefined;
    const task = tasks.find((item) => item.id === data?.taskId);
    const binding = call ? promptDispatchBinding(call.input) : undefined;
    if (
      data?.version !== 1 ||
      data.sessionId !== currentSession ||
      data.goalId !== goalId ||
      data.workspace !== workspace ||
      receiptTimestamp === undefined ||
      receiptTimestamp < startedAt ||
      !call ||
      call.timestamp > receiptTimestamp ||
      data.inputDigest !== call.digest ||
      data.mode !== "workflow" ||
      binding?.mode !== "workflow" ||
      typeof binding.workflowKey !== "string" ||
      typeof binding.reviewer !== "string" ||
      data.workflowKey !== binding.workflowKey ||
      data.reviewer !== binding.reviewer ||
      task?.promptArtifact !== data.promptArtifact ||
      task.promptDigest !== data.promptDigest ||
      !binding.promptText.includes(task.id) ||
      !binding.promptText.includes(task.promptArtifact) ||
      !binding.promptText.includes(task.promptDigest)
    )
      continue;
    approvedCalls.set(data.toolCallId as string, {
      timestamp: receiptTimestamp,
      workflowKey: binding.workflowKey,
      reviewer: binding.reviewer,
      taskId: task.id,
      promptArtifact: task.promptArtifact,
      promptDigest: task.promptDigest,
    });
  }
  const outerRuns = new Map<
    string,
    {
      migrated: boolean;
      timestamp: number;
      workflowKey?: string;
      reviewer?: string;
      taskId?: string;
      promptArtifact?: string;
      promptDigest?: string;
    }
  >();
  const ambiguousOuterRuns = new Set<string>();
  let sawSuccess = false;
  let sawFailure = false;
  for (const entry of entries) {
    const record = objectRecord(entry);
    const timestamp = sessionEntryTimestamp(entry);
    if (timestamp === undefined || timestamp < startedAt) continue;
    const message = sessionEntryMessage(entry);
    if (record?.type !== "message" || !message) continue;
    if (
      message.role !== "toolResult" ||
      message.isError === true ||
      typeof message.toolCallId !== "string"
    )
      continue;
    const details = objectRecord(message.details);
    if (
      message.toolName === "subagent" &&
      launchCalls.has(message.toolCallId) &&
      details?.mode === "workflow" &&
      typeof details.runId === "string" &&
      details.runId
    ) {
      const launch = launchCalls.get(message.toolCallId)!;
      if (launch.timestamp > timestamp) continue;
      const approval = approvedCalls.get(message.toolCallId);
      const migrated =
        !approval &&
        migrationBoundary !== undefined &&
        launch.timestamp < migrationBoundary &&
        timestamp < migrationBoundary;
      if (approval && approval.timestamp > timestamp) continue;
      if (!approval && !migrated) continue;
      if (outerRuns.has(details.runId)) {
        ambiguousOuterRuns.add(details.runId);
        outerRuns.delete(details.runId);
      } else if (!ambiguousOuterRuns.has(details.runId)) {
        outerRuns.set(details.runId, {
          migrated,
          timestamp,
          workflowKey: approval?.workflowKey,
          reviewer: approval?.reviewer,
          taskId: approval?.taskId,
          promptArtifact: approval?.promptArtifact,
          promptDigest: approval?.promptDigest,
        });
      }
      continue;
    }
    if (
      message.toolName !== "subagent_wait" ||
      !Array.isArray(details?.completions)
    )
      continue;
    for (const value of details.completions) {
      const completion = objectRecord(value);
      if (
        completion?.mode !== "workflow" ||
        typeof completion.runId !== "string" ||
        !outerRuns.has(completion.runId) ||
        !Array.isArray(completion.results)
      )
        continue;
      const outer = outerRuns.get(completion.runId)!;
      if (timestamp < outer.timestamp) continue;
      if (!outer.migrated && completion.results.length !== 1) continue;
      for (const resultValue of completion.results) {
        const result = objectRecord(resultValue);
        if (result?.runId !== childRunId || result.agent !== reviewer) continue;
        if (
          !outer.migrated &&
          ((result.workflowKey !== undefined &&
            result.workflowKey !== outer.workflowKey) ||
            result.agent !== outer.reviewer)
        )
          continue;
        const successful =
          completion.state === "complete" &&
          completion.success === true &&
          result.success === true &&
          result.outputState === "present";
        if (!successful) {
          sawFailure = true;
          continue;
        }
        if (!outer.migrated) {
          const kind = `task-${outer.taskId ?? ""}`;
          try {
            await validateArtifacts(
              workspace,
              [
                {
                  summary: "authenticated reviewer task prompt",
                  kind,
                  artifact: outer.promptArtifact,
                  digest: outer.promptDigest,
                },
              ],
              [kind],
              currentSession,
            );
          } catch {
            sawFailure = true;
            continue;
          }
        }
        sawSuccess = true;
      }
    }
  }
  if (sawFailure) return false;
  return sawSuccess ? true : undefined;
}

function sessionEntryText(entry: unknown): string {
  const record = objectRecord(entry);
  const message = sessionEntryMessage(entry);
  const direct = typeof record?.content === "string" ? record.content : "";
  const content = Array.isArray(message?.content) ? message.content : [];
  return [
    direct,
    ...content.map((item) => {
      const block = objectRecord(item);
      return block?.type === "text" && typeof block.text === "string"
        ? block.text
        : "";
    }),
  ]
    .filter(Boolean)
    .join("\n");
}

function escapedPattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function completedSubagentRunBelongsToParent(
  entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>,
  outerRunId: string,
  childRunId: string,
  reviewer: string,
): boolean {
  let parentStartedRun = false;
  let parentRecordedCompletion = false;
  const childPattern = escapedPattern(childRunId);
  const reviewerPattern = escapedPattern(reviewer);
  for (const entry of entries) {
    const record = objectRecord(entry);
    const message = sessionEntryMessage(entry);
    if (
      record?.type === "message" &&
      message?.role === "toolResult" &&
      message.toolName === "subagent" &&
      message.isError !== true
    ) {
      const details = objectRecord(message.details);
      const results = Array.isArray(details?.results) ? details.results : [];
      if (
        details?.runId === outerRunId ||
        results.some((value) => {
          const result = objectRecord(value);
          return result?.runId === outerRunId || result?.runId === childRunId;
        })
      )
        parentStartedRun = true;
      if (
        results.some((value) => {
          const result = objectRecord(value);
          return (
            result?.runId === childRunId &&
            result.agent === reviewer &&
            result.success === true &&
            !["failed", "stopped", "detached"].includes(String(result.state))
          );
        })
      )
        parentRecordedCompletion = true;
      const text = sessionEntryText(entry);
      if (
        text.includes(`Run: ${outerRunId}`) &&
        /(?:^|\n)State: complete(?:\n|$)/.test(text) &&
        new RegExp(`"runId"\\s*:\\s*"${childPattern}"`).test(text) &&
        new RegExp(`"agent"\\s*:\\s*"${reviewerPattern}"`).test(text)
      )
        parentRecordedCompletion = true;
    }
    if (
      record?.type === "custom_message" &&
      record.customType === "subagent-notify"
    ) {
      const text = sessionEntryText(entry);
      if (
        text.includes(`Workflow run: ${outerRunId}`) &&
        new RegExp(`(?:^|[=\\s,])${childPattern}\\s*\\(completed\\)`, "m").test(
          text,
        )
      )
        parentRecordedCompletion = true;
    }
  }
  return parentStartedRun && parentRecordedCompletion;
}

function completedSubagentMetadata(
  artifactsRoot: string,
  childRunId: string,
  reviewer: string,
): SessionEntryRecord | undefined {
  const safeReviewer = reviewer.replace(/[^\w.-]/g, "_");
  const prefix = `${childRunId}_${safeReviewer}`;
  const candidates = readdirSync(artifactsRoot).filter(
    (name) =>
      name === `${prefix}_meta.json` ||
      (name.startsWith(`${prefix}_`) && /^\d+_meta\.json$/.test(name.slice(prefix.length + 1))),
  );
  for (const name of candidates) {
    const path = join(artifactsRoot, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    try {
      const metadata = objectRecord(
        JSON.parse(readStableRegularFile(path).toString("utf8")),
      );
      const acceptance = objectRecord(metadata?.acceptance);
      if (
        metadata?.runId === childRunId &&
        metadata.agent === reviewer &&
        metadata.exitCode === 0 &&
        acceptance?.status === "attested" &&
        acceptance.evidenceStatus === "attested" &&
        typeof metadata.transcriptPath === "string"
      )
        return metadata;
    } catch {
      // Keep scanning exact metadata candidates for this run and reviewer.
    }
  }
  return undefined;
}

function authoritativeChildOutputPath(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  let outputPath: string | undefined;
  for (let index = 0; index < lines.length - 1; index += 1) {
    const match = lines[index]?.match(
      /^Write\s+.+\s+exactly this path:\s*(.+)\s*$/,
    );
    if (
      match?.[1] &&
      lines[index + 1]?.trim() ===
        "This path is authoritative for this run."
    )
      outputPath = match[1].trim();
  }
  return outputPath;
}

function authoritativeChildOutputPaths(
  parentSession: string,
  childRunId: string,
  workspace: string,
): string[] {
  const parentStem = basename(parentSession, extname(parentSession));
  const childRoot = join(dirname(parentSession), parentStem, childRunId);
  if (!existsSync(childRoot) || lstatSync(childRoot).isSymbolicLink()) return [];
  const canonicalChildRoot = realpathSync(childRoot);
  const authorizedPaths = new Set<string>();
  for (const entry of readdirSync(childRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^run-\d+$/.test(entry.name)) continue;
    const sessionPath = join(childRoot, entry.name, "session.jsonl");
    if (!existsSync(sessionPath)) continue;
    const stat = lstatSync(sessionPath);
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    const canonicalSession = realpathSync(sessionPath);
    if (!canonicalSession.startsWith(`${canonicalChildRoot}${sep}`)) continue;
    try {
      const lines = readStableRegularFilePrefix(canonicalSession)
        .toString("utf8")
        .split(/\r?\n/)
        .filter((line) => line.trim());
      const header = objectRecord(JSON.parse(lines[0] ?? ""));
      if (
        typeof header?.cwd !== "string" ||
        realpathSync(resolve(header.cwd)) !== workspace
      )
        continue;
      let firstUserMessage: SessionEntryRecord | undefined;
      for (const line of lines.slice(1)) {
        let candidate: SessionEntryRecord | undefined;
        try {
          candidate = objectRecord(JSON.parse(line));
        } catch {
          continue;
        }
        if (sessionEntryMessage(candidate)?.role === "user") {
          firstUserMessage = candidate;
          break;
        }
      }
      if (!firstUserMessage) continue;
      const authorized = authoritativeChildOutputPath(
        sessionEntryText(firstUserMessage),
      );
      if (authorized && isAbsolute(authorized))
        authorizedPaths.add(resolve(authorized));
    } catch {
      // A stale or malformed child session cannot authenticate current evidence.
    }
  }
  return [...authorizedPaths];
}

function invalidExternalArtifact(reason: string): never {
  throw new Error(
    `External artifact is not authenticated completed subagent output for the current parent Pi session: ${reason}`,
  );
}

function authenticatedSubagentOutput(
  ctx: ExtensionContext,
  evidence: GoalEvidence,
): Readonly<{ root: string; path: string; bytes: Buffer }> {
  try {
    if (!evidence.artifact || !evidence.runId || !evidence.reviewer)
      return invalidExternalArtifact("reviewer and child runId are required");
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(evidence.runId) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(evidence.reviewer)
    )
      return invalidExternalArtifact("reviewer or child runId is malformed");

    const currentSession = sessionId(ctx);
    const parentPath = resolve(currentSession);
    if (!existsSync(parentPath))
      return invalidExternalArtifact("the current parent session file is unavailable");
    const parentStat = lstatSync(parentPath);
    if (parentStat.isSymbolicLink() || !parentStat.isFile())
      return invalidExternalArtifact("the current parent session must be a non-symlink file");
    const parentSession = realpathSync(parentPath);
    const artifactsRootPath = join(dirname(parentSession), "subagent-artifacts");
    if (!existsSync(artifactsRootPath))
      return invalidExternalArtifact("the current parent has no artifact store");
    const artifactsRoot = realpathSync(artifactsRootPath);

    const suppliedPath = resolve(ctx.cwd, evidence.artifact);
    if (!existsSync(suppliedPath))
      return invalidExternalArtifact("the supplied output file is unavailable");
    const suppliedStat = lstatSync(suppliedPath);
    if (suppliedStat.isSymbolicLink() || !suppliedStat.isFile())
      return invalidExternalArtifact("the supplied output must be a non-symlink file");
    const canonicalArtifact = realpathSync(suppliedPath);
    const artifactRelative = relative(artifactsRoot, canonicalArtifact);
    const segments = artifactRelative.split(sep);
    if (
      artifactRelative.startsWith(`..${sep}`) ||
      artifactRelative === ".." ||
      segments[0] !== "outputs" ||
      !segments[1] ||
      segments.length < 3 ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(segments[1])
    )
      return invalidExternalArtifact(
        "the supplied output is not in this parent session's run output directory",
      );
    const outerRunId = segments[1];
    const outputRoot = realpathSync(join(artifactsRoot, "outputs", outerRunId));
    if (
      canonicalArtifact !== outputRoot &&
      !canonicalArtifact.startsWith(`${outputRoot}${sep}`)
    )
      return invalidExternalArtifact("the supplied output escapes its run directory");

    if (
      !completedSubagentRunBelongsToParent(
        ctx.sessionManager.getEntries(),
        outerRunId,
        evidence.runId,
        evidence.reviewer,
      )
    )
      return invalidExternalArtifact("the parent session has no matching completed child run");
    const metadata = completedSubagentMetadata(
      artifactsRoot,
      evidence.runId,
      evidence.reviewer,
    );
    if (!metadata)
      return invalidExternalArtifact("successful attested child metadata is unavailable");
    const transcriptPath = resolve(artifactsRoot, String(metadata.transcriptPath));
    if (!existsSync(transcriptPath))
      return invalidExternalArtifact("the child transcript is unavailable");
    const transcriptStat = lstatSync(transcriptPath);
    const canonicalTranscript = realpathSync(transcriptPath);
    if (
      transcriptStat.isSymbolicLink() ||
      !transcriptStat.isFile() ||
      (canonicalTranscript !== artifactsRoot &&
        !canonicalTranscript.startsWith(`${artifactsRoot}${sep}`))
    )
      return invalidExternalArtifact("the child transcript is outside the parent artifact store");
    const workspace = realpathSync(ctx.cwd);
    const authoritativePaths = authoritativeChildOutputPaths(
      parentSession,
      evidence.runId,
      workspace,
    );
    if (authoritativePaths.length === 0)
      return invalidExternalArtifact(
        "the claimed child session has no authoritative output path",
      );
    if (authoritativePaths.length > 1)
      return invalidExternalArtifact(
        "the claimed child session has ambiguous authoritative output paths",
      );
    let canonicalAuthoritativePath: string;
    try {
      canonicalAuthoritativePath = realpathSync(authoritativePaths[0]!);
    } catch {
      return invalidExternalArtifact(
        "the claimed child session's authoritative output is unavailable",
      );
    }
    if (canonicalAuthoritativePath !== canonicalArtifact)
      return invalidExternalArtifact(
        "the claimed child session does not authorize this exact output path",
      );
    return {
      root: outputRoot,
      path: canonicalArtifact,
      bytes: readStableRegularFile(canonicalArtifact),
    };
  } catch (error) {
    if (/^Error: External artifact is not authenticated completed subagent output/.test(String(error)))
      throw error;
    return invalidExternalArtifact(String(error));
  }
}

function authenticatedAuthoritativeChildOutput(
  ctx: ExtensionContext,
  evidence: GoalEvidence,
): Readonly<{ root: string; path: string; bytes: Buffer }> {
  if (
    !evidence.runId ||
    !evidence.reviewer ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(evidence.runId) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(evidence.reviewer)
  )
    return invalidExternalArtifact("reviewer or child runId is missing or malformed");
  const parentPath = resolve(sessionId(ctx));
  if (!existsSync(parentPath))
    return invalidExternalArtifact("the current parent session file is unavailable");
  const parentStat = lstatSync(parentPath);
  if (parentStat.isSymbolicLink() || !parentStat.isFile())
    return invalidExternalArtifact(
      "the current parent session must be a non-symlink file",
    );
  const authorizedPaths = authoritativeChildOutputPaths(
    realpathSync(parentPath),
    evidence.runId,
    realpathSync(ctx.cwd),
  );
  if (authorizedPaths.length === 0)
    return invalidExternalArtifact(
      "the claimed child session has no authoritative output path",
    );
  if (authorizedPaths.length > 1)
    return invalidExternalArtifact(
      "the claimed child session has ambiguous authoritative output paths",
    );
  return authenticatedSubagentOutput(ctx, {
    ...evidence,
    artifact: authorizedPaths[0],
  });
}

async function normalizeEvidenceArtifacts(
  ctx: ExtensionContext,
  action: GoalGateInput["action"],
  evidence: readonly GoalEvidence[],
): Promise<GoalEvidence[]> {
  const cwd = ctx.cwd;
  const currentSession = sessionId(ctx);
  return Promise.all(evidence.map(async (item) => {
    if (item.content === undefined && !item.artifact) return item;
    const kind = action === "research_ready" ? "research" : item.kind;
    if (!kind) return item;
    const workspace = realpathSync(cwd);
    const suppliedPath = item.artifact ? resolve(cwd, item.artifact) : undefined;
    const claimsChildProvenance =
      action === "research_ready" &&
      Boolean(item.reviewer) &&
      Boolean(item.runId);
    let authenticatedExternal:
      | Readonly<{ root: string; path: string; bytes: Buffer }>
      | undefined;
    if (suppliedPath && existsSync(suppliedPath)) {
      const canonical = realpathSync(suppliedPath);
      const isWorkspaceLocal =
        canonical === workspace || canonical.startsWith(`${workspace}${sep}`);
      if (claimsChildProvenance && isWorkspaceLocal)
        authenticatedExternal = authenticatedAuthoritativeChildOutput(
          ctx,
          item,
        );
      else if (!isWorkspaceLocal)
        authenticatedExternal = authenticatedSubagentOutput(ctx, item);
    }
    if (claimsChildProvenance && !authenticatedExternal)
      authenticatedExternal = authenticatedAuthoritativeChildOutput(ctx, item);
    const materializedEvidence =
      claimsChildProvenance && authenticatedExternal
        ? {
            ...item,
            content: undefined,
            artifact: authenticatedExternal.path,
          }
        : item;
    const materialized = await materializeGoalArtifact(
      cwd,
      currentSession,
      kind,
      materializedEvidence,
      { authenticatedExternal },
    );
    if (item.digest && item.digest !== materialized.digest)
      throw new Error(`${kind} artifact is not immutable/content-addressed: supplied digest conflicts with bytes.`);
    return { ...item, kind, artifact: materialized.artifact, digest: materialized.digest };
  }));
}

class MissingPrerequisitesError extends Error {
  readonly prerequisites: string[];
  constructor(prerequisites: string[]) {
    super(`Missing prerequisites: ${prerequisites.join("; ")}`);
    this.prerequisites = prerequisites;
  }
}

const SOURCE_PROOF_ACTIONS = new Set<GoalGateInput["action"]>([
  "increment_complete",
  "execution_complete",
  "validation_passed",
  "review_passed",
  "double_check_passed",
  "achieved",
]);

async function requireFreshSourceProof(
  snapshot: Awaited<ReturnType<typeof readGoalSnapshot>>,
  ctx: ExtensionContext,
  action: GoalGateInput["action"],
): Promise<Awaited<ReturnType<typeof readGoalSnapshot>>> {
  if (!SOURCE_PROOF_ACTIONS.has(action)) return snapshot;
  const currentFingerprint = sourceFingerprint(ctx.cwd);
  if (!currentFingerprint)
    throw new MissingPrerequisitesError([
      "source fingerprint unavailable; restore readable workspace bytes before recording proof",
    ]);
  const recordedFingerprint = snapshot.fields.source_fingerprint;
  if (!recordedFingerprint)
    throw new MissingPrerequisitesError([
      "source fingerprint baseline unavailable; refresh the plan before recording proof",
    ]);
  if (recordedFingerprint === currentFingerprint) return snapshot;

  const sourceRevision = Number(snapshot.fields.source_revision ?? "0") + 1;
  await updateGoalFields(
    ctx.cwd,
    snapshot.revision,
    {
      phase: "execute",
      source_revision: sourceRevision,
      source_fingerprint: currentFingerprint,
      validated_revision: -1,
      reviewed_revision: -1,
      double_checked_revision: -1,
      review_round: 0,
      double_check_started: false,
      last_gate: "source_changed",
      last_verdict: "not_yet",
      last_reason: `current source bytes changed outside the recorded proof boundary; stale evidence invalidated at revision ${sourceRevision}`,
    },
    sessionId(ctx),
  );
  throw new MissingPrerequisitesError([
    `source bytes changed; rerun execution proof, validation, review, and double-check for revision ${sourceRevision}`,
  ]);
}

export function freshSourceCommitCheck(
  snapshot: Awaited<ReturnType<typeof readGoalSnapshot>>,
  ctx: ExtensionContext,
  action: GoalGateInput["action"],
): (() => void) | undefined {
  if (!SOURCE_PROOF_ACTIONS.has(action)) return;
  const expectedFingerprint = snapshot.fields.source_fingerprint;
  return () => {
    const currentFingerprint = sourceFingerprint(ctx.cwd);
    if (!currentFingerprint || currentFingerprint !== expectedFingerprint)
      throw new MissingPrerequisitesError([
        "source bytes changed while this proof was being prepared; rerun the current-revision proof",
      ]);
  };
}

async function validateArtifacts(
  cwd: string,
  evidence: readonly GoalEvidence[],
  kinds: readonly string[],
  currentSession: string,
): Promise<void> {
  const workspace = realpathSync(cwd);
  const artifactRoot = resolve(
    dirname(goalStatePath(cwd, currentSession)),
    "artifacts",
  );
  const canonicalArtifactRoot = canonicalExistingAncestor(artifactRoot);
  if (
    !canonicalArtifactRoot ||
    (canonicalArtifactRoot !== workspace &&
      !canonicalArtifactRoot.startsWith(`${workspace}${sep}`))
  )
    throw new Error("Goal artifact root escapes the canonical workspace.");
  const missing = kinds
    .filter((kind) => {
      const item = evidenceOfKind(evidence, kind)[0];
      return !item?.artifact && item?.content === undefined;
    })
    .map((kind) => `${kind} artifact or inline content is required`);
  if (missing.length) throw new MissingPrerequisitesError(missing);
  for (const kind of kinds) {
    const item = evidenceOfKind(evidence, kind)[0];
    if (!item?.artifact || !item.digest)
      throw new Error(`${kind} artifact and digest are required.`);
    const path = resolve(cwd, item.artifact);
    if (path !== artifactRoot && !path.startsWith(`${artifactRoot}${sep}`))
      throw new Error(
        `${kind} artifact must be under the current session's goal artifact directory.`,
      );
    if (!existsSync(path)) throw new Error(`${kind} artifact does not exist.`);
    const canonicalRoot = realpathSync(artifactRoot);
    if (
      canonicalRoot !== workspace &&
      !canonicalRoot.startsWith(`${workspace}${sep}`)
    )
      throw new Error("Goal artifact root escapes the canonical workspace.");
    const canonicalPath = realpathSync(path);
    if (
      canonicalPath !== canonicalRoot &&
      !canonicalPath.startsWith(`${canonicalRoot}${sep}`)
    )
      throw new Error(
        `${kind} artifact symlink escapes the current session's goal artifact directory.`,
      );
    const digest = await artifactDigest(canonicalPath);
    if (digest !== item.digest || !contentAddressedArtifact(path, digest))
      throw new Error(`${kind} artifact is not immutable/content-addressed.`);
  }
}

async function validateTaskPromptReceipts(
  cwd: string,
  tasks: NonNullable<GoalGateInput["tasks"]>,
  currentSession: string,
): Promise<void> {
  for (const task of tasks) {
    if (
      (task.promptArtifact && !task.promptDigest) ||
      (!task.promptArtifact && task.promptDigest)
    )
      throw new Error(`Task ${task.id} has an incomplete prompt receipt.`);
    if (task.promptArtifact && task.promptDigest)
      await validateArtifacts(
        cwd,
        [
          {
            summary: task.text,
            kind: `task-${task.id}`,
            artifact: task.promptArtifact,
            digest: task.promptDigest,
          },
        ],
        [`task-${task.id}`],
        currentSession,
      );
  }
}

function requirePhase(current: GoalPhase, expected: GoalPhase): void {
  if (current !== expected)
    throw new Error(
      `Illegal goal transition: phase=${current}, expected=${expected}.`,
    );
}

async function applyGoalGate(
  input: GoalGateInput,
  ctx: ExtensionContext,
  mutationAllowed?: () => boolean,
): Promise<Awaited<ReturnType<typeof readGoalSnapshot>>> {
  let snapshot;
  try {
    snapshot = await readGoalSnapshot(ctx.cwd, sessionId(ctx));
  } catch {
    throw new Error("No /goal owned by the current Pi session.");
  }
  if (!goalBelongsToSession(snapshot.fields, sessionId(ctx)))
    throw new Error("No /goal owned by the current Pi session.");
  if (input.expectedRevision !== undefined && snapshot.revision !== input.expectedRevision)
    throw new Error(
      `Stale goal revision: expected ${input.expectedRevision}, current ${snapshot.revision}.`,
    );
  if (snapshot.status === "paused")
    throw new Error(
      "Goal is paused; resume it before recording phase or terminal gates.",
    );
  const blockedReviewRepair =
    snapshot.status === "blocked" &&
    input.action === "add_tasks" &&
    ["review", "double-check"].includes(snapshot.phase);
  if (snapshot.status !== "active" && !blockedReviewRepair)
    throw new Error(`Goal is terminal: ${snapshot.status}.`);
  snapshot = await requireFreshSourceProof(snapshot, ctx, input.action);
  const proofCommitCheck = freshSourceCommitCheck(snapshot, ctx, input.action);
  const evidence = await normalizeEvidenceArtifacts(
    ctx,
    input.action,
    input.evidence ?? [],
  );
  const sourceRevision = Number(snapshot.fields.source_revision ?? "0");
  const checklist = await readGoalChecklist(ctx.cwd, sessionId(ctx));

  if (input.action === "add_tasks") {
    if (!input.tasks?.length) throw new Error("add_tasks requires tasks.");
    await validateTaskPromptReceipts(ctx.cwd, input.tasks, sessionId(ctx));
    const openMust = input.tasks.some((task) => {
      if (task.priority !== "MUST") return false;
      const existing = checklist.items.find((item) => item.id === task.id);
      return (
        !existing ||
        existing.status !== "PROVEN" ||
        existing.evidenceRevision !== sourceRevision
      );
    });
    const repairLoop =
      openMust &&
      ["validate", "review", "double-check", "complete"].includes(
        snapshot.phase,
      );
    const result = await appendGoalTasksAndUpdateState(
      ctx.cwd,
      snapshot.revision,
      checklist.revision,
      input.tasks,
      {
        ...(repairLoop
          ? {
              status: "active",
              phase: "execute",
              validated_revision: -1,
              reviewed_revision: -1,
              double_checked_revision: -1,
              double_check_started: false,
              last_verdict: "not_yet",
            }
          : {}),
        last_gate: repairLoop ? "review_repair_added" : "add_tasks",
        last_reason: input.summary,
      },
      sessionId(ctx),
      {
        mutationAllowed,
        allowBlockedRepair: blockedReviewRepair && repairLoop,
      },
    );
    return result.snapshot;
  }

  if (input.action === "accept_directive") {
    if (!input.directiveId || !input.strategy || !input.taskIds?.length)
      throw new Error(
        "accept_directive requires directiveId, strategy, and checklist task IDs.",
      );
    for (const id of input.taskIds) {
      if (!checklist.items.some((item) => item.id === id))
        throw new Error(`Unknown directive task: ${id}.`);
    }
    await acceptGoalDirective(
      ctx.cwd,
      sessionId(ctx),
      input.directiveId,
      input.strategy,
      input.taskIds,
    );
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        last_gate: "accept_directive",
        last_reason: `${input.directiveId} accepted as ${input.strategy} work`,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "revise_task_prompt") {
    requirePhase(snapshot.phase, "execute");
    if (input.taskIds?.length !== 1)
      throw new Error("revise_task_prompt requires exactly one task ID.");
    await validateArtifacts(ctx.cwd, evidence, ["task-prompt"], sessionId(ctx));
    const id = input.taskIds[0];
    const task = checklist.items.find((item) => item.id === id);
    const lane = checklist.lanes.find((item) => item.taskId === id);
    const prompt = evidenceOfKind(evidence, "task-prompt")[0];
    if (
      !task ||
      !lane ||
      lane.state !== "failed" ||
      lane.failureClass !== "acceptance"
    )
      throw new Error(
        "Task prompt revision is allowed only after recorded lane acceptance failure.",
      );
    if (
      !prompt?.artifact ||
      !prompt.digest ||
      prompt.digest === task.promptDigest
    )
      throw new Error(
        "Task prompt revision requires new content-addressed bytes.",
      );
    const next = await updateGoalChecklist(
      ctx.cwd,
      checklist.revision,
      (current) => ({
        ...current,
        revision: current.revision + 1,
        items: current.items.map((item) =>
          item.id === id
            ? {
                ...item,
                promptArtifact: prompt.artifact,
                promptDigest: prompt.digest,
                status: "UNKNOWN",
                evidenceRevision: -1,
              }
            : item,
        ),
      }),
      sessionId(ctx),
    );
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        checklist_revision: next.revision,
        last_gate: "revise_task_prompt",
        last_reason: input.summary,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "repair_required") {
    if (!["review", "double-check"].includes(snapshot.phase))
      throw new Error(
        "repair_required is valid only for a repairable review or double-check finding.",
      );
    const persistedCritical = Number(
      snapshot.fields.unresolved_critical ?? "0",
    );
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        status: "active",
        phase: "execute",
        validated_revision: -1,
        reviewed_revision: -1,
        double_checked_revision: -1,
        double_check_started: false,
        unresolved_critical: Math.max(
          1,
          input.unresolvedCritical ?? 0,
          Number.isInteger(persistedCritical) && persistedCritical >= 0
            ? persistedCritical
            : 0,
        ),
        last_gate: "review_repair_required",
        last_verdict: "not_yet",
        last_reason: input.summary,
      },
      sessionId(ctx),
    );
  }

  if (["blocked", "impossible", "budget"].includes(input.action))
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        status: input.action,
        last_gate: input.action,
        last_verdict: input.action,
        last_reason: input.summary,
      },
      sessionId(ctx),
    );

  if (input.action === "contract_ready") {
    requirePhase(snapshot.phase, "intake");
    if (input.contract)
      return completeGoalContract(
        ctx.cwd,
        snapshot.revision,
        input.contract,
        input.summary,
        sessionId(ctx),
      );
    for (const section of [
      "Condition",
      "Verification",
      "Constraints",
      "Boundaries",
      "Blocked stop",
    ]) {
      const value = extractGoalSection(snapshot.text, section);
      if (!value || /^(?:Define|Record|Stop with the exact unlock)/.test(value))
        throw new Error(
          `Goal contract section is incomplete: ${section}. Pass contract fields to contract_ready.`,
        );
    }
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: "research",
        last_gate: "contract_ready",
        last_reason: input.summary,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "research_ready") {
    requirePhase(snapshot.phase, "research");
    await validateArtifacts(ctx.cwd, evidence, ["research"], sessionId(ctx));
    const fingerprint = sourceFingerprint(ctx.cwd);
    if (!fingerprint)
      throw new MissingPrerequisitesError([
        "source fingerprint unavailable; restore readable workspace bytes before finishing research",
      ]);
    const promptCouncil = input.promptCouncil ?? "skip";
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: promptCouncil === "required" ? "prompt" : "plan",
        prompt_council: promptCouncil,
        last_gate: "research_ready",
        last_reason: input.summary,
        research_fingerprint: fingerprint,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "prompts_ready") {
    requirePhase(snapshot.phase, "prompt");
    await validateArtifacts(
      ctx.cwd,
      evidence,
      ["domain-prompt", "engineering-prompt", "prompt-critique", "task-prompt"],
      sessionId(ctx),
    );
    const experts = [
      evidenceOfKind(evidence, "domain-prompt")[0],
      evidenceOfKind(evidence, "engineering-prompt")[0],
    ];
    if (
      experts[0]?.reviewer !== "domain-genius" ||
      experts[1]?.reviewer !== "prompt-engineering-expert" ||
      !experts[0]?.runId ||
      !experts[1]?.runId ||
      experts[0].runId === experts[1].runId ||
      !(await nativeRunRecorded(ctx, experts[0].runId, experts[0].reviewer)) ||
      !(await nativeRunRecorded(ctx, experts[1].runId, experts[1].reviewer))
    )
      throw new Error(
        "Distinct completed native domain-genius and prompt-engineering-expert runs are required.",
      );
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: "plan",
        prompt_council: "completed",
        last_gate: "prompts_ready",
        last_reason: input.summary,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "plan_ready") {
    requirePhase(snapshot.phase, "plan");
    const fingerprint = sourceFingerprint(ctx.cwd);
    if (!fingerprint)
      throw new MissingPrerequisitesError([
        "source fingerprint unavailable; restore readable workspace bytes before approving the plan baseline",
      ]);
    await validateArtifacts(
      ctx.cwd,
      evidence,
      snapshot.fields.prompt_council === "completed"
        ? ["plan", "task-prompt"]
        : ["plan"],
      sessionId(ctx),
    );
    if (!input.tasks?.some((task) => task.priority === "MUST"))
      throw new Error("A goal plan requires at least one MUST task.");
    const promoted = (await readTaskLedger(ctx.cwd, sessionId(ctx))).items.filter(
      (item) =>
        item.status === "promoted" &&
        item.lastReason ===
          `promoted to goal ${snapshot.fields.original_request_sha256}`,
    );
    for (const item of promoted)
      if (!input.tasks?.some((task) => task.id === item.id))
        throw new Error(
          `Goal plan must preserve promoted queue task ID ${item.id}.`,
        );
    await validateTaskPromptReceipts(
      ctx.cwd,
      input.tasks ?? [],
      sessionId(ctx),
    );
    const next = await appendGoalTasks(
      ctx.cwd,
      checklist.revision,
      input.tasks ?? [],
      sessionId(ctx),
    );
    await updateGoalChecklist(
      ctx.cwd,
      next.revision,
      (current) => ({
        ...current,
        revision: current.revision + 1,
        items: current.items.map((item) => {
          const task = input.tasks?.find(
            (candidate) => candidate.id === item.id,
          );
          return task?.promptArtifact && task.promptDigest
            ? {
                ...item,
                promptArtifact: task.promptArtifact,
                promptDigest: task.promptDigest,
              }
            : item;
        }),
      }),
      sessionId(ctx),
    );
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: "execute",
        plan_approved: true,
        source_fingerprint: fingerprint,
        review_mode: input.reviewMode ?? "final-only",
        checklist_revision: next.revision + 1,
        last_gate: "plan_ready",
        last_reason: input.summary,
      },
      sessionId(ctx),
    );
  }

  if (input.action === "increment_complete") {
    requirePhase(snapshot.phase, "execute");
    if (input.sourceRevision !== undefined && input.sourceRevision !== sourceRevision)
      throw new Error(
        "Increment evidence is stale for the current source revision.",
      );
    requireSuccessfulCommand(evidence);
    if (snapshot.fields.review_mode === "per-increment")
      await requireIndependentReview(evidence, ctx);
    if (
      !input.docsImpact ||
      (input.docsImpact.kind === "updated" &&
        !input.docsImpact.paths?.length) ||
      (input.docsImpact.kind === "not-needed" && !input.docsImpact.reason)
    )
      throw new Error("A documentation-impact disposition is required.");
    if (!input.taskIds?.length) throw new Error("Increment requires task IDs.");
    for (const id of input.taskIds) {
      const task = checklist.items.find((item) => item.id === id);
      if (!task) throw new Error(`Unknown increment task: ${id}.`);
      if (task.promptArtifact && task.promptDigest) {
        const currentDigest = await artifactDigest(
          resolve(ctx.cwd, task.promptArtifact),
        );
        if (currentDigest !== task.promptDigest)
          throw new Error(`Task ${id} prompt bytes changed after dispatch.`);
      }
      const lane = checklist.lanes.find((item) => item.taskId === id);
      if (
        lane &&
        (lane.state !== "accepted" ||
          lane.acceptedRevision !== sourceRevision ||
          lane.promptArtifact !== task.promptArtifact ||
          lane.promptDigest !== task.promptDigest ||
          !(await nativeRunRecorded(ctx, lane.nativeRunId, lane.agent)))
      )
        throw new Error(
          `Task ${id} lane acceptance is stale or not bound to its native run/prompt receipt.`,
        );
    }
    const next = await updateGoalChecklist(
      ctx.cwd,
      checklist.revision,
      (current) => ({
        ...current,
        revision: current.revision + 1,
        items: current.items.map((item) =>
          input.taskIds?.includes(item.id)
            ? { ...item, status: "PROVEN", evidenceRevision: sourceRevision }
            : item,
        ),
      }),
      sessionId(ctx),
      { beforeCommit: proofCommitCheck },
    );
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        checklist_revision: next.revision,
        last_gate: "increment_complete",
        last_reason: input.summary,
        ...(input.unresolvedCritical !== undefined
          ? { unresolved_critical: input.unresolvedCritical }
          : {}),
      },
      sessionId(ctx),
      undefined,
      proofCommitCheck,
    );
  }

  if (input.action === "execution_complete") {
    requirePhase(snapshot.phase, "execute");
    if (Number(snapshot.fields.unresolved_critical ?? "0") !== 0)
      throw new Error(
        "Execution cannot finish while a critical review finding remains unresolved.",
      );
    const current = await readGoalChecklist(ctx.cwd, sessionId(ctx));
    if (
      current.items.some(
        (item) =>
          item.priority === "MUST" &&
          (item.status !== "PROVEN" ||
            item.evidenceRevision !== sourceRevision),
      )
    )
      throw new Error(
        "Every MUST task must have current-revision proof before validation begins.",
      );
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: "validate",
        last_gate: "execution_complete",
        last_reason: input.summary,
      },
      sessionId(ctx),
      undefined,
      proofCommitCheck,
    );
  }

  if (input.action === "validation_passed") {
    requirePhase(snapshot.phase, "validate");
    if (input.sourceRevision !== undefined && input.sourceRevision !== sourceRevision)
      throw new Error("Validation is stale for the current source revision.");
    const current = await readGoalChecklist(ctx.cwd, sessionId(ctx));
    if (
      current.items.some(
        (item) =>
          item.priority === "MUST" &&
          (item.status !== "PROVEN" ||
            item.evidenceRevision !== sourceRevision),
      )
    )
      throw new Error(
        "Every MUST task must have current-revision proof before validation passes.",
      );
    requireSuccessfulCommand(evidence);
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: "review",
        validated_revision: sourceRevision,
        last_gate: "validation_passed",
        last_reason: input.summary,
      },
      sessionId(ctx),
      undefined,
      proofCommitCheck,
    );
  }

  if (input.action === "review_passed") {
    requirePhase(snapshot.phase, "review");
    if (input.sourceRevision !== undefined && input.sourceRevision !== sourceRevision)
      throw new Error("Review is stale for the current source revision.");
    const current = await readGoalChecklist(ctx.cwd, sessionId(ctx));
    if (
      current.items.some(
        (item) =>
          item.priority === "MUST" &&
          (item.status !== "PROVEN" ||
            item.evidenceRevision !== sourceRevision),
      )
    )
      throw new Error(
        "Every MUST task must have current-revision proof before review passes.",
      );
    if (Number(snapshot.fields.validated_revision) !== sourceRevision)
      throw new Error(
        "Review cannot pass without current-revision validation.",
      );
    if (
      Number(snapshot.fields.unresolved_critical ?? "0") !== 0 ||
      (input.unresolvedCritical ?? 0) !== 0
    )
      throw new Error("Review cannot pass with unresolved critical defects.");
    await requireIndependentReview(evidence, ctx);
    const reviewRound = Number(snapshot.fields.review_round ?? "0") + 1;
    if (!Number.isInteger(reviewRound) || reviewRound < 1)
      throw new Error("Review round state is invalid.");
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: "double-check",
        reviewed_revision: sourceRevision,
        review_round: reviewRound,
        double_check_started: false,
        unresolved_critical: 0,
        last_gate: "review_passed",
        last_reason: input.summary,
      },
      sessionId(ctx),
      undefined,
      proofCommitCheck,
    );
  }

  if (input.action === "double_check_passed") {
    requirePhase(snapshot.phase, "double-check");
    if (snapshot.fields.double_check_started !== "true")
      throw new Error(
        "Double-check cannot pass until the dedicated double-check skill has expanded in its bounded final-check turn.",
      );
    if (input.sourceRevision !== undefined && input.sourceRevision !== sourceRevision)
      throw new Error("Double-check is stale for the current source revision.");
    if (
      Number(snapshot.fields.validated_revision) !== sourceRevision ||
      Number(snapshot.fields.reviewed_revision) !== sourceRevision
    )
      throw new Error(
        "Double-check cannot pass without current validation and review.",
      );
    const current = await readGoalChecklist(ctx.cwd, sessionId(ctx));
    if (
      current.items.some(
        (item) =>
          item.priority === "MUST" &&
          (item.status !== "PROVEN" ||
            item.evidenceRevision !== sourceRevision),
      )
    )
      throw new Error(
        "Every MUST task must have current-revision proof before double-check passes.",
      );
    if (Number(snapshot.fields.unresolved_critical ?? "0") !== 0)
      throw new Error(
        "Double-check cannot pass with unresolved critical defects.",
      );
    // The dedicated review phase already requires a fresh independent run.
    // The expanded double-check skill proves the final bytes with a rerunnable
    // command and must not launch a second ceremonial reviewer.
    requireSuccessfulCommand(evidence);
    return updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase: "complete",
        double_checked_revision: sourceRevision,
        last_gate: "double_check_passed",
        last_reason: input.summary,
      },
      sessionId(ctx),
      undefined,
      proofCommitCheck,
    );
  }

  if (input.action === "achieved") {
    const achieved = await achieveGoalAtomically(
      ctx.cwd,
      sessionId(ctx),
      snapshot.revision,
      input.summary,
      { beforeCommit: proofCommitCheck },
    );
    const current = await readGoalChecklist(ctx.cwd, sessionId(ctx));
    await completePromotedTaskItems(
      ctx.cwd,
      sessionId(ctx),
      achieved.fields.original_request_sha256 ?? "",
      new Set(
        current.items
          .filter(
            (item) =>
              item.status === "PROVEN" &&
              item.evidenceRevision === sourceRevision,
          )
          .map((item) => item.id),
      ),
      { mutationAllowed },
    ).catch((error) =>
      ctx.ui.notify(
        `Goal achieved, but promoted queue receipts need reconciliation: ${String(error)}`,
        "warning",
      ),
    );
    return achieved;
  }

  throw new Error(`Unsupported goal gate action: ${input.action}`);
}

function safeFindInspection(argv: readonly string[]): boolean {
  const valuePredicates = new Set([
    "-maxdepth",
    "-mindepth",
    "-type",
    "-name",
    "-iname",
    "-path",
    "-ipath",
    "-regex",
    "-iregex",
  ]);
  const booleanPredicates = new Set(["!", "-not", "-a", "-o", "-and", "-or"]);
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (booleanPredicates.has(token) || !token.startsWith("-")) continue;
    if (!valuePredicates.has(token)) return false;
    if (!argv[++index] || argv[index]!.startsWith("-")) return false;
  }
  return true;
}

function safeGitInspection(argv: readonly string[]): boolean {
  let index = 1;
  if (argv[index] === "-C") {
    if (!argv[index + 1]) return false;
    index += 2;
  }
  const subcommand = argv[index];
  if (!subcommand || !SAFE_GIT.has(subcommand)) return false;
  const rest = argv.slice(index + 1);
  // No inspection command may select an output file or patch-emitting mode.
  if (
    rest.some(
      (arg) =>
        arg === "--output" ||
        arg.startsWith("--output=") ||
        arg === "-o" ||
        arg === "--ext-diff" ||
        arg === "--textconv",
    )
  )
    return false;
  if (subcommand === "branch")
    return (
      rest.length === 0 ||
      rest.every((arg) =>
        [
          "-a",
          "-r",
          "-v",
          "--all",
          "--remotes",
          "--verbose",
          "--list",
        ].includes(arg),
      )
    );
  if (subcommand === "tag")
    return rest.length === 0 || rest[0] === "-l" || rest[0] === "--list";
  if (subcommand === "remote")
    return (
      rest.length === 0 ||
      (rest.length === 1 && rest[0] === "-v") ||
      (rest[0] === "get-url" && rest.length <= 3)
    );
  return true;
}

function inspectionCommand(command: string): boolean {
  const argv = singleArgv(command);
  if (!argv) return false;
  if (argv[0] === "find") return safeFindInspection(argv);
  if (SAFE_SHELL_COMMANDS.has(argv[0])) return true;
  return argv[0] === "git" && safeGitInspection(argv);
}

function reservedGoalControlWrite(
  event: ToolCallEvent,
  cwd: string,
  currentSession: string,
): boolean {
  if (!MUTATING_TOOLS.has(event.toolName)) return false;
  const path = (event.input as { path?: unknown }).path;
  if (typeof path !== "string") return false;
  const target = resolve(cwd, path);
  const goalRoot = resolve(goalRootPath(cwd));
  const artifactRoot = resolve(
    dirname(goalStatePath(cwd, currentSession)),
    "artifacts",
  );
  return (
    (target === goalRoot || target.startsWith(`${goalRoot}${sep}`)) &&
    !(target === artifactRoot || target.startsWith(`${artifactRoot}${sep}`))
  );
}

function canonicalExistingAncestor(target: string): string | undefined {
  let candidate = resolve(target);
  for (;;) {
    try {
      return realpathSync(candidate);
    } catch {
      // A dangling symlink is not a missing path: reject it instead of walking
      // past it and treating a lexical descendant as workspace-contained.
      try {
        if (lstatSync(candidate).isSymbolicLink()) return;
      } catch {
        // This component truly does not exist; keep walking to its parent.
      }
      const parent = dirname(candidate);
      if (parent === candidate) return;
      candidate = parent;
    }
  }
}

function canonicalDescendant(target: string, root: string): boolean {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(target);
  if (
    resolvedTarget !== resolvedRoot &&
    !resolvedTarget.startsWith(`${resolvedRoot}${sep}`)
  )
    return false;
  try {
    // Artifact directories may not exist until the first approved write. In
    // that case bind both paths to the root's nearest real ancestor; any
    // existing or dangling symlink on the target walk is still rejected.
    const canonicalRoot = realpathSync(resolvedRoot);
    const ancestor = canonicalExistingAncestor(resolvedTarget);
    return Boolean(
      ancestor &&
        (ancestor === canonicalRoot ||
          ancestor.startsWith(`${canonicalRoot}${sep}`)),
    );
  } catch {
    const rootAncestor = canonicalExistingAncestor(resolvedRoot);
    const targetAncestor = canonicalExistingAncestor(resolvedTarget);
    return Boolean(
      rootAncestor &&
        targetAncestor &&
        (targetAncestor === rootAncestor ||
          targetAncestor.startsWith(`${rootAncestor}${sep}`)),
    );
  }
}

function runtimeArtifactWrite(
  event: ToolCallEvent,
  cwd: string,
  currentSession: string,
): boolean {
  if (!mutationToolCall(event)) return false;
  const path = (event.input as { path?: unknown }).path;
  if (typeof path !== "string") return false;
  const target = resolve(cwd, path);
  const artifactRoot = resolve(
    dirname(goalStatePath(cwd, currentSession)),
    "artifacts",
  );
  const workspace = realpathSync(cwd);
  const canonicalRoot = canonicalExistingAncestor(artifactRoot);
  if (
    !canonicalRoot ||
    (canonicalRoot !== workspace &&
      !canonicalRoot.startsWith(`${workspace}${sep}`))
  )
    return false;
  return canonicalDescendant(target, artifactRoot);
}

async function immutableTaskPromptWrite(
  event: ToolCallEvent,
  cwd: string,
  currentSession: string,
): Promise<boolean> {
  if (!runtimeArtifactWrite(event, cwd, currentSession)) return false;
  const path = (event.input as { path?: unknown }).path;
  if (typeof path !== "string") return false;
  const target = resolve(cwd, path);
  const checklist = await readGoalChecklist(cwd, currentSession);
  return checklist.items.some((task) => {
    if (!task.promptArtifact || !task.promptDigest) return false;
    const prompt = resolve(cwd, task.promptArtifact);
    if (target === prompt) return true;
    try {
      const targetMetadata = lstatSync(target);
      const promptMetadata = lstatSync(prompt);
      return (
        (targetMetadata.dev === promptMetadata.dev &&
          targetMetadata.ino === promptMetadata.ino) ||
        realpathSync(target) === realpathSync(prompt)
      );
    } catch {
      return false;
    }
  });
}

function allowedPath(
  target: string,
  cwd: string,
  patterns: readonly string[],
): boolean {
  const resolved = resolve(cwd, target);
  const canonicalCwd = realpathSync(cwd);
  // Resolve the nearest existing ancestor, including every symlink component,
  // so new and dangling descendants cannot escape through a repository link.
  const candidate = relative(cwd, resolved).split(sep).join("/");
  if (candidate.startsWith("../") || candidate === "..") return false;
  // Examine every existing path component, not only a final target. This
  // catches nested/dangling links while allowing a completely new approved
  // descendant to be created.
  let probe = canonicalCwd;
  for (const segment of candidate.split("/").filter(Boolean)) {
    probe = join(probe, segment);
    try {
      const metadata = lstatSync(probe);
      if (!metadata.isSymbolicLink()) continue;
      const canonical = realpathSync(probe);
      if (
        canonical !== canonicalCwd &&
        !canonical.startsWith(`${canonicalCwd}${sep}`)
      )
        return false;
    } catch {
      // A dangling link throws from realpathSync and is not a safe scope.
      try {
        if (lstatSync(probe).isSymbolicLink()) return false;
      } catch {
        break;
      }
    }
  }
  return patterns.some((pattern) => {
    const normalized = pattern.replace(/^\.\//, "").split(sep).join("/");
    if (normalized === "**") return true;
    if (normalized.endsWith("/**"))
      return (
        candidate === normalized.slice(0, -3) ||
        candidate.startsWith(normalized.slice(0, -2))
      );
    return candidate === normalized;
  });
}

function mutationToolCall(event: ToolCallEvent): boolean {
  if (MUTATING_TOOLS.has(event.toolName)) return true;
  if (event.toolName !== "lsp_navigation") return false;
  const input = event.input as { operation?: unknown; apply?: unknown };
  return (
    input.operation === "rename" ||
    (input.operation === "executeCommand" && input.apply === true)
  );
}

async function sourceMutationIntegrityError(
  event: ToolCallEvent,
  ctx: ExtensionContext,
): Promise<string | undefined> {
  if (
    !mutationToolCall(event) ||
    runtimeArtifactWrite(event, ctx.cwd, sessionId(ctx))
  )
    return;
  const path = (event.input as { path?: unknown }).path;
  if (typeof path !== "string")
    return "Goal source mutation requires an explicit scoped path.";
  const target = resolve(ctx.cwd, path);
  const goalRoot = resolve(goalRootPath(ctx.cwd));
  if (
    (target === goalRoot || target.startsWith(`${goalRoot}${sep}`)) &&
    !runtimeArtifactWrite(event, ctx.cwd, sessionId(ctx))
  )
    return "Goal state/checklist control files are extension-owned and cannot be edited by tools.";
  if (!allowedPath(path, ctx.cwd, ["**"]))
    return `Goal mutation path escapes the canonical workspace or crosses an unsafe symlink: ${path}.`;
  return;
}

function runtimeScopeKey(ctx: ExtensionContext): string {
  let workspace = resolve(ctx.cwd);
  try {
    workspace = realpathSync(workspace);
  } catch {
    // A missing workspace will fail later integrity checks; keep the resolved
    // identity deterministic for pending-call cleanup.
  }
  return `${liveSessionId(ctx)}\u0000${workspace}`;
}

function pendingFingerprintKey(
  ctx: ExtensionContext,
  toolCallId: string,
): string {
  return `${runtimeScopeKey(ctx)}\u0000${toolCallId}`;
}

async function validateSubagentPromptReceipt(
  event: ToolCallEvent,
  ctx: ExtensionContext,
  snapshot: Awaited<ReturnType<typeof readGoalSnapshot>>,
): Promise<GoalPromptDispatchValidation> {
  if (event.toolName !== "subagent") return {};
  const input = event.input as Record<string, unknown>;
  const action = typeof input.action === "string" ? input.action : undefined;
  if (action && !["resume", "steer"].includes(action)) return {};
  if (
    [
      "worktree",
      "gate",
      "acceptance",
      "output",
      "outputFile",
      "outputPath",
      "workspace",
    ].some((key) => input[key] !== undefined)
  )
    return {
      error:
        "Prompt-receipted /goal delegation cannot override worktree, gate, acceptance, output, or workspace routing.",
    };
  if (
    input.cwd !== undefined &&
    (typeof input.cwd !== "string" ||
      !sameCanonicalDirectory(ctx.cwd, resolve(ctx.cwd, input.cwd)))
  )
    return {
      error:
        "Prompt-receipted /goal delegation must use the authenticated bound goal workspace.",
    };
  if (!validGoalSubagentControl(input.control))
    return {
      error:
        "Prompt-receipted /goal delegation requires the standard runtime control policy.",
    };
  const checklist = await readGoalChecklist(ctx.cwd, sessionId(ctx));
  const sourceRevision = Number(snapshot.fields.source_revision ?? "0");
  const receiptTasks = checklist.items.filter(
    (task) =>
      task.promptArtifact &&
      task.promptDigest &&
      (task.status !== "PROVEN" ||
        task.evidenceRevision !== sourceRevision),
  );
  if (receiptTasks.length === 0)
    return {
      error:
        "Active /goal delegation requires an actionable checklist task with an immutable task prompt receipt before dispatch.",
    };
  const binding = promptDispatchBinding(input);
  if (!binding)
    return {
      error:
        "Prompt-receipted /goal workflows require exactly one static runs.run child with literal key, agent, and task fields; direct single-child launches require literal agent and task fields.",
    };
  for (const task of receiptTasks) {
    const promptArtifact = task.promptArtifact!;
    const promptDigest = task.promptDigest!;
    if (
      !binding.promptText.includes(task.id) ||
      !binding.promptText.includes(promptArtifact) ||
      !binding.promptText.includes(promptDigest)
    )
      continue;
    const path = resolve(ctx.cwd, promptArtifact);
    if ((await artifactDigest(path)) === promptDigest)
      return {
        task,
        mode: binding.mode,
        workflowKey: binding.workflowKey,
        reviewer: binding.reviewer,
      };
  }
  return {
    error:
      "Active /goal delegation requires a current taskId, prompt artifact path, and matching SHA-256 digest from the immutable checklist revision.",
  };
}

function validGoalSubagentControl(value: unknown): boolean {
  if (value === undefined) return true;
  const control = objectRecord(value);
  if (!control) return false;
  const expected: Record<string, unknown> = {
    enabled: true,
    needsAttentionAfterMs: 120000,
    activeNoticeAfterMs: 180000,
    activeNoticeAfterTurns: 24,
    activeNoticeAfterTokens: 120000,
    failedToolAttemptsBeforeAttention: 3,
    notifyOn: ["active_long_running", "needs_attention"],
    notifyChannels: ["event"],
  };
  return (
    Object.keys(control).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, expectedValue]) =>
      Array.isArray(expectedValue)
        ? Array.isArray(control[key]) &&
          canonicalJson(control[key]) === canonicalJson(expectedValue)
        : control[key] === expectedValue,
    )
  );
}

async function goalToolCall(
  event: ToolCallEvent,
  ctx: ExtensionContext,
  pending: Map<string, Fingerprint>,
  executionCwd = ctx.cwd,
  recordPromptDispatch?: (receipt: GoalPromptDispatchReceipt) => void,
) {
  if (reservedGoalControlWrite(event, ctx.cwd, sessionId(ctx)))
    return {
      block: true,
      reason:
        "Goal state/checklist control files are extension-owned and cannot be edited by tools.",
    };
  let snapshot;
  try {
    snapshot = await readGoalSnapshot(ctx.cwd, sessionId(ctx));
  } catch {
    return;
  }
  if (!goalBelongsToSession(snapshot.fields, sessionId(ctx))) return;
  if (await immutableTaskPromptWrite(event, ctx.cwd, sessionId(ctx)))
    return {
      block: true,
      reason:
        "Accepted task prompt artifacts are immutable; create new content-addressed prompt bytes and use the supported task-prompt revision or repair path.",
    };
  if (snapshot.status !== "active") {
    if (snapshot.status === "paused") {
      if (event.toolName === "bash" || mutationToolCall(event))
        return {
          block: true,
          reason:
            "Paused goals block Bash and source mutations; resume before changing workspace state.",
        };
      if (reservedGoalControlWrite(event, ctx.cwd, sessionId(ctx)))
        return {
          block: true,
          reason:
            "Paused goal state/checklist control files remain extension-owned.",
        };
    }
    return;
  }
  if (reservedGoalControlWrite(event, ctx.cwd, sessionId(ctx)))
    return {
      block: true,
      reason:
        "Goal state/checklist control files are extension-owned and cannot be edited by tools.",
    };
  if (event.toolName === "subagent") {
    if (
      ["execute", "validate", "review", "double-check", "complete"].includes(
        snapshot.phase,
      )
    ) {
      const promptReceipt = await validateSubagentPromptReceipt(
        event,
        ctx,
        snapshot,
      );
      if (promptReceipt.error)
        return { block: true, reason: promptReceipt.error };
      if (promptReceipt.task) {
        if (!recordPromptDispatch)
          return {
            block: true,
            reason:
              "Active /goal delegation could not durably record its prompt receipt.",
          };
        recordPromptDispatch({
          version: 1,
          sessionId: sessionId(ctx),
          goalId: goalIdentity(snapshot.fields),
          workspace: realpathSync(ctx.cwd),
          toolCallId: event.toolCallId,
          taskId: promptReceipt.task.id,
          promptArtifact: promptReceipt.task.promptArtifact!,
          promptDigest: promptReceipt.task.promptDigest!,
          inputDigest: promptDispatchInputDigest(event.input),
          mode: promptReceipt.mode!,
          workflowKey: promptReceipt.workflowKey,
          reviewer: promptReceipt.reviewer,
          createdAt: new Date().toISOString(),
        });
      }
    }
  }
  const command =
    event.toolName === "bash"
      ? (event.input as { command?: unknown }).command
      : undefined;
  const integrityError = await sourceMutationIntegrityError(event, ctx);
  if (integrityError) return { block: true, reason: integrityError };
  if (
    typeof command === "string" &&
    !inspectionCommand(command) &&
    !safeBuildCommand(command, ctx.cwd)
  )
      return {
        block: true,
        reason:
          "Active /goal Bash is limited to inspection plus declared or standard build/test/validation runners; use path-scoped tools for source mutation.",
      };
  // Allowed build/test/install commands may still rewrite generated source.
  // Fingerprint every non-inspection Bash call and invalidate only when bytes
  // actually changed; never trust a command label as proof of immutability.
  const mutationPossible =
    mutationToolCall(event) ||
    (typeof command === "string" && !inspectionCommand(command));
  if (mutationPossible) {
    const before = sourceFingerprint(ctx.cwd);
    if (!before)
      return {
        block: true,
        reason:
          "Source fingerprint unavailable; restore readable workspace bytes before mutation.",
      };
    pending.set(pendingFingerprintKey(ctx, event.toolCallId), {
      before,
      mutationPossible,
    });
  }
  if (
    typeof command === "string" &&
    !sameCanonicalDirectory(ctx.cwd, executionCwd)
  )
    (event.input as { command: string }).command =
      `cd -- ${shellQuote(realpathSync(ctx.cwd))} && ${command}`;
}

async function goalToolResult(
  event: { toolCallId: string; isError: boolean },
  ctx: ExtensionContext,
  pending: Map<string, Fingerprint>,
): Promise<void> {
  const key = pendingFingerprintKey(ctx, event.toolCallId);
  const tracked = pending.get(key);
  pending.delete(key);
  if (!tracked || !tracked.mutationPossible) return;
  const after = sourceFingerprint(ctx.cwd);
  if (after && after === tracked.before) return;
  try {
    const snapshot = await readGoalSnapshot(ctx.cwd, sessionId(ctx));
    if (
      snapshot.status !== "active" ||
      !goalBelongsToSession(snapshot.fields, sessionId(ctx))
    )
      return;
    const sourceRevision = Number(snapshot.fields.source_revision ?? "0") + 1;
    const phase = ["validate", "review", "double-check", "complete"].includes(
      snapshot.phase,
    )
      ? "execute"
      : snapshot.phase;
    await updateGoalFields(
      ctx.cwd,
      snapshot.revision,
      {
        phase,
        source_revision: sourceRevision,
        source_fingerprint: after ?? "unavailable",
        validated_revision: -1,
        reviewed_revision: -1,
        double_checked_revision: -1,
        review_round: 0,
        double_check_started: false,
        last_gate: "source_changed",
        last_verdict: "not_yet",
        last_reason: `${after ? "source changed" : "source fingerprint became unavailable"}; current task proof and downstream evidence are stale at revision ${sourceRevision}${phase === "execute" ? "; returning to execution proof, validation, and independent review" : ""}`,
      },
      sessionId(ctx),
    );
  } catch {
    // Goal state may have been cleared while the tool was running.
  }
}

export default function goalExtension(pi: ExtensionAPI): void {
  type LiveGeneration = Readonly<{
    identity: string;
    generation: number;
    live: boolean;
  }>;
  const queues = new Map<string, QueueState>();
  const pending = new Map<string, Fingerprint>();
  const workspaceBindings = new Map<string, string>();
  const workspaceBindingRequests = new Map<string, string>();
  const goalStartQueues = new Map<string, Promise<void>>();
  const liveGenerations = new WeakMap<object, LiveGeneration>();
  let nextLiveGeneration = 0;

  const renewLiveGeneration = (ctx: ExtensionContext): LiveGeneration => {
    const generation = Object.freeze({
      identity: liveSessionId(ctx),
      generation: ++nextLiveGeneration,
      live: true,
    });
    liveGenerations.set(ctx.sessionManager as object, generation);
    return generation;
  };
  const liveGenerationFor = (
    ctx: ExtensionContext,
  ): LiveGeneration | undefined => {
    const manager = ctx.sessionManager as object;
    const current = liveGenerations.get(manager);
    if (current) return current.live ? current : undefined;
    return renewLiveGeneration(ctx);
  };
  const retireLiveGeneration = (ctx: ExtensionContext): void => {
    const manager = ctx.sessionManager as object;
    const current = liveGenerations.get(manager);
    liveGenerations.set(
      manager,
      Object.freeze({
        identity: current?.identity ?? liveSessionId(ctx),
        generation: current?.generation ?? ++nextLiveGeneration,
        live: false,
      }),
    );
  };
  const operationFenceFor = (ctx: ExtensionContext): GoalOperationFence => {
    const generation = liveGenerationFor(ctx);
    if (!generation)
      throw new Error("The goal session has already shut down.");
    const capability = liveSessionCapability(ctx);
    const leaseCurrent = () =>
      liveGenerations.get(ctx.sessionManager as object) === generation &&
      generation.live &&
      // Reuse the shared verifier rather than trusting a durable session ID.
      authenticatesLiveSessionCapability(generation.identity, capability);
    return {
      live: leaseCurrent,
      // Pi binds this API to the captured AgentSession runner. Another live
      // session owns a distinct runner and cannot receive this delivery.
      deliveryAllowed: leaseCurrent,
    };
  };
  const recordGoalWorkspaceBinding = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    const record = value as Partial<GoalWorkspaceBindingRecord>;
    if (
      record.version !== 1 ||
      typeof record.sessionId !== "string" ||
      !record.sessionId ||
      typeof record.liveSessionId !== "string" ||
      !record.liveSessionId ||
      typeof record.workspace !== "string" ||
      !record.workspace ||
      typeof record.requestId !== "string" ||
      !record.requestId ||
      !authenticatesLiveSessionCapability(
        record.liveSessionId,
        record.liveSessionCapability,
      )
    )
      return;
    const durableRecord: GoalWorkspaceBindingRecord = {
      version: 1,
      sessionId: record.sessionId,
      workspace: record.workspace,
      requestId: record.requestId,
    };
    let workspace: string | undefined;
    try {
      workspace = goalWorkspaceBinding(
        [
          {
            type: "custom",
            customType: GOAL_BINDING_ENTRY,
            data: durableRecord,
          },
        ] as unknown as ReturnType<
          ExtensionContext["sessionManager"]["getEntries"]
        >,
        record.sessionId,
      );
    } catch {
      return;
    }
    if (!workspace) return;
    workspaceBindings.set(record.liveSessionId, workspace);
    workspaceBindingRequests.set(record.liveSessionId, record.requestId);
  };
  pi.events.on(GOAL_WORKSPACE_BOUND_EVENT, recordGoalWorkspaceBinding);
  pi.events.on(
    CONDUCTOR_NATIVE_RECEIPT_EVENT,
    recordLiveNativeReceipt,
  );

  const serializeGoalStart = <T>(
    currentSession: string,
    work: () => Promise<T>,
  ): Promise<T> => {
    const prior = goalStartQueues.get(currentSession) ?? Promise.resolve();
    const result = prior.then(work, work);
    goalStartQueues.set(
      currentSession,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  };

  const restoreWorkspaceBinding = (
    ctx: ExtensionContext,
  ): string | undefined => {
    const currentLiveSession = liveSessionId(ctx);
    const cached = workspaceBindings.get(currentLiveSession);
    if (cached) return cached;
    const record = goalWorkspaceBindingRecord(
      ctx.sessionManager.getEntries(),
      sessionId(ctx),
    );
    if (!record) return undefined;
    workspaceBindings.set(currentLiveSession, record.workspace);
    workspaceBindingRequests.set(currentLiveSession, record.requestId);
    return record.workspace;
  };

  const contextFor = <T extends ExtensionContext>(ctx: T): T => {
    const workspace = restoreWorkspaceBinding(ctx);
    return workspace
      ? contextAtWorkspace(ctx, workspace)
      : contextAtPreferredWorkspace(ctx);
  };

  pi.registerCommand("goal", {
    description:
      "Start, inspect, pause, resume, or clear the session-owned Pi goal loop",
    handler: async (args, ctx) => {
      try {
        const goalCtx = contextFor(ctx);
        await runGoalCommand(pi, args, goalCtx, operationFenceFor(goalCtx));
      } catch (error) {
        ctx.ui.notify(String(error), "warning");
      }
    },
  });
  pi.registerCommand("develop", {
    description:
      "Run one or many engineering tasks through the canonical bounded /goal loop; use /develop queued to promote dependency-ready tracked tasks",
    handler: async (args, ctx) => {
      try {
        const goalCtx = contextFor(ctx);
        await runDevelopCommand(pi, args, goalCtx, operationFenceFor(goalCtx));
      } catch (error) {
        ctx.ui.notify(String(error), "warning");
      }
    },
  });

  pi.registerTool({
    name: "goal_start",
    label: "Start Goal",
    description:
      "Create the canonical session-owned /goal from an agent turn. Accepts an explicit Git workspace so the current Pi session does not need to be rooted there.",
    promptSnippet:
      "Create one canonical goal when the user explicitly requests goal-owned execution",
    promptGuidelines: [
      "Pass a stable requestId. Repeating the same request is idempotent; a different request never replaces an active goal.",
      "Pass workspace when the Pi session cwd is outside the target Git repository.",
      "goal_start creates state only; use goal_gate for every later phase transition.",
    ],
    parameters: GoalStartInputSchema,
    async execute(_id, input: GoalStartInput, signal, _onUpdate, ctx) {
      const currentSession = sessionId(ctx);
      const currentLiveSession = liveSessionId(ctx);
      if (!currentSession)
        throw new Error(
          "goal_start requires a stable Pi session identity.",
        );
      const baseFence = operationFenceFor(ctx);
      const fence: GoalOperationFence = {
        ...baseFence,
        live: () => baseFence.live() && !signal?.aborted,
      };
      return withGoalMutationFence(fence.live, () => serializeGoalStart(currentLiveSession, async () => {
        requireLiveGoalOperation(fence);
        const boundWorkspace = restoreWorkspaceBinding(ctx);
        const workspace = resolveGitWorkspace(ctx.cwd, input.workspace);
        if (boundWorkspace && boundWorkspace !== workspace) {
          try {
            const boundGoal = await readGoalSnapshot(
              boundWorkspace,
              currentSession,
            );
            requireLiveGoalOperation(fence);
            if (
              !["achieved", "cleared", "impossible"].includes(boundGoal.status)
            )
              throw new Error(
                "This session already owns a nonterminal goal in another repository; finish or clear it before rebinding.",
              );
          } catch (error) {
            if (/nonterminal goal/.test(String(error))) throw error;
            requireLiveGoalOperation(fence);
          }
        }
        const controller = activeControllerState(
          ctx.sessionManager.getEntries(),
        );
        if (controller)
          throw new Error(
            "A controlled engineering task is active. Finish or abort it before starting /goal.",
          );

        const { snapshot, created } = await createCanonicalGoal(
          workspace,
          input.directive,
          currentSession,
          { requestId: input.requestId },
        );
        requireLiveGoalOperation(fence);
        const bindingChanged =
          workspaceBindings.get(currentLiveSession) !== workspace ||
          workspaceBindingRequests.get(currentLiveSession) !== input.requestId;
        if (bindingChanged) {
          const binding = createGoalWorkspaceBinding(ctx, snapshot);
          if (persistAndPublishGoalWorkspaceBinding(pi, binding, fence)) {
            workspaceBindings.set(currentLiveSession, binding.workspace);
            workspaceBindingRequests.set(
              currentLiveSession,
              binding.requestId,
            );
          }
        }
        retainCurrentGoalNativeReceipts(
          currentLiveSession,
          goalIdentity(snapshot.fields),
        );
        requireLiveGoalOperation(fence);
        ctx.ui.setStatus(
          STATUS_KEY,
          `goal:${snapshot.phase} · r${snapshot.revision} · ${snapshot.status}`,
        );
        return {
          content: [
            {
              type: "text",
              text: `${created ? "CREATED" : "EXISTS"} · phase=${snapshot.phase} · revision=${snapshot.revision} · workspace=${workspace}`,
            },
          ],
          details: {
            created,
            status: snapshot.status,
            phase: snapshot.phase,
            revision: snapshot.revision,
            workspace,
            statePath: goalStatePath(workspace, currentSession),
          },
        };
      }));
    },
  });

  pi.registerTool({
    name: "goal_gate",
    label: "Goal Gate",
    description:
      "Advance the canonical /goal phase machine with current artifacts and evidence. Prose cannot complete a goal.",
    promptSnippet:
      "Advance the active goal only after the current phase contract is proven",
    promptGuidelines: [
      "Use goal_gate for every active /goal phase transition; never claim completion from prose alone.",
      "For contract_ready, pass the complete Condition, Verification, Constraints, Boundaries, and Blocked stop values in the contract object so the extension can persist them atomically.",
      "Goal gate evidence must be current, content-addressed where required, independently reviewed, and tied to the current source revision.",
    ],
    parameters: GoalGateInputSchema,
    async execute(_id, input, _signal, _onUpdate, ctx) {
      let goalCtx: ExtensionContext;
      let fence: GoalOperationFence;
      try {
        goalCtx = contextFor(ctx);
        fence = operationFenceFor(goalCtx);
      } catch (error) {
        const reason = String(error);
        return {
          content: [{ type: "text", text: `UNAVAILABLE · ${reason}` }],
          details: {
            status: "unavailable",
            requestedAction: input.action,
            retryable: true,
            reason,
          },
        };
      }
      try {
        const snapshot = await withGoalMutationFence(fence.live, async () => {
          requireLiveGoalOperation(fence);
          const applied = await applyGoalGate(input, goalCtx, fence.live);
          requireLiveGoalOperation(fence);
          return applied;
        });
        requireLiveGoalOperation(fence);
        pi.events.emit(DEVELOPER_STATE_CHANGED_EVENT, {
          source: "goal",
          reason: input.action,
          sessionId: sessionId(goalCtx),
          workspace: goalCtx.cwd,
        });
        ctx.ui.setStatus(STATUS_KEY, `goal:${snapshot.phase} · r${snapshot.revision} · ${snapshot.status}`);
        return {
          content: [{ type: "text", text: `${snapshot.status.toUpperCase()} · phase=${snapshot.phase} · revision=${snapshot.revision} · sourceRevision=${snapshot.fields.source_revision ?? "0"}` }],
          details: { status: snapshot.status, phase: snapshot.phase, revision: snapshot.revision, sourceRevision: Number(snapshot.fields.source_revision ?? "0") },
        };
      } catch (error) {
        if (!(error instanceof MissingPrerequisitesError)) throw error;
        requireLiveGoalOperation(fence);
        let snapshot = await readGoalSnapshot(goalCtx.cwd, sessionId(goalCtx));
        requireLiveGoalOperation(fence);
        // A distinct recoverable result is progress: permit one guided turn before
        // the existing unchanged-outcome stall protection applies.
        if (snapshot.status === "active" && snapshot.fields.last_gate !== "needs_action")
          snapshot = await withGoalMutationFence(fence.live, () =>
            updateGoalFields(goalCtx.cwd, snapshot.revision, {
              last_gate: "needs_action",
              last_reason: error.prerequisites.join("; "),
            }, sessionId(goalCtx)),
          );
        requireLiveGoalOperation(fence);
        return {
          content: [{ type: "text", text: `NEEDS_ACTION · ${error.prerequisites.join("; ")}` }],
          details: {
            status: "needs_action",
            requestedAction: input.action,
            phase: snapshot.phase,
            revision: snapshot.revision,
            sourceRevision: Number(snapshot.fields.source_revision ?? "0"),
            prerequisites: error.prerequisites.map((message) => ({ code: "artifact.missing", message, resolution: "supply inline content or a safe artifact" })),
            retryable: true,
          },
        };
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    activateLiveSessionCapability(ctx);
    renewLiveGeneration(ctx);
    const fence = operationFenceFor(ctx);
    const entries = ctx.sessionManager.getEntries();
    const currentSession = sessionId(ctx);
    const currentLiveSession = liveSessionId(ctx);
    try {
      const record = goalWorkspaceBindingRecord(entries, currentSession);
      if (record) {
        workspaceBindings.set(currentLiveSession, record.workspace);
        workspaceBindingRequests.set(currentLiveSession, record.requestId);
      }
    } catch {
      if (!fence.live()) return;
      ctx.ui.notify(
        "The bound /goal repository is unavailable or unauthenticated. Restore it or start a new goal with a valid workspace.",
        "warning",
      );
    }

    const alreadyReported = entries.some(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === "goal-expanded-input-diagnostic",
    );
    if (!alreadyReported && detectExpandedGoalDuplicate(entries)) {
      if (fence.deliveryAllowed?.())
        pi.appendEntry("goal-expanded-input-diagnostic", {
          detected: true,
          action:
            "Use /goal for the canonical runtime path; continuation remains leaf-idempotent.",
        });
      ctx.ui.notify(
        "Detected raw /skill:goal plus expanded input. No content was deleted; use /goal for the hook-enforced path.",
        "warning",
      );
    }
    let goalCtx: ExtensionContext;
    try {
      goalCtx = contextFor(ctx);
    } catch {
      if (fence.live()) ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    try {
      const snapshot = await readGoalSnapshot(goalCtx.cwd, sessionId(goalCtx));
      if (!fence.live()) return;
      if (!goalBelongsToSession(snapshot.fields, sessionId(goalCtx))) {
        ctx.ui.setStatus(STATUS_KEY, undefined);
        return;
      }
      const workspace = realpathSync(goalCtx.cwd);
      const currentGoalId = goalIdentity(snapshot.fields);
      if (
        snapshot.status === "active" &&
        workflowMigrationBoundaryTime(
          entries,
          snapshot.fields.started_at,
          sessionId(goalCtx),
          currentGoalId,
          workspace,
        ) === undefined
      )
        pi.appendEntry(GOAL_WORKFLOW_MIGRATION_ENTRY, {
          version: 1,
          sessionId: sessionId(goalCtx),
          goalId: currentGoalId,
          workspace,
          createdAt: new Date().toISOString(),
        });
      retainCurrentGoalNativeReceipts(
        currentLiveSession,
        currentGoalId,
      );
      if (snapshot.fields.creation_request_id)
        workspaceBindingRequests.set(
          currentLiveSession,
          snapshot.fields.creation_request_id,
        );
      ctx.ui.setStatus(
        STATUS_KEY,
        `goal:${snapshot.phase} · r${snapshot.revision} · ${snapshot.status}`,
      );
    } catch {
      if (!fence.live()) return;
      ctx.ui.setStatus(STATUS_KEY, undefined);
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    let fence: GoalOperationFence;
    try {
      fence = operationFenceFor(ctx);
    } catch {
      return;
    }
    let goalCtx: ExtensionContext;
    try {
      goalCtx = contextFor(ctx);
    } catch {
      return;
    }
    return withGoalMutationFence(fence.live, async () => {
    try {
      requireLiveGoalOperation(fence);
      let snapshot = await readGoalSnapshot(goalCtx.cwd, sessionId(goalCtx));
      requireLiveGoalOperation(fence);
      if (
        snapshot.status !== "active" ||
        !goalBelongsToSession(snapshot.fields, sessionId(goalCtx))
      )
        return;
      const doubleCheckExpanded =
        snapshot.phase === "double-check" &&
        snapshot.fields.double_check_started !== "true" &&
        (event.prompt.includes('<skill name="double-check"') ||
          event.prompt.includes("# Double Check"));
      if (doubleCheckExpanded)
        snapshot = await updateGoalFields(
          goalCtx.cwd,
          snapshot.revision,
          {
            double_check_started: true,
            last_gate: "double_check_started",
            last_reason:
              "dedicated double-check skill expanded for the current source revision",
          },
          sessionId(goalCtx),
        );
      requireLiveGoalOperation(fence);
      const inbox = await readGoalInbox(goalCtx.cwd, sessionId(goalCtx));
      requireLiveGoalOperation(fence);
      const pending = inbox.items.filter((item) => item.status === "pending");
      const coordination = pending.length
        ? `\n\n[SYSTEM ADDITIVE WORK QUEUE]\nThe following user instructions are additive and must not replace or erase existing work:\n${pending.map((item) => `- ${item.id}: ${item.text}`).join("\n")}\nReconcile every directive into the immutable goal checklist. If it depends on current work, sequence it after prerequisites. If it is genuinely independent, keep one parent orchestrator and use parallel lanes with disjoint ownership. Never start a second completion-loop controller in this session. After creating checklist tasks, call goal_gate(action="accept_directive") with the directive ID, strategy, and task IDs.`
        : "";
      return {
        systemPrompt: `${event.systemPrompt}\n\n${goalContext(snapshot)}${coordination}`,
      };
    } catch {
      return;
    }
    });
  });

  pi.on("input", async (event, ctx) => {
    let fence: GoalOperationFence;
    try {
      fence = operationFenceFor(ctx);
    } catch {
      return;
    }
    try {
      await withGoalMutationFence(fence.live, async () => {
        requireLiveGoalOperation(fence);
        await handleInteractiveInput(event, contextFor(ctx));
        requireLiveGoalOperation(fence);
      });
    } catch (error) {
      if (!fence.live()) return;
      ctx.ui.notify(
        `/goal could not reconcile new input safely: ${String(error)}`,
        "error",
      );
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    let fence: GoalOperationFence;
    try {
      fence = operationFenceFor(ctx);
    } catch {
      return;
    }
    try {
      return await withGoalMutationFence(fence.live, async () => {
        requireLiveGoalOperation(fence);
        const result = await goalToolCall(
          event,
          contextFor(ctx),
          pending,
          ctx.cwd,
          (receipt) => pi.appendEntry(GOAL_PROMPT_DISPATCH_ENTRY, receipt),
        );
        requireLiveGoalOperation(fence);
        return result;
      });
    } catch (error) {
      if (!fence.live()) return;
      throw error;
    }
  });
  pi.on("tool_result", async (event, ctx) => {
    let fence: GoalOperationFence;
    try {
      fence = operationFenceFor(ctx);
    } catch {
      return;
    }
    try {
      await withGoalMutationFence(fence.live, async () => {
        requireLiveGoalOperation(fence);
        await goalToolResult(event, contextFor(ctx), pending);
        requireLiveGoalOperation(fence);
      });
    } catch (error) {
      if (!fence.live()) return;
      throw error;
    }
  });
  pi.on("agent_settled", (_event, ctx) => {
    const generation = liveGenerationFor(ctx);
    if (!generation) return;
    const manager = ctx.sessionManager as object;
    const leaseCurrent = () =>
      liveGenerations.get(manager) === generation && generation.live;
    const deliveryAllowed = leaseCurrent;
    let goalCtx: ExtensionContext;
    try {
      goalCtx = contextFor(ctx);
    } catch {
      return;
    }
    if (!leaseCurrent()) return;
    const key = runtimeScopeKey(goalCtx);
    const queue = queues.get(key) ?? { active: false };
    queues.set(key, queue);
    return continueActiveGoal(
      pi,
      queue,
      goalCtx,
      leaseCurrent,
      deliveryAllowed,
    );
  });
  pi.on("session_shutdown", (_event, ctx) => {
    retireLiveSessionCapability(ctx);
    retireLiveGeneration(ctx);
    const currentLiveSession = liveSessionId(ctx);
    const scopePrefix = `${currentLiveSession}\u0000`;
    for (const key of [...queues.keys()])
      if (key.startsWith(scopePrefix)) queues.delete(key);
    for (const key of [...pending.keys()])
      if (key.startsWith(scopePrefix)) pending.delete(key);
    workspaceBindings.delete(currentLiveSession);
    workspaceBindingRequests.delete(currentLiveSession);
    goalStartQueues.delete(currentLiveSession);
    liveNativeRunStatus.delete(currentLiveSession);
  });
}
