import { describe, expect, test } from "bun:test";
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
import { mustDefine } from "./helpers/fixtures.ts";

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
      return { exitCode: 0, stdout: "nucifraga 0.1.0\n", stderr: "" };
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
  return mustDefine(
    report.checks.find((c) => c.id === id),
    `check ${id}`,
  );
}

function makeUnreachableHandler(serviceOverrides: Record<string, unknown>) {
  return (command: string, args: string[]): CommandResult => {
    if (command === FAKE_OMP_BIN && args[0] === "--version") {
      return { exitCode: 0, stdout: "omp 1.4.0\n", stderr: "" };
    }
    if (args[0] === "--version") {
      return { exitCode: 0, stdout: "nucifraga 0.1.0\n", stderr: "" };
    }
    if (args.includes("service")) {
      return {
        exitCode: 0,
        stdout: healthyServiceJson(serviceOverrides),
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
  };
}

function makeSpoolHandler(spoolStdout: string) {
  return (command: string, args: string[]): CommandResult => {
    if (command === FAKE_OMP_BIN && args[0] === "--version") {
      return { exitCode: 0, stdout: "omp 1.4.0\n", stderr: "" };
    }
    if (args[0] === "--version") {
      return { exitCode: 0, stdout: "nucifraga 0.1.0\n", stderr: "" };
    }
    if (args.includes("service")) {
      return { exitCode: 0, stdout: healthyServiceJson(), stderr: "" };
    }
    if (args.includes("smoke")) {
      return { exitCode: 0, stdout: "9/9 checks passed\n", stderr: "" };
    }
    return { exitCode: 0, stdout: spoolStdout, stderr: "" };
  };
}

describe("corvus doctor", () => {
  describe("healthy setup", () => {
    test("passes all 9 checks in order for text and JSON output", () => {
      const { deps } = createFakeDeps();
      const report = runDoctor({}, deps);

      expect(report.ok).toBe(true);
      expect(report.summary).toEqual({ pass: 9, warn: 0, fail: 0 });
      expect(report.checks.map((c) => c.id)).toEqual([
        "omp",
        "mem",
        "ledger",
        "duckdb_extensions",
        "service",
        "server",
        "spool",
        "corvus_extension",
        "legacy_conflict",
      ]);
      expect.soft(checkById(report, "omp").detail).toMatch(/omp 1\.4\.0/);
      expect.soft(checkById(report, "mem").detail).toMatch(/nucifraga 0\.1\.0/);
      expect
        .soft(checkById(report, "duckdb_extensions").detail)
        .toMatch(/verified via live mem serve/);
      expect.soft(checkById(report, "service").detail).toMatch(/pid 12345/);
      expect.soft(checkById(report, "server").detail).toMatch(/9\/9 checks passed/);

      const cli = createTestCli(deps);
      const human = cli(["doctor"]);
      expect(human.code).toBe(0);
      expect.soft(human.stdout).toMatch(/Summary: 9 passed, 0 warnings, 0 failed/);
      expect.soft(human.stdout).not.toContain("fix:");

      const json = cli(["doctor", "--json"]);
      expect(json.code).toBe(0);
      const parsed = JSON.parse(json.stdout) as ReturnType<typeof runDoctor>;
      expect(parsed.ok).toBe(true);
      expect(parsed.checks).toHaveLength(9);
    });

    test("mentions live server and local cache when both present", () => {
      const extRoot = join(FAKE_HOME_DIR, ".duckdb", "extensions");
      const verDir = join(extRoot, "v2.0.0");
      const platDir = join(verDir, "osx_arm64");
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
      const report = runDoctor({}, liveWithCache.deps);
      expect(checkById(report, "duckdb_extensions").status).toBe("pass");
      expect(checkById(report, "duckdb_extensions").detail).toBe(
        "fts and quack loaded (verified via live mem serve and local cache)",
      );
      expect(liveWithCache.calls.some((c) => c.args.includes("sql"))).toBe(false);
    });

    test("passes duckdb_extensions on live server without local cache", () => {
      const liveNoCache = createFakeDeps();
      const report = runDoctor({}, liveNoCache.deps);
      expect(checkById(report, "duckdb_extensions").status).toBe("pass");
      expect(checkById(report, "duckdb_extensions").detail).toBe(
        "fts and quack loaded (verified via live mem serve)",
      );
      expect(liveNoCache.calls.some((c) => c.args.includes("sql"))).toBe(false);
    });
  });

  describe("warnings and remediation", () => {
    test("exits 0 with warnings and prints remediation commands", () => {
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
              return { exitCode: 0, stdout: "nucifraga 0.1.0\n", stderr: "" };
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
      expect(res.code).toBe(0);
      expect(calls.some((c) => c.args.includes("sql"))).toBe(false);
      expect.soft(res.stdout).toMatch(/\[WARN\] Background service:/);
      expect.soft(res.stdout).toMatch(/does not support `mem service`/);
      expect
        .soft(res.stdout)
        .toMatch(/\[WARN\] Spool queue: 5 pending \(2 file\(s\)\), 3 rejected \(1 file\(s\)\)/);
      expect.soft(res.stdout).toMatch(/fix: mem spool retry && mem ingest --spool/);
      expect.soft(res.stdout).toMatch(/\[WARN\] Legacy extension conflict:/);
      expect.soft(res.stdout).toMatch(/fix: mem extension uninstall/);
      expect.soft(res.stdout).toMatch(/Summary: 6 passed, 3 warnings, 0 failed/);
    });

    test("forwards flags in legacy_conflict remediation", () => {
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
      expect(legacy.status).toBe("warn");
      expect(legacy.remediation).toBe(
        `mem --home /tmp/my-home --port 9777 extension uninstall --dir ${customExtDir}`,
      );
    });

    test("suggests exact remediation for pending-only and rejected-only spools", () => {
      for (const { label, stdout, expected } of [
        {
          label: "pending-only spool",
          stdout: [
            "agent    | state   | files | lines | oldest",
            "---------+---------+-------+-------+-----------------",
            "oh-my-pi | pending | 1     | 2     | 2027-01-01 01:00",
            "(1 row)",
          ].join("\n"),
          expected: "mem ingest --spool",
        },
        {
          label: "rejected-only spool",
          stdout: [
            "agent    | state    | files | lines | oldest",
            "---------+----------+-------+-------+-----------------",
            "oh-my-pi | rejected | 1     | 4     | 2027-01-01 01:00",
            "(1 row)",
          ].join("\n"),
          expected: "mem spool retry",
        },
      ]) {
        const fake = createFakeDeps({}, { commandHandler: makeSpoolHandler(stdout) });
        const report = runDoctor({}, fake.deps);
        expect(checkById(report, "spool").status, label).toBe("warn");
        expect(checkById(report, "spool").remediation, label).toBe(expected);
      }
    });
  });

  describe("mem binary precedence", () => {
    test("falls back to ~/.local/bin/mem when absent from PATH", () => {
      const localBinMem = join(FAKE_HOME_DIR, ".local", "bin", "mem");
      const localRes = createFakeDeps(
        {},
        {
          executables: { omp: FAKE_OMP_BIN, mem: undefined },
          executableFiles: new Set([FAKE_OMP_BIN, localBinMem]),
        },
      );
      const rLocal = runDoctor({}, localRes.deps);
      expect(checkById(rLocal, "mem").status).toBe("pass");
      expect(checkById(rLocal, "mem").detail).toMatch(new RegExp(localBinMem));
    });

    test("prefers config.json over PATH and --mem over config.json", () => {
      const localBinMem = join(FAKE_HOME_DIR, ".local", "bin", "mem");
      const cfgMem = "/opt/mem-from-config";
      const flagMem = "/opt/mem-from-flag";
      const installedCfg: InstalledConfigValues = {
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
      };

      const cfgRes = createFakeDeps(
        {},
        {
          installedCfg,
          existsSet: new Set([
            join("/custom/home", "memory.duckdb"),
            join("/custom/home", "token"),
          ]),
          executableFiles: new Set([FAKE_OMP_BIN, FAKE_MEM_BIN, cfgMem, localBinMem]),
        },
      );
      const rCfg = runDoctor({}, cfgRes.deps);
      expect(rCfg.targets.mem).toBe(cfgMem);
      expect(rCfg.targets.home).toBe("/custom/home");
      expect(rCfg.targets.port).toBe(9555);
      expect(
        cfgRes.calls.some((c) => c.command === cfgMem && c.args.includes("/custom/home")),
      ).toBe(true);

      const flagRes = createFakeDeps(
        {},
        {
          installedCfg,
          executableFiles: new Set([FAKE_OMP_BIN, cfgMem, flagMem]),
        },
      );
      const rFlag = runDoctor({ mem: flagMem }, flagRes.deps);
      expect(rFlag.targets.mem).toBe(flagMem);
    });
  });

  describe("degraded states", () => {
    test("reports fail remediation for missing core prerequisites", () => {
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
      const res = cli([
        "doctor",
        "--dir",
        customExtDir,
        "--home",
        "/tmp/my-home",
        "--port",
        "9777",
      ]);
      expect(res.code).toBe(1);

      const json = JSON.parse(
        cli(["doctor", "--dir", customExtDir, "--home", "/tmp/my-home", "--port", "9777", "--json"])
          .stdout,
      ) as ReturnType<typeof runDoctor>;
      expect(json.ok).toBe(false);
      expect.soft(checkById(json, "omp").status).toBe("fail");
      expect.soft(checkById(json, "mem").status).toBe("fail");
      expect.soft(checkById(json, "mem").remediation ?? "").toMatch(/uv tool install nucifraga/);
      expect.soft(checkById(json, "ledger").status).toBe("fail");
      expect
        .soft(checkById(json, "ledger").remediation)
        .toBe("mem --home /tmp/my-home --port 9777 init");
      expect.soft(checkById(json, "duckdb_extensions").status).toBe("warn");
      expect.soft(checkById(json, "service").status).toBe("warn");
      expect.soft(checkById(json, "server").status).toBe("warn");
      expect.soft(checkById(json, "spool").status).toBe("warn");
      expect.soft(checkById(json, "corvus_extension").status).toBe("fail");
      expect
        .soft(checkById(json, "corvus_extension").remediation)
        .toBe(`corvus install --dir ${customExtDir}`);
    });

    test("handles unreachable server and stopped service", () => {
      const stopped = createFakeDeps(
        {},
        {
          commandHandler: makeUnreachableHandler({ installed: true, running: false, pid: null }),
        },
      );
      const report = runDoctor({}, stopped.deps);
      expect(report.ok).toBe(false);
      expect.soft(checkById(report, "service").status).toBe("warn");
      expect.soft(checkById(report, "service").remediation).toBe("mem service start");
      expect.soft(checkById(report, "server").status).toBe("fail");
      expect.soft(checkById(report, "server").remediation).toBe("mem service start");
      expect.soft(checkById(report, "duckdb_extensions").status).toBe("warn");
      expect.soft(checkById(report, "duckdb_extensions").detail).toMatch(/fts, quack/);
      expect.soft(checkById(report, "duckdb_extensions").remediation).toBe("mem init");
      expect(stopped.calls.some((c) => c.args.includes("sql"))).toBe(false);
    });

    test("reports modified extension files as failing", () => {
      const modified = createFakeDeps(
        {},
        {
          statusResult: healthyStatus({
            ok: false,
            files: { "index.ts": "modified", "config.json": "installed" },
          }),
        },
      );
      const report = runDoctor({}, modified.deps);
      expect(report.ok).toBe(false);
      expect(checkById(report, "corvus_extension").status).toBe("fail");
      expect(checkById(report, "corvus_extension").detail).toMatch(/index\.ts: modified/);
    });

    test("uses local duckdb extension cache when server is down", () => {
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
          commandHandler: makeUnreachableHandler({ installed: false, running: false }),
        },
      );
      const report = runDoctor({}, diskCached.deps);
      expect.soft(checkById(report, "service").status).toBe("warn");
      expect
        .soft(checkById(report, "service").remediation)
        .toBe("mem service install && mem service start");
      expect.soft(checkById(report, "duckdb_extensions").status).toBe("pass");
      expect.soft(checkById(report, "duckdb_extensions").detail).toMatch(/installed on disk/);
      expect(diskCached.calls.some((c) => c.args.includes("sql"))).toBe(false);
    });

    test("warns naming missing quack in custom extension dir", () => {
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
          commandHandler: makeUnreachableHandler({ installed: true, running: false }),
        },
      );
      const report = runDoctor({}, partialCache.deps);
      expect(checkById(report, "duckdb_extensions").status).toBe("warn");
      expect(checkById(report, "duckdb_extensions").detail).toMatch(/quack/);
      expect(checkById(report, "duckdb_extensions").detail).not.toContain("fts, quack");
      expect(checkById(report, "duckdb_extensions").remediation).toBe("mem init");
    });

    test("rejects unsupported CLI flags", () => {
      const { deps } = createFakeDeps();
      const cli = createTestCli(deps);
      const bad = cli(["doctor", "--preset", "full"]);
      expect(bad.code).toBe(1);
      expect(bad.stderr).toMatch(/doctor accepts only/);
    });
  });
});
