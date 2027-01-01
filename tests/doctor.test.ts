import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import {
  type CommandResult,
  type DirEntry,
  type DoctorDeps,
  runDoctor,
} from "../src/cli/doctor.ts";
import { runCli } from "../src/cli/index.ts";
import type { StatusResult } from "../src/cli/installer.ts";
import {
  CORVUS_VERSION,
  LEGACY_EXTENSION_DIR_NAME,
  MANAGED_EXTENSION_DIR_NAME,
} from "../src/constants.ts";
import type { InstalledConfigValues } from "../src/extension/config.ts";

const FAKE_HOME_DIR = "/fake/home";
const FAKE_EXT_DIR = "/fake/home/.omp/agent/extensions";
const FAKE_TARGET = join(FAKE_EXT_DIR, MANAGED_EXTENSION_DIR_NAME);
const FAKE_MEM_HOME = "/fake/home/.agent-memory";
const FAKE_MEM_BIN = "/usr/local/bin/mem";
const FAKE_OMP_BIN = "/usr/local/bin/omp";

function healthyStatus(overrides: Partial<StatusResult> = {}): StatusResult {
  return {
    ok: true,
    installed: true,
    target: FAKE_TARGET,
    version: CORVUS_VERSION,
    files: { "index.ts": "installed", "config.json": "installed" },
    command: `${FAKE_MEM_BIN} --home ${FAKE_MEM_HOME} --port 9494 records`,
    sessionStartInjection: true,
    sessionStart: { enabled: true, maxChars: 2400, maxItems: 12, timeoutMs: 1500 },
    perTurnRecall: { enabled: true, maxChars: 900, maxItems: 4, timeoutMs: 300 },
    autoCapture: { enabled: true },
    siblingConflict: null,
    warnings: [],
    otherExtensionsCount: 0,
    invalidReason: null,
    ...overrides,
  };
}

function healthyServiceJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    platform: "linux",
    manager: "systemd",
    label: "agent-memory.service",
    unit_path: "/fake/home/.config/systemd/user/agent-memory.service",
    installed: true,
    running: true,
    pid: 12345,
    mem: FAKE_MEM_BIN,
    home: FAKE_MEM_HOME,
    port: 9494,
    log_path: "/fake/home/.agent-memory/serve.log",
    ...overrides,
  });
}

function createFakeDeps(
  overrides: Partial<DoctorDeps> = {},
  options: {
    commandHandler?: (command: string, args: string[]) => CommandResult;
    installedCfg?: InstalledConfigValues | null;
    statusResult?: StatusResult;
    existsSet?: Set<string>;
    dirEntries?: Record<string, DirEntry[]>;
    executables?: Record<string, string | undefined>;
    executableFiles?: Set<string>;
    env?: Record<string, string | undefined>;
  } = {},
): { deps: DoctorDeps; calls: Array<{ command: string; args: string[] }> } {
  const calls: Array<{ command: string; args: string[] }> = [];
  const executables = options.executables ?? {
    omp: FAKE_OMP_BIN,
    mem: FAKE_MEM_BIN,
  };
  const executableFiles = options.executableFiles ?? new Set([FAKE_OMP_BIN, FAKE_MEM_BIN]);
  const existsSet =
    options.existsSet ??
    new Set([join(FAKE_MEM_HOME, "memory.duckdb"), join(FAKE_MEM_HOME, "token")]);
  const dirEntries = options.dirEntries ?? {};

  const defaultCommand = (command: string, args: string[]): CommandResult => {
    if (command === FAKE_OMP_BIN && args[0] === "--version") {
      return { exitCode: 0, stdout: "omp 1.4.0\n", stderr: "" };
    }
    if (args[0] === "--version") {
      return { exitCode: 0, stdout: "agent-memory 0.1.0\n", stderr: "" };
    }
    if (args.includes("service") && args.includes("status")) {
      return { exitCode: 0, stdout: healthyServiceJson(), stderr: "" };
    }
    if (args.includes("smoke") && args.includes("--live")) {
      return {
        exitCode: 0,
        stdout: "PASS  connect and read  2 agents\n\n9/9 checks passed\n",
        stderr: "",
      };
    }
    if (args.includes("spool") && args.includes("status")) {
      return { exitCode: 0, stdout: "spool is empty\n", stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `unexpected command: ${command} ${args.join(" ")}` };
  };

  const handler = options.commandHandler ?? defaultCommand;
  const deps: DoctorDeps = {
    runCommand: (command, args) => {
      calls.push({ command, args });
      return handler(command, args);
    },
    findExecutable: (cmd) => executables[cmd],
    isExecutable: (filePath) => executableFiles.has(filePath),
    exists: (filePath) => existsSet.has(filePath),
    listDir: (dirPath) => dirEntries[dirPath] ?? [],
    readInstalledConfig: () => options.installedCfg ?? null,
    getStatus: () => options.statusResult ?? healthyStatus(),
    env: options.env ?? {},
    homedir: () => FAKE_HOME_DIR,
    ...overrides,
  };

  return { deps, calls };
}

function createTestCli(deps: DoctorDeps) {
  return (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = runCli(
      argv,
      {
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      },
      deps,
    );
    return { code, stdout: out.join("\n"), stderr: err.join("\n") };
  };
}

function checkById(report: ReturnType<typeof runDoctor>, id: string) {
  const found = report.checks.find((c) => c.id === id);
  assert.ok(found, `missing check ${id}`);
  return found;
}

describe("corvus doctor", () => {
  it("passes all 9 checks in order on a healthy setup and renders human and JSON output", () => {
    const { deps } = createFakeDeps();
    const report = runDoctor({}, deps);

    assert.equal(report.ok, true);
    assert.deepEqual(report.summary, { pass: 9, warn: 0, fail: 0 });
    assert.deepEqual(
      report.checks.map((c) => c.id),
      [
        "omp",
        "mem",
        "ledger",
        "duckdb_extensions",
        "service",
        "server",
        "spool",
        "corvus_extension",
        "legacy_conflict",
      ],
    );
    assert.match(checkById(report, "omp").detail, /omp 1\.4\.0/);
    assert.match(checkById(report, "mem").detail, /agent-memory 0\.1\.0/);
    assert.match(checkById(report, "duckdb_extensions").detail, /verified via live mem serve/);
    assert.match(checkById(report, "service").detail, /pid 12345/);
    assert.match(checkById(report, "server").detail, /9\/9 checks passed/);

    const cli = createTestCli(deps);
    const human = cli(["doctor"]);
    assert.equal(human.code, 0);
    assert.match(human.stdout, /Summary: 9 passed, 0 warnings, 0 failed/);
    assert.ok(!human.stdout.includes("fix:"));

    const json = cli(["doctor", "--json"]);
    assert.equal(json.code, 0);
    const parsed = JSON.parse(json.stdout) as ReturnType<typeof runDoctor>;
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 9);
  });

  it("exits 0 when only warnings are present and prints remediation commands", () => {
    const legacyPath = join(FAKE_EXT_DIR, LEGACY_EXTENSION_DIR_NAME);
    const { deps, calls } = createFakeDeps(
      {},
      {
        statusResult: healthyStatus({ siblingConflict: legacyPath }),
        commandHandler: (command, args) => {
          if (command === FAKE_OMP_BIN && args[0] === "--version") {
            return { exitCode: 0, stdout: "omp 1.4.0\n", stderr: "" };
          }
          if (args[0] === "--version") {
            return { exitCode: 0, stdout: "agent-memory 0.1.0\n", stderr: "" };
          }
          if (args.includes("service")) {
            return { exitCode: 2, stdout: "", stderr: "Error: No such command 'service'.\n" };
          }
          if (args.includes("smoke")) {
            return { exitCode: 0, stdout: "9/9 checks passed\n", stderr: "" };
          }
          if (args.includes("spool")) {
            return {
              exitCode: 0,
              stdout: [
                "agent    | state    | files | lines | oldest",
                "---------+----------+-------+-------+-----------------",
                "oh-my-pi | pending  | 2     | 5     | 2027-01-01 01:00",
                "oh-my-pi | rejected | 1     | 3     | 2027-01-01 00:50",
                "(2 rows)",
              ].join("\n"),
              stderr: "",
            };
          }
          return { exitCode: 1, stdout: "", stderr: "unexpected" };
        },
      },
    );

    const cli = createTestCli(deps);
    const res = cli(["doctor"]);
    assert.equal(res.code, 0);
    assert.ok(!calls.some((c) => c.args.includes("sql")));
    assert.match(res.stdout, /\[WARN\] Background service:/);
    assert.match(res.stdout, /does not support `mem service`/);
    assert.match(
      res.stdout,
      /\[WARN\] Spool queue: 5 pending \(2 file\(s\)\), 3 rejected \(1 file\(s\)\)/,
    );
    assert.match(res.stdout, /fix: mem spool retry && mem ingest --spool/);
    assert.match(res.stdout, /\[WARN\] Legacy extension conflict:/);
    assert.match(res.stdout, /fix: mem extension uninstall/);
    assert.match(res.stdout, /Summary: 6 passed, 3 warnings, 0 failed/);
  });

  it("resolves mem from --mem, config.json, PATH, and ~/.local/bin/mem in precedence order", () => {
    const localBinMem = join(FAKE_HOME_DIR, ".local", "bin", "mem");
    const cfgMem = "/opt/mem-from-config";
    const flagMem = "/opt/mem-from-flag";

    // 1. Falls back to ~/.local/bin/mem when not on PATH and no config.json
    const localRes = createFakeDeps(
      {},
      {
        executables: { omp: FAKE_OMP_BIN, mem: undefined },
        executableFiles: new Set([FAKE_OMP_BIN, localBinMem]),
      },
    );
    const rLocal = runDoctor({}, localRes.deps);
    assert.equal(checkById(rLocal, "mem").status, "pass");
    assert.match(checkById(rLocal, "mem").detail, new RegExp(localBinMem));

    // 2. config.json overrides PATH and ~/.local/bin/mem
    const cfgRes = createFakeDeps(
      {},
      {
        installedCfg: {
          mem: cfgMem,
          home: "/custom/home",
          port: 9555,
          spoolOnly: false,
          sessionStart: { enabled: true, maxChars: 2400, maxItems: 12, timeoutMs: 1500 },
          perTurnRecall: {
            enabled: true,
            maxChars: 900,
            maxItems: 4,
            timeoutMs: 300,
            minScore: 0.1,
          },
          autoCapture: { enabled: true },
        },
        existsSet: new Set([join("/custom/home", "memory.duckdb"), join("/custom/home", "token")]),
        executableFiles: new Set([FAKE_OMP_BIN, FAKE_MEM_BIN, cfgMem, localBinMem]),
      },
    );
    const rCfg = runDoctor({}, cfgRes.deps);
    assert.equal(rCfg.targets.mem, cfgMem);
    assert.equal(rCfg.targets.home, "/custom/home");
    assert.equal(rCfg.targets.port, 9555);
    assert.ok(cfgRes.calls.some((c) => c.command === cfgMem && c.args.includes("/custom/home")));

    // 3. --mem flag overrides config.json
    const flagRes = createFakeDeps(
      {},
      {
        installedCfg: {
          mem: cfgMem,
          home: "/custom/home",
          port: 9555,
          spoolOnly: false,
          sessionStart: { enabled: true, maxChars: 2400, maxItems: 12, timeoutMs: 1500 },
          perTurnRecall: {
            enabled: true,
            maxChars: 900,
            maxItems: 4,
            timeoutMs: 300,
            minScore: 0.1,
          },
          autoCapture: { enabled: true },
        },
        executableFiles: new Set([FAKE_OMP_BIN, cfgMem, flagMem]),
      },
    );
    const rFlag = runDoctor({ mem: flagMem }, flagRes.deps);
    assert.equal(rFlag.targets.mem, flagMem);
  });

  it("reports fail with exact remediation commands for missing omp, mem, ledger, server, and extension", () => {
    const customExtDir = "/tmp/custom-omp-ext";
    const { deps } = createFakeDeps(
      {},
      {
        executables: { omp: undefined, mem: undefined },
        executableFiles: new Set(),
        existsSet: new Set(),
        statusResult: healthyStatus({
          ok: false,
          installed: false,
          target: join(customExtDir, MANAGED_EXTENSION_DIR_NAME),
          invalidReason: null,
        }),
      },
    );

    const cli = createTestCli(deps);
    const res = cli(["doctor", "--dir", customExtDir, "--home", "/tmp/my-home", "--port", "9777"]);
    assert.equal(res.code, 1);

    const json = JSON.parse(
      cli(["doctor", "--dir", customExtDir, "--home", "/tmp/my-home", "--port", "9777", "--json"])
        .stdout,
    ) as ReturnType<typeof runDoctor>;
    assert.equal(json.ok, false);
    assert.equal(checkById(json, "omp").status, "fail");
    assert.equal(checkById(json, "mem").status, "fail");
    assert.match(checkById(json, "mem").remediation ?? "", /uv tool install nucifraga/);
    assert.equal(checkById(json, "ledger").status, "fail");
    assert.equal(checkById(json, "ledger").remediation, "mem --home /tmp/my-home --port 9777 init");
    assert.equal(checkById(json, "duckdb_extensions").status, "warn");
    assert.equal(checkById(json, "service").status, "warn");
    assert.equal(checkById(json, "server").status, "warn");
    assert.equal(checkById(json, "spool").status, "warn");
    assert.equal(checkById(json, "corvus_extension").status, "fail");
    assert.equal(
      checkById(json, "corvus_extension").remediation,
      `corvus install --dir ${customExtDir}`,
    );
  });

  it("forwards --home, --port, and --dir flags in legacy_conflict remediation", () => {
    const customExtDir = "/tmp/custom-omp-ext";
    const legacyPath = join(customExtDir, LEGACY_EXTENSION_DIR_NAME);
    const { deps } = createFakeDeps(
      {},
      {
        statusResult: healthyStatus({
          target: join(customExtDir, MANAGED_EXTENSION_DIR_NAME),
          siblingConflict: legacyPath,
        }),
      },
    );

    const report = runDoctor({ dir: customExtDir, home: "/tmp/my-home", port: 9777 }, deps);
    const legacy = checkById(report, "legacy_conflict");
    assert.equal(legacy.status, "warn");
    assert.equal(
      legacy.remediation,
      `mem --home /tmp/my-home --port 9777 extension uninstall --dir ${customExtDir}`,
    );
  });

  it("handles unreachable server, stopped service, local duckdb extension cache, and modified extension files", () => {
    // Unreachable server + installed-but-stopped service + missing local cache -> warns with mem init
    const stopped = createFakeDeps(
      {},
      {
        commandHandler: (command, args) => {
          if (command === FAKE_OMP_BIN && args[0] === "--version") {
            return { exitCode: 0, stdout: "omp 1.4.0\n", stderr: "" };
          }
          if (args[0] === "--version") {
            return { exitCode: 0, stdout: "agent-memory 0.1.0\n", stderr: "" };
          }
          if (args.includes("service")) {
            return {
              exitCode: 0,
              stdout: healthyServiceJson({ installed: true, running: false, pid: null }),
              stderr: "",
            };
          }
          if (args.includes("smoke")) {
            return { exitCode: 1, stdout: "", stderr: "Connection refused" };
          }
          if (args.includes("spool")) {
            return { exitCode: 0, stdout: "spool is empty\n", stderr: "" };
          }
          return { exitCode: 1, stdout: "", stderr: "sql should not have been called" };
        },
        statusResult: healthyStatus({
          ok: false,
          files: { "index.ts": "modified", "config.json": "installed" },
        }),
      },
    );
    const rStopped = runDoctor({}, stopped.deps);
    assert.equal(rStopped.ok, false);
    assert.equal(checkById(rStopped, "service").status, "warn");
    assert.equal(checkById(rStopped, "service").remediation, "mem service start");
    assert.equal(checkById(rStopped, "server").status, "fail");
    assert.equal(checkById(rStopped, "server").remediation, "mem service start");
    assert.equal(checkById(rStopped, "duckdb_extensions").status, "warn");
    assert.match(checkById(rStopped, "duckdb_extensions").detail, /fts, quack/);
    assert.equal(checkById(rStopped, "duckdb_extensions").remediation, "mem init");
    assert.ok(!stopped.calls.some((c) => c.args.includes("sql")));
    assert.equal(checkById(rStopped, "corvus_extension").status, "fail");
    assert.match(checkById(rStopped, "corvus_extension").detail, /index\.ts: modified/);

    // Unreachable server + both extensions cached under ~/.duckdb/extensions -> pass
    const extRoot = join(FAKE_HOME_DIR, ".duckdb", "extensions");
    const verDir = join(extRoot, "v2.0.0");
    const platDir = join(verDir, "osx_arm64");
    const diskCached = createFakeDeps(
      {},
      {
        existsSet: new Set([
          join(FAKE_MEM_HOME, "memory.duckdb"),
          join(FAKE_MEM_HOME, "token"),
          extRoot,
        ]),
        dirEntries: {
          [extRoot]: [{ name: "v2.0.0", isDirectory: true }],
          [verDir]: [{ name: "osx_arm64", isDirectory: true }],
          [platDir]: [
            { name: "fts.duckdb_extension", isDirectory: false },
            { name: "quack.duckdb_extension", isDirectory: false },
          ],
        },
        commandHandler: (command, args) => {
          if (command === FAKE_OMP_BIN && args[0] === "--version") {
            return { exitCode: 0, stdout: "omp 1.4.0\n", stderr: "" };
          }
          if (args[0] === "--version") {
            return { exitCode: 0, stdout: "agent-memory 0.1.0\n", stderr: "" };
          }
          if (args.includes("service")) {
            return {
              exitCode: 0,
              stdout: healthyServiceJson({ installed: false, running: false }),
              stderr: "",
            };
          }
          if (args.includes("smoke")) {
            return { exitCode: 1, stdout: "", stderr: "Connection refused" };
          }
          if (args.includes("spool")) {
            return { exitCode: 0, stdout: "spool is empty\n", stderr: "" };
          }
          return { exitCode: 1, stdout: "", stderr: "unexpected" };
        },
      },
    );
    const rCached = runDoctor({}, diskCached.deps);
    assert.equal(checkById(rCached, "service").status, "warn");
    assert.equal(
      checkById(rCached, "service").remediation,
      "mem service install && mem service start",
    );
    assert.equal(checkById(rCached, "duckdb_extensions").status, "pass");
    assert.match(checkById(rCached, "duckdb_extensions").detail, /installed on disk/);
    assert.ok(!diskCached.calls.some((c) => c.args.includes("sql")));

    // Unreachable server + custom DUCKDB_EXTENSION_DIRECTORY with only fts -> warn naming quack
    const customExtRoot = "/tmp/custom-duckdb-ext";
    const partialCache = createFakeDeps(
      {},
      {
        env: { DUCKDB_EXTENSION_DIRECTORY: customExtRoot },
        existsSet: new Set([
          join(FAKE_MEM_HOME, "memory.duckdb"),
          join(FAKE_MEM_HOME, "token"),
          customExtRoot,
        ]),
        dirEntries: {
          [customExtRoot]: [{ name: "v2.0.0", isDirectory: true }],
          [join(customExtRoot, "v2.0.0")]: [{ name: "linux_amd64", isDirectory: true }],
          [join(customExtRoot, "v2.0.0", "linux_amd64")]: [
            { name: "fts.duckdb_extension", isDirectory: false },
          ],
        },
        commandHandler: (command, args) => {
          if (command === FAKE_OMP_BIN && args[0] === "--version") {
            return { exitCode: 0, stdout: "omp 1.4.0\n", stderr: "" };
          }
          if (args[0] === "--version") {
            return { exitCode: 0, stdout: "agent-memory 0.1.0\n", stderr: "" };
          }
          if (args.includes("service")) {
            return {
              exitCode: 0,
              stdout: healthyServiceJson({ installed: true, running: false }),
              stderr: "",
            };
          }
          if (args.includes("smoke")) {
            return { exitCode: 1, stdout: "", stderr: "Connection refused" };
          }
          if (args.includes("spool")) {
            return { exitCode: 0, stdout: "spool is empty\n", stderr: "" };
          }
          return { exitCode: 1, stdout: "", stderr: "unexpected" };
        },
      },
    );
    const rPartial = runDoctor({}, partialCache.deps);
    assert.equal(checkById(rPartial, "duckdb_extensions").status, "warn");
    assert.match(checkById(rPartial, "duckdb_extensions").detail, /quack/);
    assert.ok(!checkById(rPartial, "duckdb_extensions").detail.includes("fts, quack"));
    assert.equal(checkById(rPartial, "duckdb_extensions").remediation, "mem init");

    // Live server passes duckdb_extensions even when local cache directory is empty (and never calls sql)
    const liveNoCache = createFakeDeps();
    const rLive = runDoctor({}, liveNoCache.deps);
    assert.equal(checkById(rLive, "duckdb_extensions").status, "pass");
    assert.equal(
      checkById(rLive, "duckdb_extensions").detail,
      "fts and quack loaded (verified via live mem serve)",
    );
    assert.ok(!liveNoCache.calls.some((c) => c.args.includes("sql")));

    // Live server + both extensions cached on disk mentions both sources
    const liveWithCache = createFakeDeps(
      {},
      {
        existsSet: new Set([
          join(FAKE_MEM_HOME, "memory.duckdb"),
          join(FAKE_MEM_HOME, "token"),
          extRoot,
        ]),
        dirEntries: {
          [extRoot]: [{ name: "v2.0.0", isDirectory: true }],
          [verDir]: [{ name: "osx_arm64", isDirectory: true }],
          [platDir]: [
            { name: "fts.duckdb_extension", isDirectory: false },
            { name: "quack.duckdb_extension", isDirectory: false },
          ],
        },
      },
    );
    const rLiveCache = runDoctor({}, liveWithCache.deps);
    assert.equal(checkById(rLiveCache, "duckdb_extensions").status, "pass");
    assert.equal(
      checkById(rLiveCache, "duckdb_extensions").detail,
      "fts and quack loaded (verified via live mem serve and local cache)",
    );
    assert.ok(!liveWithCache.calls.some((c) => c.args.includes("sql")));
  });

  it("handles spool pending-only and rejected-only remediation and rejects unsupported CLI flags", () => {
    const pendingOnly = createFakeDeps(
      {},
      {
        commandHandler: (command, args) => {
          if (command === FAKE_OMP_BIN && args[0] === "--version") {
            return { exitCode: 0, stdout: "omp 1.4.0\n", stderr: "" };
          }
          if (args[0] === "--version") {
            return { exitCode: 0, stdout: "agent-memory 0.1.0\n", stderr: "" };
          }
          if (args.includes("service")) {
            return { exitCode: 0, stdout: healthyServiceJson(), stderr: "" };
          }
          if (args.includes("smoke")) {
            return { exitCode: 0, stdout: "9/9 checks passed\n", stderr: "" };
          }
          return {
            exitCode: 0,
            stdout: [
              "agent    | state   | files | lines | oldest",
              "---------+---------+-------+-------+-----------------",
              "oh-my-pi | pending | 1     | 2     | 2027-01-01 01:00",
              "(1 row)",
            ].join("\n"),
            stderr: "",
          };
        },
      },
    );
    const rPending = runDoctor({}, pendingOnly.deps);
    assert.equal(checkById(rPending, "spool").status, "warn");
    assert.equal(checkById(rPending, "spool").remediation, "mem ingest --spool");

    const rejectedOnly = createFakeDeps(
      {},
      {
        commandHandler: (command, args) => {
          if (command === FAKE_OMP_BIN && args[0] === "--version") {
            return { exitCode: 0, stdout: "omp 1.4.0\n", stderr: "" };
          }
          if (args[0] === "--version") {
            return { exitCode: 0, stdout: "agent-memory 0.1.0\n", stderr: "" };
          }
          if (args.includes("service")) {
            return { exitCode: 0, stdout: healthyServiceJson(), stderr: "" };
          }
          if (args.includes("smoke")) {
            return { exitCode: 0, stdout: "9/9 checks passed\n", stderr: "" };
          }
          return {
            exitCode: 0,
            stdout: [
              "agent    | state    | files | lines | oldest",
              "---------+----------+-------+-------+-----------------",
              "oh-my-pi | rejected | 1     | 4     | 2027-01-01 01:00",
              "(1 row)",
            ].join("\n"),
            stderr: "",
          };
        },
      },
    );
    const rRejected = runDoctor({}, rejectedOnly.deps);
    assert.equal(checkById(rRejected, "spool").status, "warn");
    assert.equal(checkById(rRejected, "spool").remediation, "mem spool retry");

    const cli = createTestCli(pendingOnly.deps);
    const bad = cli(["doctor", "--preset", "full"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /doctor accepts only/);
  });
});
