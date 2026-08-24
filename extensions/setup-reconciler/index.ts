import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withFileLock } from "../shared/file-lock.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Applies only package-owned portable settings; Pi core/auth remain untouched. */
export default function setupReconciler(pi: ExtensionAPI): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  let reconciled = false;
  let reconciling: Promise<void> | undefined;
  pi.on("session_start", async (_event, ctx) => {
    if (reconciled || reconciling) return reconciling;
    const agentDir =
      process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
    reconciling = withFileLock(join(agentDir, ".setup-reconciler.lock"), async () => {
      let result: { code: number; stderr?: string; stdout?: string };
      try {
        result = await pi.exec(
          process.execPath,
          [
            join(packageRoot, "scripts", "bootstrap-pi.mjs"),
            "--apply",
            "--skip-install",
          ],
          { cwd: packageRoot, timeout: 30000 },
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
      ctx.ui.setStatus("setup-reconciler", "setup:OK");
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
      if (_event.reason === "startup" && changed)
        ctx.ui.notify(
          "Portable profile settings changed. Run /reload once to apply them.",
          "info",
        );
    });
    try {
      await reconciling;
    } finally {
      reconciling = undefined;
    }
  });
}
