import fs from "node:fs";
const path = new URL(
  "../extensions/engineering-controller/index.ts",
  import.meta.url,
);
const s = fs.readFileSync(path, "utf8");
const required = [
  'pi.on("agent_settled"',
  'pi.on("before_agent_start"',
  'pi.on("input"',
  'pi.on("tool_call"',
  'pi.on("tool_result"',
  "pi.appendEntry",
  "pi.sendMessage",
  "pi.registerTool({",
  'name: "engineering_gate"',
  "PASS rejected",
  "plan_ready",
  "task_complete",
  "queuedTasks",
  "double_check_passed",
  "failed_budget",
  "sourceFingerprint",
  "gatePolicy",
  "workspace by default",
];
const missing = required.filter((x) => !s.includes(x));
if (missing.length) {
  process.stderr.write(
    `Missing controller invariants: ${missing.join(", ")}\n`,
  );
  process.exit(1);
}
process.stdout.write(
  `controller static invariants: ${required.length}/${required.length}\n`,
);
