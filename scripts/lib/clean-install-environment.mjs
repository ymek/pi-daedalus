import { join, resolve } from "node:path";

export function cleanInstallEnvironment(baseEnvironment, { home, agentDir }) {
  const isolatedHome = resolve(home);
  const isolatedAgent = resolve(agentDir);
  const environment = {
    ...baseEnvironment,
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    XDG_CONFIG_HOME: join(isolatedHome, ".config"),
    XDG_CACHE_HOME: join(isolatedHome, ".cache"),
    XDG_DATA_HOME: join(isolatedHome, ".local", "share"),
    NPM_CONFIG_USERCONFIG: join(isolatedHome, ".npmrc"),
    GIT_CONFIG_GLOBAL: join(isolatedHome, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    PI_CODING_AGENT_DIR: isolatedAgent,
    PI_CODING_AGENT_SESSION_DIR: join(isolatedAgent, "sessions"),
    PI_SUBAGENT_CHILD: "0",
  };
  delete environment.PI_DEVELOPER_PROFILE;
  return environment;
}
