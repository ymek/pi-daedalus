export type GitSafetyDecision = { allowed: boolean; reason?: string };
type ClassifyOptions = {
  currentBranch?: string;
  originUrl?: string;
  remoteUrls?: Readonly<Record<string, string>>;
};
type Tokenization = { tokens: string[]; shellSyntax: boolean };

const FORCE_OPTIONS = new Set(["-f", "--force", "--force-with-lease"]);
const GLOBAL_VALUE_OPTIONS = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);
const PUSH_VALUE_OPTIONS = new Set(["--receive-pack", "--repo"]);
const KNOWN_SUBCOMMANDS = new Set([
  "add",
  "am",
  "apply",
  "bisect",
  "blame",
  "branch",
  "cat-file",
  "check-ignore",
  "checkout",
  "cherry-pick",
  "clean",
  "clone",
  "commit",
  "config",
  "describe",
  "diff",
  "diff-tree",
  "fetch",
  "for-each-ref",
  "grep",
  "init",
  "log",
  "ls-files",
  "name-rev",
  "merge",
  "merge-base",
  "mv",
  "pull",
  "push",
  "rebase",
  "remote",
  "reset",
  "restore",
  "rev-list",
  "revert",
  "rev-parse",
  "rm",
  "show",
  "show-ref",
  "sparse-checkout",
  "stash",
  "symbolic-ref",
  "status",
  "submodule",
  "switch",
  "tag",
  "update-index",
  "read-tree",
  "worktree",
]);

function isGitExecutable(token: string): boolean {
  return token === "git" || token.replaceAll("\\", "/").endsWith("/git");
}

const INDIRECT_LAUNCHERS = new Set([
  "bash",
  "command",
  "env",
  "fish",
  "node",
  "perl",
  "python",
  "python3",
  "ruby",
  "sh",
  "sudo",
  "xargs",
  "zsh",
]);

function containsIndirectGit(command: string, tokens: readonly string[]): boolean {
  // A literal argument such as `rg git` is data, not a Git invocation. Apply
  // conservative indirect handling only to an interpreter/wrapper or a shell
  // command position, including leading environment assignments.
  const executable = (tokens[0] ?? "").replaceAll("\\", "/").split("/").at(-1) ?? "";
  if (/\bgit\b/i.test(command) && INDIRECT_LAUNCHERS.has(executable)) return true;
  return /(?:^|[;&|]\s*)(?:[A-Za-z_][A-Za-z0-9_]*=[^\s;]+\s+)*(?:[^\s;|]+\/)?git(?:\s|$)/i.test(
    command,
  );
}

function containsObfuscatedGitShell(command: string): boolean {
  const assignment = command.match(
    /\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*g\s*["']?\s*it\b/i,
  );
  if (!assignment) return false;
  const variable = assignment[1]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`["']?\\$\\{?${variable}\\}?["']?\\s+(?:push|clean|reset|worktree|branch|stash|rebase)\\b`, "i").test(
    command,
  );
}

function normalizeRemote(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value
    .trim()
    .replace(/^git@github\.com:/i, "https://github.com/")
    .replace(/^ssh:\/\/git@github\.com\//i, "https://github.com/")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function shortOptionFlags(token: string): string {
  return /^-[^-]/.test(token) ? token.slice(1) : "";
}

function tokenize(command: string): Tokenization {
  const tokens: string[] = [];
  let value = "";
  let quote: "'" | '"' | undefined;
  let shellSyntax = false;
  let escaped = false;
  const flush = (): void => {
    if (value) tokens.push(value);
    value = "";
  };
  for (const char of command) {
    if (escaped) {
      value += char;
      escaped = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      else {
        if (quote === '"' && (char === "$" || char === "`")) shellSyntax = true;
        value += char;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (char === "\n" || char === "\r") shellSyntax = true;
      flush();
      continue;
    }
    if (";&|><`$()".includes(char)) shellSyntax = true;
    value += char;
  }
  if (quote || escaped) shellSyntax = true;
  flush();
  return { tokens, shellSyntax };
}

function splitSimpleShell(command: string): string[] | undefined {
  const segments: string[] = [];
  let value = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  const flush = () => {
    const segment = value.trim();
    if (segment) segments.push(segment);
    value = "";
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (escaped) {
      value += char;
      escaped = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      value += char;
      escaped = true;
      continue;
    }
    if (quote) {
      value += char;
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      value += char;
      continue;
    }
    const pair = command.slice(index, index + 2);
    if (pair === "||") return undefined;
    if (pair === "&&") {
      flush();
      index += 1;
      continue;
    }
    if (char === ";" || char === "\n" || char === "\r") {
      flush();
      continue;
    }
    if ("|><`$()".includes(char)) return undefined;
    value += char;
  }
  if (quote || escaped) return undefined;
  flush();
  return segments;
}

function literalBranch(ref: string): string | undefined {
  const branch = ref.replace(/^refs\/heads\//, "");
  if (!branch || /[*?[\]{}]/.test(branch)) return undefined;
  if (branch === "HEAD" || branch.startsWith("refs/")) return undefined;
  return branch;
}

function remoteAndRefs(args: string[]) {
  let force = false;
  let mirror = false;
  let deleteRef = false;
  let noVerify = false;
  let remote: string | undefined;
  const refs: string[] = [];
  let ambiguous = false;
  for (let index = 0; index < args.length; index += 1) {
    let token = args[index];
    if (token.startsWith("+") && token.length > 1) {
      force = true;
      token = token.slice(1);
    }
    const shortFlags = shortOptionFlags(token);
    if (
      FORCE_OPTIONS.has(token) ||
      token.startsWith("--force-with-lease=") ||
      shortFlags.includes("f")
    ) {
      force = true;
      if (shortFlags.includes("d")) deleteRef = true;
      continue;
    }
    if (token === "--mirror") {
      mirror = true;
      continue;
    }
    if (token === "--delete" || token === "-d") {
      deleteRef = true;
      continue;
    }
    if (token === "--no-verify") {
      noVerify = true;
      continue;
    }
    if (token.startsWith("--repo=")) {
      const value = token.slice("--repo=".length);
      if (!value) ambiguous = true;
      else if (remote === undefined) remote = value;
      continue;
    }
    if (PUSH_VALUE_OPTIONS.has(token)) {
      const value = args[index + 1];
      if (value === undefined) ambiguous = true;
      else {
        if (token === "--repo" && remote === undefined) remote = value;
        index += 1;
      }
      continue;
    }
    if (token.startsWith("-")) continue;
    if (remote === undefined) remote = token;
    else refs.push(token);
  }
  return { remote, refs, force, mirror, deleteRef, noVerify, ambiguous };
}

function pushesMain(
  refs: readonly string[],
  currentBranch: string | undefined,
): boolean | "unknown" {
  if (refs.length === 0) return "unknown";
  let unknown = false;
  for (const original of refs) {
    const ref = original.startsWith("+") ? original.slice(1) : original;
    if (/[*?[\]{}]/.test(ref)) {
      unknown = true;
      continue;
    }
    if (ref.startsWith(":")) {
      const destination = literalBranch(ref.slice(1));
      if (!destination) unknown = true;
      else if (destination === "main") return true;
      continue;
    }
    const separator = ref.indexOf(":");
    if (separator >= 0) {
      const destination = literalBranch(ref.slice(separator + 1));
      if (!destination) unknown = true;
      else if (destination === "main") return true;
      continue;
    }
    if (ref === "HEAD") {
      if (!currentBranch) unknown = true;
      else if (currentBranch === "main") return true;
      continue;
    }
    const branch = literalBranch(ref);
    if (!branch) unknown = true;
    else if (branch === "main") return true;
  }
  return unknown ? "unknown" : false;
}

function localMainDestructive(
  subcommand: string,
  args: readonly string[],
): boolean {
  if (subcommand === "clean" || subcommand === "rebase" || subcommand === "am")
    return true;
  if (subcommand === "commit") return args.includes("--amend");
  if (subcommand === "reset") return true;
  if (subcommand === "restore")
    return !(args.includes("--staged") && !args.includes("--worktree"));
  if (subcommand === "checkout" || subcommand === "switch")
    return (
      args.includes("-f") ||
      args.includes("--force") ||
      args.includes("--discard-changes") ||
      args.includes("--")
    );
  return false;
}

function unsafeInspectionForm(
  subcommand: string,
  args: readonly string[],
): boolean {
  const emitsFile = args.some(
    (arg) => arg === "--output" || arg.startsWith("--output=") || arg === "-o",
  );
  if (emitsFile || subcommand === "format-patch") return true;
  if (subcommand === "branch") {
    const flags = args.map(shortOptionFlags).join("");
    // Listing and non-force branch creation are safe. Deletion/force remains
    // governed by globallyUnsafeCleanup below.
    return (
      flags.includes("d") ||
      flags.includes("D") ||
      flags.includes("f") ||
      args.includes("--delete") ||
      args.includes("--force")
    );
  }
  if (subcommand === "tag")
    return !(args.length === 0 || args[0] === "-l" || args[0] === "--list");
  if (subcommand === "remote")
    return !(
      args.length === 0 ||
      (args.length === 1 && args[0] === "-v") ||
      (args[0] === "get-url" && args.length <= 3)
    );
  return false;
}

function globallyUnsafeCleanup(
  subcommand: string,
  args: readonly string[],
): boolean {
  const shortFlags = args.map(shortOptionFlags).join("");
  if (subcommand === "branch") {
    const force =
      shortFlags.includes("f") ||
      shortFlags.includes("D") ||
      args.includes("--force");
    const deletion =
      shortFlags.includes("d") ||
      shortFlags.includes("D") ||
      args.includes("--delete");
    return force && deletion;
  }
  if (subcommand === "worktree")
    return (
      args[0] === "remove" &&
      (args.includes("--force") || shortFlags.includes("f"))
    );
  if (subcommand === "stash") {
    const operation = args.find((arg) => !arg.startsWith("-")) ?? "push";
    return !["list", "show"].includes(operation);
  }
  return false;
}

/** Classify a shell command without executing it; protected destructive operations fail closed. */
export function classifyGitCommand(
  command: string,
  options: ClassifyOptions = {},
): GitSafetyDecision {
  const parsed = tokenize(command);
  if (parsed.shellSyntax && containsObfuscatedGitShell(command))
    return {
      allowed: false,
      reason: "Git safety blocked an indirect shell or interpreter Git invocation.",
    };
  if (parsed.shellSyntax) {
    const segments = splitSimpleShell(command);
    if (segments && segments.length > 1) {
      for (const segment of segments) {
        const decision = classifyGitCommand(segment, options);
        if (!decision.allowed) return decision;
      }
      return { allowed: true };
    }
  }
  const git = isGitExecutable(parsed.tokens[0] ?? "") ? 0 : -1;
  if (git === -1)
    return containsIndirectGit(command, parsed.tokens) ||
      containsObfuscatedGitShell(command)
      ? {
          allowed: false,
          reason:
            "Git safety blocked an indirect shell or interpreter Git invocation.",
        }
      : { allowed: true };
  if (git !== 0 || parsed.shellSyntax)
    return {
      allowed: false,
      reason: "Git safety blocked an ambiguous shell-composed Git command.",
    };

  let index = 1;
  let alternateRepository = false;
  while (GLOBAL_VALUE_OPTIONS.has(parsed.tokens[index] ?? "")) {
    const option = parsed.tokens[index];
    const value = parsed.tokens[index + 1];
    if (value === undefined)
      return {
        allowed: false,
        reason: "Git safety blocked an incomplete global Git option.",
      };
    if (option === "-c" || option === "--config-env")
      return {
        allowed: false,
        reason:
          option === "-c" && value.startsWith("alias.")
            ? "Git safety blocked an inline Git alias definition."
            : "Git safety blocked an inline Git configuration override because inspection hooks and pagers can execute external programs.",
      };
    if (["-C", "--git-dir", "--work-tree"].includes(option))
      alternateRepository = true;
    index += 2;
  }
  while (
    /^--(?:git-dir|work-tree|namespace|config-env)=/.test(
      parsed.tokens[index] ?? "",
    )
  ) {
    if ((parsed.tokens[index] ?? "").startsWith("--config-env="))
      return {
        allowed: false,
        reason:
          "Git safety blocked an inline Git configuration override because inspection hooks and pagers can execute external programs.",
      };
    alternateRepository = true;
    index += 1;
  }
  while ((parsed.tokens[index] ?? "").startsWith("-")) index += 1;
  const subcommand = parsed.tokens[index];
  if (!subcommand) return { allowed: true };
  if (!KNOWN_SUBCOMMANDS.has(subcommand))
    return {
      allowed: false,
      reason: "Git safety blocked an unresolved Git alias or subcommand.",
    };
  const args = parsed.tokens.slice(index + 1);
  if (unsafeInspectionForm(subcommand, args))
    return {
      allowed: false,
      reason:
        "Git safety blocked a mutating branch/tag/remote deletion or file-emitting inspection form.",
    };
  if (globallyUnsafeCleanup(subcommand, args))
    return {
      allowed: false,
      reason:
        "Git safety blocked force cleanup, branch deletion, or automatic stash without authoritative handoff approval.",
    };
  const destructive = localMainDestructive(subcommand, args);
  if (destructive && (options.currentBranch === "main" || alternateRepository))
    return {
      allowed: false,
      reason: alternateRepository
        ? "Git safety blocked a destructive operation against an alternate repository whose branch cannot be proven safe."
        : "Git safety blocked a destructive operation on checked-out main.",
    };
  if (subcommand !== "push") return { allowed: true };

  const push = remoteAndRefs(args);
  if (push.ambiguous)
    return {
      allowed: false,
      reason: "Git safety blocked an ambiguous protected push.",
    };
  if (
    push.remote === undefined &&
    (push.force || push.mirror || push.deleteRef || push.noVerify)
  )
    return {
      allowed: false,
      reason:
        "Git safety blocked an ambiguous destructive push that could affect origin/main.",
    };
  const configuredRemoteUrl = push.remote
    ? options.remoteUrls?.[push.remote]
    : undefined;
  const protectedRemote =
    push.remote === "origin" ||
    normalizeRemote(push.remote) === normalizeRemote(options.originUrl) ||
    normalizeRemote(configuredRemoteUrl) === normalizeRemote(options.originUrl);
  if (!protectedRemote) return { allowed: true };
  const targetMain = pushesMain(
    push.refs,
    alternateRepository ? undefined : options.currentBranch,
  );
  if (push.mirror)
    return {
      allowed: false,
      reason:
        "Git safety blocked a mirror push to origin because it can rewrite origin/main.",
    };
  if (push.force && targetMain === true)
    return {
      allowed: false,
      reason: "Git safety blocked a force push to origin/main.",
    };
  const deletionRefspec = push.refs.some((ref) => ref.startsWith(":"));
  if ((push.deleteRef || deletionRefspec) && targetMain === true)
    return {
      allowed: false,
      reason: "Git safety blocked delete of origin/main.",
    };
  if (push.noVerify && targetMain !== false)
    return {
      allowed: false,
      reason:
        "Git safety blocked bypassing the protected origin/main pre-push gate.",
    };
  if (
    (push.force || push.deleteRef || deletionRefspec) &&
    targetMain === "unknown"
  )
    return {
      allowed: false,
      reason:
        "Git safety blocked an ambiguous destructive push that could affect origin/main.",
    };
  return { allowed: true };
}
