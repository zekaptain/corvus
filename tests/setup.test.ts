import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import type { CommandResult, DoctorReport } from "../src/cli/doctor.ts";
import { runCli, runCliAsync } from "../src/cli/index.ts";
import type { InstallOptions, InstallResult } from "../src/cli/installer.ts";
import { type SetupDeps, runSetup } from "../src/cli/setup.ts";
import { type UiCommandResult, createSetupUI } from "../src/cli/ui.ts";
import { LEGACY_EXTENSION_DIR_NAME, MANAGED_EXTENSION_DIR_NAME } from "../src/constants.ts";

const FAKE_HOME = "/fake/home";
const FAKE_EXT_DIR = "/fake/home/.omp/agent/extensions";
const FAKE_LEGACY_DIR = join(FAKE_EXT_DIR, LEGACY_EXTENSION_DIR_NAME);
const FAKE_MEM_HOME = "/fake/home/.agent-memory";
const FAKE_OMP = "/usr/local/bin/omp";
const FAKE_UV = "/fake/home/.local/bin/uv";
const FAKE_MEM = "/fake/home/.local/bin/mem";
const FAKE_GUM = "/opt/homebrew/bin/gum";

function okDoctor(mem: string | null = FAKE_MEM): DoctorReport {
  return {
    ok: true,
    summary: { pass: 9, warn: 0, fail: 0 },
    targets: {
      extensionsDir: FAKE_EXT_DIR,
      extensionTarget: join(FAKE_EXT_DIR, MANAGED_EXTENSION_DIR_NAME),
      mem,
      home: FAKE_MEM_HOME,
      port: 9494,
    },
    checks: [],
  };
}

function makeInstallResult(
  opts: InstallOptions,
  action: InstallResult["action"] = "installed",
): InstallResult {
  const preset = opts.preset ?? "capture-only";
  const allOn = preset === "full";
  return {
    target: join(opts.dir ?? FAKE_EXT_DIR, MANAGED_EXTENSION_DIR_NAME),
    action,
    command: `${opts.mem ?? FAKE_MEM} --home ${opts.home ?? FAKE_MEM_HOME} --port ${opts.port ?? 9494} records`,
    sessionStart: {
      enabled: opts.sessionStartInjection ?? allOn,
      maxChars: opts.sessionStartMaxChars ?? 2400,
      maxItems: opts.sessionStartMaxItems ?? 12,
      timeoutMs: opts.sessionStartTimeoutMs ?? 1500,
    },
    perTurnRecall: {
      enabled: opts.perTurnRecall ?? allOn,
      maxChars: opts.perTurnRecallMaxChars ?? 900,
      maxItems: opts.perTurnRecallMaxItems ?? 4,
      timeoutMs: opts.perTurnRecallTimeoutMs ?? 300,
    },
    autoCapture: {
      enabled: opts.autoCapture ?? allOn,
    },
    otherExtensionsCount: 0,
    siblingConflict: null,
    warnings: [],
  };
}

interface FakeSetupState {
  hasOmp: boolean;
  hasUv: boolean;
  hasMemOnPath: boolean;
  hasMemLocal: boolean;
  hasMemHomebrew: boolean;
  hasLedger: boolean;
  serviceSupported: boolean;
  serviceInstalled: boolean;
  serviceRunning: boolean;
  smokeFailCount: number;
  smokeAlwaysFail: boolean;
  legacyState: "absent" | "unmodified" | "differs-config" | "modified" | "foreign" | "symlink";
  installAction: InstallResult["action"];
  isTTY: boolean;
  yes: boolean;
  confirmAnswers: boolean[];
  hasGum: boolean;
}

function createHarness(initial: Partial<FakeSetupState> = {}) {
  const state: FakeSetupState = {
    hasOmp: true,
    hasUv: false,
    hasMemOnPath: false,
    hasMemLocal: false,
    hasMemHomebrew: false,
    hasLedger: false,
    serviceSupported: true,
    serviceInstalled: false,
    serviceRunning: false,
    smokeFailCount: 0,
    smokeAlwaysFail: false,
    legacyState: "absent",
    installAction: "installed",
    isTTY: true,
    yes: false,
    confirmAnswers: [],
    hasGum: false,
    ...initial,
  };

  const calls: string[] = [];
  const shellCalls: string[] = [];
  const installCalls: InstallOptions[] = [];
  const sleepCalls: number[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const prompts: string[] = [];
  let smokeCalls = 0;

  const ui = createSetupUI({
    isTTY: state.isTTY,
    yes: state.yes,
    findExecutable: (cmd) => (cmd === "gum" && state.hasGum ? FAKE_GUM : undefined),
    runGumCapture: (_gum, args): UiCommandResult => {
      calls.push(`gum:${args.join(" ")}`);
      if (args[0] === "style") {
        return { exitCode: 0, stdout: `${args[args.length - 1]}\n`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    runGumInteractive: (_gum, args): UiCommandResult => {
      calls.push(`gum-int:${args.join(" ")}`);
      if (args[0] === "confirm") {
        const answer = state.confirmAnswers.shift() ?? true;
        return { exitCode: answer ? 0 : 1, stdout: "", stderr: "" };
      }
      if (args[0] === "spin") {
        const sep = args.indexOf("--");
        const cmd = args[sep + 1];
        const cmdArgs = args.slice(sep + 2);
        const res = runCommand(cmd, cmdArgs);
        return res;
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    promptLine: async (question) => {
      prompts.push(question);
      const answer = state.confirmAnswers.shift() ?? true;
      return answer ? "y" : "n";
    },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });

  const runShellCommand = (script: string): CommandResult => {
    shellCalls.push(script);
    if (script.includes("astral.sh/uv")) {
      state.hasUv = true;
      return { exitCode: 0, stdout: "installed uv\n", stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: "unexpected shell script" };
  };

  const runCommand = (command: string, args: string[]): CommandResult => {
    if (command === "sh" && args[0] === "-c") {
      return runShellCommand(args[1]);
    }
    calls.push(`${command} ${args.join(" ")}`);
    if (command === FAKE_OMP && args[0] === "--version") {
      return { exitCode: 0, stdout: "omp 1.4.0\n", stderr: "" };
    }
    if (
      command === FAKE_UV &&
      args[0] === "tool" &&
      args[1] === "install" &&
      args[2] === "agent-memory"
    ) {
      state.hasMemLocal = true;
      return { exitCode: 0, stdout: "Installed agent-memory\n", stderr: "" };
    }
    if (args[0] === "--version") {
      return { exitCode: 0, stdout: "agent-memory 0.1.0\n", stderr: "" };
    }
    if (args.includes("init")) {
      state.hasLedger = true;
      return { exitCode: 0, stdout: "initialized\n", stderr: "" };
    }
    if (args.includes("service") && args.includes("status")) {
      if (!state.serviceSupported) {
        return { exitCode: 2, stdout: "", stderr: "Error: No such command 'service'.\n" };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          platform: "linux",
          manager: "systemd",
          label: "agent-memory.service",
          unit_path: "/fake/home/.config/systemd/user/agent-memory.service",
          installed: state.serviceInstalled,
          running: state.serviceRunning,
          pid: state.serviceRunning ? 4321 : null,
          mem: FAKE_MEM,
          home: FAKE_MEM_HOME,
          port: 9494,
          log_path: "/fake/home/.agent-memory/serve.log",
        }),
        stderr: "",
      };
    }
    if (args.includes("service") && args.includes("install")) {
      state.serviceInstalled = true;
      return { exitCode: 0, stdout: "installed service\n", stderr: "" };
    }
    if (args.includes("service") && args.includes("start")) {
      state.serviceRunning = true;
      return { exitCode: 0, stdout: "started service\n", stderr: "" };
    }
    if (args.includes("smoke") && args.includes("--live")) {
      smokeCalls += 1;
      if (state.smokeAlwaysFail || smokeCalls <= state.smokeFailCount) {
        return { exitCode: 1, stdout: "", stderr: "Connection refused" };
      }
      return { exitCode: 0, stdout: "9/9 checks passed\n", stderr: "" };
    }
    if (args.includes("extension") && args.includes("status")) {
      if (state.legacyState === "unmodified") {
        return {
          exitCode: 0,
          stdout: [
            FAKE_LEGACY_DIR,
            "  index.ts     installed",
            "  mapper.ts    installed",
            "  sink.ts      installed",
            "  config.json  installed",
          ].join("\n"),
          stderr: "",
        };
      }
      if (state.legacyState === "differs-config") {
        return {
          exitCode: 1,
          stdout: [
            FAKE_LEGACY_DIR,
            "  index.ts     installed",
            "  mapper.ts    installed",
            "  sink.ts      installed",
            "  config.json  differs",
          ].join("\n"),
          stderr: "",
        };
      }
      return {
        exitCode: 1,
        stdout: [
          FAKE_LEGACY_DIR,
          "  index.ts     out of date",
          "  mapper.ts    installed",
          "  sink.ts      installed",
          "  config.json  installed",
        ].join("\n"),
        stderr: "",
      };
    }
    if (args.includes("extension") && args.includes("uninstall")) {
      state.legacyState = "absent";
      return {
        exitCode: 0,
        stdout: `removed omp capture extension from ${FAKE_LEGACY_DIR}\n`,
        stderr: "",
      };
    }
    return { exitCode: 1, stdout: "", stderr: `unexpected command: ${command} ${args.join(" ")}` };
  };

  const deps: SetupDeps = {
    runCommand,
    runShellCommand,
    findExecutable: (cmd) => {
      if (cmd === "omp") return state.hasOmp ? FAKE_OMP : undefined;
      if (cmd === "uv") return state.hasUv ? FAKE_UV : undefined;
      if (cmd === "mem") return state.hasMemOnPath ? "/usr/local/bin/mem" : undefined;
      if (cmd === "gum") return state.hasGum ? FAKE_GUM : undefined;
      return undefined;
    },
    isExecutable: (filePath) => {
      if (filePath === FAKE_UV) return state.hasUv;
      if (filePath === FAKE_MEM) return state.hasMemLocal;
      if (filePath === "/opt/homebrew/bin/mem") return state.hasMemHomebrew;
      if (filePath === "/usr/local/bin/mem") return state.hasMemOnPath;
      return false;
    },
    exists: (filePath) => {
      if (filePath === join(FAKE_MEM_HOME, "memory.duckdb")) return state.hasLedger;
      if (filePath === FAKE_LEGACY_DIR) return state.legacyState !== "absent";
      if (filePath === join(FAKE_LEGACY_DIR, "config.json")) {
        return state.legacyState !== "absent" && state.legacyState !== "symlink";
      }
      return false;
    },
    isDirectory: (filePath) => {
      if (filePath === FAKE_LEGACY_DIR) {
        return state.legacyState !== "absent" && state.legacyState !== "symlink";
      }
      return false;
    },
    isSymlink: (filePath) => filePath === FAKE_LEGACY_DIR && state.legacyState === "symlink",
    readdir: (dirPath) => {
      if (dirPath === FAKE_LEGACY_DIR) {
        return state.legacyState === "foreign"
          ? ["index.ts", "mapper.ts", "sink.ts", "config.json", "notes.txt"]
          : ["index.ts", "mapper.ts", "sink.ts", "config.json"];
      }
      return [];
    },
    readFile: (filePath) => {
      if (filePath === join(FAKE_LEGACY_DIR, "config.json")) {
        return JSON.stringify({
          managed_by: state.legacyState === "foreign" ? "other" : "agent-memory",
        });
      }
      return "";
    },
    readInstalledConfig: () => null,
    install: (opts) => {
      installCalls.push(opts);
      return makeInstallResult(opts, state.installAction);
    },
    runDoctor: () => okDoctor(),
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
    env: {},
    homedir: () => FAKE_HOME,
    isTTY: state.isTTY,
    ui,
  };

  return { state, deps, calls, shellCalls, installCalls, sleepCalls, prompts, out, err };
}

describe("corvus setup", () => {
  it("completes a fresh 6-step setup with --yes (uv bootstrap, mem install, init, service, legacy cleanup, preset full)", async () => {
    const h = createHarness({
      yes: true,
      legacyState: "unmodified",
      smokeFailCount: 2,
    });

    const result = await runSetup({ yes: true, dir: FAKE_EXT_DIR }, h.deps);
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.preset, "full");
    assert.equal(result.mem, FAKE_MEM);
    assert.equal(h.shellCalls.length, 1);
    assert.match(h.shellCalls[0], /astral\.sh\/uv\/install\.sh/);
    assert.ok(h.calls.some((c) => c.includes("uv tool install agent-memory")));
    assert.ok(h.calls.some((c) => c.includes("init")));
    assert.ok(h.calls.some((c) => c.includes("service install")));
    assert.ok(h.calls.some((c) => c.includes("service start")));
    assert.deepEqual(h.sleepCalls, [500, 500]);
    assert.ok(h.calls.some((c) => c.includes(`extension uninstall --dir ${FAKE_EXT_DIR}`)));
    assert.equal(h.installCalls.length, 1);
    assert.equal(h.installCalls[0].preset, "full");
    assert.equal(h.installCalls[0].mem, FAKE_MEM);
    assert.equal(h.prompts.length, 0);
  });

  it("is idempotent on an already-configured machine", async () => {
    const h = createHarness({
      yes: true,
      hasMemOnPath: true,
      hasLedger: true,
      serviceInstalled: true,
      serviceRunning: true,
      legacyState: "absent",
      installAction: "unchanged",
    });

    const result = await runSetup({ yes: true, dir: FAKE_EXT_DIR }, h.deps);
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(h.shellCalls.length, 0);
    assert.ok(!h.calls.some((c) => c.includes("tool install")));
    assert.ok(!h.calls.some((c) => c.includes(" init")));
    assert.ok(!h.calls.some((c) => c.includes("service install")));
    assert.ok(!h.calls.some((c) => c.includes("service start")));
    assert.ok(!h.calls.some((c) => c.includes("extension uninstall")));
    assert.equal(result.steps.find((s) => s.id === "ledger")?.status, "skipped");
    assert.equal(result.steps.find((s) => s.id === "service")?.status, "ok");
    assert.equal(result.steps.find((s) => s.id === "install")?.status, "ok");
  });

  it("fails cleanly before making any changes when omp is missing", async () => {
    const h = createHarness({ hasOmp: false, yes: true });
    const result = await runSetup({ yes: true, dir: FAKE_EXT_DIR }, h.deps);
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.steps.length, 1);
    assert.equal(result.steps[0].id, "omp");
    assert.match(h.err.join("\n"), /omp executable not found/);
    assert.match(h.out.join("\n"), /https:\/\/omp\.sh/);
    assert.equal(h.shellCalls.length, 0);
    assert.equal(h.installCalls.length, 0);
  });

  it("exits cleanly with manual instructions when user declines uv or mem install", async () => {
    const declineUv = createHarness({
      isTTY: true,
      yes: false,
      confirmAnswers: [false],
    });
    const rUv = await runSetup({ dir: FAKE_EXT_DIR }, declineUv.deps);
    assert.equal(rUv.exitCode, 0);
    assert.equal(declineUv.shellCalls.length, 0);
    assert.match(declineUv.out.join("\n"), /astral\.sh\/uv\/install\.sh/);
    assert.match(declineUv.out.join("\n"), /uv tool install agent-memory/);

    const declineMem = createHarness({
      isTTY: true,
      yes: false,
      hasUv: true,
      confirmAnswers: [false],
    });
    const rMem = await runSetup({ dir: FAKE_EXT_DIR }, declineMem.deps);
    assert.equal(rMem.exitCode, 0);
    assert.ok(!declineMem.calls.some((c) => c.includes("tool install")));
    assert.match(declineMem.out.join("\n"), /uv tool install agent-memory/);

    // Non-TTY without --yes refuses to mutate and exits non-zero
    const nonTty = createHarness({
      isTTY: false,
      yes: false,
      hasUv: false,
    });
    const rNonTty = await runSetup({ dir: FAKE_EXT_DIR }, nonTty.deps);
    assert.equal(rNonTty.exitCode, 1);
    assert.equal(nonTty.shellCalls.length, 0);
  });

  it("supports --dry-run without running mutating commands or installing", async () => {
    const h = createHarness({
      hasMemHomebrew: false,
      legacyState: "absent",
    });
    const result = await runSetup({ dryRun: true, dir: FAKE_EXT_DIR }, h.deps);
    assert.equal(result.ok, true);
    assert.equal(result.dryRun, true);
    assert.equal(h.shellCalls.length, 0);
    assert.equal(h.installCalls.length, 0);
    assert.ok(!h.calls.some((c) => c.includes("service install") || c.includes(" init")));
    assert.match(h.out.join("\n"), /\[dry-run\]/);
  });

  it("handles unmodified, config-differs, modified, foreign, and symlink legacy siblings safely", async () => {
    // config.json differs only (source files byte-identical) -> allowed to remove
    const differs = createHarness({
      yes: true,
      hasMemOnPath: true,
      hasLedger: true,
      serviceInstalled: true,
      serviceRunning: true,
      legacyState: "differs-config",
    });
    const rDiff = await runSetup({ yes: true, dir: FAKE_EXT_DIR }, differs.deps);
    assert.equal(rDiff.ok, true);
    assert.ok(differs.calls.some((c) => c.includes("extension uninstall")));

    // modified source file -> REFUSE removal even with --yes
    for (const badState of ["modified", "foreign", "symlink"] as const) {
      const h = createHarness({
        yes: true,
        hasMemOnPath: true,
        hasLedger: true,
        serviceInstalled: true,
        serviceRunning: true,
        legacyState: badState,
      });
      const res = await runSetup({ yes: true, dir: FAKE_EXT_DIR }, h.deps);
      assert.equal(res.ok, true);
      assert.equal(res.steps.find((s) => s.id === "legacy_conflict")?.status, "warn");
      assert.ok(!h.calls.some((c) => c.includes("extension uninstall")), `removed ${badState}`);
      assert.match(h.err.join("\n"), /Refusing to automatically remove/);
    }
  });

  it("gracefully handles older mem builds without `mem service` and Homebrew mem fallback", async () => {
    const h = createHarness({
      yes: true,
      hasMemHomebrew: true,
      hasLedger: true,
      serviceSupported: false,
      smokeAlwaysFail: true,
    });
    const res = await runSetup({ yes: true, dir: FAKE_EXT_DIR }, h.deps);
    assert.equal(res.ok, true);
    assert.equal(res.mem, "/opt/homebrew/bin/mem");
    assert.equal(res.steps.find((s) => s.id === "service")?.status, "warn");
    assert.match(h.err.join("\n"), /does not support `mem service`/);
  });

  it("uses gum progressively when interactive and falls back cleanly otherwise", async () => {
    const gumHarness = createHarness({
      hasGum: true,
      isTTY: true,
      yes: false,
      hasMemLocal: true,
      hasLedger: false,
      serviceInstalled: false,
      serviceRunning: false,
      legacyState: "unmodified",
      confirmAnswers: [true],
    });
    const rGum = await runSetup({ dir: FAKE_EXT_DIR }, gumHarness.deps);
    assert.equal(rGum.ok, true);
    assert.equal(gumHarness.deps.ui?.useGum, true);
    assert.ok(gumHarness.calls.some((c) => c.startsWith("gum:style")));
    assert.ok(gumHarness.calls.some((c) => c.startsWith("gum-int:confirm")));
    assert.ok(gumHarness.calls.some((c) => c.startsWith("gum-int:spin")));

    // With --yes, gum is bypassed even when installed on a TTY
    const yesUi = createSetupUI({
      isTTY: true,
      yes: true,
      findExecutable: () => FAKE_GUM,
      runGumCapture: () => {
        throw new Error("should not call gum when --yes is set");
      },
      runGumInteractive: () => {
        throw new Error("should not call gum when --yes is set");
      },
      promptLine: async () => {
        throw new Error("should not prompt when --yes is set");
      },
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(yesUi.useGum, false);
    assert.equal(await yesUi.confirm("proceed?", false), true);
  });

  it("supports preset and order-independent flag overrides through runCliAsync and validates flags", async () => {
    const h = createHarness({
      yes: true,
      hasMemOnPath: true,
      hasLedger: true,
      serviceInstalled: true,
      serviceRunning: true,
    });
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    };

    const code = await runCliAsync(
      [
        "setup",
        "-y",
        "--no-auto-capture",
        "--preset",
        "capture-only",
        "--per-turn-recall",
        "--dir",
        FAKE_EXT_DIR,
      ],
      io,
      { setupDeps: h.deps },
    );
    assert.equal(code, 0, err.join("\n"));
    assert.equal(h.installCalls[0].preset, "capture-only");
    assert.equal(h.installCalls[0].perTurnRecall, true);
    assert.equal(h.installCalls[0].autoCapture, false);

    // Invalid flag combinations
    assert.equal(await runCliAsync(["setup", "--json"], io, { setupDeps: h.deps }), 1);
    assert.equal(await runCliAsync(["setup", "--preset", "nope"], io, { setupDeps: h.deps }), 1);
    assert.equal(runCli(["setup"], io), 1);
    assert.equal(runCli(["install", "--yes", "--dir", FAKE_EXT_DIR], io), 1);
    assert.equal(runCli(["status", "--dry-run", "--dir", FAKE_EXT_DIR], io), 1);
    assert.equal(runCli(["doctor", "--yes"], io), 1);
  });
});
