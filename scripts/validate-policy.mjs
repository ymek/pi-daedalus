#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const p=JSON.parse(fs.readFileSync(path.join(root,'policies/engineering-policy.example.json'),'utf8'));
const failures=[];
if (p.orchestration.kernel!=='pi-subagents') failures.push('pi-subagents must be sole kernel');
if (p.orchestration.nestedSwarm!==false) failures.push('nested swarm must be false');
if (p.orchestration.childMissionState!==false) failures.push('ordinary child mission state must be false');
if (!p.workspace.parallelWritersRequireWorktrees) failures.push('parallel writers must require worktrees');
if (p.workspace.singleIntegrator!=='software-worktree-integrator') failures.push('serial integrator mismatch');
if (!p.validation.freshReviewerRequired || !p.validation.aggregateDoubleCheckRequired) failures.push('fresh review/final double-check required');
for (const action of ['deploy','publish','push','force-git','destructive-delete','production-data-write','credential-change','external-message','purchase','trade']) if (!p.approval.alwaysRequireExplicitApproval.includes(action)) failures.push(`missing hard gate ${action}`);
console.log(JSON.stringify({failures,profile:p.profile},null,2));
if (failures.length) process.exit(1);
