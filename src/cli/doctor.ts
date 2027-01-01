/**
 * End-to-end health diagnostics for Corvus and agent-memory (`mem`).
 *
 * Strictly obeys the package boundary: never opens `memory.duckdb` directly from
 * TypeScript. All ledger inspection goes through filesystem existence checks and
 * `mem` CLI subcommands.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { join, resolve } from "node:path";
import {
  CONFIG_FILE_NAME,
  DEFAULT_EXTENSIONS_DIR,
  LEGACY_EXTENSION_DIR_NAME,
  MANAGED_EXTENSION_DIR_NAME,
} from "../constants.ts";
import {
  DEFAULT_AGENT_MEMORY_HOME,
  DEFAULT_AGENT_MEMORY_PORT,
  DEFAULT_MEM_COMMAND,
  type InstalledConfigValues,
} from "../extension/config.ts";
import {
  InstallerError,
  type StatusOptions,
  type StatusResult,
  findExecutableOnPath,
  isExecutableFile,
  readInstalledConfig,
  shellQuote,
  statusExtension,
} from "./installer.ts";

export type DoctorCheckStatus = "pass" | "warn" | "fail";

export type DoctorCheckId =
  | "omp"
  | "mem"
  | "ledger"
  | "duckdb_extensions"
  | "service"
  | "server"
  | "spool"
  | "corvus_extension"
  | "legacy_conflict";

export interface DoctorCheck {
  id: DoctorCheckId;
  name: string;
  status: DoctorCheckStatus;
  detail: string;
  remediation?: string;
}

export interface DoctorOptions {
  dir?: string;
  mem?: string;
  home?: string;
  port?: number;
}

export interface DoctorReport {
  ok: boolean;
  summary: {
    pass: number;
    warn: number;
    fail: number;
  };
  targets: {
    extensionsDir: string;
    extensionTarget: string;
    mem: string | null;
    home: string;
    port: number;
  };
  checks: DoctorCheck[];
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface DoctorDeps {
  runCommand: (command: string, args: string[], timeoutMs?: number) => CommandResult;
  findExecutable: (command: string) => string | undefined;
  isExecutable: (filePath: string) => boolean;
  exists: (filePath: string) => boolean;
  readInstalledConfig: (configPath: string) => InstalledConfigValues | null;
  getStatus: (options: StatusOptions) => StatusResult;
  env: Record<string, string | undefined>;
  homedir: () => string;
}

interface ServiceStatusPayload {
  platform?: unknown;
  manager?: unknown;
  label?: unknown;
  unit_path?: unknown;
  installed?: unknown;
  running?: unknown;
  pid?: unknown;
  mem?: unknown;
  home?: unknown;
  port?: unknown;
  log_path?: unknown;
}

interface DuckDbExtensionRow {
  extension_name?: unknown;
  installed?: unknown;
  loaded?: unknown;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const SMOKE_TIMEOUT_MS = 15_000;
const VERSION_TIMEOUT_MS = 5_000;

export const DUCKDB_EXTENSIONS_SQL =
  "SELECT extension_name, installed, loaded FROM duckdb_extensions() " +
  "WHERE extension_name IN ('fts', 'quack') ORDER BY extension_name";

const REQUIRED_DUCKDB_EXTENSIONS = ["fts", "quack"] as const;

export function defaultDoctorDeps(): DoctorDeps {
  return {
    runCommand: (command, args, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) => {
      const result = spawnSync(command, args, {
        encoding: "utf8",
        timeout: timeoutMs,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return {
        exitCode: result.status,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        ...(result.error ? { error: result.error.message } : {}),
      };
    },
    findExecutable: findExecutableOnPath,
    isExecutable: isExecutableFile,
    exists: existsSync,
    readInstalledConfig,
    getStatus: statusExtension,
    env: process.env,
    homedir: osHomedir,
  };
}

function expandTildeWithHome(inputPath: string, homeDir: string): string {
  if (inputPath === "~") {
    return homeDir;
  }
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

function resolveDoctorExtensionsDir(given: string | undefined, homeDir: string): string {
  return resolve(expandTildeWithHome(given ?? DEFAULT_EXTENSIONS_DIR, homeDir));
}

function resolveDoctorHome(
  given: string | undefined,
  installedHome: string | undefined,
  env: Record<string, string | undefined>,
  homeDir: string,
): string {
  const raw = given ?? env.AGENT_MEMORY_HOME ?? installedHome ?? DEFAULT_AGENT_MEMORY_HOME;
  return resolve(expandTildeWithHome(raw, homeDir));
}

function resolveDoctorPort(
  given: number | undefined,
  installedPort: number | undefined,
  env: Record<string, string | undefined>,
): number {
  if (given !== undefined) {
    if (!Number.isInteger(given) || given <= 0 || given > 65535) {
      throw new InstallerError(`invalid --port ${given}; expected integer 1..65535`);
    }
    return given;
  }
  const envPort = env.AGENT_MEMORY_PORT;
  if (envPort) {
    const parsed = Number(envPort);
    if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
      throw new InstallerError(`invalid AGENT_MEMORY_PORT=${envPort}`);
    }
    return parsed;
  }
  if (installedPort !== undefined) {
    return installedPort;
  }
  return DEFAULT_AGENT_MEMORY_PORT;
}

function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function shortError(res: CommandResult): string {
  const raw = res.error || firstLine(res.stderr) || firstLine(res.stdout);
  if (!raw) {
    return `exit code ${res.exitCode ?? "unknown"}`;
  }
  return raw.length > 160 ? `${raw.slice(0, 159)}…` : raw;
}

function memRootArgs(home: string, port: number): string[] {
  return ["--home", home, "--port", String(port)];
}

function formatMemRemediation(
  memLabel: string,
  home: string,
  port: number,
  defaultHome: string,
  subcommand: string,
): string {
  const parts = [memLabel];
  if (home !== defaultHome) {
    parts.push("--home", shellQuote(home));
  }
  if (port !== DEFAULT_AGENT_MEMORY_PORT) {
    parts.push("--port", String(port));
  }
  parts.push(subcommand);
  return parts.join(" ");
}

function resolveCandidateExecutable(
  candidate: string,
  deps: DoctorDeps,
  homeDir: string,
): string | undefined {
  if (candidate.includes("/") || candidate.includes("\\")) {
    const abs = resolve(expandTildeWithHome(candidate, homeDir));
    return deps.isExecutable(abs) ? abs : undefined;
  }
  return deps.findExecutable(candidate);
}

function checkOmp(deps: DoctorDeps): DoctorCheck {
  const ompPath = deps.findExecutable("omp");
  if (!ompPath) {
    return {
      id: "omp",
      name: "omp CLI",
      status: "fail",
      detail: "omp executable not found on PATH",
      remediation: "Install omp from https://omp.sh and ensure it is on your PATH",
    };
  }
  const versionRes = deps.runCommand(ompPath, ["--version"], VERSION_TIMEOUT_MS);
  const version =
    versionRes.exitCode === 0 ? firstLine(versionRes.stdout) || firstLine(versionRes.stderr) : "";
  return {
    id: "omp",
    name: "omp CLI",
    status: "pass",
    detail: version ? `${ompPath} (${version})` : `${ompPath} (version unavailable)`,
  };
}

function checkMem(
  options: DoctorOptions,
  installedCfg: InstalledConfigValues | null,
  deps: DoctorDeps,
  homeDir: string,
): { check: DoctorCheck; memPath: string | null } {
  let memPath: string | undefined;

  if (options.mem !== undefined) {
    memPath = resolveCandidateExecutable(options.mem, deps, homeDir);
    if (!memPath) {
      return {
        memPath: null,
        check: {
          id: "mem",
          name: "agent-memory CLI (mem)",
          status: "fail",
          detail: `${options.mem} is not an executable mem command`,
          remediation: "Pass a valid executable with --mem <path> or install agent-memory",
        },
      };
    }
  } else if (installedCfg?.mem) {
    memPath = resolveCandidateExecutable(installedCfg.mem, deps, homeDir);
    if (!memPath) {
      const fixCmd = options.dir
        ? `corvus install --dir ${shellQuote(resolveDoctorExtensionsDir(options.dir, homeDir))} --mem <path>`
        : "corvus install --mem <path>";
      return {
        memPath: null,
        check: {
          id: "mem",
          name: "agent-memory CLI (mem)",
          status: "fail",
          detail: `${installedCfg.mem} (from Corvus config.json) is not executable`,
          remediation: fixCmd,
        },
      };
    }
  } else {
    memPath = deps.findExecutable(DEFAULT_MEM_COMMAND);
    if (!memPath) {
      const localBin = join(homeDir, ".local", "bin", DEFAULT_MEM_COMMAND);
      if (deps.isExecutable(localBin)) {
        memPath = resolve(localBin);
      }
    }
  }

  if (!memPath) {
    return {
      memPath: null,
      check: {
        id: "mem",
        name: "agent-memory CLI (mem)",
        status: "fail",
        detail:
          "mem executable not found (checked --mem, Corvus config.json, PATH, and ~/.local/bin/mem)",
        remediation:
          "Install agent-memory (e.g. `uv tool install agent-memory`) or pass --mem <path>",
      },
    };
  }

  const versionRes = deps.runCommand(memPath, ["--version"], VERSION_TIMEOUT_MS);
  if (versionRes.exitCode !== 0) {
    return {
      memPath,
      check: {
        id: "mem",
        name: "agent-memory CLI (mem)",
        status: "warn",
        detail: `${memPath} (could not read version: ${shortError(versionRes)})`,
        remediation: `${shellQuote(memPath)} --version`,
      },
    };
  }
  const version = firstLine(versionRes.stdout) || firstLine(versionRes.stderr);
  return {
    memPath,
    check: {
      id: "mem",
      name: "agent-memory CLI (mem)",
      status: "pass",
      detail: version ? `${memPath} (${version})` : memPath,
    },
  };
}

function checkLedger(
  home: string,
  memCmd: (subcommand: string) => string,
  deps: DoctorDeps,
): DoctorCheck {
  const dbPath = join(home, "memory.duckdb");
  const tokenPath = join(home, "token");
  const hasDb = deps.exists(dbPath);
  const hasToken = deps.exists(tokenPath);

  if (hasDb && hasToken) {
    return {
      id: "ledger",
      name: "Ledger initialized",
      status: "pass",
      detail: `${dbPath} and token present`,
    };
  }
  const missing: string[] = [];
  if (!hasDb) missing.push(dbPath);
  if (!hasToken) missing.push(tokenPath);
  return {
    id: "ledger",
    name: "Ledger initialized",
    status: "fail",
    detail: `missing ${missing.join(" and ")}`,
    remediation: memCmd("init"),
  };
}

export function isMissingServiceSubcommand(res: CommandResult): boolean {
  const combined = `${res.stderr}\n${res.stdout}`;
  if (
    /no such command['"` ]+service|unknown command['"` ]+service|invalid choice.*service/i.test(
      combined,
    )
  ) {
    return true;
  }
  return res.exitCode === 2 && /\bservice\b/i.test(combined);
}

function checkService(
  memPath: string | null,
  home: string,
  port: number,
  memCmd: (subcommand: string) => string,
  deps: DoctorDeps,
): { check: DoctorCheck; supported: boolean; installed: boolean } {
  if (!memPath) {
    return {
      supported: false,
      installed: false,
      check: {
        id: "service",
        name: "Background service",
        status: "warn",
        detail: "skipped (mem executable not found)",
        remediation: "Install agent-memory or pass --mem <path>",
      },
    };
  }

  const res = deps.runCommand(memPath, [...memRootArgs(home, port), "service", "status", "--json"]);
  if (res.exitCode !== 0) {
    if (isMissingServiceSubcommand(res)) {
      return {
        supported: false,
        installed: false,
        check: {
          id: "service",
          name: "Background service",
          status: "warn",
          detail: "this version of mem does not support `mem service`",
          remediation: `Upgrade agent-memory for OS service management, or run \`${memCmd("serve")}\``,
        },
      };
    }
    return {
      supported: true,
      installed: false,
      check: {
        id: "service",
        name: "Background service",
        status: "warn",
        detail: `mem service status failed: ${shortError(res)}`,
        remediation: memCmd("service status"),
      },
    };
  }

  let parsed: ServiceStatusPayload;
  try {
    const raw = JSON.parse(res.stdout) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("expected JSON object");
    }
    parsed = raw as ServiceStatusPayload;
  } catch {
    return {
      supported: true,
      installed: false,
      check: {
        id: "service",
        name: "Background service",
        status: "warn",
        detail: "could not parse JSON output from `mem service status --json`",
        remediation: memCmd("service status"),
      },
    };
  }

  const installed = parsed.installed === true;
  const running = parsed.running === true;
  const manager = typeof parsed.manager === "string" && parsed.manager ? parsed.manager : undefined;
  const platform =
    typeof parsed.platform === "string" && parsed.platform ? parsed.platform : undefined;
  const label = typeof parsed.label === "string" && parsed.label ? parsed.label : undefined;
  const pid =
    typeof parsed.pid === "number" && Number.isFinite(parsed.pid) ? parsed.pid : undefined;
  const reportedPort =
    typeof parsed.port === "number" && Number.isFinite(parsed.port) ? parsed.port : port;
  const where = manager ?? platform ?? "service";

  if (running) {
    const parts = [label ?? where];
    if (pid !== undefined) parts.push(`pid ${pid}`);
    parts.push(`port ${reportedPort}`);
    return {
      supported: true,
      installed,
      check: {
        id: "service",
        name: "Background service",
        status: "pass",
        detail: `running via ${where} (${parts.join(", ")})`,
      },
    };
  }

  if (installed) {
    return {
      supported: true,
      installed: true,
      check: {
        id: "service",
        name: "Background service",
        status: "warn",
        detail: `installed (${label ?? where}) but not running`,
        remediation: memCmd("service start"),
      },
    };
  }

  return {
    supported: true,
    installed: false,
    check: {
      id: "service",
      name: "Background service",
      status: "warn",
      detail: `not installed (${where})`,
      remediation: `${memCmd("service install")} && ${memCmd("service start")}`,
    },
  };
}

function checkServer(
  memPath: string | null,
  home: string,
  port: number,
  serviceInfo: { supported: boolean; installed: boolean },
  memCmd: (subcommand: string) => string,
  deps: DoctorDeps,
): { check: DoctorCheck; reachable: boolean } {
  if (!memPath) {
    return {
      reachable: false,
      check: {
        id: "server",
        name: "mem serve reachability",
        status: "warn",
        detail: "skipped (mem executable not found)",
        remediation: "Install agent-memory or pass --mem <path>",
      },
    };
  }

  const res = deps.runCommand(
    memPath,
    [...memRootArgs(home, port), "smoke", "--live"],
    SMOKE_TIMEOUT_MS,
  );
  if (res.exitCode === 0) {
    const match = res.stdout.match(/(\d+\/\d+\s+checks passed)/i);
    const summary = match ? ` (${match[1]})` : "";
    return {
      reachable: true,
      check: {
        id: "server",
        name: "mem serve reachability",
        status: "pass",
        detail: `reachable on port ${port}${summary}`,
      },
    };
  }

  const remediation = serviceInfo.installed
    ? memCmd("service start")
    : serviceInfo.supported
      ? `${memCmd("service start")} (or run \`${memCmd("serve")}\`)`
      : memCmd("serve");

  return {
    reachable: false,
    check: {
      id: "server",
      name: "mem serve reachability",
      status: "fail",
      detail: `unreachable or smoke --live failed on port ${port}: ${shortError(res)}`,
      remediation,
    },
  };
}

function checkDuckDbExtensions(
  memPath: string | null,
  home: string,
  port: number,
  serverReachable: boolean,
  serviceInfo: { supported: boolean; installed: boolean },
  memCmd: (subcommand: string) => string,
  deps: DoctorDeps,
): DoctorCheck {
  if (!memPath) {
    return {
      id: "duckdb_extensions",
      name: "DuckDB extensions (fts, quack)",
      status: "warn",
      detail: "skipped (mem executable not found)",
      remediation: "Install agent-memory or pass --mem <path>",
    };
  }

  if (!serverReachable) {
    const startHint = serviceInfo.installed
      ? `${memCmd("service start")} or ${memCmd("init")}`
      : `${memCmd("serve")} or ${memCmd("init")}`;
    return {
      id: "duckdb_extensions",
      name: "DuckDB extensions (fts, quack)",
      status: "warn",
      detail: "cannot verify fts and quack while mem serve is unreachable",
      remediation: startHint,
    };
  }

  const res = deps.runCommand(memPath, [
    ...memRootArgs(home, port),
    "sql",
    "--json",
    DUCKDB_EXTENSIONS_SQL,
  ]);
  if (res.exitCode !== 0) {
    return {
      id: "duckdb_extensions",
      name: "DuckDB extensions (fts, quack)",
      status: "warn",
      detail: `could not query duckdb_extensions(): ${shortError(res)}`,
      remediation: `${memCmd("serve")} or ${memCmd("init")}`,
    };
  }

  let rows: DuckDbExtensionRow[];
  try {
    const parsed = JSON.parse(res.stdout) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error("expected JSON array");
    }
    rows = parsed as DuckDbExtensionRow[];
  } catch {
    return {
      id: "duckdb_extensions",
      name: "DuckDB extensions (fts, quack)",
      status: "warn",
      detail: "could not parse JSON output from `mem sql --json`",
      remediation: memCmd("smoke --live"),
    };
  }

  const byName = new Map<string, { installed: boolean; loaded: boolean }>();
  for (const row of rows) {
    if (typeof row?.extension_name === "string") {
      byName.set(row.extension_name, {
        installed: row.installed === true,
        loaded: row.loaded === true,
      });
    }
  }

  const missingOrUninstalled: string[] = [];
  const installedNotLoaded: string[] = [];
  for (const name of REQUIRED_DUCKDB_EXTENSIONS) {
    const state = byName.get(name);
    if (!state || !state.installed) {
      missingOrUninstalled.push(name);
    } else if (!state.loaded) {
      installedNotLoaded.push(name);
    }
  }

  if (missingOrUninstalled.length > 0) {
    return {
      id: "duckdb_extensions",
      name: "DuckDB extensions (fts, quack)",
      status: "fail",
      detail: `missing or not installed: ${missingOrUninstalled.join(", ")}`,
      remediation: memCmd("init"),
    };
  }

  if (installedNotLoaded.length > 0) {
    return {
      id: "duckdb_extensions",
      name: "DuckDB extensions (fts, quack)",
      status: "warn",
      detail: `installed but not loaded: ${installedNotLoaded.join(", ")}`,
      remediation: serviceInfo.installed ? memCmd("service restart") : memCmd("serve"),
    };
  }

  return {
    id: "duckdb_extensions",
    name: "DuckDB extensions (fts, quack)",
    status: "pass",
    detail: "fts and quack installed and loaded",
  };
}

function parseSpoolCounts(stdout: string): {
  empty: boolean;
  recognized: boolean;
  pendingFiles: number;
  pendingLines: number;
  failedFiles: number;
  failedLines: number;
} {
  const trimmed = stdout.trim();
  if (!trimmed || /^spool is empty$/i.test(trimmed)) {
    return {
      empty: true,
      recognized: true,
      pendingFiles: 0,
      pendingLines: 0,
      failedFiles: 0,
      failedLines: 0,
    };
  }

  let pendingFiles = 0;
  let pendingLines = 0;
  let failedFiles = 0;
  let failedLines = 0;
  let parsedRows = 0;

  for (const line of trimmed.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || /^[-+]+$/.test(t) || /^\(\d+\s+rows?\)$/i.test(t)) {
      continue;
    }
    if (!t.includes("|")) {
      continue;
    }
    const cols = t.split("|").map((c) => c.trim());
    if (cols.length < 4) {
      continue;
    }
    if (cols[0].toLowerCase() === "agent" && cols[1].toLowerCase() === "state") {
      continue;
    }
    const state = cols[1].toLowerCase();
    const files = Number(cols[2]);
    const lines = Number(cols[3]);
    if (!Number.isFinite(files) || !Number.isFinite(lines)) {
      continue;
    }
    parsedRows += 1;
    if (state === "pending") {
      pendingFiles += files;
      pendingLines += lines;
    } else if (state === "rejected" || state === "failed") {
      failedFiles += files;
      failedLines += lines;
    }
  }

  return {
    empty: false,
    recognized: parsedRows > 0,
    pendingFiles,
    pendingLines,
    failedFiles,
    failedLines,
  };
}

function checkSpool(
  memPath: string | null,
  home: string,
  port: number,
  memCmd: (subcommand: string) => string,
  deps: DoctorDeps,
): DoctorCheck {
  if (!memPath) {
    return {
      id: "spool",
      name: "Spool queue",
      status: "warn",
      detail: "skipped (mem executable not found)",
      remediation: "Install agent-memory or pass --mem <path>",
    };
  }

  const res = deps.runCommand(memPath, [...memRootArgs(home, port), "spool", "status"]);
  if (res.exitCode !== 0) {
    return {
      id: "spool",
      name: "Spool queue",
      status: "warn",
      detail: `mem spool status failed: ${shortError(res)}`,
      remediation: memCmd("spool status"),
    };
  }

  const counts = parseSpoolCounts(res.stdout);
  if (counts.empty) {
    return {
      id: "spool",
      name: "Spool queue",
      status: "pass",
      detail: "empty (0 pending, 0 rejected)",
    };
  }
  if (!counts.recognized) {
    const preview = firstLine(res.stdout);
    return {
      id: "spool",
      name: "Spool queue",
      status: "warn",
      detail: `unrecognized spool status output: ${preview.length > 120 ? `${preview.slice(0, 119)}…` : preview}`,
      remediation: memCmd("spool status"),
    };
  }

  const hasPending = counts.pendingLines > 0 || counts.pendingFiles > 0;
  const hasFailed = counts.failedLines > 0 || counts.failedFiles > 0;
  if (!hasPending && !hasFailed) {
    return {
      id: "spool",
      name: "Spool queue",
      status: "pass",
      detail: "0 pending, 0 rejected",
    };
  }

  const remediation =
    hasFailed && hasPending
      ? `${memCmd("spool retry")} && ${memCmd("ingest --spool")}`
      : hasFailed
        ? memCmd("spool retry")
        : memCmd("ingest --spool");

  return {
    id: "spool",
    name: "Spool queue",
    status: "warn",
    detail: `${counts.pendingLines} pending (${counts.pendingFiles} file(s)), ${counts.failedLines} rejected (${counts.failedFiles} file(s))`,
    remediation,
  };
}

function checkExtensionAndLegacy(
  statusResult: StatusResult,
  extensionsDir: string,
  explicitDir: string | undefined,
): { extensionCheck: DoctorCheck; legacyCheck: DoctorCheck } {
  const installFix = explicitDir
    ? `corvus install --dir ${shellQuote(extensionsDir)}`
    : "corvus install";

  let extensionCheck: DoctorCheck;
  if (!statusResult.installed) {
    extensionCheck = {
      id: "corvus_extension",
      name: "Corvus extension",
      status: "fail",
      detail: statusResult.invalidReason ?? `${statusResult.target} is not installed`,
      remediation: installFix,
    };
  } else if (!statusResult.ok) {
    const issues = Object.entries(statusResult.files)
      .filter(([, state]) => state !== "installed")
      .map(([name, state]) => `${name}: ${state}`);
    const issueDetail =
      issues.length > 0
        ? issues.join(", ")
        : `version ${statusResult.version ?? "unknown"} mismatch`;
    extensionCheck = {
      id: "corvus_extension",
      name: "Corvus extension",
      status: "fail",
      detail: `${statusResult.target} (v${statusResult.version ?? "unknown"}): ${issueDetail}`,
      remediation: installFix,
    };
  } else {
    extensionCheck = {
      id: "corvus_extension",
      name: "Corvus extension",
      status: "pass",
      detail: `${statusResult.target} (v${statusResult.version}, manifest integrity ok)`,
    };
  }

  const legacyCheck: DoctorCheck = statusResult.siblingConflict
    ? {
        id: "legacy_conflict",
        name: "Legacy extension conflict",
        status: "warn",
        detail: `legacy ${LEGACY_EXTENSION_DIR_NAME} extension found at ${statusResult.siblingConflict} (may cause duplicate session capture)`,
        remediation: "mem extension uninstall",
      }
    : {
        id: "legacy_conflict",
        name: "Legacy extension conflict",
        status: "pass",
        detail: `no sibling ${LEGACY_EXTENSION_DIR_NAME} extension in ${extensionsDir}`,
      };

  return { extensionCheck, legacyCheck };
}

export function runDoctor(
  options: DoctorOptions = {},
  deps: DoctorDeps = defaultDoctorDeps(),
): DoctorReport {
  const homeDir = deps.homedir();
  const extensionsDir = resolveDoctorExtensionsDir(options.dir, homeDir);
  const extensionTarget = join(extensionsDir, MANAGED_EXTENSION_DIR_NAME);
  const installedCfg = deps.readInstalledConfig(join(extensionTarget, CONFIG_FILE_NAME));
  const home = resolveDoctorHome(options.home, installedCfg?.home, deps.env, homeDir);
  const port = resolveDoctorPort(options.port, installedCfg?.port, deps.env);
  const defaultHome = resolve(expandTildeWithHome(DEFAULT_AGENT_MEMORY_HOME, homeDir));

  const ompCheck = checkOmp(deps);
  const { check: memCheck, memPath } = checkMem(options, installedCfg, deps, homeDir);
  const memLabel =
    memPath && !deps.findExecutable(DEFAULT_MEM_COMMAND)
      ? shellQuote(memPath)
      : DEFAULT_MEM_COMMAND;
  const memCmd = (subcommand: string) =>
    formatMemRemediation(memLabel, home, port, defaultHome, subcommand);

  const ledgerCheck = checkLedger(home, memCmd, deps);
  const serviceInfo = checkService(memPath, home, port, memCmd, deps);
  const serverInfo = checkServer(memPath, home, port, serviceInfo, memCmd, deps);
  const duckdbCheck = checkDuckDbExtensions(
    memPath,
    home,
    port,
    serverInfo.reachable,
    serviceInfo,
    memCmd,
    deps,
  );
  const spoolCheck = checkSpool(memPath, home, port, memCmd, deps);
  const statusResult = deps.getStatus({ dir: extensionsDir });
  const { extensionCheck, legacyCheck } = checkExtensionAndLegacy(
    statusResult,
    extensionsDir,
    options.dir,
  );

  const checks: DoctorCheck[] = [
    ompCheck,
    memCheck,
    ledgerCheck,
    duckdbCheck,
    serviceInfo.check,
    serverInfo.check,
    spoolCheck,
    extensionCheck,
    legacyCheck,
  ];

  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const check of checks) {
    if (check.status === "pass") pass += 1;
    else if (check.status === "warn") warn += 1;
    else fail += 1;
  }

  return {
    ok: fail === 0,
    summary: { pass, warn, fail },
    targets: {
      extensionsDir,
      extensionTarget,
      mem: memPath,
      home,
      port,
    },
    checks,
  };
}
