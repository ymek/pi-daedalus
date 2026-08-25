/**
 * Project detection — determines whether the current working directory
 * represents a project and resolves its name.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { resolveProjectsRoot } from "./paths.js";
import {
  prepareScopedProjectStore,
  scopedProjectName,
} from "./project-identity.js";

export interface ProjectInfo {
  /** Project name (directory basename), or null if not in a project. */
  name: string | null;
  /** Path to the project-scoped memory directory, or null. */
  memoryDir: string | null;
}

export interface ProjectSkillInfo extends ProjectInfo {
  /** Path to the project-scoped skills directory, or null. */
  skillsDir: string | null;
}

/**
 * Resolve the repository root shared by every linked worktree of `dir`'s repo.
 *
 * Mirrors what `git rev-parse --git-common-dir` reports, without spawning git:
 * a linked worktree's `.git` is a file pointing at
 * `<main>/.git/worktrees/<name>`, and that directory carries a `commondir`
 * file pointing back at the shared `<main>/.git`. Returns null outside a
 * repository, or for a bare/detached layout with no obvious working root.
 */
function findGitRepoRoot(dir: string): string | null {
  let current = path.resolve(dir);

  while (true) {
    const dotGit = path.join(current, ".git");
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(dotGit);
    } catch {
      stat = undefined;
    }

    if (stat?.isDirectory()) return current;

    if (stat?.isFile()) {
      const commonDir = resolveWorktreeCommonDir(current, dotGit);
      if (!commonDir) return current;
      return path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
    }

    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function resolveWorktreeCommonDir(worktreeRoot: string, dotGitFile: string): string | null {
  let pointer: string;
  try {
    pointer = fs.readFileSync(dotGitFile, "utf-8");
  } catch {
    return null;
  }

  const match = /^gitdir:\s*(.+)$/m.exec(pointer);
  if (!match) return null;

  const gitDir = path.resolve(worktreeRoot, match[1].trim());
  try {
    const commonDir = fs.readFileSync(path.join(gitDir, "commondir"), "utf-8").trim();
    if (commonDir) return path.resolve(gitDir, commonDir);
  } catch {
    // Not a linked worktree, or an older layout without `commondir`.
  }

  // `<main>/.git/worktrees/<name>` — two levels up is the shared git dir.
  const parent = path.dirname(gitDir);
  return path.basename(parent) === "worktrees" ? path.dirname(parent) : null;
}

const repoRootCache = new Map<string, string | null>();

export function canonicalProjectRoot(cwd: string): string {
  let resolved = path.resolve(cwd);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // A deleted or not-yet-created cwd still has a deterministic absolute identity.
  }
  return findGitRepoRoot(resolved) ?? resolved;
}

/**
 * Detect project from the current working directory.
 *
 * A "project" is any directory that is not the user's home directory. Project
 * identity combines a readable basename with a hash of the canonical repository
 * root, so unrelated repositories with the same basename cannot share memory.
 * Linked worktrees still share one identity through their common Git directory.
 * Outside Git, the resolved working directory is the identity root.
 *
 * A legacy basename-only store is copied only when it carries a matching
 * repository-root marker. Ambiguous unclaimed legacy stores remain untouched.
 *
 * Project-scoped memory is stored at
 * ~/.pi/agent/<projectsMemoryDir>/<projectName>--<rootHash>/.
 */
export function detectProject(projectsMemoryDir = "projects-memory", cwd?: string): ProjectInfo {
  const dir = cwd ?? process.cwd();
  const homeDir = os.homedir();

  // Normalize paths for comparison
  const resolved = path.resolve(dir);
  const resolvedHome = path.resolve(homeDir);

  if (resolved === resolvedHome || resolved === "/" || !resolved || resolved === resolvedHome + "/") {
    return { name: null, memoryDir: null };
  }

  const cwdName = path.basename(resolved);
  if (!cwdName || cwdName === "." || cwdName === "..") {
    return { name: null, memoryDir: null };
  }

  const projectsRoot = resolveProjectsRoot(projectsMemoryDir);
  const name = resolveProjectName(resolved, resolvedHome, cwdName, projectsRoot);

  return {
    name,
    memoryDir: path.join(projectsRoot, name),
  };
}

function resolveProjectName(
  resolved: string,
  resolvedHome: string,
  cwdName: string,
  projectsRoot: string,
): string {
  let repoRoot = repoRootCache.get(resolved);
  if (repoRoot === undefined) {
    repoRoot = findGitRepoRoot(resolved);
    repoRootCache.set(resolved, repoRoot);
  }

  const identityRoot = repoRoot && repoRoot !== resolvedHome ? repoRoot : resolved;
  const readableName = path.basename(identityRoot) || cwdName;
  const scopedName = scopedProjectName(readableName, identityRoot);
  prepareScopedProjectStore(
    projectsRoot,
    [readableName, cwdName],
    scopedName,
    identityRoot,
  );
  return scopedName;
}

export function detectProjectSkills(projectsMemoryDir = "projects-memory", cwd?: string): ProjectSkillInfo {
  const project = detectProject(projectsMemoryDir, cwd);
  return {
    ...project,
    skillsDir: project.memoryDir ? path.join(project.memoryDir, "skills") : null,
  };
}
