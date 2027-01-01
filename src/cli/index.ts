#!/usr/bin/env bun
/**
 * Command-line interface for managing the corvus omp extension.
 */

import {
  CORVUS_VERSION,
  DEFAULT_EXTENSIONS_DIR,
  DEFAULT_PER_TURN_RECALL_MAX_CHARS,
  DEFAULT_PER_TURN_RECALL_MAX_ITEMS,
  DEFAULT_PER_TURN_RECALL_TIMEOUT_MS,
  DEFAULT_SESSION_START_MAX_CHARS,
  DEFAULT_SESSION_START_MAX_ITEMS,
  DEFAULT_SESSION_START_TIMEOUT_MS,
  MANAGED_EXTENSION_DIR_NAME,
  OWNER_MARKER,
} from "../constants.ts";
import { type DoctorCheckStatus, type DoctorDeps, type DoctorReport, runDoctor } from "./doctor.ts";
import {
  type AutoCaptureStatus,
  type ExtensionTargetOptions,
  type InstallResult,
  InstallerError,
  type PerTurnRecallStatus,
  type SessionStartStatus,
  type StatusResult,
  type UninstallResult,
  installExtension,
  resolvePreset,
  statusExtension,
  uninstallExtension,
} from "./installer.ts";
import { type SetupDeps, defaultSetupDeps, runSetup } from "./setup.ts";

export interface CliIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export interface CliDeps {
  doctorDeps?: DoctorDeps;
  setupDeps?: SetupDeps;
}

interface ParsedFlags {
  options: ExtensionTargetOptions;
  json: boolean;
  yes: boolean;
  dryRun: boolean;
  help: boolean;
  version: boolean;
  seen: Set<string>;
}

const VALUE_FLAGS = new Set([
  "--dir",
  "--mem",
  "--home",
  "--port",
  "--preset",
  "--session-start-max-chars",
  "--session-start-max-items",
  "--session-start-timeout-ms",
  "--per-turn-recall-max-chars",
  "--per-turn-recall-max-items",
  "--per-turn-recall-timeout-ms",
]);

const DOCTOR_ALLOWED_FLAGS = new Set(["--dir", "--mem", "--home", "--port", "--json"]);

function usageText(): string {
  return [
    `corvus ${CORVUS_VERSION} - manage the corvus omp extension`,
    "",
    "Usage:",
    "  corvus setup     [--yes|-y] [--dry-run] [--preset full|capture-only]",
    "                   [--dir PATH] [--mem PATH] [--home PATH] [--port PORT] [--spool-only]",
    "                   [--[no-]session-start-injection] [--session-start-max-chars N]",
    "                   [--session-start-max-items N] [--session-start-timeout-ms N]",
    "                   [--[no-]per-turn-recall] [--per-turn-recall-max-chars N]",
    "                   [--per-turn-recall-max-items N] [--per-turn-recall-timeout-ms N]",
    "                   [--[no-]auto-capture]",
    "  corvus install   [--dir PATH] [--mem PATH] [--home PATH] [--port PORT] [--spool-only]",
    "                   [--preset full|capture-only]",
    "                   [--[no-]session-start-injection] [--session-start-max-chars N]",
    "                   [--session-start-max-items N] [--session-start-timeout-ms N]",
    "                   [--[no-]per-turn-recall] [--per-turn-recall-max-chars N]",
    "                   [--per-turn-recall-max-items N] [--per-turn-recall-timeout-ms N]",
    "                   [--[no-]auto-capture]",
    "  corvus status    [--dir PATH] [--mem PATH] [--home PATH] [--port PORT] [--spool-only]",
    "                   [--preset full|capture-only]",
    "                   [--[no-]session-start-injection] [--session-start-max-chars N]",
    "                   [--session-start-max-items N] [--session-start-timeout-ms N]",
    "                   [--[no-]per-turn-recall] [--per-turn-recall-max-chars N]",
    "                   [--per-turn-recall-max-items N] [--per-turn-recall-timeout-ms N]",
    "                   [--[no-]auto-capture] [--json]",
    "  corvus doctor    [--dir PATH] [--mem PATH] [--home PATH] [--port PORT] [--json]",
    "  corvus uninstall [--dir PATH]",
    "",
    "Options:",
    `  --dir PATH                     omp extensions directory (default: ${DEFAULT_EXTENSIONS_DIR})`,
    `                                 managed subdirectory: <dir>/${MANAGED_EXTENSION_DIR_NAME}/`,
    "  --mem PATH                     path to the agent-memory `mem` executable",
    "  --home PATH                    agent-memory data directory (default: $AGENT_MEMORY_HOME or ~/.agent-memory)",
    "  --port PORT                    agent-memory Quack port (default: $AGENT_MEMORY_PORT or 9494)",
    "  --spool-only                   write capture records directly to the spool",
    "  --preset NAME                  preset configuration: full (all on) or capture-only (all off);",
    "                                 `corvus setup` defaults to full; `corvus install` defaults to all off;",
    "                                 explicit --[no-]* flags override the preset in any order",
    "  -y, --yes                      auto-accept recommended prompts (with `corvus setup`)",
    "  --dry-run                      show planned actions without changing the system (with `corvus setup`)",
    "  --session-start-injection      enable opt-in session-start memory injection (default: off)",
    "  --no-session-start-injection   disable session-start memory injection",
    `  --session-start-max-chars N    max characters for injected block (default: ${DEFAULT_SESSION_START_MAX_CHARS})`,
    `  --session-start-max-items N    max items for injected block (default: ${DEFAULT_SESSION_START_MAX_ITEMS})`,
    `  --session-start-timeout-ms N   bridge timeout in ms for session-start injection (default: ${DEFAULT_SESSION_START_TIMEOUT_MS})`,
    "  --per-turn-recall              enable gated per-turn auto-recall (default: off)",
    "  --no-per-turn-recall           disable gated per-turn auto-recall",
    `  --per-turn-recall-max-chars N  max characters for per-turn recall block (default: ${DEFAULT_PER_TURN_RECALL_MAX_CHARS})`,
    `  --per-turn-recall-max-items N  max items for per-turn recall block (default: ${DEFAULT_PER_TURN_RECALL_MAX_ITEMS})`,
    `  --per-turn-recall-timeout-ms N bridge timeout in ms for per-turn recall (default: ${DEFAULT_PER_TURN_RECALL_TIMEOUT_MS})`,
    "  --auto-capture                 enable non-blocking background memory capture (default: off)",
    "  --no-auto-capture              disable non-blocking background memory capture",
    "  --json                         output JSON (with `corvus status` or `corvus doctor`)",
    "  -h, --help                     show this help and exit",
    "  -v, --version                  show version and exit",
  ].join("\n");
}

function parsePositiveInt(raw: string, flagName: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InstallerError(`invalid ${flagName} ${raw}; expected positive integer`);
  }
  return parsed;
}

function parsePort(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new InstallerError(`invalid --port ${raw}; expected integer 1..65535`);
  }
  return parsed;
}

function parseFlags(args: string[]): ParsedFlags {
  const options: ExtensionTargetOptions = {};
  const seen = new Set<string>();
  let json = false;
  let yes = false;
  let dryRun = false;
  let help = false;
  let version = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      version = true;
      continue;
    }
    if (arg === "-y" || arg === "--yes") {
      yes = true;
      seen.add("--yes");
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      seen.add(arg);
      continue;
    }
    if (arg === "--spool-only") {
      options.spoolOnly = true;
      seen.add(arg);
      continue;
    }
    if (arg === "--session-start-injection" || arg === "--no-session-start-injection") {
      options.sessionStartInjection = arg === "--session-start-injection";
      seen.add(arg);
      continue;
    }
    if (arg === "--per-turn-recall" || arg === "--no-per-turn-recall") {
      options.perTurnRecall = arg === "--per-turn-recall";
      seen.add(arg);
      continue;
    }
    if (arg === "--auto-capture" || arg === "--no-auto-capture") {
      options.autoCapture = arg === "--auto-capture";
      seen.add(arg);
      continue;
    }
    if (arg === "--json") {
      json = true;
      seen.add(arg);
      continue;
    }

    const eqIdx = arg.indexOf("=");
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    if (!VALUE_FLAGS.has(flag)) {
      throw new InstallerError(`unknown argument: ${arg}`);
    }

    let value: string;
    if (eqIdx !== -1) {
      value = arg.slice(eqIdx + 1);
    } else {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new InstallerError(`${flag} requires a value`);
      }
      value = next;
      i += 1;
    }

    seen.add(flag);
    switch (flag) {
      case "--dir":
        options.dir = value;
        break;
      case "--mem":
        options.mem = value;
        break;
      case "--home":
        options.home = value;
        break;
      case "--port":
        options.port = parsePort(value);
        break;
      case "--preset":
        options.preset = resolvePreset(value);
        break;
      case "--session-start-max-chars":
        options.sessionStartMaxChars = parsePositiveInt(value, flag);
        break;
      case "--session-start-max-items":
        options.sessionStartMaxItems = parsePositiveInt(value, flag);
        break;
      case "--session-start-timeout-ms":
        options.sessionStartTimeoutMs = parsePositiveInt(value, flag);
        break;
      case "--per-turn-recall-max-chars":
        options.perTurnRecallMaxChars = parsePositiveInt(value, flag);
        break;
      case "--per-turn-recall-max-items":
        options.perTurnRecallMaxItems = parsePositiveInt(value, flag);
        break;
      case "--per-turn-recall-timeout-ms":
        options.perTurnRecallTimeoutMs = parsePositiveInt(value, flag);
        break;
    }
  }

  return { options, json, yes, dryRun, help, version, seen };
}

function formatSessionStartSummary(status: SessionStartStatus): string {
  return `sessionStartInjection: ${status.enabled ? "enabled" : "disabled"} (maxChars=${status.maxChars}, maxItems=${status.maxItems}, timeoutMs=${status.timeoutMs})`;
}

function formatPerTurnRecallSummary(status: PerTurnRecallStatus): string {
  return `perTurnRecall: ${status.enabled ? "enabled" : "disabled"} (maxChars=${status.maxChars}, maxItems=${status.maxItems}, timeoutMs=${status.timeoutMs})`;
}

function formatAutoCaptureSummary(status: AutoCaptureStatus): string {
  return `autoCapture: ${status.enabled ? "enabled" : "disabled"}`;
}

function formatOthersLine(count: number): string | null {
  if (count === 0) return null;
  const noun = count === 1 ? "other extension" : "other extensions";
  const verb = count === 1 ? "was" : "were";
  return `${count} ${noun} ${verb} left alone`;
}

function renderInstallResult(result: InstallResult, io: CliIO): void {
  const headline =
    result.action === "unchanged"
      ? `already installed in ${result.target}; nothing to change`
      : `${result.action} ${OWNER_MARKER} extension in ${result.target}`;
  io.stdout(headline);
  io.stdout(`runs: ${result.command}`);
  io.stdout(formatSessionStartSummary(result.sessionStart));
  io.stdout(formatPerTurnRecallSummary(result.perTurnRecall));
  io.stdout(formatAutoCaptureSummary(result.autoCapture));
  const others = formatOthersLine(result.otherExtensionsCount);
  if (others) io.stdout(others);
  for (const warning of result.warnings) {
    io.stderr(`corvus: warning: ${warning}`);
  }
  if (result.action !== "unchanged") {
    io.stdout("Start a new omp session to pick up the change.");
  }
}

function renderStatusResult(result: StatusResult, asJson: boolean, io: CliIO): void {
  if (asJson) {
    const jsonPayload = {
      ok: result.ok,
      installed: result.installed,
      target: result.target,
      version: result.version,
      files: result.files,
      command: result.command,
      sessionStartInjection: result.sessionStartInjection,
      sessionStart: result.sessionStart,
      perTurnRecall: result.perTurnRecall,
      autoCapture: result.autoCapture,
      siblingConflict: result.siblingConflict,
      warnings: result.warnings,
    };
    io.stdout(JSON.stringify(jsonPayload, null, 2));
    return;
  }

  if (!result.installed) {
    io.stdout(`${result.target} (${result.invalidReason ?? "not installed"})`);
    for (const warning of result.warnings) {
      io.stdout(`warning: ${warning}`);
    }
    return;
  }

  io.stdout(`${result.target} (${OWNER_MARKER} v${result.version})`);
  const width = Math.max(...Object.keys(result.files).map((k) => k.length));
  for (const [name, state] of Object.entries(result.files)) {
    io.stdout(`  ${name.padEnd(width)}  ${state}`);
  }
  if (result.command) {
    io.stdout(`runs: ${result.command}`);
  }
  if (result.sessionStart) {
    io.stdout(formatSessionStartSummary(result.sessionStart));
  }
  if (result.perTurnRecall) {
    io.stdout(formatPerTurnRecallSummary(result.perTurnRecall));
  }
  if (result.autoCapture) {
    io.stdout(formatAutoCaptureSummary(result.autoCapture));
  }
  const others = formatOthersLine(result.otherExtensionsCount);
  if (others) io.stdout(others);
  for (const warning of result.warnings) {
    io.stdout(`warning: ${warning}`);
  }
}

function formatDoctorStatusBadge(status: DoctorCheckStatus): string {
  switch (status) {
    case "pass":
      return "[PASS]";
    case "warn":
      return "[WARN]";
    case "fail":
      return "[FAIL]";
  }
}

function renderDoctorReport(report: DoctorReport, asJson: boolean, io: CliIO): void {
  if (asJson) {
    io.stdout(JSON.stringify(report, null, 2));
    return;
  }

  io.stdout("corvus doctor");
  io.stdout("");
  for (const check of report.checks) {
    io.stdout(`${formatDoctorStatusBadge(check.status)} ${check.name}: ${check.detail}`);
    if (check.status !== "pass" && check.remediation) {
      io.stdout(`       fix: ${check.remediation}`);
    }
  }
  io.stdout("");
  const { pass, warn, fail } = report.summary;
  const warnLabel = warn === 1 ? "warning" : "warnings";
  io.stdout(`Summary: ${pass} passed, ${warn} ${warnLabel}, ${fail} failed`);
}

function renderUninstallResult(result: UninstallResult, io: CliIO): void {
  if (!result.removed) {
    io.stdout(`${result.target} is not installed; nothing to change`);
    const others = formatOthersLine(result.otherExtensionsCount);
    if (others) io.stdout(others);
    return;
  }
  io.stdout(`removed ${OWNER_MARKER} extension from ${result.target}`);
  const others = formatOthersLine(result.otherExtensionsCount);
  if (others) io.stdout(others);
  io.stdout("Start a new omp session to pick up the change.");
}

export function runCli(
  argv: string[],
  io: CliIO = {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
  },
  doctorDeps?: DoctorDeps,
): number {
  if (argv.length === 0) {
    io.stdout(usageText());
    return 0;
  }

  const first = argv[0];
  if (first === "-h" || first === "--help") {
    io.stdout(usageText());
    return 0;
  }
  if (first === "-v" || first === "--version") {
    io.stdout(`corvus ${CORVUS_VERSION}`);
    return 0;
  }

  const command = first;
  let flags: ParsedFlags;
  try {
    flags = parseFlags(argv.slice(1));
  } catch (err) {
    io.stderr(`corvus: ${err instanceof Error ? err.message : err}`);
    return 1;
  }

  if (flags.help) {
    io.stdout(usageText());
    return 0;
  }
  if (flags.version) {
    io.stdout(`corvus ${CORVUS_VERSION}`);
    return 0;
  }

  try {
    switch (command) {
      case "setup":
        throw new InstallerError("`corvus setup` requires the async CLI runner (runCliAsync)");
      case "install": {
        if (flags.yes || flags.dryRun) {
          throw new InstallerError("--yes and --dry-run are supported only with setup");
        }
        if (flags.json) {
          throw new InstallerError("--json is supported only with status and doctor");
        }
        const result = installExtension(flags.options);
        renderInstallResult(result, io);
        return 0;
      }
      case "status": {
        if (flags.yes || flags.dryRun) {
          throw new InstallerError("--yes and --dry-run are supported only with setup");
        }
        const result = statusExtension(flags.options);
        renderStatusResult(result, flags.json, io);
        return result.ok ? 0 : 1;
      }
      case "doctor": {
        for (const flag of flags.seen) {
          if (!DOCTOR_ALLOWED_FLAGS.has(flag)) {
            throw new InstallerError(
              "doctor accepts only --dir, --mem, --home, --port, and --json",
            );
          }
        }
        const report = runDoctor(
          {
            dir: flags.options.dir,
            mem: flags.options.mem,
            home: flags.options.home,
            port: flags.options.port,
          },
          doctorDeps,
        );
        renderDoctorReport(report, flags.json, io);
        return report.ok ? 0 : 1;
      }
      case "uninstall": {
        for (const flag of flags.seen) {
          if (flag !== "--dir") {
            throw new InstallerError("uninstall accepts only --dir");
          }
        }
        const result = uninstallExtension({ dir: flags.options.dir });
        renderUninstallResult(result, io);
        return 0;
      }
      default:
        io.stderr(`corvus: unknown command ${command}`);
        io.stderr("Run `corvus --help` for usage.");
        return 1;
    }
  } catch (err) {
    io.stderr(`corvus: ${err instanceof Error ? err.message : err}`);
    return 1;
  }
}

export async function runCliAsync(
  argv: string[],
  io: CliIO = {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
  },
  deps: CliDeps = {},
): Promise<number> {
  if (argv[0] !== "setup") {
    return runCli(argv, io, deps.doctorDeps);
  }

  let flags: ParsedFlags;
  try {
    flags = parseFlags(argv.slice(1));
  } catch (err) {
    io.stderr(`corvus: ${err instanceof Error ? err.message : err}`);
    return 1;
  }

  if (flags.help) {
    io.stdout(usageText());
    return 0;
  }
  if (flags.version) {
    io.stdout(`corvus ${CORVUS_VERSION}`);
    return 0;
  }

  try {
    if (flags.json) {
      throw new InstallerError("--json is supported only with status and doctor");
    }
    const setupDeps = deps.setupDeps ?? defaultSetupDeps(io, { yes: flags.yes });
    const result = await runSetup(
      {
        ...flags.options,
        yes: flags.yes,
        dryRun: flags.dryRun,
      },
      setupDeps,
    );
    return result.exitCode;
  } catch (err) {
    io.stderr(`corvus: ${err instanceof Error ? err.message : err}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await runCliAsync(process.argv.slice(2));
}
