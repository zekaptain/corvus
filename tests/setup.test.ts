import { describe, expect, test } from "bun:test";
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
        return runCommand(cmd, cmdArgs);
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
  describe("happy path and idempotency", () => {
    test("completes fresh 6-step setup with --yes", async () => {
      const h = createHarness({
        yes: true,
        legacyState: "unmodified",
        smokeFailCount: 2,
      });

      const result = await runSetup({ yes: true, dir: FAKE_EXT_DIR }, h.deps);
      expect(result.ok).toBe(true);
      expect(result.exitCode).toBe(0);
      expect(result.preset).toBe("full");
      expect(result.mem).toBe(FAKE_MEM);
      expect(h.shellCalls).toHaveLength(1);
      expect(h.shellCalls[0]).toMatch(/astral\.sh\/uv\/install\.sh/);
      expect(h.calls.some((c) => c.includes("uv tool install agent-memory"))).toBe(true);
      expect(h.calls.some((c) => c.includes("init"))).toBe(true);
      expect(h.calls.some((c) => c.includes("service install"))).toBe(true);
      expect(h.calls.some((c) => c.includes("service start"))).toBe(true);
      expect(h.sleepCalls).toEqual([500, 500]);
      expect(h.calls.some((c) => c.includes(`extension uninstall --dir ${FAKE_EXT_DIR}`))).toBe(
        true,
      );
      expect(h.installCalls).toHaveLength(1);
      expect(h.installCalls[0].preset).toBe("full");
      expect(h.installCalls[0].mem).toBe(FAKE_MEM);
      expect(h.prompts).toHaveLength(0);
    });

    test("is idempotent on an already-configured machine", async () => {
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
      expect(result.ok).toBe(true);
      expect(result.exitCode).toBe(0);
      expect(h.shellCalls).toHaveLength(0);
      expect(h.calls.some((c) => c.includes("tool install"))).toBe(false);
      expect(h.calls.some((c) => c.includes(" init"))).toBe(false);
      expect(h.calls.some((c) => c.includes("service install"))).toBe(false);
      expect(h.calls.some((c) => c.includes("service start"))).toBe(false);
      expect(h.calls.some((c) => c.includes("extension uninstall"))).toBe(false);
      expect(result.steps.find((s) => s.id === "ledger")?.status).toBe("skipped");
      expect(result.steps.find((s) => s.id === "service")?.status).toBe("ok");
      expect(result.steps.find((s) => s.id === "install")?.status).toBe("ok");
    });

    test("supports --dry-run without running mutating commands", async () => {
      const h = createHarness({
        hasMemHomebrew: false,
        legacyState: "absent",
      });
      const result = await runSetup({ dryRun: true, dir: FAKE_EXT_DIR }, h.deps);
      expect(result.ok).toBe(true);
      expect(result.dryRun).toBe(true);
      expect(h.shellCalls).toHaveLength(0);
      expect(h.installCalls).toHaveLength(0);
      expect(h.calls.some((c) => c.includes("service install") || c.includes(" init"))).toBe(false);
      expect(h.out.join("\n")).toMatch(/\[dry-run\]/);
    });

    test("handles older mem without service and Homebrew fallback", async () => {
      const h = createHarness({
        yes: true,
        hasMemHomebrew: true,
        hasLedger: true,
        serviceSupported: false,
        smokeAlwaysFail: true,
      });
      const res = await runSetup({ yes: true, dir: FAKE_EXT_DIR }, h.deps);
      expect(res.ok).toBe(true);
      expect(res.mem).toBe("/opt/homebrew/bin/mem");
      expect(res.steps.find((s) => s.id === "service")?.status).toBe("warn");
      expect(h.err.join("\n")).toMatch(/does not support `mem service`/);
    });
  });

  describe("prompts and UI", () => {
    test("fails cleanly before changes when omp is missing", async () => {
      const h = createHarness({ hasOmp: false, yes: true });
      const result = await runSetup({ yes: true, dir: FAKE_EXT_DIR }, h.deps);
      expect(result.ok).toBe(false);
      expect(result.exitCode).toBe(1);
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0].id).toBe("omp");
      expect(h.err.join("\n")).toMatch(/omp executable not found/);
      expect(h.out.join("\n")).toMatch(/https:\/\/omp\.sh/);
      expect(h.shellCalls).toHaveLength(0);
      expect(h.installCalls).toHaveLength(0);
    });

    test("exits with manual steps when user declines uv or mem", async () => {
      const declineUv = createHarness({
        isTTY: true,
        yes: false,
        confirmAnswers: [false],
      });
      const rUv = await runSetup({ dir: FAKE_EXT_DIR }, declineUv.deps);
      expect(rUv.exitCode).toBe(0);
      expect(declineUv.shellCalls).toHaveLength(0);
      expect(declineUv.out.join("\n")).toMatch(/astral\.sh\/uv\/install\.sh/);
      expect(declineUv.out.join("\n")).toMatch(/uv tool install agent-memory/);

      const declineMem = createHarness({
        isTTY: true,
        yes: false,
        hasUv: true,
        confirmAnswers: [false],
      });
      const rMem = await runSetup({ dir: FAKE_EXT_DIR }, declineMem.deps);
      expect(rMem.exitCode).toBe(0);
      expect(declineMem.calls.some((c) => c.includes("tool install"))).toBe(false);
      expect(declineMem.out.join("\n")).toMatch(/uv tool install agent-memory/);

      const nonTty = createHarness({
        isTTY: false,
        yes: false,
        hasUv: false,
      });
      const rNonTty = await runSetup({ dir: FAKE_EXT_DIR }, nonTty.deps);
      expect(rNonTty.exitCode).toBe(1);
      expect(nonTty.shellCalls).toHaveLength(0);
    });

    test("uses gum when interactive and skips it with --yes", async () => {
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
      expect(rGum.ok).toBe(true);
      expect(gumHarness.deps.ui?.useGum).toBe(true);
      expect(gumHarness.calls.some((c) => c.startsWith("gum:style"))).toBe(true);
      expect(gumHarness.calls.some((c) => c.startsWith("gum-int:confirm"))).toBe(true);
      expect(gumHarness.calls.some((c) => c.startsWith("gum-int:spin"))).toBe(true);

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
      expect(yesUi.useGum).toBe(false);
      expect(await yesUi.confirm("proceed?", false)).toBe(true);
    });
  });

  describe("legacy sibling safety", () => {
    test("removes legacy sibling when only config.json differs", async () => {
      const differs = createHarness({
        yes: true,
        hasMemOnPath: true,
        hasLedger: true,
        serviceInstalled: true,
        serviceRunning: true,
        legacyState: "differs-config",
      });
      const rDiff = await runSetup({ yes: true, dir: FAKE_EXT_DIR }, differs.deps);
      expect(rDiff.ok).toBe(true);
      expect(differs.calls.some((c) => c.includes("extension uninstall"))).toBe(true);
    });

    test.for([
      { legacyState: "modified" as const },
      { legacyState: "foreign" as const },
      { legacyState: "symlink" as const },
    ])("refuses automatic removal for $legacyState legacy sibling", async ({ legacyState }) => {
      const h = createHarness({
        yes: true,
        hasMemOnPath: true,
        hasLedger: true,
        serviceInstalled: true,
        serviceRunning: true,
        legacyState,
      });
      const res = await runSetup({ yes: true, dir: FAKE_EXT_DIR }, h.deps);
      expect(res.ok).toBe(true);
      expect(res.steps.find((s) => s.id === "legacy_conflict")?.status).toBe("warn");
      expect(h.calls.some((c) => c.includes("extension uninstall"))).toBe(false);
      expect(h.err.join("\n")).toMatch(/Refusing to automatically remove/);
    });
  });

  describe("CLI flag parsing", () => {
    test("supports order-independent preset and flag overrides", async () => {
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
      expect(code, err.join("\n")).toBe(0);
      expect(h.installCalls[0].preset).toBe("capture-only");
      expect(h.installCalls[0].perTurnRecall).toBe(true);
      expect(h.installCalls[0].autoCapture).toBe(false);
    });

    test.for([{ argv: ["setup", "--json"] }, { argv: ["setup", "--preset", "nope"] }])(
      "rejects invalid async setup flags: $argv",
      async ({ argv }) => {
        const h = createHarness({ yes: true });
        const io = { stdout: () => {}, stderr: () => {} };
        expect(await runCliAsync([...argv], io, { setupDeps: h.deps })).toBe(1);
      },
    );

    test.for([
      { argv: ["setup"] },
      { argv: ["install", "--yes", "--dir", FAKE_EXT_DIR] },
      { argv: ["status", "--dry-run", "--dir", FAKE_EXT_DIR] },
      { argv: ["doctor", "--yes"] },
    ])("rejects invalid sync CLI flags: $argv", ({ argv }) => {
      const io = { stdout: () => {}, stderr: () => {} };
      expect(runCli([...argv], io)).toBe(1);
    });
  });
});
