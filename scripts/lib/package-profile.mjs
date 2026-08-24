import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const packageRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../..",
);

export function readPackageJson(root = packageRoot) {
  const path = join(root, "package.json");
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Invalid package manifest at ${path}: ${String(error)}`);
  }
}

export function nestedResourcePaths(pkg = readPackageJson()) {
  return ["extensions", "skills", "prompts", "themes"].flatMap((kind) =>
    (pkg.pi?.[kind] ?? [])
      .filter((path) => path.includes("node_modules/"))
      .map((path) => ({ kind, path })),
  );
}

export function umbrellaPackageNames(pkg = readPackageJson()) {
  return [...(pkg.bundledDependencies ?? [])].sort();
}
