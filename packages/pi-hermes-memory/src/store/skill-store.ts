/**
 * SkillStore — procedural memory stored as Pi-native skills.
 *
 * Global skills live in ~/.pi/agent/pi-hermes-memory/skills/<slug>/SKILL.md.
 * Project skills live in ~/.pi/agent/<projectsMemoryDir>/<project>/skills/<slug>/SKILL.md.
 */

import * as fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { scanContent } from "./content-scanner.js";
import {
  buildSkillId,
  exists,
  formatFrontmatter,
  jaccardSimilarity,
  parseFrontmatter,
  parseSkillId,
  slugify,
  today,
  tokenizeForSimilarity,
} from "./skill-utils.js";
import type { SkillDocument, SkillIndex, SkillResult, SkillScope } from "../types.js";
import { AGENT_ROOT } from "../paths.js";
import {
  assertMemoryMutationLive,
  MemoryMutationCancelled,
  type MemoryMutationFence,
} from "./markdown-mutation-lock.js";

export type SkillMutationFence = MemoryMutationFence;

interface SkillStoreOptions {
  /** Where this extension writes global skills. Never Pi's own root. */
  globalSkillsDir?: string;
  /** Pi's global skills root, consulted read-only to refuse shadowed writes. */
  piGlobalSkillsDir?: string;
  projectSkillsDir?: string | null;
  projectName?: string | null;
  legacySkillsDir?: string;
  migrationSentinelPath?: string;
}

interface SkillLocation {
  skillId: string;
  scope: SkillScope;
  slug: string;
  fileName: string;
  path: string;
  projectName?: string;
}

type SkillFileSnapshot =
  | {
      exists: false;
      parentDev: string;
      parentIno: string;
    }
  | {
      exists: true;
      parentDev: string;
      parentIno: string;
      dev: string;
      ino: string;
      size: string;
      mtimeNs: string;
      ctimeNs: string;
      digest: string;
    };

interface DirectorySnapshot {
  dev: string;
  ino: string;
}

interface AnchoredRuntimeDirectory extends DirectorySnapshot {
  path: string;
}

interface SkillPathLease {
  filePath: string;
  fileName: string;
  scopeRoot: string;
  parentPath: string;
  transactionName: string;
  rootSnapshot: DirectorySnapshot;
  parentSnapshot: DirectorySnapshot;
  rootHandle: Awaited<ReturnType<typeof fs.open>>;
  parentHandle: Awaited<ReturnType<typeof fs.open>>;
}

class SkillMutationConflict extends Error {
  constructor(message = "Skill changed outside Pi during this mutation. No newer bytes were overwritten or deleted.") {
    super(message);
    this.name = "SkillMutationConflict";
  }
}

export interface LegacySkillMigrationResult {
  migrated: number;
  skipped: number;
  warnings: string[];
}

const LIST_SECTIONS = new Set(["procedure", "pitfalls", "verification"]);
const DIRFD_HELPER_PATH = fileURLToPath(new URL("../../scripts/skill-dirfd-helper.py", import.meta.url));
const TRUSTED_PYTHON_CANDIDATES = ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"];
const execFileAsync = promisify(execFile);

function normalizeSectionName(section: string): string {
  return section.replace(/^#+\s*/, "").trim();
}

function isExactSectionHeader(line: string, section: string): boolean {
  const heading = line.trim().match(/^##\s+(.+?)\s*$/);
  if (!heading) return false;
  return heading[1].trim().toLowerCase() === section.trim().toLowerCase();
}

function looksLikeJsonArray(content: string): boolean {
  const trimmed = content.trim();
  return trimmed.startsWith("[") && trimmed.endsWith("]");
}

function looksLikeJsonObject(content: string): boolean {
  const trimmed = content.trim();
  return trimmed.startsWith("{") && trimmed.endsWith("}");
}

function formatPatchList(section: string, items: string[]): string {
  const cleaned = items.map((item) => item.trim()).filter(Boolean);
  if (cleaned.length === 0) return "";
  const key = section.trim().toLowerCase();
  if (key === "pitfalls") {
    return cleaned.map((item) => `- ${item.replace(/^[-*]\s+/, "")}`).join("\n");
  }
  // Procedure / Verification default to ordered steps.
  return cleaned
    .map((item, index) => `${index + 1}. ${item.replace(/^\d+\.\s+/, "").replace(/^[-*]\s+/, "")}`)
    .join("\n");
}

/**
 * Normalize/validate free-form patch content so LLM format drift cannot wipe
 * or splice skill sections. Coerces JSON string arrays into Markdown lists for
 * list-shaped sections and rejects empty / object / header-injecting payloads.
 */
export function normalizeSkillPatchContent(
  section: string,
  rawContent: string,
): { content: string } | { error: string } {
  const sectionName = normalizeSectionName(section);
  if (!sectionName) {
    return { error: "section is required for patch." };
  }

  let content = typeof rawContent === "string" ? rawContent.trim() : "";
  if (!content) {
    return {
      error: "New content is required for patch. Prefer structured fields (procedure_steps, pitfalls, verification_steps, when_to_use) over free-form content.",
    };
  }

  if (looksLikeJsonObject(content)) {
    return {
      error: "Patch content looks like a JSON object. Provide Markdown section body or a string array via structured fields.",
    };
  }

  if (looksLikeJsonArray(content)) {
    try {
      const parsed: unknown = JSON.parse(content);
      if (!Array.isArray(parsed)) {
        return { error: "Patch content looks like JSON but is not a string array." };
      }
      const items = parsed
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean);
      if (items.length === 0) {
        return { error: "Patch content JSON array must contain non-empty strings." };
      }
      const key = sectionName.toLowerCase();
      if (key === "when to use") {
        content = items.join("\n\n");
      } else if (LIST_SECTIONS.has(key)) {
        content = formatPatchList(sectionName, items);
      } else {
        content = items.map((item) => `- ${item}`).join("\n");
      }
    } catch {
      return {
        error: "Patch content looks like a JSON array but could not be parsed. Use Markdown or structured string[] fields.",
      };
    }
  }

  // Reject payloads that would inject extra ## sections mid-body.
  if (/^#{1,6}\s+\S/m.test(content)) {
    return {
      error: "Patch content must not include Markdown section headers (## ...). Patch only the body of the target section.",
    };
  }

  if (!content.trim()) {
    return { error: "New content is required for patch." };
  }

  return { content: content.trim() };
}


export class SkillStore {
  private globalSkillsDir: string;
  private piGlobalSkillsDir: string;
  private projectSkillsDir: string | null;
  private projectName: string | null;
  private legacySkillsDir: string;
  private migrationSentinelPath: string;
  private readonly mutationSnapshots = new WeakMap<SkillDocument, SkillFileSnapshot>();
  private readonly trustedScopeRoots = new Map<string, DirectorySnapshot>();
  private readonly trustedScopeParents = new Map<string, DirectorySnapshot>();
  private readonly trustedLockRoots = new Map<string, AnchoredRuntimeDirectory>();
  private primaryLockRoot: AnchoredRuntimeDirectory | null = null;
  private dirfdPythonPromise: Promise<string> | null = null;

  constructor(options: SkillStoreOptions = {}) {
    const agentRoot = AGENT_ROOT;
    this.globalSkillsDir = options.globalSkillsDir ?? path.join(agentRoot, "pi-hermes-memory", "skills");
    this.piGlobalSkillsDir = options.piGlobalSkillsDir ?? path.join(agentRoot, "skills");
    this.projectSkillsDir = options.projectSkillsDir ?? null;
    this.projectName = options.projectName ?? null;
    this.legacySkillsDir = options.legacySkillsDir ?? path.join(agentRoot, "memory", "skills");
    this.migrationSentinelPath = options.migrationSentinelPath
      ?? path.join(agentRoot, "pi-hermes-memory", ".skills-migrated-to-extension-storage");
  }

  getGlobalSkillsDir(): string {
    return this.globalSkillsDir;
  }

  /**
   * Pi's own global skills root. Read-only from here: we never create, patch,
   * or delete inside it. It is consulted solely to refuse writes that Pi would
   * silently shadow (see `findShadowingPiGlobalSkill`).
   */
  getPiGlobalSkillsDir(): string {
    return this.piGlobalSkillsDir;
  }

  getProjectSkillsDir(): string | null {
    return this.projectSkillsDir;
  }

  getProjectName(): string | null {
    return this.projectName;
  }

  setProjectContext(projectName: string | null, projectSkillsDir: string | null): void {
    this.projectName = projectName;
    this.projectSkillsDir = projectSkillsDir;
  }

  async ensureDiscoveredRoots(): Promise<void> {
    await this.ensureTrustedScopeRoot(this.globalSkillsDir);
    if (this.projectSkillsDir) {
      await this.ensureTrustedScopeRoot(this.projectSkillsDir);
    }
  }

  async migrateLegacySkills(): Promise<LegacySkillMigrationResult> {
    const result: LegacySkillMigrationResult = { migrated: 0, skipped: 0, warnings: [] };
    await this.ensureDiscoveredRoots();
    const sentinelRoot = path.dirname(this.migrationSentinelPath);
    await this.ensureTrustedScopeRoot(sentinelRoot);

    // Always normalize flat markdown files under the global skills root,
    // even when a previous migration sentinel already exists.
    await this.migrateFlatMarkdownInGlobalSkillsDir(result);

    const sentinelSnapshot = (await this.captureSkillFileSnapshot(this.migrationSentinelPath)).snapshot;
    // The sentinel is a completion receipt, not permission to skip validation.
    // Legacy sources remain non-destructively in place, so an editor may update
    // them after an earlier migration; always rescan to ensure newer bytes are
    // never permanently suppressed by an old receipt.

    // Only this migration's own warnings may hold back its sentinel — a
    // permanently shadowed skill reported above must not make it retry forever.
    const warningsBefore = result.warnings.length;
    const legacyScan = await this.migrateLegacyMarkdownSkills(result);
    if (!sentinelSnapshot.exists && legacyScan.stable && result.warnings.length === warningsBefore) {
      await this.beforePathMutation("migration-sentinel-publish", this.migrationSentinelPath);
      const finalFiles = await this.readLegacyMarkdownFiles();
      const namesStillCurrent = finalFiles === null
        ? legacyScan.expectedFiles === null
        : legacyScan.expectedFiles !== null
          && finalFiles.length === legacyScan.expectedFiles.length
          && finalFiles.every((file, index) => file === legacyScan.expectedFiles![index]);
      if (!namesStillCurrent) {
        result.warnings.push("Legacy skill directory changed immediately before sentinel publication; sentinel was withheld for retry.");
        return result;
      }
      let sourcesStillCurrent = true;
      for (const [sourcePath, snapshot] of legacyScan.completionSnapshots) {
        try {
          await this.assertFileSnapshot(sourcePath, snapshot);
        } catch (error) {
          sourcesStillCurrent = false;
          result.warnings.push(
            `${path.basename(sourcePath)}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (!sourcesStillCurrent) return result;
      try {
        await this.createFileIfSnapshot(
          this.migrationSentinelPath,
          `${new Date().toISOString()}\n`,
          sentinelSnapshot,
          sentinelRoot,
          {},
        );
      } catch (error) {
        let concurrent: { snapshot: SkillFileSnapshot; raw?: Buffer };
        try {
          concurrent = await this.captureSkillFileSnapshot(this.migrationSentinelPath);
        } catch {
          throw error;
        }
        const sameParent = concurrent.snapshot.parentDev === sentinelSnapshot.parentDev
          && concurrent.snapshot.parentIno === sentinelSnapshot.parentIno;
        const validReceipt = concurrent.snapshot.exists
          && sameParent
          && !!concurrent.raw
          && !Number.isNaN(Date.parse(concurrent.raw.toString("utf-8").trim()));
        if (!validReceipt) {
          throw error;
        }
      }
    }

    return result;
  }

  private async migrateLegacyMarkdownSkills(
    result: LegacySkillMigrationResult,
  ): Promise<{
    stable: boolean;
    expectedFiles: string[] | null;
    completionSnapshots: Map<string, SkillFileSnapshot>;
  }> {
    const completionSnapshots = new Map<string, SkillFileSnapshot>();
    const files = await this.readLegacyMarkdownFiles();
    if (!files) {
      await this.beforePathMutation("migration-scan-revalidate", this.legacySkillsDir);
      return {
        stable: await this.readLegacyMarkdownFiles() === null,
        expectedFiles: null,
        completionSnapshots,
      };
    }

    for (const file of files) {
      const legacyPath = path.join(this.legacySkillsDir, file);
      try {
        const legacyCapture = await this.captureSkillFileSnapshot(legacyPath);
        if (!legacyCapture.snapshot.exists || !legacyCapture.raw) {
          result.skipped++;
          continue;
        }
        const raw = legacyCapture.raw.toString("utf-8");
        const parsed = parseFrontmatter(raw);
        const fallbackSlug = slugify(path.basename(file, ".md"));
        const slug = slugify(parsed.meta.name || fallbackSlug);
        if (!slug) {
          result.skipped++;
          continue;
        }

        const skillDoc = {
          name: slug,
          displayName: parsed.meta.display_name?.trim() || parsed.meta.name?.trim() || undefined,
          description: parsed.meta.description?.trim() || `Migrated legacy skill: ${slug}`,
          version: Number.parseInt(parsed.meta.version || "1", 10) || 1,
          created: parsed.meta.created || today(),
          updated: parsed.meta.updated || today(),
          body: parsed.body || `# ${slug}\n`,
        };
        const migratedContent = formatFrontmatter(skillDoc);
        const targetPath = path.join(this.globalSkillsDir, slug, "SKILL.md");
        const targetSnapshot = await this.prepareCreateTarget(targetPath, this.globalSkillsDir);
        if (targetSnapshot.exists) {
          const targetCapture = await this.captureSkillFileSnapshot(targetPath);
          if (!this.snapshotMatches(targetCapture.snapshot, targetSnapshot)
            || targetCapture.raw?.toString("utf-8") !== migratedContent) {
            throw new SkillMutationConflict(
              `Legacy source differs from its normalized target; both were preserved for retry: ${legacyPath}`,
            );
          }
          await this.assertFileSnapshot(legacyPath, legacyCapture.snapshot);
          completionSnapshots.set(legacyPath, legacyCapture.snapshot);
          result.skipped++;
          continue;
        }

        await this.assertFileSnapshot(legacyPath, legacyCapture.snapshot);
        await this.atomicWrite(targetPath, migratedContent, {}, targetSnapshot, this.globalSkillsDir);
        await this.assertFileSnapshot(legacyPath, legacyCapture.snapshot);
        completionSnapshots.set(legacyPath, legacyCapture.snapshot);
        result.migrated++;
      } catch (error) {
        result.warnings.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await this.beforePathMutation("migration-scan-revalidate", this.legacySkillsDir);
    const revalidated = await this.readLegacyMarkdownFiles();
    const namesStable = revalidated !== null
      && revalidated.length === files.length
      && revalidated.every((file, index) => file === files[index]);
    let stable = namesStable;
    if (stable) {
      for (const [sourcePath, snapshot] of completionSnapshots) {
        try {
          await this.assertFileSnapshot(sourcePath, snapshot);
        } catch (error) {
          stable = false;
          result.warnings.push(
            `${path.basename(sourcePath)}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    if (!namesStable) {
      result.warnings.push("Legacy skill directory changed during migration; sentinel was withheld for retry.");
    }
    return { stable, expectedFiles: files, completionSnapshots };
  }

  private async readLegacyMarkdownFiles(): Promise<string[] | null> {
    try {
      return (await fs.readdir(this.legacySkillsDir))
        .filter((file) => file.endsWith(".md"))
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private async migrateFlatMarkdownInGlobalSkillsDir(result: LegacySkillMigrationResult): Promise<void> {
    if (!await exists(this.globalSkillsDir)) return;

    const files = (await fs.readdir(this.globalSkillsDir))
      .filter((file) => file.endsWith(".md") && file !== "SKILL.md")
      .sort();

    for (const file of files) {
      const legacyPath = path.join(this.globalSkillsDir, file);
      try {
        const legacyCapture = await this.captureSkillFileSnapshot(legacyPath);
        if (!legacyCapture.snapshot.exists || !legacyCapture.raw) {
          result.skipped++;
          continue;
        }
        const raw = legacyCapture.raw.toString("utf-8");
        const parsed = parseFrontmatter(raw);
        const fallbackSlug = slugify(path.basename(file, ".md"));
        const slug = slugify(parsed.meta.name || fallbackSlug);
        if (!slug) {
          result.skipped++;
          continue;
        }

        const skillDoc = {
          name: slug,
          displayName: parsed.meta.display_name?.trim() || parsed.meta.name?.trim() || undefined,
          description: parsed.meta.description?.trim() || `Migrated legacy skill: ${slug}`,
          version: Number.parseInt(parsed.meta.version || "1", 10) || 1,
          created: parsed.meta.created || today(),
          updated: parsed.meta.updated || today(),
          body: parsed.body || `# ${slug}\n`,
        };
        const migratedContent = formatFrontmatter(skillDoc);
        const targetPath = path.join(this.globalSkillsDir, slug, "SKILL.md");
        const targetSnapshot = await this.prepareCreateTarget(targetPath, this.globalSkillsDir);
        if (targetSnapshot.exists) {
          const targetCapture = await this.captureSkillFileSnapshot(targetPath);
          if (!this.snapshotMatches(targetCapture.snapshot, targetSnapshot)
            || targetCapture.raw?.toString("utf-8") !== migratedContent) {
            throw new SkillMutationConflict(
              `Flat source differs from its normalized target; both were preserved for retry: ${legacyPath}`,
            );
          }
          await this.assertFileSnapshot(legacyPath, legacyCapture.snapshot);
          result.skipped++;
          continue;
        }

        await this.assertFileSnapshot(legacyPath, legacyCapture.snapshot);
        await this.atomicWrite(targetPath, migratedContent, {}, targetSnapshot, this.globalSkillsDir);
        await this.assertFileSnapshot(legacyPath, legacyCapture.snapshot);
        result.migrated++;
      } catch (error) {
        result.warnings.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /**
   * Is `slug` already claimed by a skill in Pi's own global root?
   *
   * Pi keys skills by name, first-loaded wins, and `~/.pi/agent/skills/` is
   * auto-discovered at higher precedence than anything an extension contributes
   * via `resources_discover`. A global skill we write under a name that also
   * exists there is never the copy Pi loads, so the write succeeds on disk and
   * changes nothing about the agent's behaviour — silent write-loss (#125).
   *
   * Callers refuse the write and name both paths instead, which makes the
   * shadowed state impossible to create rather than merely reported after the
   * fact. Returns the shadowing path, or null when the name is free.
   */
  private async findShadowingPiGlobalSkill(slug: string): Promise<string | null> {
    if (path.resolve(this.piGlobalSkillsDir) === path.resolve(this.globalSkillsDir)) return null;
    const candidate = path.join(this.piGlobalSkillsDir, slug, "SKILL.md");
    return await exists(candidate) ? candidate : null;
  }

  async loadIndex(scope?: SkillScope): Promise<SkillIndex[]> {
    const locations = await this.collectLocations(scope);
    const skills: SkillIndex[] = [];

    for (const location of locations) {
      const doc = await this.readLocation(location);
      if (doc) skills.push(this.toIndex(doc));
    }

    return skills.sort((a, b) => {
      if (a.updated !== b.updated) return b.updated.localeCompare(a.updated);
      if (a.created !== b.created) return b.created.localeCompare(a.created);
      if (a.scope !== b.scope) return a.scope.localeCompare(b.scope);
      return (a.displayName || a.name).localeCompare(b.displayName || b.name);
    });
  }

  async loadSkill(skillId: string): Promise<SkillDocument | null> {
    const location = await this.findLocationById(skillId);
    if (!location) return null;
    const loaded = await this.readLocationWithSnapshot(location);
    if (!loaded) return null;
    this.mutationSnapshots.set(loaded.doc, loaded.snapshot);
    return loaded.doc;
  }

  async create(
    name: string,
    description: string,
    body: string,
    scope?: SkillScope,
    fence: SkillMutationFence = {},
  ): Promise<SkillResult> {
    name = name.trim();
    description = description.trim();
    body = body.trim();

    if (!name) return { success: false, error: "Skill name is required." };
    if (!description) return { success: false, error: "Skill description is required." };
    if (!body) return { success: false, error: "Skill body is required." };

    const scanError = scanContent(`${name} ${description} ${body}`);
    if (scanError) return { success: false, error: scanError };

    const slug = slugify(name);
    if (!slug) return { success: false, error: "Skill name produces empty slug." };

    const resolvedScope = this.resolveScope(scope, name, description, body);
    const root = this.getScopeRoot(resolvedScope);
    if (!root) {
      return { success: false, error: "Project skills require an active project." };
    }

    const skillId = buildSkillId(resolvedScope, slug, this.projectName);
    const filePath = path.join(root, slug, "SKILL.md");
    return this.runSkillMutation([root], fence, async () => {
      const existing = await this.findLocationById(skillId);
      if (existing) {
        return {
          success: false,
          error: `Skill '${slug}' already exists (${skillId}). Use 'patch' or 'update' to update it.`,
          conflictType: "duplicate",
          similarSkillIds: [skillId],
          suggestedAction: "patch",
        };
      }

      if (resolvedScope === "global") {
        const similarSkillIds = await this.findSimilarGlobalSkillIds(slug, description);
        if (similarSkillIds.length > 0) {
          const targetId = similarSkillIds[0];
          return {
            success: false,
            error: `A similar global skill already exists (${targetId}). Enhance the existing skill with new learnings/failures using 'patch' or 'update' instead of creating a duplicate.`,
            conflictType: "similar",
            similarSkillIds,
            suggestedAction: "patch",
          };
        }

        const collidingNameSkillIds = await this.findNameCollisionGlobalSkillIds(slug, description);
        if (collidingNameSkillIds.length > 0) {
          const targetId = collidingNameSkillIds[0];
          return {
            success: false,
            error: `A near-name global skill already exists (${targetId}) but with different intent. Use a clearer differentiated name for the new skill, or patch/update the existing skill if the intent is actually the same.`,
            conflictType: "name-collision",
            similarSkillIds: collidingNameSkillIds,
            suggestedAction: "rename",
          };
        }

        const shadowedBy = await this.findShadowingPiGlobalSkill(slug);
        if (shadowedBy) {
          return {
            success: false,
            error: `Pi already loads a global skill named '${slug}' from ${shadowedBy}. `
              + `Pi keys skills by name and loads its own root first, so a skill written to `
              + `${path.join(this.globalSkillsDir, slug, "SKILL.md")} would never be the copy in effect. `
              + `Choose a different name, or edit ${shadowedBy} directly.`,
            conflictType: "name-collision",
            suggestedAction: "rename",
          };
        }
      }

      const displayName = name;
      const storedName = slug;
      const stamp = today();
      const expectedSnapshot = await this.prepareCreateTarget(filePath, root);
      if (expectedSnapshot.exists) {
        throw new SkillMutationConflict(`Skill appeared while create was being prepared: ${filePath}`);
      }
      await this.atomicWrite(filePath, formatFrontmatter({
        name: storedName,
        displayName,
        description,
        version: 1,
        created: stamp,
        updated: stamp,
        body,
      }), fence, expectedSnapshot, root);

      return {
        success: true,
        message: `Skill '${displayName}' created as a ${resolvedScope} skill.`,
        fileName: path.basename(filePath),
        skillId,
        scope: resolvedScope,
        path: filePath,
      };
    });
  }

  async patch(
    skillId: string,
    section: string,
    newContent: string,
    fence: SkillMutationFence = {},
  ): Promise<SkillResult> {
    return this.runSkillMutation(
      this.mutationRoots(),
      fence,
      () => this.patchUnlocked(skillId, section, newContent, fence),
    );
  }

  private async patchUnlocked(
    skillId: string,
    section: string,
    newContent: string,
    fence: SkillMutationFence,
  ): Promise<SkillResult> {
    const sectionName = normalizeSectionName(section);
    if (!sectionName) return { success: false, error: "section is required for patch." };

    const normalized = normalizeSkillPatchContent(sectionName, newContent);
    if ("error" in normalized) return { success: false, error: normalized.error };
    const content = normalized.content;

    const scanError = scanContent(content);
    if (scanError) return { success: false, error: scanError };

    const doc = await this.loadSkill(skillId);
    if (!doc) return { success: false, error: `Skill '${skillId}' not found.` };

    const sectionHeader = `## ${sectionName}`;
    const lines = doc.body.split("\n");
    let found = false;
    const result: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      if (isExactSectionHeader(lines[i], sectionName)) {
        result.push(sectionHeader);
        // Preserve multi-line body as discrete lines so later headers stay exact.
        for (const bodyLine of content.split("\n")) {
          result.push(bodyLine);
        }
        found = true;
        i++;
        while (i < lines.length && !lines[i].trim().startsWith("## ")) i++;
        if (i < lines.length) result.push(lines[i]);
      } else {
        result.push(lines[i]);
      }
    }

    if (!found) {
      if (result.length > 0 && result[result.length - 1] !== "") result.push("");
      result.push(sectionHeader);
      for (const bodyLine of content.split("\n")) {
        result.push(bodyLine);
      }
    }

    const expectedSnapshot = this.mutationSnapshot(doc);
    await this.atomicWrite(doc.path, formatFrontmatter({
      name: doc.name,
      displayName: doc.displayName,
      description: doc.description,
      version: doc.version + 1,
      created: doc.created,
      updated: today(),
      body: result.join("\n").trim(),
    }), fence, expectedSnapshot, this.getScopeRoot(doc.scope));

    return {
      success: true,
      message: `Skill '${doc.displayName || doc.name}' section '${sectionName}' updated.`,
      fileName: doc.fileName,
      skillId: doc.skillId,
      scope: doc.scope,
      path: doc.path,
    };
  }

  async edit(
    skillId: string,
    description: string,
    body: string,
    fence: SkillMutationFence = {},
  ): Promise<SkillResult> {
    return this.runSkillMutation(
      this.mutationRoots(),
      fence,
      () => this.editUnlocked(skillId, description, body, fence),
    );
  }

  private async editUnlocked(
    skillId: string,
    description: string,
    body: string,
    fence: SkillMutationFence,
  ): Promise<SkillResult> {
    description = description.trim();
    body = body.trim();

    if (!description && !body) {
      return { success: false, error: "At least one of description or body is required." };
    }

    const doc = await this.loadSkill(skillId);
    if (!doc) return { success: false, error: `Skill '${skillId}' not found.` };

    const newDescription = description || doc.description;
    const newBody = body || doc.body;
    const scanError = scanContent(`${newDescription} ${newBody}`);
    if (scanError) return { success: false, error: scanError };

    const expectedSnapshot = this.mutationSnapshot(doc);
    await this.atomicWrite(doc.path, formatFrontmatter({
      name: doc.name,
      displayName: doc.displayName,
      description: newDescription,
      version: doc.version + 1,
      created: doc.created,
      updated: today(),
      body: newBody,
    }), fence, expectedSnapshot, this.getScopeRoot(doc.scope));

    return {
      success: true,
      message: `Skill '${doc.displayName || doc.name}' updated.`,
      fileName: doc.fileName,
      skillId: doc.skillId,
      scope: doc.scope,
      path: doc.path,
    };
  }

  async move(
    skillId: string,
    targetScope: SkillScope,
    fence: SkillMutationFence = {},
  ): Promise<SkillResult> {
    return this.runSkillMutation(
      this.mutationRoots(),
      fence,
      () => this.moveUnlocked(skillId, targetScope, fence),
    );
  }

  private async moveUnlocked(
    skillId: string,
    targetScope: SkillScope,
    fence: SkillMutationFence,
  ): Promise<SkillResult> {
    const doc = await this.loadSkill(skillId);
    if (!doc) return { success: false, error: `Skill '${skillId}' not found.` };
    const sourceSnapshot = this.mutationSnapshot(doc);

    const parsed = parseSkillId(skillId);
    if (!parsed) return { success: false, error: `Skill '${skillId}' is invalid.` };

    if (doc.scope === targetScope) {
      return {
        success: true,
        message: `Skill '${doc.displayName || doc.name}' is already ${targetScope}.`,
        fileName: doc.fileName,
        skillId: doc.skillId,
        scope: doc.scope,
        path: doc.path,
      };
    }

    const targetRoot = this.getScopeRoot(targetScope);
    if (!targetRoot) {
      return { success: false, error: "Project skills require an active project." };
    }

    const targetSkillId = buildSkillId(targetScope, parsed.slug, this.projectName);
    const targetPath = path.join(targetRoot, parsed.slug, "SKILL.md");
    if (await exists(targetPath)) {
      return {
        success: false,
        error: `Cannot move '${doc.displayName || doc.name}' to ${targetScope}: ${targetSkillId} already exists.`,
        conflictType: "scope-conflict",
        similarSkillIds: [targetSkillId],
        suggestedAction: "rename",
      };
    }

    if (targetScope === "global") {
      const similarSkillIds = await this.findSimilarGlobalSkillIds(parsed.slug, doc.description);
      if (similarSkillIds.length > 0) {
        const targetId = similarSkillIds[0];
        return {
          success: false,
          error: `Cannot move '${doc.displayName || doc.name}' to global: a similar global skill already exists (${targetId}).`,
          conflictType: "similar",
          similarSkillIds,
          suggestedAction: "patch",
        };
      }

      const collidingNameSkillIds = await this.findNameCollisionGlobalSkillIds(parsed.slug, doc.description);
      if (collidingNameSkillIds.length > 0) {
        const targetId = collidingNameSkillIds[0];
        return {
          success: false,
          error: `Cannot move '${doc.displayName || doc.name}' to global: a near-name global skill already exists (${targetId}) with different intent.`,
          conflictType: "name-collision",
          similarSkillIds: collidingNameSkillIds,
          suggestedAction: "rename",
        };
      }
    }

    const sourceRoot = this.getScopeRoot(doc.scope);
    const targetSnapshot = await this.prepareCreateTarget(targetPath, targetRoot);
    if (targetSnapshot.exists) {
      return {
        success: false,
        error: `Cannot move '${doc.displayName || doc.name}' to ${targetScope}: ${targetSkillId} appeared while the move was being prepared.`,
        conflictType: "scope-conflict",
        similarSkillIds: [targetSkillId],
        suggestedAction: "rename",
      };
    }
    await this.moveFileIfSnapshots(
      doc.path,
      sourceSnapshot,
      sourceRoot,
      targetPath,
      targetSnapshot,
      targetRoot,
      fence,
    );

    return {
      success: true,
      message: `Skill '${doc.displayName || doc.name}' moved to ${targetScope}.`,
      fileName: path.basename(targetPath),
      skillId: targetSkillId,
      scope: targetScope,
      path: targetPath,
    };
  }

  async delete(
    skillId: string,
    fence: SkillMutationFence = {},
  ): Promise<SkillResult> {
    return this.runSkillMutation(
      this.mutationRoots(),
      fence,
      () => this.deleteUnlocked(skillId, fence),
    );
  }

  private async deleteUnlocked(
    skillId: string,
    fence: SkillMutationFence,
  ): Promise<SkillResult> {
    const doc = await this.loadSkill(skillId);
    if (!doc) return { success: false, error: `Skill '${skillId}' not found.` };

    const expectedSnapshot = this.mutationSnapshot(doc);
    await this.deleteFileIfSnapshot(doc.path, expectedSnapshot, this.getScopeRoot(doc.scope), fence);
    return {
      success: true,
      message: `Skill '${doc.displayName || doc.name}' deleted.`,
      fileName: doc.fileName,
      skillId: doc.skillId,
      scope: doc.scope,
      path: doc.path,
    };
  }

  private resolveScope(scope: SkillScope | undefined, name: string, description: string, body: string): SkillScope {
    if (scope) return scope;
    if (!this.projectSkillsDir || !this.projectName) return "global";

    const haystack = `${name}\n${description}\n${body}`.toLowerCase();
    const projectLower = this.projectName.toLowerCase();

    const strongSignals = [
      haystack.includes(projectLower),
      /\bthis repo\b|\bthis repository\b|\bthis project\b|\bour codebase\b|\bour app\b/.test(haystack),
      /\bpackage\.json\b|\bpnpm-lock\.yaml\b|\byarn\.lock\b|\btsconfig\.json\b|\bdocker-compose(\.ya?ml)?\b|\b\.env(\.[a-z0-9._-]+)?\b/.test(haystack),
      /(^|\s)(src|app|apps|packages|services|scripts|tests|docs|infra|migrations|db|api|web|frontend|backend)\/[a-z0-9._/-]+/m.test(haystack),
      /\b(npm|pnpm|yarn|bun)\s+(run|test|build|dev|lint|deploy)\b/.test(haystack),
    ].filter(Boolean).length;

    const weakerSignals = [
      /\bdeploy\b|\brelease\b|\bmigrate\b|\bmonorepo\b|\bworkspace\b|\bstaging\b|\bproduction\b/.test(haystack),
      /\bteam convention\b|\bcodebase convention\b|\brepo convention\b/.test(haystack),
    ].filter(Boolean).length;

    return strongSignals >= 2 || (strongSignals >= 1 && weakerSignals >= 1) ? "project" : "global";
  }

  private getScopeRoot(scope: SkillScope): string | null {
    return scope === "global" ? this.globalSkillsDir : this.projectSkillsDir;
  }

  private mutationRoots(): string[] {
    return this.projectSkillsDir
      ? [this.globalSkillsDir, this.projectSkillsDir]
      : [this.globalSkillsDir];
  }

  private async findSimilarGlobalSkillIds(candidateSlug: string, candidateDescription: string): Promise<string[]> {
    const NAME_SIMILARITY_THRESHOLD = 0.7;
    const DESCRIPTION_SIMILARITY_THRESHOLD = 0.75;

    const scored = await this.scoreGlobalSimilarity(candidateSlug, candidateDescription);

    return scored
      .filter((entry) => entry.nameSimilarity > NAME_SIMILARITY_THRESHOLD
        && entry.descriptionSimilarity > DESCRIPTION_SIMILARITY_THRESHOLD)
      .map((entry) => entry.skillId);
  }

  private async findNameCollisionGlobalSkillIds(candidateSlug: string, candidateDescription: string): Promise<string[]> {
    const NAME_SIMILARITY_THRESHOLD = 0.7;
    const DESCRIPTION_SIMILARITY_THRESHOLD = 0.75;

    const scored = await this.scoreGlobalSimilarity(candidateSlug, candidateDescription);

    return scored
      .filter((entry) => entry.nameSimilarity > NAME_SIMILARITY_THRESHOLD
        && entry.descriptionSimilarity <= DESCRIPTION_SIMILARITY_THRESHOLD)
      .map((entry) => entry.skillId);
  }

  private async scoreGlobalSimilarity(
    candidateSlug: string,
    candidateDescription: string,
  ): Promise<Array<{ skillId: string; nameSimilarity: number; descriptionSimilarity: number }>> {
    const globals = await this.loadIndex("global");
    const candidateNameTokens = tokenizeForSimilarity(candidateSlug.replace(/-/g, " "));
    const candidateDescriptionTokens = tokenizeForSimilarity(candidateDescription);

    return globals
      .map((skill) => {
        const nameTokens = tokenizeForSimilarity((skill.displayName || skill.name).replace(/-/g, " "));
        const descriptionTokens = tokenizeForSimilarity(skill.description || "");
        const nameSimilarity = jaccardSimilarity(candidateNameTokens, nameTokens);
        const descriptionSimilarity = jaccardSimilarity(candidateDescriptionTokens, descriptionTokens);

        return {
          skillId: skill.skillId,
          nameSimilarity,
          descriptionSimilarity,
        };
      })
      .sort((a, b) => {
        const byName = b.nameSimilarity - a.nameSimilarity;
        if (Math.abs(byName) > 0.0001) return byName;
        return b.descriptionSimilarity - a.descriptionSimilarity;
      });
  }

  private async collectLocations(scope?: SkillScope): Promise<SkillLocation[]> {
    const locations: SkillLocation[] = [];
    const seen = new Set<string>();

    if (!scope || scope === "global") {
      const globalLocations = await this.scanScope(this.globalSkillsDir, "global", true, this.projectName ?? undefined);
      for (const location of globalLocations) {
        if (seen.has(location.skillId)) continue;
        seen.add(location.skillId);
        locations.push(location);
      }
    }

    if ((!scope || scope === "project") && this.projectSkillsDir && this.projectName) {
      const projectLocations = await this.scanScope(this.projectSkillsDir, "project", false, this.projectName);
      for (const location of projectLocations) {
        if (seen.has(location.skillId)) continue;
        seen.add(location.skillId);
        locations.push(location);
      }
    }

    return locations;
  }

  private async scanScope(
    root: string,
    scope: SkillScope,
    allowRootMarkdown: boolean,
    projectName?: string,
  ): Promise<SkillLocation[]> {
    if (!await exists(root)) return [];
    const results: SkillLocation[] = [];

    const walk = async (dir: string, isRoot: boolean): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const dirs = entries.filter((entry) => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
      const files = entries.filter((entry) => entry.isFile()).sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of dirs) {
        if (entry.name.startsWith(".")) continue;
        const childDir = path.join(dir, entry.name);
        const skillFile = path.join(childDir, "SKILL.md");
        if (await exists(skillFile)) {
          results.push({
            skillId: buildSkillId(scope, entry.name, projectName),
            scope,
            slug: entry.name,
            fileName: "SKILL.md",
            path: skillFile,
            projectName,
          });
        }
        await walk(childDir, false);
      }

      if (!isRoot || !allowRootMarkdown) return;

      for (const entry of files) {
        if (!entry.name.endsWith(".md") || entry.name === "SKILL.md") continue;
        const slug = slugify(path.basename(entry.name, ".md"));
        if (!slug) continue;
        results.push({
          skillId: buildSkillId(scope, slug, projectName),
          scope,
          slug,
          fileName: entry.name,
          path: path.join(dir, entry.name),
          projectName,
        });
      }
    };

    await walk(root, true);
    return results;
  }

  private async findLocationById(skillId: string): Promise<SkillLocation | null> {
    const parsed = parseSkillId(skillId);
    if (!parsed) return null;

    const locations = await this.collectLocations(parsed.scope);
    return locations.find((location) => location.skillId === skillId) ?? null;
  }

  private async readLocation(location: SkillLocation): Promise<SkillDocument | null> {
    try {
      const raw = await fs.readFile(location.path, "utf-8");
      return this.parseLocation(location, raw);
    } catch {
      return null;
    }
  }

  private async readLocationWithSnapshot(
    location: SkillLocation,
  ): Promise<{ doc: SkillDocument; snapshot: SkillFileSnapshot } | null> {
    try {
      const captured = await this.captureSkillFileSnapshot(location.path);
      if (!captured.snapshot.exists || !captured.raw) return null;
      return {
        doc: this.parseLocation(location, captured.raw.toString("utf-8")),
        snapshot: captured.snapshot,
      };
    } catch (error) {
      if (error instanceof SkillMutationConflict) throw error;
      return null;
    }
  }

  private parseLocation(location: SkillLocation, raw: string): SkillDocument {
    const { meta, body } = parseFrontmatter(raw);
    const skillName = meta.name?.trim() || location.slug;
    const displayName = meta.display_name?.trim() || undefined;
    return {
      skillId: location.skillId,
      scope: location.scope,
      fileName: location.fileName,
      path: location.path,
      projectName: location.projectName,
      name: skillName,
      displayName,
      description: meta.description?.trim() || "",
      version: Number.parseInt(meta.version || "1", 10) || 1,
      created: meta.created || today(),
      updated: meta.updated || today(),
      body,
    };
  }

  private toIndex(doc: SkillDocument): SkillIndex {
    return {
      skillId: doc.skillId,
      scope: doc.scope,
      fileName: doc.fileName,
      path: doc.path,
      projectName: doc.projectName,
      name: doc.name,
      displayName: doc.displayName,
      description: doc.description,
      created: doc.created,
      updated: doc.updated,
    };
  }

  private async runSkillMutation(
    roots: string[],
    fence: SkillMutationFence,
    operation: () => Promise<SkillResult>,
  ): Promise<SkillResult> {
    const lockHandles: Array<{
      handle: Awaited<ReturnType<typeof fs.open>>;
      name: string;
    }> = [];
    try {
      assertMemoryMutationLive(fence);
      const uniqueRoots = [...new Set(roots.map((root) => path.resolve(root)))].sort();
      for (const root of uniqueRoots) await this.assertTrustedScopeRootIdentity(root);
      for (const root of uniqueRoots) {
        lockHandles.push({
          handle: await this.openTrustedLockRoot(root),
          name: this.mutationLockName(root),
        });
      }
      const runWithAnchoredLock = async (index: number): Promise<SkillResult> => {
        if (index >= lockHandles.length) {
          assertMemoryMutationLive(fence);
          return operation();
        }
        const current = lockHandles[index];
        return this.withAnchoredMutationLock(
          current.handle,
          current.name,
          fence,
          () => runWithAnchoredLock(index + 1),
        );
      };
      return await runWithAnchoredLock(0);
    } catch (error) {
      if (error instanceof SkillMutationConflict) {
        return { success: false, error: error.message };
      }
      if (!(error instanceof MemoryMutationCancelled)) throw error;
      return {
        success: false,
        error: "Skill mutation cancelled because its session context is no longer live.",
      };
    } finally {
      for (const { handle } of lockHandles) {
        try { await handle.close(); } catch { /* do not mask the mutation result */ }
      }
    }
  }

  private mutationLockName(scopeRoot: string): string {
    const resolvedRoot = path.resolve(scopeRoot);
    const trusted = this.trustedScopeRoots.get(resolvedRoot);
    const parent = this.trustedScopeParents.get(resolvedRoot);
    if (!trusted || !parent) {
      throw new SkillMutationConflict(`Skill scope root was not initialized before locking: ${resolvedRoot}`);
    }
    return `${parent.dev}-${parent.ino}-${trusted.dev}-${trusted.ino}.lock`;
  }

  private mutationLockPath(scopeRoot: string): string {
    const resolvedRoot = path.resolve(scopeRoot);
    const trusted = this.trustedScopeRoots.get(resolvedRoot);
    const trustedParent = this.trustedScopeParents.get(resolvedRoot);
    const lockRoot = this.trustedLockRoots.get(resolvedRoot);
    if (!trusted || !trustedParent || !lockRoot) {
      throw new SkillMutationConflict(`Skill scope root was not initialized before locking: ${resolvedRoot}`);
    }
    // Every scope uses the fixed runtime established beside the global skills
    // root. The runtime inode is part of the coordinator namespace, preventing
    // a replacement inode from reusing a cached SQLite coordinator.
    return path.join(
      lockRoot.path,
      this.mutationLockName(resolvedRoot).slice(0, -".lock".length),
      "lock",
    );
  }

  private async atomicWrite(
    filePath: string,
    content: string,
    fence: SkillMutationFence = {},
    expectedSnapshot?: SkillFileSnapshot,
    scopeRoot: string | null = null,
  ): Promise<void> {
    assertMemoryMutationLive(fence);
    if (expectedSnapshot?.exists) {
      await this.replaceFileIfSnapshot(filePath, content, expectedSnapshot, scopeRoot, fence);
      return;
    }
    if (!expectedSnapshot || !scopeRoot) {
      throw new SkillMutationConflict(`Skill create requires an absent snapshot beneath a trusted scope root: ${filePath}`);
    }
    await this.createFileIfSnapshot(filePath, content, expectedSnapshot, scopeRoot, fence);
  }

  private mutationSnapshot(doc: SkillDocument): SkillFileSnapshot {
    const snapshot = this.mutationSnapshots.get(doc);
    if (!snapshot) {
      throw new SkillMutationConflict(`Skill '${doc.skillId}' could not be tied to the bytes used for this mutation.`);
    }
    return snapshot;
  }

  private snapshotMatches(left: SkillFileSnapshot, right: SkillFileSnapshot): boolean {
    if (left.exists !== right.exists) return false;
    if (left.parentDev !== right.parentDev || left.parentIno !== right.parentIno) return false;
    if (!left.exists || !right.exists) return true;
    return left.dev === right.dev
      && left.ino === right.ino
      && left.size === right.size
      && left.mtimeNs === right.mtimeNs
      && left.ctimeNs === right.ctimeNs
      && left.digest === right.digest;
  }

  private displacedSnapshotMatches(left: SkillFileSnapshot, right: SkillFileSnapshot): boolean {
    if (!left.exists || !right.exists) return false;
    // Renaming into quarantine changes ctime on some filesystems. The inode,
    // byte length, mtime, and SHA-256 still prove that the exact bytes read for
    // the decision are the bytes displaced at the commit point.
    return left.parentDev === right.parentDev
      && left.parentIno === right.parentIno
      && left.dev === right.dev
      && left.ino === right.ino
      && left.size === right.size
      && left.mtimeNs === right.mtimeNs
      && left.digest === right.digest;
  }

  private async captureSkillFileSnapshot(
    filePath: string,
  ): Promise<{ snapshot: SkillFileSnapshot; raw?: Buffer }> {
    let parentHandle: Awaited<ReturnType<typeof fs.open>>;
    try {
      parentHandle = await this.openDirectory(path.dirname(filePath));
    } catch (error) {
      if (error instanceof SkillMutationConflict) throw error;
      throw new SkillMutationConflict(`Skill parent could not be safely opened for snapshot: ${filePath}`);
    }
    try {
      return await this.captureDirfdSnapshot(parentHandle, path.basename(filePath));
    } finally {
      await parentHandle.close();
    }
  }

  private async assertFileSnapshot(filePath: string, expected: SkillFileSnapshot): Promise<void> {
    const current = await this.captureSkillFileSnapshot(filePath);
    if (!this.snapshotMatches(current.snapshot, expected)) {
      throw new SkillMutationConflict(`Migration source changed while it was being copied; source was preserved: ${filePath}`);
    }
  }

  private async assertSafeSkillPath(filePath: string, scopeRoot: string | null): Promise<void> {
    if (!scopeRoot) {
      throw new SkillMutationConflict(`Skill path has no active scope root: ${filePath}`);
    }
    let realRoot: string;
    let realParent: string;
    try {
      [realRoot, realParent] = await Promise.all([
        fs.realpath(scopeRoot),
        fs.realpath(path.dirname(filePath)),
      ]);
    } catch {
      throw new SkillMutationConflict(`Skill path could not be safely resolved beneath its scope root: ${filePath}`);
    }
    if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${path.sep}`)) {
      throw new SkillMutationConflict(`Refusing to mutate a skill path outside its scope root: ${filePath}`);
    }
  }

  private async ensureTrustedScopeRoot(scopeRoot: string): Promise<void> {
    const resolvedRoot = path.resolve(scopeRoot);
    const trusted = this.trustedScopeRoots.get(resolvedRoot);
    if (!trusted) {
      const isPrimaryRoot = resolvedRoot === path.resolve(this.globalSkillsDir);
      if (!isPrimaryRoot && !this.primaryLockRoot) {
        throw new SkillMutationConflict("The fixed global skill lock runtime must be initialized before other skill roots.");
      }
      const parsed = path.parse(resolvedRoot);
      const components = resolvedRoot.slice(parsed.root.length).split(path.sep).filter(Boolean);
      const filesystemRoot = await this.openDirectory(parsed.root);
      try {
        let bootstrapOutput: string;
        try {
          bootstrapOutput = await this.runDirfdHelper(
            "bootstrap",
            [filesystemRoot],
            [isPrimaryRoot ? "with-runtime" : "root-only", ...components],
          );
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") {
            throw new SkillMutationConflict(`Skill scope root has an unsafe ancestor: ${resolvedRoot}`);
          }
          throw error;
        }
        const established = JSON.parse(bootstrapOutput) as {
          parent: DirectorySnapshot;
          root: DirectorySnapshot;
          runtime: DirectorySnapshot | null;
          coordinatorName: string | null;
          coordinator: DirectorySnapshot | null;
        };
        const openedRoot = await this.snapshotDirectoryPath(resolvedRoot);
        if (!this.directorySnapshotMatches(established.root, openedRoot)) {
          throw new SkillMutationConflict(`Skill scope root changed while it was initialized: ${resolvedRoot}`);
        }
        if (isPrimaryRoot) {
          if (!established.runtime || !established.coordinator || !established.coordinatorName) {
            throw new SkillMutationConflict(`Skill lock root identity was not established: ${resolvedRoot}`);
          }
          const runtimePath = path.join(path.dirname(resolvedRoot), ".pi-hermes-skill-lock-runtime");
          const coordinatorPath = path.join(runtimePath, established.coordinatorName);
          const [openedRuntime, openedCoordinator] = await Promise.all([
            this.snapshotDirectoryPath(runtimePath),
            this.snapshotDirectoryPath(coordinatorPath),
          ]);
          if (!this.directorySnapshotMatches(established.runtime, openedRuntime)) {
            throw new SkillMutationConflict(`Skill lock root changed while it was initialized: ${resolvedRoot}`);
          }
          if (!this.directorySnapshotMatches(established.coordinator, openedCoordinator)) {
            throw new SkillMutationConflict(`Skill lock coordinator changed while it was initialized: ${resolvedRoot}`);
          }
          this.primaryLockRoot = { path: coordinatorPath, ...established.coordinator };
        }
        this.trustedScopeRoots.set(resolvedRoot, established.root);
        this.trustedScopeParents.set(resolvedRoot, established.parent);
        this.trustedLockRoots.set(resolvedRoot, this.primaryLockRoot!);
      } finally {
        await filesystemRoot.close();
      }
    }
    const handle = await this.openDirectory(resolvedRoot);
    try {
      const current = this.directorySnapshot(await handle.stat({ bigint: true }));
      const established = this.trustedScopeRoots.get(resolvedRoot);
      if (!established || !this.directorySnapshotMatches(current, established)) {
        throw new SkillMutationConflict(`Skill scope root changed after it was trusted: ${resolvedRoot}`);
      }
      await handle.chmod(0o700);
    } finally {
      await handle.close();
    }
    const lockRoot = this.trustedLockRoots.get(resolvedRoot);
    if (!lockRoot) {
      throw new SkillMutationConflict(`Skill lock root was not initialized with its scope root: ${resolvedRoot}`);
    }
    const lockHandle = await this.openDirectory(lockRoot.path);
    try {
      const current = this.directorySnapshot(await lockHandle.stat({ bigint: true }));
      if (!this.directorySnapshotMatches(current, lockRoot)) {
        throw new SkillMutationConflict(`Skill lock root changed after it was trusted: ${resolvedRoot}`);
      }
      await lockHandle.chmod(0o700);
    } finally {
      await lockHandle.close();
    }
  }

  private async assertTrustedScopeRootIdentity(scopeRoot: string): Promise<void> {
    const resolvedRoot = path.resolve(scopeRoot);
    const trusted = this.trustedScopeRoots.get(resolvedRoot);
    if (!trusted) {
      throw new SkillMutationConflict(`Skill scope root was not initialized before mutation: ${resolvedRoot}`);
    }
    const current = await this.snapshotDirectoryPath(resolvedRoot);
    if (!this.directorySnapshotMatches(current, trusted)) {
      throw new SkillMutationConflict(`Skill scope root changed after it was trusted: ${resolvedRoot}`);
    }
  }

  private async openTrustedLockRoot(
    scopeRoot: string,
  ): Promise<Awaited<ReturnType<typeof fs.open>>> {
    const resolvedRoot = path.resolve(scopeRoot);
    const trusted = this.trustedLockRoots.get(resolvedRoot);
    if (!trusted) {
      throw new SkillMutationConflict(`Skill lock root was not initialized before mutation: ${resolvedRoot}`);
    }
    const handle = await this.openDirectory(trusted.path);
    try {
      const current = this.directorySnapshot(await handle.stat({ bigint: true }));
      if (!this.directorySnapshotMatches(current, trusted)) {
        throw new SkillMutationConflict(`Skill lock root changed after it was trusted: ${resolvedRoot}`);
      }
      return handle;
    } catch (error) {
      try { await handle.close(); } catch { /* preserve identity failure */ }
      throw error;
    }
  }

  private async trustedDirfdPython(): Promise<string> {
    this.dirfdPythonPromise ??= (async () => {
      if (process.platform === "win32") {
        throw new SkillMutationConflict("Safe skill mutation requires POSIX dirfd operations; this platform is unsupported.");
      }
      await fs.access(DIRFD_HELPER_PATH, fsConstants.R_OK);
      for (const candidate of TRUSTED_PYTHON_CANDIDATES) {
        try {
          await fs.access(candidate, fsConstants.X_OK);
          const resolved = await fs.realpath(candidate);
          await execFileAsync(resolved, [DIRFD_HELPER_PATH, "capability"], {
            timeout: 5_000,
            maxBuffer: 64 * 1024,
          });
          return resolved;
        } catch { /* try the next fixed absolute interpreter path */ }
      }
      throw new SkillMutationConflict(
        "Safe skill mutation requires a trusted Python 3 interpreter with exclusive dirfd rename support.",
      );
    })();
    try {
      return await this.dirfdPythonPromise;
    } catch (error) {
      this.dirfdPythonPromise = null;
      throw error;
    }
  }

  private async runDirfdHelper(
    operation: "bootstrap" | "mkdir" | "dir_snapshot" | "write" | "snapshot"
      | "rename_checked" | "link_checked" | "unlink_checked" | "unlink_staged",
    handles: readonly Awaited<ReturnType<typeof fs.open>>[],
    operands: readonly string[],
    input?: Buffer,
  ): Promise<string> {
    const python = await this.trustedDirfdPython();
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(python, [DIRFD_HELPER_PATH, operation, ...operands], {
        stdio: ["pipe", "pipe", "pipe", ...handles.map((handle) => handle.fd)],
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      let forcedError: Error | null = null;
      const timeout = setTimeout(() => {
        forcedError = new SkillMutationConflict("Dirfd helper exceeded its 30 second safety deadline.");
        child.kill("SIGKILL");
      }, 30_000);
      timeout.unref();
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      };
      child.on("error", fail);
      child.stdin!.on("error", (error) => {
        // Early helper exits (for example EEXIST on an exclusive create) can
        // close stdin while a large skill is still being streamed. The close
        // event carries the structured syscall error; only reject directly if
        // the process itself has not subsequently reported one.
        if ((error as NodeJS.ErrnoException).code !== "EPIPE"
          && (error as NodeJS.ErrnoException).code !== "ERR_STREAM_DESTROYED") {
          forcedError = error;
          child.kill("SIGKILL");
        }
      });
      child.stdout!.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > 24 * 1024 * 1024) {
          forcedError = new SkillMutationConflict("Dirfd helper output exceeded its safety limit.");
          child.kill("SIGKILL");
          return;
        }
        stdout.push(chunk);
      });
      child.stderr!.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.byteLength;
        if (stderrBytes <= 64 * 1024) stderr.push(chunk);
      });
      child.on("close", (code) => {
        if (settled) return;
        clearTimeout(timeout);
        if (forcedError) {
          settled = true;
          reject(forcedError);
          return;
        }
        if (code === 0) {
          settled = true;
          resolve(Buffer.concat(stdout).toString("utf-8"));
          return;
        }
        const raw = Buffer.concat(stderr).toString("utf-8").trim();
        let helperCode = "EIO";
        let message = raw || `dirfd helper exited ${code}`;
        try {
          const parsed = JSON.parse(raw) as { code?: string; message?: string };
          helperCode = parsed.code || helperCode;
          message = parsed.message || message;
        } catch { /* retain bounded helper stderr */ }
        const error = new Error(message) as NodeJS.ErrnoException;
        error.code = helperCode;
        settled = true;
        reject(error);
      });
      if (input) child.stdin!.end(input);
      else child.stdin!.end();
    });
  }

  private async withAnchoredMutationLock<T>(
    coordinatorHandle: Awaited<ReturnType<typeof fs.open>>,
    lockName: string,
    fence: SkillMutationFence,
    operation: () => Promise<T>,
  ): Promise<T> {
    assertMemoryMutationLive(fence);
    const python = await this.trustedDirfdPython();
    const child = spawn(python, [DIRFD_HELPER_PATH, "lock", lockName], {
      stdio: ["pipe", "pipe", "pipe", coordinatorHandle.fd],
    });
    const stderr: Buffer[] = [];
    let stderrBytes = 0;
    let ready = false;
    let closed = false;
    let resolveClose!: () => void;
    const closedPromise = new Promise<void>((resolve) => { resolveClose = resolve; });
    const readyPromise = new Promise<void>((resolve, reject) => {
      let stdout = "";
      const deadline = Date.now() + 5_000;
      const poll = setInterval(() => {
        try {
          assertMemoryMutationLive(fence);
          if (Date.now() < deadline) return;
          throw new SkillMutationConflict(`Skill mutation already in progress for ${lockName}`);
        } catch (error) {
          clearInterval(poll);
          child.kill("SIGKILL");
          reject(error);
        }
      }, 10);
      poll.unref();
      const fail = (error: Error) => {
        clearInterval(poll);
        if (!ready) reject(error);
      };
      child.on("error", fail);
      child.stdout!.on("data", (chunk: Buffer) => {
        if (ready) return;
        stdout += chunk.toString("utf-8");
        if (stdout.length > 64) {
          child.kill("SIGKILL");
          fail(new SkillMutationConflict("Anchored skill lock helper returned invalid output."));
          return;
        }
        if (stdout === "locked\n") {
          ready = true;
          clearInterval(poll);
          resolve();
        }
      });
      child.stderr!.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.byteLength;
        if (stderrBytes <= 64 * 1024) stderr.push(chunk);
      });
      child.on("close", (code) => {
        closed = true;
        clearInterval(poll);
        resolveClose();
        if (!ready) {
          const detail = Buffer.concat(stderr).toString("utf-8").trim();
          fail(new SkillMutationConflict(detail || `Anchored skill lock helper exited ${code}.`));
        }
      });
      child.stdin!.on("error", (error) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (!ready && code !== "EPIPE" && code !== "ERR_STREAM_DESTROYED") fail(error);
      });
    });

    try {
      await readyPromise;
      assertMemoryMutationLive(fence);
      return await operation();
    } finally {
      if (!closed) child.stdin!.end();
      await Promise.race([
        closedPromise,
        new Promise<void>((resolve) => {
          const timeout = setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
          }, 5_000);
          timeout.unref();
        }),
      ]);
    }
  }

  private directorySnapshot(state: Awaited<ReturnType<SkillPathLease["rootHandle"]["stat"]>>): DirectorySnapshot {
    return { dev: state.dev.toString(), ino: state.ino.toString() };
  }

  private directorySnapshotMatches(left: DirectorySnapshot, right: DirectorySnapshot): boolean {
    return left.dev === right.dev && left.ino === right.ino;
  }

  private async openDirectory(directoryPath: string): Promise<Awaited<ReturnType<typeof fs.open>>> {
    if (typeof fsConstants.O_NOFOLLOW !== "number" || typeof fsConstants.O_DIRECTORY !== "number") {
      throw new SkillMutationConflict("Safe skill mutation requires O_NOFOLLOW and O_DIRECTORY support.");
    }
    const noFollow = fsConstants.O_NOFOLLOW;
    const directory = fsConstants.O_DIRECTORY;
    try {
      const handle = await fs.open(directoryPath, fsConstants.O_RDONLY | noFollow | directory);
      const state = await handle.stat({ bigint: true });
      if (!state.isDirectory()) {
        await handle.close();
        throw new SkillMutationConflict(`Skill mutation directory is not a directory: ${directoryPath}`);
      }
      return handle;
    } catch (error) {
      if (error instanceof SkillMutationConflict) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") {
        throw new SkillMutationConflict(`Skill mutation ancestor became unsafe: ${directoryPath}`);
      }
      throw error;
    }
  }

  private async snapshotDirectoryPath(directoryPath: string): Promise<DirectorySnapshot> {
    const handle = await this.openDirectory(directoryPath);
    try {
      return this.directorySnapshot(await handle.stat({ bigint: true }));
    } finally {
      await handle.close();
    }
  }

  private async assertPathLeaseAttached(lease: SkillPathLease): Promise<void> {
    const [root, parent] = await Promise.all([
      this.snapshotDirectoryPath(lease.scopeRoot),
      this.snapshotDirectoryPath(lease.parentPath),
    ]);
    if (!this.directorySnapshotMatches(root, lease.rootSnapshot)
      || !this.directorySnapshotMatches(parent, lease.parentSnapshot)) {
      throw new SkillMutationConflict(`Skill mutation ancestor changed before commit: ${lease.filePath}`);
    }
    await this.assertSafeSkillPath(lease.filePath, lease.scopeRoot);
  }

  private transactionFileName(
    lease: SkillPathLease,
    role: "original" | "replacement" | "published",
  ): string {
    return `${lease.transactionName}-${role}`;
  }

  private async createPathLease(
    filePath: string,
    scopeRoot: string | null,
    expectedSnapshot: SkillFileSnapshot,
  ): Promise<SkillPathLease> {
    if (!scopeRoot) {
      throw new SkillMutationConflict(`Skill path has no active scope root: ${filePath}`);
    }
    const resolvedRoot = path.resolve(scopeRoot);
    const resolvedFile = path.resolve(filePath);
    const relative = path.relative(resolvedRoot, resolvedFile);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new SkillMutationConflict(`Refusing to lease a skill path outside its scope root: ${filePath}`);
    }
    await this.assertSafeSkillPath(resolvedFile, resolvedRoot);
    const trustedRoot = this.trustedScopeRoots.get(resolvedRoot);
    if (!trustedRoot) {
      throw new SkillMutationConflict(`Skill scope root was not initialized before mutation: ${resolvedRoot}`);
    }
    const parentPath = path.dirname(resolvedFile);
    const rootHandle = await this.openDirectory(resolvedRoot);
    let parentHandle: Awaited<ReturnType<typeof fs.open>> | null = null;
    const transactionName = `.pi-hermes-transaction-${randomUUID()}`;
    try {
      parentHandle = await this.openDirectory(parentPath);
      const rootSnapshot = this.directorySnapshot(await rootHandle.stat({ bigint: true }));
      const parentSnapshot = this.directorySnapshot(await parentHandle.stat({ bigint: true }));
      if (!this.directorySnapshotMatches(rootSnapshot, trustedRoot)
        || !this.directorySnapshotMatches(await this.snapshotDirectoryPath(resolvedRoot), rootSnapshot)
        || !this.directorySnapshotMatches(await this.snapshotDirectoryPath(parentPath), parentSnapshot)
        || parentSnapshot.dev !== expectedSnapshot.parentDev
        || parentSnapshot.ino !== expectedSnapshot.parentIno) {
        throw new SkillMutationConflict(`Skill mutation ancestor changed while its lease was created: ${filePath}`);
      }
      const lease: SkillPathLease = {
        filePath: resolvedFile,
        fileName: path.basename(resolvedFile),
        scopeRoot: resolvedRoot,
        parentPath,
        transactionName,
        rootSnapshot,
        parentSnapshot,
        rootHandle,
        parentHandle,
      };
      await this.assertPathLeaseAttached(lease);
      return lease;
    } catch (error) {
      if (parentHandle) {
        try { await parentHandle.close(); } catch { /* preserve setup failure */ }
      }
      try { await rootHandle.close(); } catch { /* preserve setup failure */ }
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") {
        throw new SkillMutationConflict(`Skill mutation lease conflicted with an external path change: ${filePath}`);
      }
      throw error;
    }
  }

  private async ensureMutationParent(filePath: string, scopeRoot: string): Promise<DirectorySnapshot> {
    const resolvedRoot = path.resolve(scopeRoot);
    const parentPath = path.dirname(path.resolve(filePath));
    const relativeParent = path.relative(resolvedRoot, parentPath);
    if (!relativeParent || relativeParent.startsWith("..") || path.isAbsolute(relativeParent)
      || relativeParent.includes(path.sep)) {
      throw new SkillMutationConflict(`Skill mutation parent is not a direct child of its scope root: ${parentPath}`);
    }
    const trustedRoot = this.trustedScopeRoots.get(resolvedRoot);
    if (!trustedRoot) {
      throw new SkillMutationConflict(`Skill scope root was not initialized before mutation: ${resolvedRoot}`);
    }
    const rootHandle = await this.openDirectory(resolvedRoot);
    try {
      const current = this.directorySnapshot(await rootHandle.stat({ bigint: true }));
      if (!this.directorySnapshotMatches(current, trustedRoot)) {
        throw new SkillMutationConflict(`Skill scope root changed before parent creation: ${resolvedRoot}`);
      }
      await this.beforePathMutation("create-parent", filePath);
      const attached = await this.snapshotDirectoryPath(resolvedRoot);
      if (!this.directorySnapshotMatches(current, attached)) {
        throw new SkillMutationConflict(`Skill scope root changed before parent creation: ${resolvedRoot}`);
      }
      let output: string;
      try {
        output = await this.runDirfdHelper("mkdir", [rootHandle], [relativeParent]);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          output = await this.runDirfdHelper("dir_snapshot", [rootHandle], [relativeParent]);
        } catch (snapshotError) {
          const code = (snapshotError as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") {
            throw new SkillMutationConflict(`Skill mutation parent is unsafe: ${parentPath}`);
          }
          throw snapshotError;
        }
      }
      const snapshot = JSON.parse(output) as DirectorySnapshot;
      if (!snapshot.dev || !snapshot.ino) {
        throw new SkillMutationConflict(`Skill parent identity could not be established: ${parentPath}`);
      }
      return snapshot;
    } finally {
      await rootHandle.close();
    }
  }

  private async prepareCreateTarget(filePath: string, scopeRoot: string): Promise<SkillFileSnapshot> {
    const parentIdentity = await this.ensureMutationParent(filePath, scopeRoot);
    const snapshot = (await this.captureSkillFileSnapshot(filePath)).snapshot;
    if (snapshot.parentDev !== parentIdentity.dev || snapshot.parentIno !== parentIdentity.ino) {
      throw new SkillMutationConflict(`Skill parent changed while create was being prepared: ${filePath}`);
    }
    return snapshot;
  }

  private async beforePathMutation(_kind: string, _filePath: string): Promise<void> {
    // Deliberate test seam: production mutations still rely on the guarded
    // syscall operand below, not on timing or a final path-string recheck.
  }

  private async performPathMutation<T>(
    leases: SkillPathLease | readonly SkillPathLease[],
    kind: string,
    filePath: string,
    mutation: () => Promise<T>,
  ): Promise<T> {
    const allLeases = Array.isArray(leases) ? leases : [leases];
    for (const lease of allLeases) await this.assertPathLeaseAttached(lease);
    await this.beforePathMutation(kind, filePath);
    // The hook is also the last deliberate await before the anchored syscall.
    // Revalidate after it so deterministic ancestor replacements fail before
    // publication; the syscall itself remains descriptor-relative if a racing
    // replacement happens after this check.
    for (const lease of allLeases) await this.assertPathLeaseAttached(lease);
    try {
      return await mutation();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR" || code === "EEXIST"
        || code === "ESTALE" || code === "EINVAL") {
        throw new SkillMutationConflict(`Skill mutation conflict: its trusted ancestor changed or its exclusive destination appeared before commit: ${filePath}`);
      }
      throw error;
    }
  }

  private async assertCommittedLeasesAttached(
    leases: SkillPathLease | readonly SkillPathLease[],
    operation: string,
  ): Promise<void> {
    const allLeases = Array.isArray(leases) ? leases : [leases];
    try {
      for (const lease of allLeases) await this.assertPathLeaseAttached(lease);
    } catch {
      throw new SkillMutationConflict(
        `Skill ${operation} committed to its pinned directory, but the configured scope detached immediately afterward; no path-based rollback was attempted.`,
      );
    }
  }

  private async captureDirfdSnapshot(
    directoryHandle: Awaited<ReturnType<typeof fs.open>>,
    name: string,
  ): Promise<{ snapshot: SkillFileSnapshot; raw?: Buffer }> {
    const parent = this.directorySnapshot(await directoryHandle.stat({ bigint: true }));
    try {
      const output = await this.runDirfdHelper("snapshot", [directoryHandle], [name]);
      const parsed = JSON.parse(output) as {
        dev: string;
        ino: string;
        size: string;
        mtimeNs: string;
        ctimeNs: string;
        digest: string;
        raw: string;
      };
      const raw = Buffer.from(parsed.raw, "base64");
      return {
        snapshot: {
          exists: true,
          parentDev: parent.dev,
          parentIno: parent.ino,
          dev: parsed.dev,
          ino: parsed.ino,
          size: parsed.size,
          mtimeNs: parsed.mtimeNs,
          ctimeNs: parsed.ctimeNs,
          digest: parsed.digest,
        },
        raw,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { snapshot: { exists: false, parentDev: parent.dev, parentIno: parent.ino } };
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP" || code === "ENOTDIR") {
        throw new SkillMutationConflict(`Refusing to snapshot unsafe skill entry '${name}'.`);
      }
      throw error;
    }
  }

  private async assertDirfdSnapshot(
    directoryHandle: Awaited<ReturnType<typeof fs.open>>,
    name: string,
    expected: SkillFileSnapshot,
    filePath: string,
  ): Promise<{ snapshot: SkillFileSnapshot; raw?: Buffer }> {
    const current = await this.captureDirfdSnapshot(directoryHandle, name);
    if (!this.snapshotMatches(current.snapshot, expected)) {
      throw new SkillMutationConflict(`Skill changed outside Pi before commit: ${filePath}`);
    }
    return current;
  }

  private async disposePathLease(lease: SkillPathLease): Promise<void> {
    try {
      try { await lease.parentHandle.close(); } catch { /* lease disposal is best effort */ }
    } finally {
      try { await lease.rootHandle.close(); } catch { /* lease disposal is best effort */ }
    }
  }

  private fingerprintOperands(snapshot: SkillFileSnapshot): string[] {
    if (!snapshot.exists) {
      throw new SkillMutationConflict("A present skill fingerprint is required for this mutation.");
    }
    return [
      snapshot.dev,
      snapshot.ino,
      snapshot.size,
      snapshot.mtimeNs,
      snapshot.ctimeNs,
      snapshot.digest,
    ];
  }

  private async removeLeaseFile(
    lease: SkillPathLease,
    name: "original" | "replacement" | "published",
    kind: string,
    expected: SkillFileSnapshot,
  ): Promise<boolean> {
    try {
      await this.beforePathMutation(kind, lease.filePath);
      await this.runDirfdHelper(
        name === "replacement" ? "unlink_staged" : "unlink_checked",
        [lease.parentHandle],
        [this.transactionFileName(lease, name), ...this.fingerprintOperands(expected)],
      );
      return true;
    } catch {
      return false;
    }
  }

  private async restoreOriginal(lease: SkillPathLease, expected: SkillFileSnapshot): Promise<boolean> {
    try {
      await this.beforePathMutation("restore-source", lease.filePath);
      const originalName = this.transactionFileName(lease, "original");
      await this.runDirfdHelper(
        "link_checked",
        [lease.parentHandle, lease.parentHandle],
        [originalName, lease.fileName, ...this.fingerprintOperands(expected)],
      );
      await this.removeLeaseFile(lease, "original", "restore-cleanup", expected);
      return true;
    } catch (error) {
      try {
        const current = await this.captureDirfdSnapshot(lease.parentHandle, lease.fileName);
        if (this.displacedSnapshotMatches(current.snapshot, expected)) return true;
      } catch { /* restoration cannot be proven */ }
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      return false;
    }
  }

  private async stageReplacement(
    lease: SkillPathLease,
    kind: string,
    content: Buffer,
  ): Promise<SkillFileSnapshot> {
    const replacementName = this.transactionFileName(lease, "replacement");
    try {
      await this.performPathMutation(lease, kind, lease.filePath, () =>
        this.runDirfdHelper("write", [lease.parentHandle], [replacementName], content));
    } catch (error) {
      let staged: Awaited<ReturnType<SkillStore["captureDirfdSnapshot"]>>;
      try {
        staged = await this.captureDirfdSnapshot(lease.parentHandle, replacementName);
      } catch {
        throw new SkillMutationConflict(
          `Skill staging outcome is indeterminate; any recovery entry was preserved: ${lease.filePath}`,
        );
      }
      if (staged.snapshot.exists && staged.raw?.equals(content)) return staged.snapshot;
      if (staged.snapshot.exists) {
        throw new SkillMutationConflict(
          `Skill staging ended indeterminately; the unverified recovery entry was preserved: ${lease.filePath}`,
        );
      }
      throw error;
    }
    const staged = await this.captureDirfdSnapshot(lease.parentHandle, replacementName);
    if (!staged.snapshot.exists || !staged.raw?.equals(content)) {
      throw new SkillMutationConflict(`Skill staging bytes could not be verified: ${lease.filePath}`);
    }
    return staged.snapshot;
  }

  private async quarantineExpected(
    lease: SkillPathLease,
    expected: SkillFileSnapshot,
    kind: string,
  ): Promise<SkillFileSnapshot> {
    const originalName = this.transactionFileName(lease, "original");
    try {
      await this.performPathMutation(lease, kind, lease.filePath, () =>
        this.runDirfdHelper(
          "rename_checked",
          [lease.parentHandle, lease.parentHandle],
          [lease.fileName, originalName, ...this.fingerprintOperands(expected)],
        ));
    } catch (error) {
      let displaced: Awaited<ReturnType<SkillStore["captureDirfdSnapshot"]>>;
      try {
        displaced = await this.captureDirfdSnapshot(lease.parentHandle, originalName);
      } catch {
        throw new SkillMutationConflict(
          `Skill source commit outcome is indeterminate; recovery state was preserved without touching the current target: ${lease.filePath}`,
        );
      }
      if (!displaced.snapshot.exists) throw error;
      if (this.displacedSnapshotMatches(displaced.snapshot, expected)) return displaced.snapshot;
      const restored = await this.restoreOriginal(lease, displaced.snapshot);
      throw new SkillMutationConflict(
        restored
          ? `Skill changed during its commit syscall; the newer entry was restored: ${lease.filePath}`
          : `Skill changed during its commit syscall; its recovery entry was preserved without touching the current target: ${lease.filePath}`,
      );
    }
    const displaced = await this.captureDirfdSnapshot(lease.parentHandle, originalName);
    if (!this.displacedSnapshotMatches(displaced.snapshot, expected)) {
      const restored = displaced.snapshot.exists && await this.restoreOriginal(lease, displaced.snapshot);
      throw new SkillMutationConflict(
        restored
          ? `Skill changed at its commit point; the newer entry was restored: ${lease.filePath}`
          : `Skill changed at its commit point; recovery was preserved without touching the current target: ${lease.filePath}`,
      );
    }
    return displaced.snapshot;
  }

  private async publishStaged(
    lease: SkillPathLease,
    staged: SkillFileSnapshot,
    kind: string,
    allLeases: SkillPathLease | readonly SkillPathLease[] = lease,
  ): Promise<void> {
    const replacementName = this.transactionFileName(lease, "replacement");
    try {
      await this.performPathMutation(allLeases, kind, lease.filePath, () =>
        this.runDirfdHelper(
          "link_checked",
          [lease.parentHandle, lease.parentHandle],
          [replacementName, lease.fileName, ...this.fingerprintOperands(staged)],
        ));
    } catch (error) {
      let published: Awaited<ReturnType<SkillStore["captureDirfdSnapshot"]>>;
      try {
        published = await this.captureDirfdSnapshot(lease.parentHandle, lease.fileName);
      } catch {
        throw new SkillMutationConflict(
          `Skill publish outcome is indeterminate; the current target was not touched by rollback: ${lease.filePath}`,
        );
      }
      if (this.displacedSnapshotMatches(published.snapshot, staged)) return;
      throw error;
    }
  }

  private async assertPublishedSnapshot(
    lease: SkillPathLease,
    expected: SkillFileSnapshot,
    operation: string,
  ): Promise<void> {
    const published = await this.captureDirfdSnapshot(lease.parentHandle, lease.fileName);
    if (!this.displacedSnapshotMatches(published.snapshot, expected)) {
      throw new SkillMutationConflict(`Skill changed outside Pi at the ${operation} publish commit point: ${lease.filePath}`);
    }
  }

  private async createFileIfSnapshot(
    filePath: string,
    content: string,
    expected: SkillFileSnapshot,
    scopeRoot: string,
    fence: SkillMutationFence,
  ): Promise<void> {
    if (expected.exists) {
      throw new SkillMutationConflict(`Cannot create a skill that existed when checked: ${filePath}`);
    }
    const lease = await this.createPathLease(filePath, scopeRoot, expected);
    let replacementSnapshot: SkillFileSnapshot | null = null;
    try {
      replacementSnapshot = await this.stageReplacement(lease, "create-stage", Buffer.from(content, "utf-8"));
      await this.assertDirfdSnapshot(lease.parentHandle, lease.fileName, expected, filePath);
      assertMemoryMutationLive(fence);
      await this.publishStaged(lease, replacementSnapshot, "create-publish");
      await this.assertCommittedLeasesAttached(lease, "create");
      // The exclusive link is the commit point. Verification failures after
      // it describe later external state and must not be reported as rollback.
      try { await this.assertPublishedSnapshot(lease, replacementSnapshot, "create"); } catch { /* committed */ }
    } finally {
      if (replacementSnapshot) {
        await this.removeLeaseFile(lease, "replacement", "create-cleanup", replacementSnapshot);
      }
      try { await this.disposePathLease(lease); } catch { /* never mask the create result */ }
    }
  }

  private async replaceFileIfSnapshot(
    filePath: string,
    content: string,
    expected: SkillFileSnapshot,
    scopeRoot: string | null,
    fence: SkillMutationFence,
  ): Promise<void> {
    if (!expected.exists) {
      throw new SkillMutationConflict(`Cannot replace a skill that was absent when read: ${filePath}`);
    }
    const lease = await this.createPathLease(filePath, scopeRoot, expected);
    let originalQuarantined = false;
    let committed = false;
    let publishedSnapshot: SkillFileSnapshot | null = null;
    let originalSnapshot: SkillFileSnapshot | null = null;
    try {
      publishedSnapshot = await this.stageReplacement(lease, "replace-stage", Buffer.from(content, "utf-8"));
      await this.assertDirfdSnapshot(lease.parentHandle, lease.fileName, expected, filePath);
      assertMemoryMutationLive(fence);
      originalSnapshot = await this.quarantineExpected(lease, expected, "replace-source");
      originalQuarantined = true;
      assertMemoryMutationLive(fence);
      await this.publishStaged(lease, publishedSnapshot, "replace-publish");
      committed = true;
      await this.assertCommittedLeasesAttached(lease, "replace");
      try { await this.assertPublishedSnapshot(lease, publishedSnapshot, "replace"); } catch { /* committed */ }
    } catch (error) {
      if (committed) throw error;
      const originalRestored = !originalQuarantined
        || (!!originalSnapshot && await this.restoreOriginal(lease, originalSnapshot));
      if (!originalRestored) {
        throw new SkillMutationConflict(
          `Skill replace failed and source restoration could not be proven; recovery bytes were preserved beside the target: ${filePath}`,
        );
      }
      throw error;
    } finally {
      if (committed) {
        await this.removeLeaseFile(lease, "original", "replace-cleanup", originalSnapshot!);
      }
      if (publishedSnapshot) {
        await this.removeLeaseFile(lease, "replacement", "replace-stage-cleanup", publishedSnapshot);
      }
      try { await this.disposePathLease(lease); } catch { /* never reverse or mask the mutation result */ }
    }
  }

  private async deleteFileIfSnapshot(
    filePath: string,
    expected: SkillFileSnapshot,
    scopeRoot: string | null,
    fence: SkillMutationFence,
  ): Promise<void> {
    if (!expected.exists) {
      throw new SkillMutationConflict(`Cannot delete a skill that was absent when read: ${filePath}`);
    }
    const lease = await this.createPathLease(filePath, scopeRoot, expected);
    let committed = false;
    let originalQuarantined = false;
    let originalSnapshot: SkillFileSnapshot | null = null;
    try {
      await this.assertDirfdSnapshot(lease.parentHandle, lease.fileName, expected, filePath);
      assertMemoryMutationLive(fence);
      originalSnapshot = await this.quarantineExpected(lease, expected, "delete-source");
      originalQuarantined = true;
      committed = true;
      await this.assertCommittedLeasesAttached(lease, "delete");
    } catch (error) {
      if (committed) throw error;
      const originalRestored = !originalQuarantined
        || (!!originalSnapshot && await this.restoreOriginal(lease, originalSnapshot));
      if (!originalRestored) {
        throw new SkillMutationConflict(
          `Skill delete failed and rollback could not be proven; recovery bytes were preserved in the anchored transaction: ${filePath}`,
        );
      }
      throw error;
    } finally {
      if (committed) {
        // The guarded rename plus attached-lease check is the delete commit.
        // Cleanup cannot truthfully turn it into a reported rollback.
        await this.removeLeaseFile(lease, "original", "delete-cleanup", originalSnapshot!);
      }
      try { await this.disposePathLease(lease); } catch { /* never reverse or mask the mutation result */ }
    }
  }

  private async moveFileIfSnapshots(
    sourcePath: string,
    expectedSource: SkillFileSnapshot,
    sourceRoot: string | null,
    targetPath: string,
    expectedTarget: SkillFileSnapshot,
    targetRoot: string | null,
    fence: SkillMutationFence,
  ): Promise<void> {
    if (!expectedSource.exists || expectedTarget.exists) {
      throw new SkillMutationConflict(`Move snapshots are no longer valid for ${sourcePath} -> ${targetPath}`);
    }
    const sourceLease = await this.createPathLease(sourcePath, sourceRoot, expectedSource);
    let targetLease: SkillPathLease | null = null;
    let sourceQuarantined = false;
    let committed = false;
    let publishedSnapshot: SkillFileSnapshot | null = null;
    let sourceOriginalSnapshot: SkillFileSnapshot | null = null;
    try {
      targetLease = await this.createPathLease(targetPath, targetRoot, expectedTarget);
      const activeTargetLease = targetLease;
      const sourceCapture = await this.assertDirfdSnapshot(
        sourceLease.parentHandle,
        sourceLease.fileName,
        expectedSource,
        sourcePath,
      );
      if (!sourceCapture.raw) {
        throw new SkillMutationConflict(`Move source could not be read at commit: ${sourcePath}`);
      }
      await this.assertDirfdSnapshot(activeTargetLease.parentHandle, activeTargetLease.fileName, expectedTarget, targetPath);
      publishedSnapshot = await this.stageReplacement(activeTargetLease, "move-stage", sourceCapture.raw);
      await this.assertDirfdSnapshot(sourceLease.parentHandle, sourceLease.fileName, expectedSource, sourcePath);
      assertMemoryMutationLive(fence);
      sourceOriginalSnapshot = await this.quarantineExpected(sourceLease, expectedSource, "move-source");
      sourceQuarantined = true;
      await this.assertDirfdSnapshot(activeTargetLease.parentHandle, activeTargetLease.fileName, expectedTarget, targetPath);
      assertMemoryMutationLive(fence);
      await this.publishStaged(
        activeTargetLease,
        publishedSnapshot,
        "move-publish",
        [sourceLease, activeTargetLease],
      );
      committed = true;
      await this.assertCommittedLeasesAttached([sourceLease, activeTargetLease], "move");
      try { await this.assertPublishedSnapshot(activeTargetLease, publishedSnapshot, "move destination"); } catch { /* committed */ }
    } catch (error) {
      if (committed) throw error;
      const sourceRestored = !sourceQuarantined
        || (!!sourceOriginalSnapshot && await this.restoreOriginal(sourceLease, sourceOriginalSnapshot));
      if (!sourceRestored) {
        throw new SkillMutationConflict(
          `Skill move failed and source restoration could not be proven; recovery bytes were preserved beside the source: ${sourcePath}`,
        );
      }
      throw error;
    } finally {
      if (committed) {
        await this.removeLeaseFile(sourceLease, "original", "move-cleanup", sourceOriginalSnapshot!);
      }
      if (targetLease && publishedSnapshot) {
        await this.removeLeaseFile(targetLease, "replacement", "move-stage-cleanup", publishedSnapshot);
      }
      if (targetLease) try { await this.disposePathLease(targetLease); } catch { /* best effort */ }
      try { await this.disposePathLease(sourceLease); } catch { /* never reverse or mask the move result */ }
    }
  }

}
