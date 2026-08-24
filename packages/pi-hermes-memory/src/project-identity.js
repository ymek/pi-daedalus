import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const PROJECT_ROOT_MARKER = ".pi-hermes-project-root";

export function scopedProjectName(readableName, identityRoot) {
  const rootHash = createHash("sha256")
    .update(path.resolve(identityRoot))
    .digest("hex")
    .slice(0, 12);
  return `${readableName}--${rootHash}`;
}

export function prepareScopedProjectStore(
  projectsRoot,
  legacyNames,
  scopedName,
  identityRoot,
) {
  const expectedRoot = path.resolve(identityRoot);
  const scopedDir = path.join(projectsRoot, scopedName);
  const scopedMarker = path.join(scopedDir, PROJECT_ROOT_MARKER);

  if (!fs.existsSync(scopedDir)) {
    const legacyDir = [...new Set(legacyNames)]
      .map((name) => path.join(projectsRoot, name))
      .find((candidate) => {
        try {
          return (
            fs.readFileSync(
              path.join(candidate, PROJECT_ROOT_MARKER),
              "utf8",
            ).trim() === expectedRoot
          );
        } catch {
          return false;
        }
      });
    if (legacyDir) {
      try {
        fs.cpSync(legacyDir, scopedDir, {
          recursive: true,
          errorOnExist: false,
          force: false,
        });
      } catch {
        // Best-effort migration; the isolated store is created below.
      }
    }
  }

  fs.mkdirSync(scopedDir, { recursive: true });
  let claimedRoot;
  try {
    claimedRoot = fs.readFileSync(scopedMarker, "utf8").trim();
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (claimedRoot === undefined) {
    try {
      fs.writeFileSync(scopedMarker, `${expectedRoot}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      claimedRoot = expectedRoot;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      claimedRoot = fs.readFileSync(scopedMarker, "utf8").trim();
    }
  }
  if (claimedRoot && claimedRoot !== expectedRoot)
    throw new Error(
      `Project memory scope collision at ${scopedDir}: ${claimedRoot}`,
    );
}
