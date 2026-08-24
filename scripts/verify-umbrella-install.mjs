#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  nestedResourcePaths,
  packageRoot,
  readPackageJson,
  umbrellaPackageNames,
} from "./lib/package-profile.mjs";

const pkg = readPackageJson();
const failures = [];
const production = process.argv.includes("--production");
for (const name of umbrellaPackageNames(pkg)) {
  if (!existsSync(join(packageRoot, "node_modules", name, "package.json")))
    failures.push(`missing umbrella dependency: ${name}`);
}
for (const resource of nestedResourcePaths(pkg)) {
  if (!existsSync(join(packageRoot, resource.path)))
    failures.push(`missing ${resource.kind} resource: ${resource.path}`);
}
if (production)
  for (const forbidden of [
    "node_modules/@earendil-works/pi-coding-agent",
    "node_modules/@mariozechner/pi-coding-agent",
  ]) {
    if (existsSync(join(packageRoot, forbidden)))
      failures.push(`nested Pi core is forbidden: ${forbidden}`);
  }

process.stdout.write(
  `${JSON.stringify(
    {
      package: `${pkg.name}@${pkg.version}`,
      umbrellaPackages: umbrellaPackageNames(pkg).length,
      nestedResources: nestedResourcePaths(pkg).length,
      production,
      failures,
    },
    null,
    2,
  )}\n`,
);
if (failures.length > 0) process.exitCode = 1;
