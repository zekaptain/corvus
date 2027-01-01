/**
 * Guided, idempotent 6-step setup command for Corvus + agent-memory (`mem`).
 *
 * Orchestrates:
 *   1. omp detection
 *   2. mem detection (or uv bootstrap + `uv tool install agent-memory`)
 *   3. ledger initialization (`mem init`)
 *   4. OS background service install/start + `mem smoke --live` verification
 *   5. unmodified legacy `agent-memory` sibling cleanup (`mem extension uninstall`)
 *   6. Corvus extension installation (defaulting to `--preset full`)
 */

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { join, resolve } from "node:path";
import {
  CONFIG_FILE_NAME,
  CORVUS_VERSION,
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
  type CommandResult,
  type DoctorDeps,
  type DoctorOptions,
  type DoctorReport,
  isMissingServiceSubcommand,
  runDoctor,
} from "./doctor.ts";
import {
  type ExtensionTargetOptions,
  type InstallOptions,
  type InstallResult,
  InstallerError,
  PRESET_CONFIGS,
  type PresetName,
  findExecutableOnPath,
  installExtension,
  isExecutableFile,
  readInstalledConfig,
  resolvePreset,
  shellQuote,
} from "./installer.ts";
import { type SetupUI, createSetupUI, defaultUiDeps } from "./ui.ts";

export interface SetupOptions extends ExtensionTargetOptions {
  yes?: boolean;
  dryRun?: boolean;
}

export type SetupStepStatus = "ok" | "done" | "skipped" | "planned" | "warn" | "fail";

export interface SetupStepResult {
  id: "omp" | "mem" | "ledger" | "service" | "legacy_conflict" | "install";
  status: SetupStepStatus;
  detail: string;
}

export interface SetupResult {
  ok: boolean;
  exitCode: number;
  dryRun: boolean;
  preset: PresetName;
  mem: string | null;
  home: string;
  port: number;
  extensionsDir: string;
  steps: SetupStepResult[];
  installResult?: InstallResult;
  doctorReport?: DoctorReport;
}

export interface SetupDeps {
  runCommand: (command: string, args: string[], timeoutMs?: number) => CommandResult;
  runShellCommand: (script: string, timeoutMs?: number) => CommandResult;
  findExecutable: (command: string) => string | undefined;
  isExecutable: (filePath: string) => boolean;
  exists: (filePath: string) => boolean;
  isDirectory: (filePath: string) => boolean;
  isSymlink: (filePath: string) => boolean;
  readdir: (dirPath: string) => string[];
  readFile: (filePath: string) => string;
  readInstalledConfig: (configPath: string) => InstalledConfigValues | null;
  install: (options: InstallOptions) => InstallResult;
  runDoctor: (options: DoctorOptions, deps?: DoctorDeps) => DoctorReport;
  doctorDeps?: DoctorDeps;
  sleep: (ms: number) => Promise<void>;
  env: Record<string, string | undefined>;
  homedir: () => string;
  isTTY: boolean;
  ui?: SetupUI;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 180_000;
const VERSION_TIMEOUT_MS = 5_000;
const SERVICE_VERIFY_ATTEMPTS = 5;
const SERVICE_VERIFY_DELAY_MS = 500;
const UV_INSTALL_SCRIPT = "curl -LsSf https://astral.sh/uv/install.sh | sh";
const LEGACY_MANAGED_FILES = ["index.ts", "mapper.ts", "sink.ts", "config.json"] as const;
const LEGACY_SOURCE_FILES = ["index.ts", "mapper.ts", "sink.ts"] as const;
const HOMEBREW_MEM_CANDIDATES = ["/opt/homebrew/bin/mem", "/usr/local/bin/mem"] as const;
const TOTAL_STEPS = 6;

export function defaultSetupDeps(
  io: { stdout: (line: string) => void; stderr: (line: string) => void },
  options: { yes?: boolean } = {},
): SetupDeps {
  const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  return {
    runCommand: (command, args, timeoutMs = DEFAULT_TIMEOUT_MS) => {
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
    runShellCommand: (script, timeoutMs = INSTALL_TIMEOUT_MS) => {
      const result = spawnSync("sh", ["-c", script], {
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
    isDirectory: (filePath) => {
      try {
        return lstatSync(filePath).isDirectory();
      } catch {
        return false;
      }
    },
    isSymlink: (filePath) => {
      try {
        return lstatSync(filePath).isSymbolicLink();
      } catch {
        return false;
      }
    },
    readdir: readdirSync,
    readFile: (filePath) => readFileSync(filePath, "utf8"),
    readInstalledConfig,
    install: installExtension,
    runDoctor,
    sleep: (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
    env: process.env,
    homedir: osHomedir,
    isTTY,
    ui: createSetupUI(defaultUiDeps(io, { isTTY, yes: options.yes })),
  };
}

function expandTildeWithHome(inputPath: string, homeDir: string): string {
  if (inputPath === "~") return homeDir;
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

function resolveSetupExtensionsDir(given: string | undefined, homeDir: string): string {
  return resolve(expandTildeWithHome(given ?? DEFAULT_EXTENSIONS_DIR, homeDir));
}

function resolveSetupHome(
  given: string | undefined,
  installedHome: string | undefined,
  env: Record<string, string | undefined>,
  homeDir: string,
): string {
  const raw = given ?? env.AGENT_MEMORY_HOME ?? installedHome ?? DEFAULT_AGENT_MEMORY_HOME;
  return resolve(expandTildeWithHome(raw, homeDir));
}

function resolveSetupPort(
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
  return installedPort ?? DEFAULT_AGENT_MEMORY_PORT;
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
  if (!raw) return `exit code ${res.exitCode ?? "unknown"}`;
  return raw.length > 160 ? `${raw.slice(0, 159)}…` : raw;
}

function memRootArgs(home: string, port: number): string[] {
  return ["--home", home, "--port", String(port)];
}

function formatMemCmd(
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
  deps: SetupDeps,
  homeDir: string,
): string | undefined {
  if (candidate.includes("/") || candidate.includes("\\")) {
    const abs = resolve(expandTildeWithHome(candidate, homeDir));
    return deps.isExecutable(abs) ? abs : undefined;
  }
  return deps.findExecutable(candidate);
}

function locateExistingMem(
  explicitMem: string | undefined,
  installedCfg: InstalledConfigValues | null,
  deps: SetupDeps,
  homeDir: string,
  warn: (message: string) => void,
): { memPath: string | null; explicitInvalid: boolean } {
  if (explicitMem !== undefined) {
    const resolved = resolveCandidateExecutable(explicitMem, deps, homeDir);
    if (!resolved) {
      return { memPath: null, explicitInvalid: true };
    }
    return { memPath: resolved, explicitInvalid: false };
  }

  if (installedCfg?.mem) {
    const resolved = resolveCandidateExecutable(installedCfg.mem, deps, homeDir);
    if (resolved) {
      return { memPath: resolved, explicitInvalid: false };
    }
    warn(`configured mem (${installedCfg.mem}) is not executable; searching fallback locations`);
  }

  const onPath = deps.findExecutable(DEFAULT_MEM_COMMAND);
  if (onPath) {
    return { memPath: onPath, explicitInvalid: false };
  }

  const fallbacks = [
    join(homeDir, ".local", "bin", DEFAULT_MEM_COMMAND),
    ...HOMEBREW_MEM_CANDIDATES,
  ];
  for (const candidate of fallbacks) {
    if (deps.isExecutable(candidate)) {
      return { memPath: resolve(candidate), explicitInvalid: false };
    }
  }

  return { memPath: null, explicitInvalid: false };
}

function locateUv(deps: SetupDeps, homeDir: string): string | null {
  const onPath = deps.findExecutable("uv");
  if (onPath) return onPath;
  const fallbacks = [join(homeDir, ".local", "bin", "uv"), join(homeDir, ".cargo", "bin", "uv")];
  for (const candidate of fallbacks) {
    if (deps.isExecutable(candidate)) {
      return resolve(candidate);
    }
  }
  return null;
}

interface LegacyInspection {
  kind: "absent" | "unmodified" | "unsafe";
  reason?: string;
}

function inspectLegacyExtension(
  extensionsDir: string,
  legacyPath: string,
  memPath: string | null,
  home: string,
  port: number,
  deps: SetupDeps,
): LegacyInspection {
  if (!deps.exists(legacyPath) && !deps.isSymlink(legacyPath)) {
    return { kind: "absent" };
  }
  if (deps.isSymlink(legacyPath) || !deps.isDirectory(legacyPath)) {
    return {
      kind: "unsafe",
      reason: `${legacyPath} is not a regular directory`,
    };
  }

  const configPath = join(legacyPath, CONFIG_FILE_NAME);
  if (deps.isSymlink(configPath) || !deps.exists(configPath)) {
    return {
      kind: "unsafe",
      reason: `${legacyPath} is missing managed ${CONFIG_FILE_NAME} (not installed by mem extension)`,
    };
  }

  let parsedCfg: Record<string, unknown>;
  try {
    const raw = JSON.parse(deps.readFile(configPath)) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { kind: "unsafe", reason: `${configPath} does not contain a JSON object` };
    }
    parsedCfg = raw as Record<string, unknown>;
  } catch {
    return { kind: "unsafe", reason: `${configPath} contains invalid JSON` };
  }

  if (parsedCfg.managed_by !== LEGACY_EXTENSION_DIR_NAME) {
    return {
      kind: "unsafe",
      reason: `${legacyPath} is not owned by ${LEGACY_EXTENSION_DIR_NAME} (unexpected managed_by)`,
    };
  }

  let entries: string[];
  try {
    entries = deps.readdir(legacyPath);
  } catch {
    return { kind: "unsafe", reason: `${legacyPath} could not be listed` };
  }

  const allowedFiles = new Set<string>(LEGACY_MANAGED_FILES);
  const extras = entries.filter((name) => !allowedFiles.has(name)).sort();
  if (extras.length > 0) {
    return {
      kind: "unsafe",
      reason: `${legacyPath} contains unmanaged file(s): ${extras.join(", ")}`,
    };
  }

  for (const name of entries) {
    const full = join(legacyPath, name);
    if (deps.isSymlink(full) || deps.isDirectory(full)) {
      return {
        kind: "unsafe",
        reason: `${legacyPath} contains unexpected non-file entry: ${name}`,
      };
    }
  }

  if (!memPath) {
    return {
      kind: "unsafe",
      reason: `cannot verify ${legacyPath} contents without an installed mem executable`,
    };
  }

  const statusRes = deps.runCommand(
    memPath,
    [...memRootArgs(home, port), "extension", "status", "--dir", extensionsDir],
    DEFAULT_TIMEOUT_MS,
  );
  if (statusRes.exitCode === 0) {
    return { kind: "unmodified" };
  }

  // `mem extension status` exits 1 when config.json points at a different home/port even if
  // every bundled JS/TS source file is byte-for-byte unmodified.
  const lines = statusRes.stdout.split(/\r?\n/);
  const sourceStates = new Map<string, string>();
  let hasUnsafeMarker = false;
  for (const line of lines) {
    const trimmed = line.trim();
    const match = trimmed.match(/^(index\.ts|mapper\.ts|sink\.ts|config\.json)\s+(.+)$/);
    if (match) {
      sourceStates.set(match[1], match[2].trim());
    } else if (
      /not installed by|not managed by|unexpected non-file|not an agent-memory/i.test(trimmed)
    ) {
      hasUnsafeMarker = true;
    }
  }

  const sourcesMatch = LEGACY_SOURCE_FILES.every((name) => sourceStates.get(name) === "installed");
  const configState = sourceStates.get(CONFIG_FILE_NAME);
  if (
    !hasUnsafeMarker &&
    sourcesMatch &&
    (configState === "installed" || configState === "differs")
  ) {
    return { kind: "unmodified" };
  }

  const outOfDate = [...sourceStates.entries()]
    .filter(([, state]) => state !== "installed")
    .map(([name, state]) => `${name}: ${state}`);
  if (outOfDate.length > 0) {
    return {
      kind: "unsafe",
      reason: `${legacyPath} has modified or outdated file(s) (${outOfDate.join(", ")})`,
    };
  }

  return {
    kind: "unsafe",
    reason: `could not confirm ${legacyPath} is unmodified (${shortError(statusRes)})`,
  };
}

function makeResult(partial: Omit<SetupResult, "ok"> & { ok?: boolean }): SetupResult {
  const ok = partial.ok ?? partial.exitCode === 0;
  return { ...partial, ok };
}

export async function runSetup(
  options: SetupOptions = {},
  deps: SetupDeps = defaultSetupDeps(
    {
      stdout: (line) => process.stdout.write(`${line}\n`),
      stderr: (line) => process.stderr.write(`${line}\n`),
    },
    { yes: options.yes },
  ),
): Promise<SetupResult> {
  const preset = options.preset !== undefined ? resolvePreset(options.preset) : "full";
  const dryRun = Boolean(options.dryRun);
  const yes = Boolean(options.yes);
  const homeDir = deps.homedir();
  const extensionsDir = resolveSetupExtensionsDir(options.dir, homeDir);
  const extensionTarget = join(extensionsDir, MANAGED_EXTENSION_DIR_NAME);
  const installedCfg = deps.readInstalledConfig(join(extensionTarget, CONFIG_FILE_NAME));
  const home = resolveSetupHome(options.home, installedCfg?.home, deps.env, homeDir);
  const port = resolveSetupPort(options.port, installedCfg?.port, deps.env);
  const defaultHome = resolve(expandTildeWithHome(DEFAULT_AGENT_MEMORY_HOME, homeDir));

  const ui =
    deps.ui ??
    createSetupUI(
      defaultUiDeps(
        {
          stdout: (line) => process.stdout.write(`${line}\n`),
          stderr: (line) => process.stderr.write(`${line}\n`),
        },
        { isTTY: deps.isTTY, yes },
      ),
    );

  const steps: SetupStepResult[] = [];
  const baseResult = (mem: string | null) => ({
    dryRun,
    preset,
    mem,
    home,
    port,
    extensionsDir,
    steps,
  });

  ui.banner(
    `corvus setup (v${CORVUS_VERSION})`,
    dryRun
      ? "Dry run: showing planned actions without modifying your system."
      : `Preset: ${preset}`,
  );

  // Step 1: omp
  ui.step(1, TOTAL_STEPS, "Checking omp CLI");
  const ompPath = deps.findExecutable("omp");
  if (!ompPath) {
    ui.error("omp executable not found on PATH.");
    ui.info("Install omp from https://omp.sh and re-run `corvus setup`.");
    steps.push({ id: "omp", status: "fail", detail: "omp not found on PATH" });
    return makeResult({ ...baseResult(null), exitCode: 1 });
  }
  const ompVersionRes = deps.runCommand(ompPath, ["--version"], VERSION_TIMEOUT_MS);
  const ompVersion = ompVersionRes.exitCode === 0 ? firstLine(ompVersionRes.stdout) : "";
  ui.success(ompVersion ? `${ompPath} (${ompVersion})` : ompPath);
  steps.push({
    id: "omp",
    status: "ok",
    detail: ompVersion ? `${ompPath} (${ompVersion})` : ompPath,
  });

  // Step 2: mem (and uv bootstrap if needed)
  ui.step(2, TOTAL_STEPS, "Checking agent-memory CLI (mem)");
  const initialMem = locateExistingMem(options.mem, installedCfg, deps, homeDir, (msg) =>
    ui.warn(msg),
  );
  if (initialMem.explicitInvalid) {
    ui.error(`${options.mem} is not an executable mem command.`);
    steps.push({
      id: "mem",
      status: "fail",
      detail: `${options.mem} is not executable`,
    });
    return makeResult({ ...baseResult(null), exitCode: 1 });
  }

  let memPath = initialMem.memPath;
  if (memPath) {
    const memVerRes = deps.runCommand(memPath, ["--version"], VERSION_TIMEOUT_MS);
    const memVer = memVerRes.exitCode === 0 ? firstLine(memVerRes.stdout) : "";
    ui.success(memVer ? `${memPath} (${memVer})` : memPath);
    steps.push({ id: "mem", status: "ok", detail: memVer ? `${memPath} (${memVer})` : memPath });
  } else {
    let uvPath = locateUv(deps, homeDir);
    if (!uvPath) {
      if (dryRun) {
        ui.info(`[dry-run] Would prompt to install uv: ${UV_INSTALL_SCRIPT}`);
        ui.info("[dry-run] Would run: uv tool install agent-memory");
        steps.push({
          id: "mem",
          status: "planned",
          detail: "would install uv and run `uv tool install agent-memory`",
        });
      } else {
        const installUv = await ui.confirm(
          "uv is required to install agent-memory. Install uv now?",
          deps.isTTY || yes,
        );
        if (!installUv) {
          ui.warn("Skipped uv installation. Install manually and re-run `corvus setup`:");
          ui.info(`  ${UV_INSTALL_SCRIPT}`);
          ui.info("  uv tool install agent-memory");
          steps.push({ id: "mem", status: "skipped", detail: "user declined uv installation" });
          return makeResult({
            ...baseResult(null),
            exitCode: deps.isTTY ? 0 : 1,
          });
        }
        const uvRes = ui.runWithSpinner("Installing uv", "sh", ["-c", UV_INSTALL_SCRIPT], () =>
          deps.runShellCommand(UV_INSTALL_SCRIPT, INSTALL_TIMEOUT_MS),
        );
        if (uvRes.exitCode !== 0) {
          ui.error(`Failed to install uv: ${shortError(uvRes)}`);
          ui.info(`Try manually: ${UV_INSTALL_SCRIPT}`);
          steps.push({
            id: "mem",
            status: "fail",
            detail: `uv install failed: ${shortError(uvRes)}`,
          });
          return makeResult({ ...baseResult(null), exitCode: 1 });
        }
        uvPath = locateUv(deps, homeDir);
        if (!uvPath) {
          ui.error("uv install completed, but `uv` was not found on PATH or ~/.local/bin/uv.");
          steps.push({ id: "mem", status: "fail", detail: "uv not found after install" });
          return makeResult({ ...baseResult(null), exitCode: 1 });
        }
        ui.success(`Installed uv at ${uvPath}`);
      }
    }

    if (!memPath && uvPath) {
      if (dryRun) {
        ui.info(`[dry-run] Would run: ${shellQuote(uvPath)} tool install agent-memory`);
        steps.push({
          id: "mem",
          status: "planned",
          detail: `would run \`${uvPath} tool install agent-memory\``,
        });
      } else {
        const installMem = await ui.confirm(
          "agent-memory (`mem`) is not installed. Run `uv tool install agent-memory`?",
          deps.isTTY || yes,
        );
        if (!installMem) {
          ui.warn("Skipped agent-memory installation. Install manually and re-run `corvus setup`:");
          ui.info("  uv tool install agent-memory");
          steps.push({
            id: "mem",
            status: "skipped",
            detail: "user declined agent-memory installation",
          });
          return makeResult({
            ...baseResult(null),
            exitCode: deps.isTTY ? 0 : 1,
          });
        }
        const memInstallRes = ui.runWithSpinner(
          "Installing agent-memory",
          uvPath,
          ["tool", "install", "agent-memory"],
          () =>
            deps.runCommand(
              uvPath as string,
              ["tool", "install", "agent-memory"],
              INSTALL_TIMEOUT_MS,
            ),
        );
        if (memInstallRes.exitCode !== 0) {
          ui.error(`Failed to install agent-memory: ${shortError(memInstallRes)}`);
          steps.push({
            id: "mem",
            status: "fail",
            detail: `uv tool install agent-memory failed: ${shortError(memInstallRes)}`,
          });
          return makeResult({ ...baseResult(null), exitCode: 1 });
        }
        memPath = locateExistingMem(undefined, null, deps, homeDir, (msg) => ui.warn(msg)).memPath;
        if (!memPath) {
          ui.error(
            "agent-memory installed, but `mem` was not found on PATH, ~/.local/bin/mem, or Homebrew dirs.",
          );
          steps.push({ id: "mem", status: "fail", detail: "mem not found after install" });
          return makeResult({ ...baseResult(null), exitCode: 1 });
        }
        ui.success(`Installed agent-memory at ${memPath}`);
        steps.push({ id: "mem", status: "done", detail: `installed ${memPath}` });
      }
    }
  }

  const memLabel =
    memPath && !deps.findExecutable(DEFAULT_MEM_COMMAND)
      ? shellQuote(memPath)
      : DEFAULT_MEM_COMMAND;
  const memCmd = (subcommand: string) =>
    formatMemCmd(memLabel, home, port, defaultHome, subcommand);
  const rootArgs = memRootArgs(home, port);

  // Step 3: ledger
  ui.step(3, TOTAL_STEPS, "Checking ledger database");
  const dbPath = join(home, "memory.duckdb");
  if (deps.exists(dbPath)) {
    ui.success(`Ledger already initialized at ${dbPath}`);
    steps.push({ id: "ledger", status: "skipped", detail: `already exists: ${dbPath}` });
  } else if (dryRun) {
    ui.info(`[dry-run] Would run: ${memCmd("init")}`);
    steps.push({ id: "ledger", status: "planned", detail: `would run \`${memCmd("init")}\`` });
  } else if (memPath) {
    const initArgs = [...rootArgs, "init"];
    const initRes = ui.runWithSpinner("Initializing ledger", memPath, initArgs, () =>
      deps.runCommand(memPath as string, initArgs, INSTALL_TIMEOUT_MS),
    );
    if (initRes.exitCode !== 0) {
      ui.error(`Ledger initialization failed: ${shortError(initRes)}`);
      steps.push({ id: "ledger", status: "fail", detail: shortError(initRes) });
      return makeResult({ ...baseResult(memPath), exitCode: 1 });
    }
    ui.success(`Initialized ledger at ${dbPath}`);
    steps.push({ id: "ledger", status: "done", detail: `initialized ${dbPath}` });
  }

  // Step 4: service & smoke verification
  ui.step(4, TOTAL_STEPS, "Configuring background service");
  if (!memPath && dryRun) {
    ui.info(`[dry-run] Would run: ${memCmd("service install")}`);
    ui.info(`[dry-run] Would run: ${memCmd("service start")}`);
    ui.info(`[dry-run] Would verify with: ${memCmd("smoke --live")}`);
    steps.push({
      id: "service",
      status: "planned",
      detail: "would install/start mem service and run `mem smoke --live`",
    });
  } else if (memPath) {
    const serviceRes = deps.runCommand(
      memPath,
      [...rootArgs, "service", "status", "--json"],
      DEFAULT_TIMEOUT_MS,
    );
    if (serviceRes.exitCode !== 0 && isMissingServiceSubcommand(serviceRes)) {
      ui.warn("This version of mem does not support `mem service`.");
      if (dryRun) {
        ui.info(`[dry-run] Would check server reachability with: ${memCmd("smoke --live")}`);
        steps.push({
          id: "service",
          status: "warn",
          detail: "mem service unavailable in this mem version",
        });
      } else {
        const smokeRes = deps.runCommand(
          memPath,
          [...rootArgs, "smoke", "--live"],
          DEFAULT_TIMEOUT_MS,
        );
        if (smokeRes.exitCode === 0) {
          ui.success(`mem serve is reachable on port ${port} (no OS service installed)`);
          steps.push({
            id: "service",
            status: "warn",
            detail: "mem service unsupported; server reachable manually",
          });
        } else {
          ui.warn(
            `mem serve is not reachable. Upgrade agent-memory or run \`${memCmd("serve")}\`.`,
          );
          steps.push({
            id: "service",
            status: "warn",
            detail: `mem service unsupported and server unreachable (${shortError(smokeRes)})`,
          });
        }
      }
    } else {
      let installed = false;
      let running = false;
      let parsedOk = false;
      if (serviceRes.exitCode === 0) {
        try {
          const parsed = JSON.parse(serviceRes.stdout) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            installed = parsed.installed === true;
            running = parsed.running === true;
            parsedOk = true;
          }
        } catch {
          parsedOk = false;
        }
      }

      if (!parsedOk) {
        ui.warn(`Could not read \`mem service status --json\`: ${shortError(serviceRes)}`);
        if (!dryRun) {
          const smokeRes = deps.runCommand(
            memPath,
            [...rootArgs, "smoke", "--live"],
            DEFAULT_TIMEOUT_MS,
          );
          if (smokeRes.exitCode === 0) {
            ui.success(`mem serve is reachable on port ${port}`);
            steps.push({
              id: "service",
              status: "warn",
              detail: "service status unreadable; server ok",
            });
          } else {
            ui.warn(
              `Server unreachable. Run \`${memCmd("service status")}\` or \`${memCmd("serve")}\`.`,
            );
            steps.push({ id: "service", status: "warn", detail: "service status unreadable" });
          }
        } else {
          steps.push({ id: "service", status: "warn", detail: "service status unreadable" });
        }
      } else if (dryRun) {
        const actions: string[] = [];
        if (!installed) {
          ui.info(`[dry-run] Would run: ${memCmd("service install")}`);
          actions.push("install");
        }
        if (!running) {
          ui.info(`[dry-run] Would run: ${memCmd("service start")}`);
          actions.push("start");
        }
        ui.info(`[dry-run] Would verify with: ${memCmd("smoke --live")}`);
        steps.push({
          id: "service",
          status: actions.length > 0 ? "planned" : "ok",
          detail:
            actions.length > 0
              ? `would ${actions.join(" and ")} service and verify`
              : "service already installed and running",
        });
      } else {
        let changed = false;
        if (!installed) {
          const installArgs = [...rootArgs, "service", "install"];
          const instRes = ui.runWithSpinner("Installing mem service", memPath, installArgs, () =>
            deps.runCommand(memPath as string, installArgs, DEFAULT_TIMEOUT_MS),
          );
          if (instRes.exitCode !== 0) {
            ui.error(`Failed to install mem service: ${shortError(instRes)}`);
            steps.push({ id: "service", status: "fail", detail: shortError(instRes) });
            return makeResult({ ...baseResult(memPath), exitCode: 1 });
          }
          changed = true;
        }
        if (!running) {
          const startArgs = [...rootArgs, "service", "start"];
          const startRes = ui.runWithSpinner("Starting mem service", memPath, startArgs, () =>
            deps.runCommand(memPath as string, startArgs, DEFAULT_TIMEOUT_MS),
          );
          if (startRes.exitCode !== 0) {
            ui.error(`Failed to start mem service: ${shortError(startRes)}`);
            steps.push({ id: "service", status: "fail", detail: shortError(startRes) });
            return makeResult({ ...baseResult(memPath), exitCode: 1 });
          }
          changed = true;
        }

        let lastSmoke: CommandResult = { exitCode: 1, stdout: "", stderr: "not run" };
        for (let attempt = 1; attempt <= SERVICE_VERIFY_ATTEMPTS; attempt += 1) {
          lastSmoke = deps.runCommand(
            memPath,
            [...rootArgs, "smoke", "--live"],
            DEFAULT_TIMEOUT_MS,
          );
          if (lastSmoke.exitCode === 0) {
            break;
          }
          if (attempt < SERVICE_VERIFY_ATTEMPTS) {
            await deps.sleep(SERVICE_VERIFY_DELAY_MS);
          }
        }
        if (lastSmoke.exitCode !== 0) {
          ui.error(`mem serve did not pass \`mem smoke --live\`: ${shortError(lastSmoke)}`);
          ui.info(`Inspect logs with: ${memCmd("service logs")}`);
          steps.push({
            id: "service",
            status: "fail",
            detail: `smoke failed: ${shortError(lastSmoke)}`,
          });
          return makeResult({ ...baseResult(memPath), exitCode: 1 });
        }

        ui.success(
          changed
            ? `Service configured, started, and verified on port ${port}`
            : `Service already running and verified on port ${port}`,
        );
        steps.push({
          id: "service",
          status: changed ? "done" : "ok",
          detail: changed ? "installed/started and verified" : "already running and verified",
        });
      }
    }
  }

  // Step 5: legacy sibling cleanup
  ui.step(5, TOTAL_STEPS, "Checking for legacy agent-memory extension");
  const legacyPath = join(extensionsDir, LEGACY_EXTENSION_DIR_NAME);
  const legacy = inspectLegacyExtension(extensionsDir, legacyPath, memPath, home, port, deps);
  if (legacy.kind === "absent") {
    ui.success(`No legacy ${LEGACY_EXTENSION_DIR_NAME} extension found`);
    steps.push({ id: "legacy_conflict", status: "skipped", detail: "no legacy sibling found" });
  } else if (legacy.kind === "unsafe") {
    ui.warn(`Refusing to automatically remove ${legacyPath}: ${legacy.reason}`);
    ui.info(
      `Inspect it manually; if safe to remove, run: mem extension uninstall --dir ${shellQuote(extensionsDir)}`,
    );
    steps.push({
      id: "legacy_conflict",
      status: "warn",
      detail: legacy.reason ?? "legacy directory refused for safety",
    });
  } else if (dryRun) {
    ui.info(
      `[dry-run] Would offer to remove unmodified legacy extension via: mem extension uninstall --dir ${shellQuote(extensionsDir)}`,
    );
    steps.push({
      id: "legacy_conflict",
      status: "planned",
      detail: `would remove unmodified ${legacyPath}`,
    });
  } else if (memPath) {
    const removeLegacy = await ui.confirm(
      `Remove unmodified legacy ${LEGACY_EXTENSION_DIR_NAME} extension at ${legacyPath} to prevent duplicate capture?`,
      deps.isTTY || yes,
    );
    if (removeLegacy) {
      const rmRes = deps.runCommand(
        memPath,
        ["extension", "uninstall", "--dir", extensionsDir],
        DEFAULT_TIMEOUT_MS,
      );
      if (rmRes.exitCode !== 0) {
        ui.warn(`Could not remove legacy extension: ${shortError(rmRes)}`);
        steps.push({ id: "legacy_conflict", status: "warn", detail: shortError(rmRes) });
      } else {
        ui.success(`Removed unmodified legacy ${LEGACY_EXTENSION_DIR_NAME} extension`);
        steps.push({ id: "legacy_conflict", status: "done", detail: `removed ${legacyPath}` });
      }
    } else {
      ui.warn(
        `Kept legacy ${LEGACY_EXTENSION_DIR_NAME} extension. Run \`mem extension uninstall --dir ${shellQuote(extensionsDir)}\` later to avoid duplicate capture.`,
      );
      steps.push({ id: "legacy_conflict", status: "warn", detail: "kept by user choice" });
    }
  }

  // Step 6: install Corvus extension
  ui.step(6, TOTAL_STEPS, `Installing Corvus extension (preset: ${preset})`);
  const presetDefaults = PRESET_CONFIGS[preset];
  const effectiveSessionStart =
    options.sessionStartInjection ?? presetDefaults.sessionStartInjection;
  const effectivePerTurnRecall = options.perTurnRecall ?? presetDefaults.perTurnRecall;
  const effectiveAutoCapture = options.autoCapture ?? presetDefaults.autoCapture;

  if (dryRun) {
    ui.info(
      `[dry-run] Would install Corvus into ${extensionTarget} (preset=${preset}, sessionStartInjection=${effectiveSessionStart}, perTurnRecall=${effectivePerTurnRecall}, autoCapture=${effectiveAutoCapture})`,
    );
    steps.push({
      id: "install",
      status: "planned",
      detail: `would install into ${extensionTarget} with preset ${preset}`,
    });
    return makeResult({ ...baseResult(memPath), exitCode: 0 });
  }

  const installResult = deps.install({
    dir: extensionsDir,
    mem: memPath ?? undefined,
    home,
    port,
    spoolOnly: options.spoolOnly,
    preset,
    sessionStartInjection: options.sessionStartInjection,
    sessionStartMaxChars: options.sessionStartMaxChars,
    sessionStartMaxItems: options.sessionStartMaxItems,
    sessionStartTimeoutMs: options.sessionStartTimeoutMs,
    perTurnRecall: options.perTurnRecall,
    perTurnRecallMaxChars: options.perTurnRecallMaxChars,
    perTurnRecallMaxItems: options.perTurnRecallMaxItems,
    perTurnRecallTimeoutMs: options.perTurnRecallTimeoutMs,
    autoCapture: options.autoCapture,
    sourceDir: options.sourceDir,
  });

  ui.success(
    installResult.action === "unchanged"
      ? `Corvus already installed in ${installResult.target} (unchanged)`
      : `${installResult.action} Corvus in ${installResult.target}`,
  );
  ui.info(
    `sessionStartInjection=${installResult.sessionStart.enabled} perTurnRecall=${installResult.perTurnRecall.enabled} autoCapture=${installResult.autoCapture.enabled}`,
  );
  steps.push({
    id: "install",
    status: installResult.action === "unchanged" ? "ok" : "done",
    detail: `${installResult.action} in ${installResult.target}`,
  });

  const doctorReport = deps.runDoctor(
    { dir: extensionsDir, mem: memPath ?? undefined, home, port },
    deps.doctorDeps,
  );
  const { pass, warn, fail } = doctorReport.summary;
  ui.info(`Doctor summary: ${pass} passed, ${warn} warning(s), ${fail} failed`);
  ui.info("Start a new omp session to pick up the change.");

  return makeResult({
    ...baseResult(memPath),
    exitCode: 0,
    installResult,
    doctorReport,
  });
}
