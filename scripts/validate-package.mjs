#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const warnings = [];
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const walk = dir => fs.readdirSync(dir, {withFileTypes:true}).flatMap(e => e.isDirectory() ? walk(path.join(dir,e.name)) : [path.join(dir,e.name)]);
const parse = text => {
  if (!text.startsWith('---\n')) return {meta:{}, body:text};
  const end = text.indexOf('\n---\n', 4);
  if (end < 0) return {meta:{}, body:text};
  const head = text.slice(4,end); const body = text.slice(end+5);
  const meta = {};
  let key = null;
  for (const raw of head.split(/\r?\n/)) {
    const m = raw.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (m) { key=m[1]; const v=m[2].trim(); meta[key]=v || []; continue; }
    const item = raw.match(/^\s+-\s+(.*)$/);
    if (item && key) { if (!Array.isArray(meta[key])) meta[key]=[]; meta[key].push(item[1].trim().replace(/^['"]|['"]$/g,'')); }
  }
  return {meta,body};
};

const agents = walk(path.join(root,'agents')).filter(p=>p.endsWith('.md'));
const names = new Map();
for (const file of agents) {
  const rel = path.relative(root,file); const {meta,body}=parse(fs.readFileSync(file,'utf8'));
  if (!meta.name) failures.push(`${rel}: missing name`);
  if (!meta.description) failures.push(`${rel}: missing description`);
  const name=String(meta.name||'');
  if (names.has(name)) failures.push(`${rel}: duplicate name ${name}`); else names.set(name,rel);
  const tools = Array.isArray(meta.tools) ? meta.tools : String(meta.tools||'').replace(/[\[\]]/g,'').split(',').map(x=>x.trim()).filter(Boolean);
  const writer = tools.includes('edit') || tools.includes('write');
  if (writer && !(tools.includes('edit') && tools.includes('write') && tools.includes('bash'))) failures.push(`${rel}: writer missing bash/edit/write`);
  if (!writer && (tools.includes('edit') || tools.includes('write'))) failures.push(`${rel}: read-only mutation tool`);
  if (writer && 'turnBudget' in meta) failures.push(`${rel}: writer has tight turnBudget`);
  if (!body.trim()) failures.push(`${rel}: empty body`);
}
for (const required of ['software-debugger','software-worktree-integrator']) if (!names.has(required)) failures.push(`missing ${required}`);
for (const p of ['skills/double-check/SKILL.md','skills/elite-engineering-harness/SKILL.md','schemas/task-contract.schema.json','schemas/lane-contract.schema.json','schemas/handoff.schema.json','schemas/evidence.schema.json','schemas/defect-manifest.schema.json','schemas/ui-handoff.schema.json','policies/engineering-policy.example.json']) if (!fs.existsSync(path.join(root,p))) failures.push(`missing ${p}`);
for (const p of walk(path.join(root,'schemas')).filter(p=>p.endsWith('.json'))) { try { JSON.parse(fs.readFileSync(p,'utf8')); } catch(e) { failures.push(`${path.relative(root,p)} invalid JSON: ${e.message}`); } }
for (const p of walk(path.join(root,'policies')).filter(p=>p.endsWith('.json'))) { try { JSON.parse(fs.readFileSync(p,'utf8')); } catch(e) { failures.push(`${path.relative(root,p)} invalid JSON: ${e.message}`); } }
for (const p of walk(path.join(root,'prompts')).filter(p=>p.endsWith('.md'))) { const {meta}=parse(fs.readFileSync(p,'utf8')); if (!meta.description) failures.push(`${path.relative(root,p)} missing prompt description`); }
const goalFiles = walk(path.join(root,'vendor','goal-skill-portable')).filter(p=>fs.statSync(p).isFile());
if (!goalFiles.length) failures.push('goal package not preserved');

const report = {agentCount:agents.length, uniqueNames:names.size, goalFiles:goalFiles.length, failures, warnings};
console.log(JSON.stringify(report,null,2));
if (failures.length) process.exit(1);
