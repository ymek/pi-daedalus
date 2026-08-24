import { execFileSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { classifyGitCommand } from "./policy.ts";

function currentBranch(cwd: string): string | undefined {
  try {
    return (
      execFileSync("git", ["branch", "--show-current"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

function originUrl(cwd: string): string | undefined {
  try {
    return (
      execFileSync("git", ["remote", "get-url", "origin"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

function remoteUrls(cwd: string): Record<string, string> {
  try {
    const names = execFileSync("git", ["remote"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .filter(Boolean);
    return Object.fromEntries(
      names.flatMap((name) => {
        try {
          const url = execFileSync("git", ["remote", "get-url", name], {
            cwd,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          }).trim();
          return url ? [[name, url]] : [];
        } catch {
          return [];
        }
      }),
    );
  } catch {
    return {};
  }
}

/** Blocks destructive or ambiguous Git operations that could affect origin/main. */
export default function gitSafety(pi: ExtensionAPI): void {
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "bash") return;
    const command = (event.input as { command?: unknown }).command;
    if (typeof command !== "string") return;
    const decision = classifyGitCommand(command, {
      currentBranch: currentBranch(ctx.cwd),
      originUrl: originUrl(ctx.cwd),
      remoteUrls: remoteUrls(ctx.cwd),
    });
    return decision.allowed
      ? undefined
      : {
          block: true,
          reason: decision.reason ?? "Git safety blocked this command.",
        };
  });
}
