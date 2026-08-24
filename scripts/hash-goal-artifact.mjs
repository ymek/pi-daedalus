#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";

const input = process.argv[2];
if (!input || process.argv.length !== 3)
  throw new Error("Usage: node scripts/hash-goal-artifact.mjs <artifact-path>");
const source = resolve(input);
const bytes = readFileSync(source);
const digest = createHash("sha256").update(bytes).digest("hex");
const extension = extname(source);
const stem = basename(source, extension).replace(/-[0-9a-f]{64}$/, "");
const destination = join(dirname(source), `${stem}-${digest}${extension}`);
try {
  writeFileSync(destination, bytes, { flag: "wx", mode: 0o600 });
} catch (error) {
  if ((error instanceof Error && "code" in error && error.code === "EEXIST")) {
    const existing = readFileSync(destination);
    const existingDigest = createHash("sha256").update(existing).digest("hex");
    if (existingDigest !== digest)
      throw new Error(`Content-address collision at ${destination}.`);
  } else throw error;
}
process.stdout.write(`${JSON.stringify({ source, artifact: destination, digest }, null, 2)}\n`);
