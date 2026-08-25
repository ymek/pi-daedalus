import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  prepareScopedProjectStore,
  PROJECT_ROOT_MARKER,
  scopedProjectName,
} from "../packages/pi-hermes-memory/src/project-identity.js";

test("memory binds immutable repository context at session, prompt, and tool boundaries", async () => {
  const source = await readFile(
    new URL("../packages/pi-hermes-memory/src/index.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /new SessionProjectRegistry<MemoryStore, SkillStore>/);
  assert.match(source, /await projectContexts\.start\(ctx\)/);
  assert.match(source, /await projectContexts\.ensure\(ctx\)/);
  assert.match(source, /pi\.on\("before_agent_start"/);
  assert.match(source, /pi\.on\("tool_call"/);
  assert.doesNotMatch(source, /let project(Store|Name|MemoryDir)\b/);
});

test("project memory identities separate same-named repository roots", () => {
  const first = scopedProjectName("shared-name", "/work/first/shared-name");
  const nested = scopedProjectName("shared-name", "/work/first/shared-name");
  const second = scopedProjectName("shared-name", "/work/second/shared-name");

  assert.match(first, /^shared-name--[0-9a-f]{12}$/);
  assert.equal(first, nested);
  assert.notEqual(first, second);
});

test("ambiguous legacy memory is not copied into same-named repositories", async () => {
  const projectsRoot = await mkdtemp(join(tmpdir(), "hermes-memory-ambiguous-"));
  const legacyDir = join(projectsRoot, "shared-name");
  const firstRoot = "/work/first/shared-name";
  const secondRoot = "/work/second/shared-name";
  const firstName = scopedProjectName("shared-name", firstRoot);
  const secondName = scopedProjectName("shared-name", secondRoot);

  try {
    await mkdir(legacyDir, { recursive: true });
    await writeFile(join(legacyDir, "MEMORY.md"), "ambiguous memory\n");

    prepareScopedProjectStore(
      projectsRoot,
      ["shared-name"],
      firstName,
      firstRoot,
    );
    prepareScopedProjectStore(
      projectsRoot,
      ["shared-name"],
      secondName,
      secondRoot,
    );

    await assert.rejects(
      readFile(join(projectsRoot, firstName, "MEMORY.md"), "utf8"),
    );
    await assert.rejects(
      readFile(join(projectsRoot, secondName, "MEMORY.md"), "utf8"),
    );
    assert.equal(
      await readFile(join(legacyDir, "MEMORY.md"), "utf8"),
      "ambiguous memory\n",
    );
    assert.equal(
      (
        await readFile(
          join(projectsRoot, firstName, PROJECT_ROOT_MARKER),
          "utf8",
        )
      ).trim(),
      resolve(firstRoot),
    );
    assert.equal(
      (
        await readFile(
          join(projectsRoot, secondName, PROJECT_ROOT_MARKER),
          "utf8",
        )
      ).trim(),
      resolve(secondRoot),
    );
  } finally {
    await rm(projectsRoot, { recursive: true, force: true });
  }
});

test("a root-claimed legacy memory store migrates non-destructively", async () => {
  const projectsRoot = await mkdtemp(join(tmpdir(), "hermes-memory-claimed-"));
  const legacyDir = join(projectsRoot, "shared-name");
  const identityRoot = "/work/first/shared-name";
  const scopedName = scopedProjectName("shared-name", identityRoot);
  const scopedDir = join(projectsRoot, scopedName);

  try {
    await mkdir(legacyDir, { recursive: true });
    await writeFile(join(legacyDir, "MEMORY.md"), "claimed memory\n");
    await writeFile(
      join(legacyDir, PROJECT_ROOT_MARKER),
      `${resolve(identityRoot)}\n`,
    );

    prepareScopedProjectStore(
      projectsRoot,
      ["shared-name"],
      scopedName,
      identityRoot,
    );

    assert.equal(
      await readFile(join(scopedDir, "MEMORY.md"), "utf8"),
      "claimed memory\n",
    );
    assert.equal(
      await readFile(join(legacyDir, "MEMORY.md"), "utf8"),
      "claimed memory\n",
    );
  } finally {
    await rm(projectsRoot, { recursive: true, force: true });
  }
});
