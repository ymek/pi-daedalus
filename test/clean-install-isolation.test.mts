import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";
import { cleanInstallEnvironment } from "../scripts/lib/clean-install-environment.mjs";

test("clean-install commands cannot inherit the developer PI or home profile", () => {
  const home = resolve("/tmp/pi-clean-install-home");
  const agentDir = join(home, ".pi", "agent");
  const environment = cleanInstallEnvironment(
    {
      HOME: "/developer/home",
      USERPROFILE: "/developer/profile",
      PI_CODING_AGENT_DIR: "/dev/null",
      PI_CODING_AGENT_SESSION_DIR: "/developer/sessions",
      PI_DEVELOPER_PROFILE: "work-safe",
      PATH: "/test/bin",
    },
    { home, agentDir },
  );

  assert.equal(environment.HOME, home);
  assert.equal(environment.USERPROFILE, home);
  assert.equal(environment.PI_CODING_AGENT_DIR, agentDir);
  assert.equal(
    environment.PI_CODING_AGENT_SESSION_DIR,
    join(agentDir, "sessions"),
  );
  assert.equal(environment.PI_SUBAGENT_CHILD, "0");
  assert.equal(environment.NPM_CONFIG_USERCONFIG, join(home, ".npmrc"));
  assert.equal(environment.GIT_CONFIG_GLOBAL, join(home, ".gitconfig"));
  assert.equal(environment.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(environment.PATH, "/test/bin");
  assert.equal(Object.hasOwn(environment, "PI_DEVELOPER_PROFILE"), false);
});
