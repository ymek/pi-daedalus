import fs from 'node:fs';
const path = new URL('../extensions/engineering-controller/index.ts', import.meta.url);
const s = fs.readFileSync(path, 'utf8');
const required = [
  'pi.on("agent_settled"',
  'pi.on("before_agent_start"',
  'pi.on("tool_call"',
  'pi.appendEntry',
  'pi.sendMessage',
  'pi.registerTool({',
  'name: "engineering_gate"',
  'PASS rejected',
  'plan_ready',
  'double_check_passed',
  'failed_budget',
];
const missing = required.filter(x => !s.includes(x));
if (missing.length) {
  console.error('Missing controller invariants:', missing);
  process.exit(1);
}
console.log(`controller static invariants: ${required.length}/${required.length}`);
