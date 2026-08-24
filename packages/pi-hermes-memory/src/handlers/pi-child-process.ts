import { existsSync, readFileSync, realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
  ChildAdapterApproval,
  MemoryConfig,
  ThinkingLevel,
} from "../types.js";
import { AGENT_ROOT } from "../paths.js";

type ChildLlmConfig = Pick<
  MemoryConfig,
  "llmModelOverride" | "llmThinkingOverride" | "childAdapters"
>;

interface PiExecResult {
  code: number;
  stdout?: string;
  stderr?: string;
  killed?: boolean;
}

export interface ChildPiModel {
  provider: string;
  id: string;
}

export function resolveChildPiModel(
  model: { provider?: string; id?: string } | undefined,
): ChildPiModel | undefined {
  return model?.provider && model.id
    ? { provider: model.provider, id: model.id }
    : undefined;
}

interface ExecChildPromptOptions {
  signal?: AbortSignal;
  cwd?: string;
  model?: ChildPiModel;
  timeoutMs: number;
  retryWithoutOverrides?: boolean;
}

interface ExecChildPromptDependencies {
  removeTemporaryDirectory: (dir: string) => Promise<void>;
}

const DEFAULT_EXEC_CHILD_PROMPT_DEPENDENCIES: ExecChildPromptDependencies = {
  removeTemporaryDirectory: async (dir) => {
    await fs.rm(dir, { recursive: true, force: true });
  },
};

const WATCHDOG_EXIT_GRACE_MS = 5000;
const CHILD_PROCESS_WATCHDOG_PATH = fileURLToPath(
  new URL("./child-process-watchdog.mjs", import.meta.url),
);
export interface ChildPiInvocation {
  command: string;
  args: string[];
}

interface ResolveChildPiInvocationOptions {
  platform?: NodeJS.Platform;
  execPath?: string;
  argv?: string[];
  piCliPath?: string | null;
}

const OVERRIDE_FAILURE_SUBJECT = /\b(model|provider|thinking)\b/i;
const OVERRIDE_FAILURE_REASON =
  /\b(not found|unknown|invalid|unsupported|unavailable|unrecognized|no match|no matches|cannot resolve|failed to resolve)\b/i;

// Resolve the path to pi-hermes-memory's own extension entry point.
// Used to pass -e <path> to child subprocesses so they only load this
// extension instead of all plugins from settings.json.
const OWN_EXTENSION_PATH: string = (() => {
  try {
    return resolve(dirname(fileURLToPath(import.meta.url)), "../index.ts");
  } catch {
    return "";
  }
})();

function normalizedModelOverride(config: ChildLlmConfig): string | undefined {
  const trimmed = config.llmModelOverride?.trim();
  return trimmed ? trimmed : undefined;
}

function effectiveThinkingOverride(
  config: ChildLlmConfig,
): ThinkingLevel | undefined {
  return (
    config.llmThinkingOverride ??
    (normalizedModelOverride(config) ? "off" : undefined)
  );
}

export function hasChildLlmOverrides(config: ChildLlmConfig): boolean {
  return (
    normalizedModelOverride(config) !== undefined ||
    effectiveThinkingOverride(config) !== undefined
  );
}

/** @deprecated No longer called after PR #78 — kept for API backward compat. */
export function inheritedExtensionArgs(
  argv: string[] = process.argv.slice(2),
): string[] {
  const args: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const current = argv[i];
    if (current === "-e" || current === "--extension") {
      const next = argv[i + 1];
      if (typeof next === "string" && next.length > 0) {
        args.push(current, next);
        i++;
      }
      continue;
    }

    if (current.startsWith("--extension=")) {
      args.push(current);
    }
  }

  return args;
}

// Child processes use --no-extensions. Provider adapters are therefore an
// explicit trust boundary: package-name suffix discovery and raw path config
// are intentionally unsupported. A user must approve an exact package and
// version (and integrity when their lockfile records one).
const KNOWN_ADAPTERS: readonly ChildAdapterApproval[] = [];

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== "..");
}

const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*)$/;

function packageDirectory(root: string, packageName: string): string {
  return join(root, ...packageName.split("/"));
}

function packageLockIntegrity(
  root: string,
  packageName: string,
): { found: boolean; integrity?: string } {
  // Discovery roots normally point at node_modules, while npm records its
  // lockfile one level above it. Package roots used by local fixtures may
  // instead be the checkout itself, so accept only these two canonical
  // locations and never walk upward beyond the configured root.
  for (const lockPath of [
    join(root, "package-lock.json"),
    join(dirname(root), "package-lock.json"),
  ]) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
        packages?: Record<string, { integrity?: unknown }>;
      };
      const entry = lock.packages?.[`node_modules/${packageName}`];
      if (entry) {
        const integrity = entry.integrity;
        return { found: true, ...(typeof integrity === "string" ? { integrity } : {}) };
      }
    } catch {
      // A missing or malformed candidate cannot authorize an integrity pin.
    }
  }
  return { found: false };
}

function approvedPackageEntries(
  root: string,
  approval: ChildAdapterApproval,
): string[] {
  if (!NPM_PACKAGE_NAME.test(approval.packageName)) return [];
  let canonicalDiscoveryRoot: string;
  try {
    canonicalDiscoveryRoot = realpathSync(root);
  } catch {
    return [];
  }
  const packageDir = packageDirectory(root, approval.packageName);
  if (!existsSync(join(packageDir, "package.json"))) return [];
  let canonicalRoot: string;
  let manifest: {
    name?: unknown;
    version?: unknown;
    pi?: { extensions?: unknown };
  };
  try {
    canonicalRoot = realpathSync(packageDir);
    if (!isWithin(canonicalDiscoveryRoot, canonicalRoot)) return [];
    manifest = JSON.parse(
      readFileSync(join(canonicalRoot, "package.json"), "utf8"),
    );
  } catch {
    return [];
  }
  if (
    manifest.name !== approval.packageName ||
    manifest.version !== approval.version
  )
    return [];
  const locked = packageLockIntegrity(root, approval.packageName);
  // A lock entry is itself an integrity assertion. Do not allow a caller to
  // omit it when npm supplied one, and do not accept a mismatched approval.
  if (locked.integrity && approval.integrity !== locked.integrity) return [];
  if (approval.integrity && locked.integrity !== approval.integrity) return [];
  const declared = manifest.pi?.extensions;
  if (!Array.isArray(declared)) return [];
  const permitted = approval.extensions
    ? new Set(approval.extensions)
    : undefined;
  const entries: string[] = [];
  for (const entry of declared) {
    if (typeof entry !== "string" || (permitted && !permitted.has(entry)))
      continue;
    try {
      const candidate = realpathSync(resolve(canonicalRoot, entry));
      // realpath is essential: lexical containment alone accepts a symlink
      // that points outside the approved package root.
      if (isWithin(canonicalRoot, candidate)) entries.push(candidate);
    } catch {
      // Missing/dangling extensions are not approval failures to bypass.
    }
  }
  return entries;
}

export function detectAuthAdapterExtensionPaths(
  approvals: readonly ChildAdapterApproval[] = [],
  roots?: string[],
): string[] {
  const searchRoots =
    roots ??
    [
      OWN_EXTENSION_PATH
        ? resolve(dirname(dirname(OWN_EXTENSION_PATH)), "..")
        : "",
      join(AGENT_ROOT, "npm", "node_modules"),
    ].filter(Boolean);
  const unique = new Set<string>();
  for (const root of searchRoots) {
    for (const approval of [...KNOWN_ADAPTERS, ...approvals]) {
      for (const entry of approvedPackageEntries(root, approval))
        unique.add(entry);
    }
  }
  return [...unique];
}

function childExtensionPaths(config: ChildLlmConfig): string[] {
  const candidates = [
    OWN_EXTENSION_PATH,
    ...detectAuthAdapterExtensionPaths(config.childAdapters),
  ];
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue;
    let canonical: string;
    try {
      canonical = realpathSync(candidate);
    } catch {
      continue;
    }
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    paths.push(canonical);
  }
  return paths;
}

function appendOwnExtensionArgs(args: string[], config: ChildLlmConfig): void {
  // Skip all packages from settings.json (--no-extensions) — the subprocess
  // loads only Hermes and explicitly required provider adapters.
  args.push("--no-extensions");
  for (const extensionPath of childExtensionPaths(config)) {
    args.push("-e", extensionPath);
  }
}

export function buildChildPiPromptArgs(
  prompt: string,
  config: ChildLlmConfig,
  _argv: string[] = process.argv.slice(2),
  activeModel?: ChildPiModel,
): string[] {
  const args = ["-p", "--no-session"];
  const model =
    normalizedModelOverride(config) ??
    (activeModel?.provider && activeModel.id
      ? `${activeModel.provider}/${activeModel.id}`
      : undefined);
  const thinking = effectiveThinkingOverride(config);

  if (model) args.push("--model", model);
  if (thinking) args.push("--thinking", thinking);
  appendOwnExtensionArgs(args, config);
  args.push(prompt);

  return args;
}

function basePromptArgs(
  prompt: string,
  config: ChildLlmConfig,
  activeModel?: ChildPiModel,
): string[] {
  // Always use --no-extensions + own path so the retry also avoids loading
  // all settings.json packages — matching the primary code path.
  const args = ["-p", "--no-session"];
  if (activeModel?.provider && activeModel.id) {
    args.push("--model", `${activeModel.provider}/${activeModel.id}`);
  }
  appendOwnExtensionArgs(args, config);
  args.push(prompt);
  return args;
}

function isCliJsPath(value: string | undefined): value is string {
  if (!value) return false;
  return value.replace(/\\/g, "/").toLowerCase().endsWith("/cli.js");
}

function resolvedInstalledPiCliPath(): string | undefined {
  try {
    const packageEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
    const entryPath = fileURLToPath(packageEntry);
    const cliPath = join(dirname(entryPath), "cli.js");
    return existsSync(cliPath) ? cliPath : undefined;
  } catch {
    return undefined;
  }
}

function resolvedPiCliPath(
  options: ResolveChildPiInvocationOptions,
): string | undefined {
  if (options.piCliPath !== undefined) {
    return options.piCliPath ?? undefined;
  }

  const argv = options.argv ?? process.argv;
  const currentCli = argv[1];
  if (isCliJsPath(currentCli) && existsSync(currentCli)) {
    return currentCli;
  }

  return resolvedInstalledPiCliPath();
}

function resolvedWindowsPiInvocation(
  args: string[],
  execPath: string,
): ChildPiInvocation | undefined {
  const pathEntries = (process.env.PATH ?? process.env.Path ?? "")
    .split(";")
    .map((entry) => entry.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);

  for (const directory of pathEntries) {
    for (const executableName of ["pi.exe", "pi.com"]) {
      const executablePath = join(directory, executableName);
      if (existsSync(executablePath)) {
        return { command: executablePath, args };
      }
    }

    if (
      !existsSync(join(directory, "pi.cmd")) &&
      !existsSync(join(directory, "pi.bat"))
    ) {
      continue;
    }

    for (const cliPath of [
      join(
        directory,
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "cli.js",
      ),
      join(
        directory,
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "cli.js",
      ),
    ]) {
      if (existsSync(cliPath)) {
        return { command: execPath, args: [cliPath, ...args] };
      }
    }
  }

  return undefined;
}

export function resolveChildPiInvocation(
  args: string[],
  options: ResolveChildPiInvocationOptions = {},
): ChildPiInvocation {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { command: "pi", args };
  }

  const piCliPath = resolvedPiCliPath(options);
  if (piCliPath) {
    return {
      command: options.execPath ?? process.execPath,
      args: [piCliPath, ...args],
    };
  }

  const fallback = resolvedWindowsPiInvocation(
    args,
    options.execPath ?? process.execPath,
  );
  if (fallback) return fallback;

  throw new Error("Unable to resolve a directly executable Pi CLI on Windows");
}

export function resolveWatchedChildPiInvocation(
  invocation: ChildPiInvocation,
  timeoutMs: number,
  cancellationPath = "-",
): ChildPiInvocation {
  return {
    command: process.execPath,
    args: [
      CHILD_PROCESS_WATCHDOG_PATH,
      String(timeoutMs),
      cancellationPath,
      invocation.command,
      ...invocation.args,
    ],
  };
}

function shouldRetryWithoutOverridesFromText(
  text: string | undefined,
): boolean {
  if (!text) return false;
  return (
    OVERRIDE_FAILURE_SUBJECT.test(text) && OVERRIDE_FAILURE_REASON.test(text)
  );
}

function shouldRetryWithoutOverrides(result: PiExecResult): boolean {
  return (
    shouldRetryWithoutOverridesFromText(result.stderr) ||
    shouldRetryWithoutOverridesFromText(result.stdout)
  );
}

function shouldRetryWithoutOverridesForError(error: unknown): boolean {
  return shouldRetryWithoutOverridesFromText(String(error));
}

async function writePromptToTemporaryFile(
  prompt: string,
): Promise<{ dir: string; filePath: string }> {
  const dir = await fs.mkdtemp(join(os.tmpdir(), "pi-hermes-prompt-"));
  const filePath = join(dir, "prompt.md");
  try {
    await fs.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
    return { dir, filePath };
  } catch (error) {
    try {
      await fs.rm(dir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
    throw error;
  }
}

export async function execChildPrompt(
  pi: Pick<ExtensionAPI, "exec">,
  prompt: string,
  config: ChildLlmConfig,
  options: ExecChildPromptOptions,
  dependencies: ExecChildPromptDependencies = DEFAULT_EXEC_CHILD_PROMPT_DEPENDENCIES,
): Promise<PiExecResult> {
  const execOptions = {
    cwd: options.cwd,
    timeout: options.timeoutMs + WATCHDOG_EXIT_GRACE_MS,
  };
  const temporaryPrompt = await writePromptToTemporaryFile(prompt);
  const promptReference = `@${temporaryPrompt.filePath}`;
  const cancellationPath = join(temporaryPrompt.dir, "cancel");
  let cancellationRequest: Promise<void> | undefined;
  const requestCancellation = () => {
    cancellationRequest ??= fs
      .writeFile(cancellationPath, "", { mode: 0o600 })
      .catch(() => {});
  };
  options.signal?.addEventListener("abort", requestCancellation, {
    once: true,
  });
  if (options.signal?.aborted) {
    requestCancellation();
    await cancellationRequest;
  }

  try {
    try {
      const invocation = resolveWatchedChildPiInvocation(
        resolveChildPiInvocation(
          buildChildPiPromptArgs(
            promptReference,
            config,
            process.argv.slice(2),
            options.model,
          ),
        ),
        options.timeoutMs,
        cancellationPath,
      );
      const result = (await pi.exec(
        invocation.command,
        invocation.args,
        execOptions,
      )) as PiExecResult;
      if (
        result.code === 0 ||
        !options.retryWithoutOverrides ||
        !hasChildLlmOverrides(config) ||
        !shouldRetryWithoutOverrides(result)
      ) {
        return result;
      }
    } catch (error) {
      if (
        !options.retryWithoutOverrides ||
        !hasChildLlmOverrides(config) ||
        !shouldRetryWithoutOverridesForError(error)
      ) {
        throw error;
      }
    }

    const retryInvocation = resolveWatchedChildPiInvocation(
      resolveChildPiInvocation(
        basePromptArgs(promptReference, config, options.model),
      ),
      options.timeoutMs,
      cancellationPath,
    );
    return (await pi.exec(
      retryInvocation.command,
      retryInvocation.args,
      execOptions,
    )) as PiExecResult;
  } finally {
    options.signal?.removeEventListener("abort", requestCancellation);
    try {
      await dependencies.removeTemporaryDirectory(temporaryPrompt.dir);
    } catch {
      try {
        await fs.unlink(temporaryPrompt.filePath);
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}
