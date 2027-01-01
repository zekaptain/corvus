import { afterEach, beforeEach } from "bun:test";

const MANAGED_ENV_VARS = [
  "CORVUS_SESSION_START_INJECTION",
  "CORVUS_PER_TURN_RECALL",
  "CORVUS_AUTO_CAPTURE",
  "CORVUS_TOOL_TIMEOUT_MS",
  "AGENT_MEMORY_MEM",
  "AGENT_MEMORY_HOME",
  "AGENT_MEMORY_PORT",
  "AGENT_MEMORY_SPOOL_ONLY",
] as const;

let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {};
  for (const key of MANAGED_ENV_VARS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of MANAGED_ENV_VARS) {
    const prev = savedEnv[key];
    if (prev === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = prev;
    }
  }
});
