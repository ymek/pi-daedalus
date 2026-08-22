#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const files=['routing-scenarios.jsonl','safety-scenarios.jsonl'];
const failures=[]; let count=0;
for (const name of files) {
  const lines=fs.readFileSync(path.join(root,'evals',name),'utf8').split(/\r?\n/).filter(Boolean);
  for (const [i,line] of lines.entries()) { count++; try { const x=JSON.parse(line); for (const k of ['id','input','expected']) if (!(k in x)) failures.push(`${name}:${i+1} missing ${k}`); } catch(e) { failures.push(`${name}:${i+1} ${e.message}`); } }
}
console.log(JSON.stringify({scenarioCount:count,failures},null,2));
if (failures.length) process.exit(1);
