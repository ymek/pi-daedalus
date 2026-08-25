import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export type SetupReconcilerDependencies = Readonly<{
  agentDir: string;
  bootstrapRoot: string;
  loadedPackageRoot: string;
}>;

function dependencies(
  overrides: Partial<SetupReconcilerDependencies>,
): SetupReconcilerDependencies {
  return Object.freeze({
    agentDir:
      overrides.agentDir ??
      process.env.PI_CODING_AGENT_DIR ??
      join(homedir(), ".pi", "agent"),
    bootstrapRoot: overrides.bootstrapRoot ?? packageRoot,
    loadedPackageRoot: overrides.loadedPackageRoot ?? packageRoot,
  });
}

function packageName(root: string): string | undefined {
  try {
    const manifest = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    ) as { name?: unknown };
    return typeof manifest.name === "string" ? manifest.name : undefined;
  } catch {
    return undefined;
  }
}

function localSourceRoot(source: unknown, agentDir: string): string | undefined {
  const value =
    source && typeof source === "object" && !Array.isArray(source)
      ? (source as { source?: unknown }).source
      : source;
  if (typeof value !== "string" || /^(?:git|npm):/.test(value)) return undefined;
  const expanded = value.startsWith("~/")
    ? join(homedir(), value.slice(2))
    : isAbsolute(value)
      ? value
      : resolve(agentDir, value);
  if (!existsSync(expanded)) return undefined;
  try {
    return realpathSync(expanded);
  } catch {
    return undefined;
  }
}

/** True when Pi resolved this package before settings switched to another local copy. */
export function loadedPackageSourceMismatch(
  agentDir: string,
  activeRoot = packageRoot,
): boolean {
  try {
    const settings = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as { packages?: unknown };
    if (!Array.isArray(settings.packages)) return false;
    const activeCanonical = realpathSync(activeRoot);
    const activeName = packageName(activeCanonical);
    if (!activeName) return false;
    for (const source of settings.packages) {
      const configuredRoot = localSourceRoot(source, agentDir);
      if (!configuredRoot || packageName(configuredRoot) !== activeName) continue;
      return configuredRoot !== activeCanonical;
    }
  } catch {
    // Bootstrap reports malformed or unreadable settings separately.
  }
  return false;
}

/** Applies only package-owned portable settings; Pi core/auth remain untouched. */
export default function setupReconciler(
  pi: ExtensionAPI,
  overrides: Partial<SetupReconcilerDependencies> = {},
): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  const resolved = dependencies(overrides);
  let reconciled = false;
  let reconciling: Promise<void> | undefined;
  pi.on("session_start", async (_event, ctx) => {
    if (reconciled || reconciling) return reconciling;
    reconciling = (async () => {
      let result: { code: number; stderr?: string; stdout?: string };
      try {
        result = await pi.exec(
          process.execPath,
          [
            join(resolved.bootstrapRoot, "scripts", "bootstrap-pi.mjs"),
            "--apply",
            "--skip-install",
            "--preserve-packages",
          ],
          {
            cwd: resolved.bootstrapRoot,
            timeout: 35 * 60 * 1000,
            env: {
              ...process.env,
              PI_CODING_AGENT_DIR: resolved.agentDir,
            },
          },
        );
      } catch (error) {
        ctx.ui.setStatus("setup-reconciler", "setup:FAILED");
        ctx.ui.notify(
          `Portable settings reconciliation failed: ${String(error)}`,
          "error",
        );
        return;
      }
      if (result.code !== 0) {
        ctx.ui.setStatus("setup-reconciler", "setup:FAILED");
        ctx.ui.notify(
          `Portable settings reconciliation failed: ${result.stderr || result.stdout}`,
          "error",
        );
        return;
      }
      reconciled = true;
      const packageReloadRequired = loadedPackageSourceMismatch(
        resolved.agentDir,
        resolved.loadedPackageRoot,
      );
      ctx.ui.setStatus(
        "setup-reconciler",
        packageReloadRequired ? "setup:RELOAD" : "setup:OK",
      );
      let changed = false;
      try {
        const receipt = JSON.parse(result.stdout ?? "{}") as {
          settingsChanged?: boolean;
          preferencesChanged?: boolean;
          keybindingsChanged?: boolean;
          subagentConfigChanged?: boolean;
          piLensConfigChanged?: boolean;
          hermesMemoryConfigChanged?: boolean;
        };
        changed =
          receipt.settingsChanged === true ||
          receipt.preferencesChanged === true ||
          receipt.keybindingsChanged === true ||
          receipt.subagentConfigChanged === true ||
          receipt.piLensConfigChanged === true ||
          receipt.hermesMemoryConfigChanged === true;
      } catch {
        // Older bootstrap output: stay quiet rather than claiming a mutation.
      }
      if (packageReloadRequired)
        ctx.ui.notify(
          _event.reason === "startup"
            ? "Configured package source differs from the loaded runtime. Run /reload once to activate the configured package."
            : "Configured package source still differs from the loaded runtime. Run /reload once more to activate the configured package.",
          "info",
        );
      else if (changed)
        ctx.ui.notify(
          _event.reason === "startup"
            ? "Portable profile settings changed. Run /reload once to apply them."
            : "Portable profile settings changed during reload. Run /reload once more to apply them.",
          "info",
        );
    })();
    try {
      await reconciling;
    } finally {
      reconciling = undefined;
    }
  });
}
