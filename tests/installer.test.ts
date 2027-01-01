import { describe, expect } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { runCli } from "../src/cli/index.ts";
import {
  installExtension,
  sha256Hex,
  statusExtension,
  uninstallExtension,
} from "../src/cli/installer.ts";
import {
  CONFIG_FILE_NAME,
  CORVUS_VERSION,
  EXTENSION_SOURCE_FILES,
  LEGACY_EXTENSION_DIR_NAME,
  MANAGED_EXTENSION_DIR_NAME,
  MANAGED_FILES,
  MANIFEST_FILE_NAME,
  OWNER_MARKER,
} from "../src/constants.ts";
import {
  DEFAULT_SESSION_START_CONFIG,
  envExtensionConfig,
  loadExtensionConfig,
  parseExtensionConfigObject,
  parseInstalledConfig,
  parsePositiveTimeout,
  parseSessionStartEnvOverride,
  positiveIntOrDefault,
  serializeExtensionConfig,
  toSessionStartConfig,
} from "../src/extension/config.ts";
import { test } from "./helpers/fixtures.ts";

interface TestManifest {
  managed_by: string;
  version: string;
  files: Record<string, string>;
}

interface TestLayout {
  rootDir: string;
  extDir: string;
  homeDir: string;
  memBin: string;
  target: string;
}

function makeLayout(rootDir: string): TestLayout {
  const extDir = join(rootDir, "omp", "agent", "extensions");
  mkdirSync(extDir, { recursive: true });
  const homeDir = join(rootDir, "ledger-home");
  mkdirSync(homeDir, { recursive: true });
  const memBin = join(rootDir, "mem");
  writeFileSync(memBin, "#!/bin/sh\ncat > /dev/null\n");
  chmodSync(memBin, 0o755);
  return {
    rootDir,
    extDir,
    homeDir,
    memBin,
    target: join(extDir, MANAGED_EXTENSION_DIR_NAME),
  };
}

function readManifest(target: string): TestManifest {
  return JSON.parse(readFileSync(join(target, MANIFEST_FILE_NAME), "utf8")) as TestManifest;
}

function writeManifest(target: string, manifest: TestManifest): void {
  writeFileSync(join(target, MANIFEST_FILE_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
}

function manifestJson(files: Record<string, string>): string {
  return JSON.stringify({ managed_by: OWNER_MARKER, version: CORVUS_VERSION, files });
}

function readConfigJson(target: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(target, CONFIG_FILE_NAME), "utf8")) as Record<
    string,
    unknown
  >;
}

function createTestCli() {
  return (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = runCli(argv, {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });
    return {
      code,
      stdout: out.join("\n"),
      stderr: err.join("\n"),
    };
  };
}

function readNonEmptyLines(filePath: string): string[] {
  try {
    const text = readFileSync(filePath, "utf8").trim();
    return text.length > 0 ? text.split("\n") : [];
  } catch {
    return [];
  }
}

describe("corvus installer CLI", () => {
  describe("install and update", () => {
    test("installs with 0600 config and SHA-256 manifest", ({ tmpDir }) => {
      const { extDir, homeDir, memBin, target } = makeLayout(tmpDir);
      const cli = createTestCli();

      const inst = cli([
        "install",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--port",
        "9555",
      ]);
      expect(inst.code, inst.stderr).toBe(0);
      expect(inst.stdout).toMatch(/installed corvus extension/);
      expect(statSync(target).isDirectory()).toBe(true);
      expect(statSync(join(target, CONFIG_FILE_NAME)).mode & 0o777).toBe(0o600);

      const cfg = readConfigJson(target);
      expect(cfg.managed_by).toBe(OWNER_MARKER);
      expect(cfg.mem).toBe(memBin);
      expect(cfg.home).toBe(homeDir);
      expect(cfg.port).toBe(9555);
      expect(cfg.spool_only).toBe(false);
      expect(cfg.sessionStartInjection).toBe(false);
      expect(cfg.sessionStartMaxChars).toBe(2400);
      expect(cfg.sessionStartMaxItems).toBe(12);
      expect(cfg.sessionStartTimeoutMs).toBe(1500);

      const manifest = readManifest(target);
      expect(manifest.managed_by).toBe(OWNER_MARKER);
      expect(manifest.version).toBe(CORVUS_VERSION);
      for (const file of [...EXTENSION_SOURCE_FILES, CONFIG_FILE_NAME]) {
        expect(manifest.files[file]).toBe(sha256Hex(readFileSync(join(target, file))));
      }
    });

    test("keeps file inodes unchanged on idempotent reinstall", ({ tmpDir }) => {
      const { extDir, homeDir, memBin, target } = makeLayout(tmpDir);
      const cli = createTestCli();
      const args = [
        "install",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--port",
        "9555",
      ];

      expect(cli(args).code).toBe(0);
      const inodesBefore = Object.fromEntries(
        MANAGED_FILES.map((name) => [name, statSync(join(target, name)).ino]),
      );
      const reinst = cli(args);
      expect(reinst.code, reinst.stderr).toBe(0);
      expect(reinst.stdout).toMatch(/nothing to change/);
      const inodesAfter = Object.fromEntries(
        MANAGED_FILES.map((name) => [name, statSync(join(target, name)).ino]),
      );
      expect(inodesAfter).toEqual(inodesBefore);
    });

    test("detects config diff on port change and updates cleanly", ({ tmpDir }) => {
      const { extDir, homeDir, memBin, target } = makeLayout(tmpDir);
      const cli = createTestCli();

      expect(
        cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir, "--port", "9555"])
          .code,
      ).toBe(0);
      const stPort = cli([
        "status",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--port",
        "9666",
      ]);
      expect(stPort.code).toBe(1);
      expect(stPort.stdout).toMatch(/differs/);

      const upd = cli([
        "install",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--port",
        "9666",
      ]);
      expect(upd.code, upd.stderr).toBe(0);
      expect(upd.stdout).toMatch(/updated corvus extension/);
      expect(readConfigJson(target).port).toBe(9666);
      expect(cli(["status", "--dir", extDir]).code).toBe(0);
    });

    test("creates missing extensions dir when parent exists", ({ tmpDir }) => {
      const { homeDir, memBin } = makeLayout(tmpDir);
      const cli = createTestCli();
      const freshAgentDir = join(tmpDir, "fresh-omp", "agent");
      mkdirSync(freshAgentDir, { recursive: true });
      const freshExtDir = join(freshAgentDir, "extensions");

      const inst = cli(["install", "--dir", freshExtDir, "--mem", memBin, "--home", homeDir]);
      expect(inst.code, inst.stderr).toBe(0);
      expect(existsSync(join(freshExtDir, MANAGED_EXTENSION_DIR_NAME, "index.ts"))).toBe(true);

      const missingParentExtDir = join(tmpDir, "does-not-exist", "extensions");
      const bad = cli([
        "install",
        "--dir",
        missingParentExtDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
      ]);
      expect(bad.code).toBe(1);
      expect(bad.stderr).toMatch(/does not exist/);
    });

    test("upgrades older 7-file install missing config.ts", ({ tmpDir }) => {
      const { extDir, homeDir, memBin, target } = makeLayout(tmpDir);
      const cli = createTestCli();
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(0);

      unlinkSync(join(target, "config.ts"));
      const manifest = readManifest(target);
      manifest.files = Object.fromEntries(
        Object.entries(manifest.files).filter(([name]) => name !== "config.ts"),
      );
      writeManifest(target, manifest);

      const st = statusExtension({ dir: extDir, mem: memBin, home: homeDir });
      expect(st.installed).toBe(true);
      expect(st.ok).toBe(false);
      expect(st.files["config.ts"]).toBe("out of date");
      for (const file of EXTENSION_SOURCE_FILES) {
        if (file !== "config.ts") {
          expect(st.files[file]).toBe("installed");
        }
      }

      const stCli = cli(["status", "--dir", extDir, "--mem", memBin, "--home", homeDir]);
      expect(stCli.code).toBe(1);
      expect(stCli.stdout).toMatch(/config\.ts\s+out of date/);

      const upd = cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]);
      expect(upd.code, upd.stderr).toBe(0);
      expect(upd.stdout).toMatch(/updated corvus extension/);
      expect(existsSync(join(target, "config.ts"))).toBe(true);
      expect(readManifest(target).files["config.ts"]).toBe(
        sha256Hex(readFileSync(join(target, "config.ts"))),
      );

      const stAfter = cli(["status", "--dir", extDir, "--mem", memBin, "--home", homeDir]);
      expect(stAfter.code, stAfter.stdout).toBe(0);
      expect(stAfter.stdout).toMatch(/config\.ts\s+installed/);
    });

    test("removes obsolete manifest files on install and uninstall", ({ tmpDir }) => {
      const { extDir, homeDir, memBin, target } = makeLayout(tmpDir);
      const cli = createTestCli();
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(0);

      const retiredName = "legacy-helper.ts";
      const retiredPath = join(target, retiredName);
      const retiredBytes = Buffer.from("// retired helper\n", "utf8");
      writeFileSync(retiredPath, retiredBytes);

      const manifest = readManifest(target);
      manifest.files[retiredName] = sha256Hex(retiredBytes);
      writeManifest(target, manifest);

      const st = statusExtension({ dir: extDir, mem: memBin, home: homeDir });
      expect(st.installed).toBe(true);
      expect(st.ok).toBe(false);
      expect(st.files[retiredName]).toBe("obsolete");

      const upd = cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]);
      expect(upd.code, upd.stderr).toBe(0);
      expect(upd.stdout).toMatch(/updated corvus extension/);
      expect(existsSync(retiredPath)).toBe(false);
      const updatedManifest = readManifest(target);
      expect(Object.hasOwn(updatedManifest.files, retiredName)).toBe(false);
      expect(cli(["status", "--dir", extDir]).code).toBe(0);

      writeFileSync(retiredPath, retiredBytes);
      updatedManifest.files[retiredName] = sha256Hex(retiredBytes);
      writeManifest(target, updatedManifest);
      const uninst = cli(["uninstall", "--dir", extDir]);
      expect(uninst.code, uninst.stderr).toBe(0);
      expect(existsSync(target)).toBe(false);
    });

    test("captures events end-to-end from installed extension", async ({ tmpDir }) => {
      const { extDir, homeDir } = makeLayout(tmpDir);
      const capturedPath = join(tmpDir, "captured.jsonl");
      const fakeMem = join(tmpDir, "fake-mem");
      writeFileSync(fakeMem, `#!/bin/sh\ncat > "${capturedPath}"\n`);
      chmodSync(fakeMem, 0o755);

      const cliEntry = resolve(import.meta.dir, "../src/cli/index.ts");
      const proc = Bun.spawnSync(
        [
          process.execPath,
          cliEntry,
          "install",
          "--dir",
          extDir,
          "--mem",
          fakeMem,
          "--home",
          homeDir,
          "--port",
          "9888",
          "--spool-only",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);

      const installedIndex = join(extDir, MANAGED_EXTENSION_DIR_NAME, "index.ts");
      const runner = join(tmpDir, "drive-installed.ts");
      writeFileSync(
        runner,
        `import corvusExtension from ${JSON.stringify(installedIndex)};
const handlers = new Map();
corvusExtension({
  pi: { VERSION: "19.1.1" },
  on(ev, fn) {
    const list = handlers.get(ev) ?? [];
    list.push(fn);
    handlers.set(ev, list);
  },
});
const sm = {
  getSessionId: () => "sid-installed-e2e",
  getSessionFile: () => "/tmp/s.jsonl",
  getEntries: () => [{ type: "model_change", id: "11111111", timestamp: "2026-11-25T03:00:00.000Z" }],
  getLeafId: () => "11111111",
};
const ctx = { cwd: "/tmp/proj", mode: "print", hasUI: false, sessionManager: sm };
for (const fn of handlers.get("session_start") ?? []) fn({}, ctx);
for (const fn of handlers.get("session_shutdown") ?? []) fn({}, ctx);
`,
      );

      const extProc = Bun.spawnSync([process.execPath, runner], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(extProc.exitCode, extProc.stderr.toString()).toBe(0);
      await expect
        .poll(() => readNonEmptyLines(capturedPath).length, { interval: 10, timeout: 2000 })
        .toBe(2);

      const lines = readNonEmptyLines(capturedPath).map(
        (l) => JSON.parse(l) as { kind: string; harness_session_id: string },
      );
      expect(lines.map((l) => [l.kind, l.harness_session_id])).toEqual([
        ["session_start", "sid-installed-e2e"],
        ["session_end", "sid-installed-e2e"],
      ]);
    });
  });

  describe("presets and flags", () => {
    test("supports session-start opt-in and opt-out flags", ({ tmpDir }) => {
      const { extDir, homeDir, memBin } = makeLayout(tmpDir);
      const cli = createTestCli();

      const optIn = cli([
        "install",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--session-start-injection",
        "--session-start-max-chars",
        "1200",
        "--session-start-max-items",
        "6",
        "--session-start-timeout-ms",
        "800",
      ]);
      expect(optIn.code, optIn.stderr).toBe(0);
      const stOptInText = cli(["status", "--dir", extDir]);
      expect(stOptInText.code).toBe(0);
      expect(stOptInText.stdout).toMatch(
        /sessionStartInjection: enabled \(maxChars=1200, maxItems=6, timeoutMs=800\)/,
      );
      const stOptInJson = cli(["status", "--dir", extDir, "--json"]);
      expect(stOptInJson.code).toBe(0);
      expect(JSON.parse(stOptInJson.stdout).sessionStart).toEqual({
        enabled: true,
        maxChars: 1200,
        maxItems: 6,
        timeoutMs: 800,
      });
      expect(cli(["status", "--dir", extDir, "--no-session-start-injection"]).code).toBe(1);

      const optOut = cli([
        "install",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--no-session-start-injection",
      ]);
      expect(optOut.code, optOut.stderr).toBe(0);
      expect(
        JSON.parse(cli(["status", "--dir", extDir, "--json"]).stdout).sessionStartInjection,
      ).toBe(false);
    });

    test("supports --flag=value syntax and canonical JSON keys", ({ tmpDir }) => {
      const { extDir, homeDir, memBin } = makeLayout(tmpDir);
      const cli = createTestCli();
      const expectedJsonKeys = [
        "autoCapture",
        "command",
        "files",
        "installed",
        "ok",
        "perTurnRecall",
        "sessionStart",
        "sessionStartInjection",
        "siblingConflict",
        "target",
        "version",
        "warnings",
      ];

      const absentJson = cli(["status", `--dir=${extDir}`, "--json"]);
      expect(absentJson.code).toBe(1);
      expect(Object.keys(JSON.parse(absentJson.stdout)).sort()).toEqual(expectedJsonKeys);

      const inst = cli([
        "install",
        `--dir=${extDir}`,
        `--mem=${memBin}`,
        `--home=${homeDir}`,
        "--port=9612",
        "--session-start-injection",
        "--session-start-max-chars=1800",
        "--session-start-max-items=6",
        "--session-start-timeout-ms=900",
        "--per-turn-recall",
        "--per-turn-recall-max-chars=1100",
        "--per-turn-recall-max-items=5",
        "--per-turn-recall-timeout-ms=450",
        "--auto-capture",
      ]);
      expect(inst.code, inst.stderr).toBe(0);
      expect(inst.stdout).toMatch(
        /perTurnRecall: enabled \(maxChars=1100, maxItems=5, timeoutMs=450\)/,
      );
      expect(inst.stdout).toMatch(/autoCapture: enabled/);

      const installedJson = cli(["status", `--dir=${extDir}`, "--json"]);
      expect(installedJson.code, installedJson.stdout).toBe(0);
      const parsed = JSON.parse(installedJson.stdout) as Record<string, unknown>;
      expect(Object.keys(parsed).sort()).toEqual(expectedJsonKeys);
      expect(parsed.sessionStart).toEqual({
        enabled: true,
        maxChars: 1800,
        maxItems: 6,
        timeoutMs: 900,
      });
      expect(parsed.perTurnRecall).toEqual({
        enabled: true,
        maxChars: 1100,
        maxItems: 5,
        timeoutMs: 450,
      });
      expect(parsed.autoCapture).toEqual({ enabled: true });

      const diffStatus = cli(["status", `--dir=${extDir}`, "--no-auto-capture"]);
      expect(diffStatus.code).toBe(1);
      expect(diffStatus.stdout).toMatch(/config\.json\s+differs/);

      const updated = cli([
        "install",
        `--dir=${extDir}`,
        `--mem=${memBin}`,
        `--home=${homeDir}`,
        "--port=9612",
        "--no-per-turn-recall",
        "--no-auto-capture",
      ]);
      expect(updated.code, updated.stderr).toBe(0);
      expect(updated.stdout).toMatch(/perTurnRecall: disabled/);
      expect(updated.stdout).toMatch(/autoCapture: disabled/);
    });

    test("supports --preset full and capture-only order-independently", ({ tmpDir }) => {
      const { extDir, homeDir, memBin, target } = makeLayout(tmpDir);
      const cli = createTestCli();

      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(0);
      expect(readConfigJson(target).sessionStartInjection).toBe(false);
      expect(readConfigJson(target).perTurnRecall).toBe(false);
      expect(readConfigJson(target).autoCapture).toBe(false);

      expect(
        cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir, "--preset", "full"])
          .code,
      ).toBe(0);
      expect(readConfigJson(target).sessionStartInjection).toBe(true);
      expect(readConfigJson(target).perTurnRecall).toBe(true);
      expect(readConfigJson(target).autoCapture).toBe(true);

      expect(
        cli(["status", "--dir", extDir, "--mem", memBin, "--home", homeDir, "--preset", "full"])
          .code,
      ).toBe(0);
      const diffStatus = cli([
        "status",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--preset",
        "capture-only",
      ]);
      expect(diffStatus.code).toBe(1);
      expect(diffStatus.stdout).toMatch(/config\.json\s+differs/);

      expect(
        cli([
          "install",
          "--dir",
          extDir,
          "--mem",
          memBin,
          "--home",
          homeDir,
          "--preset",
          "full",
          "--no-auto-capture",
        ]).code,
      ).toBe(0);
      expect(readConfigJson(target).sessionStartInjection).toBe(true);
      expect(readConfigJson(target).perTurnRecall).toBe(true);
      expect(readConfigJson(target).autoCapture).toBe(false);

      const beforeOverride = cli([
        "install",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--no-auto-capture",
        "--preset=full",
      ]);
      expect(beforeOverride.code, beforeOverride.stderr).toBe(0);
      expect(beforeOverride.stdout).toMatch(/already installed.*nothing to change/);

      expect(
        cli([
          "install",
          "--dir",
          extDir,
          "--mem",
          memBin,
          "--home",
          homeDir,
          "--per-turn-recall",
          "--preset",
          "capture-only",
        ]).code,
      ).toBe(0);
      expect(readConfigJson(target).sessionStartInjection).toBe(false);
      expect(readConfigJson(target).perTurnRecall).toBe(true);
      expect(readConfigJson(target).autoCapture).toBe(false);

      expect(
        cli([
          "install",
          "--dir",
          extDir,
          "--mem",
          memBin,
          "--home",
          homeDir,
          "--preset",
          "capture-only",
        ]).code,
      ).toBe(0);
      expect(readConfigJson(target).sessionStartInjection).toBe(false);
      expect(readConfigJson(target).perTurnRecall).toBe(false);
      expect(readConfigJson(target).autoCapture).toBe(false);
    });

    test("rejects unknown --preset on CLI and programmatic API", ({ tmpDir }) => {
      const { extDir, homeDir, memBin } = makeLayout(tmpDir);
      const cli = createTestCli();

      const badInstall = cli([
        "install",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--preset",
        "unknown",
      ]);
      expect(badInstall.code).toBe(1);
      expect(badInstall.stderr).toMatch(/invalid --preset unknown/);

      const badStatus = cli(["status", "--dir", extDir, "--preset", "invalid"]);
      expect(badStatus.code).toBe(1);
      expect(badStatus.stderr).toMatch(/invalid --preset invalid/);

      const badUninstall = cli(["uninstall", "--dir", extDir, "--preset", "full"]);
      expect(badUninstall.code).toBe(1);
      expect(badUninstall.stderr).toMatch(/uninstall accepts only --dir/);

      expect(() =>
        installExtension({
          dir: extDir,
          mem: memBin,
          home: homeDir,
          preset: "bogus" as "full",
        }),
      ).toThrow(/invalid --preset bogus/);
      expect(() => statusExtension({ dir: extDir, preset: "bogus" as "full" })).toThrow(
        /invalid --preset bogus/,
      );
    });

    test("rejects non-executable --mem binary", ({ tmpDir }) => {
      const { extDir, homeDir } = makeLayout(tmpDir);
      const badMem = join(tmpDir, "not-executable");
      writeFileSync(badMem, "echo nope\n");

      const res = createTestCli()(["install", "--dir", extDir, "--mem", badMem, "--home", homeDir]);
      expect(res.code).toBe(1);
      expect(res.stderr).toMatch(/not an executable/);
    });

    test("rejects invalid install flags", ({ tmpDir }) => {
      const { extDir } = makeLayout(tmpDir);
      const cli = createTestCli();
      for (const { label, extra } of [
        { label: "port=0", extra: ["--port=0"] },
        { label: "port=70000", extra: ["--port=70000"] },
        { label: "session-start-max-chars=0", extra: ["--session-start-max-chars=0"] },
        { label: "session-start-max-items=-2", extra: ["--session-start-max-items", "-2"] },
        { label: "session-start-timeout-ms=abc", extra: ["--session-start-timeout-ms=abc"] },
        { label: "per-turn-recall-max-chars=0", extra: ["--per-turn-recall-max-chars=0"] },
        { label: "per-turn-recall-max-items=-1", extra: ["--per-turn-recall-max-items=-1"] },
        { label: "per-turn-recall-timeout-ms=abc", extra: ["--per-turn-recall-timeout-ms=abc"] },
      ]) {
        expect(cli(["install", `--dir=${extDir}`, ...extra]).code, label).toBe(1);
      }
    });

    test("rejects malformed CLI invocations", () => {
      const cli = createTestCli();
      for (const { label, argv } of [
        { label: "missing --dir value", argv: ["install", "--dir"] },
        { label: "uninstall with --json", argv: ["uninstall", "--json"] },
        {
          label: "uninstall with injection flag",
          argv: ["uninstall", "--session-start-injection"],
        },
      ]) {
        expect(cli([...argv]).code, label).toBe(1);
      }
    });
  });

  describe("safety refusals", () => {
    test("refuses foreign directories, files, symlinks, and extra files", ({ tmpDir }) => {
      const { extDir, homeDir, memBin, target } = makeLayout(tmpDir);
      const cli = createTestCli();

      // Foreign directory without manifest.json
      mkdirSync(target);
      writeFileSync(join(target, "index.ts"), "// user's own extension\n");
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(1);
      expect(cli(["status", "--dir", extDir]).code).toBe(1);
      expect(cli(["uninstall", "--dir", extDir]).code).toBe(1);
      expect(readFileSync(join(target, "index.ts"), "utf8")).toBe("// user's own extension\n");
      rmSync(target, { recursive: true, force: true });

      // Foreign manifest with wrong owner marker
      mkdirSync(target);
      writeFileSync(
        join(target, MANIFEST_FILE_NAME),
        JSON.stringify({ managed_by: "someone-else", version: "1.0.0", files: {} }),
      );
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(1);
      expect(cli(["uninstall", "--dir", extDir]).code).toBe(1);
      rmSync(target, { recursive: true, force: true });

      // Regular file at target path
      writeFileSync(target, "not a directory\n");
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(1);
      expect(cli(["uninstall", "--dir", extDir]).code).toBe(1);
      expect(readFileSync(target, "utf8")).toBe("not a directory\n");
      unlinkSync(target);

      // Symlink at target path
      const realElsewhere = join(tmpDir, "elsewhere");
      mkdirSync(realElsewhere);
      symlinkSync(realElsewhere, target);
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(1);
      expect(cli(["uninstall", "--dir", extDir]).code).toBe(1);
      unlinkSync(target);

      // Unexpected user file inside managed directory
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(0);
      const userNote = join(target, "notes.txt");
      writeFileSync(userNote, "keep me\n");
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(1);
      expect(cli(["status", "--dir", extDir]).code).toBe(1);
      expect(cli(["uninstall", "--dir", extDir]).code).toBe(1);
      expect(readFileSync(userNote, "utf8")).toBe("keep me\n");
    });

    test("refuses overwrite or delete of modified or missing files", ({ tmpDir }) => {
      const { extDir, homeDir, memBin, target } = makeLayout(tmpDir);
      const cli = createTestCli();
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(0);

      const mapperPath = join(target, "mapper.ts");
      const modifiedContent = `${readFileSync(mapperPath, "utf8")}\n// local user edit\n`;
      writeFileSync(mapperPath, modifiedContent);

      const stMod = cli(["status", "--dir", extDir]);
      expect(stMod.code).toBe(1);
      expect(stMod.stdout).toMatch(/mapper\.ts\s+modified/);

      const instMod = cli([
        "install",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--port",
        "9777",
      ]);
      expect(instMod.code).toBe(1);
      expect(instMod.stderr).toMatch(/user-modified/);
      expect(readFileSync(mapperPath, "utf8")).toBe(modifiedContent);

      const uninstMod = cli(["uninstall", "--dir", extDir]);
      expect(uninstMod.code).toBe(1);
      expect(uninstMod.stderr).toMatch(/user-modified/);
      expect(readFileSync(mapperPath, "utf8")).toBe(modifiedContent);

      unlinkSync(mapperPath);
      const stMiss = cli(["status", "--dir", extDir]);
      expect(stMiss.code).toBe(1);
      expect(stMiss.stdout).toMatch(/mapper\.ts\s+missing/);
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(1);
      expect(cli(["uninstall", "--dir", extDir]).code).toBe(1);
    });

    test("blocks overwrite or uninstall when manifest file is missing", ({ tmpDir }) => {
      const { extDir, homeDir, memBin, target } = makeLayout(tmpDir);
      const cli = createTestCli();
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(0);

      const retiredName = "retired.ts";
      const manifest = readManifest(target);
      manifest.files[retiredName] = sha256Hex(Buffer.from("// retired\n", "utf8"));
      writeManifest(target, manifest);

      const st = statusExtension({ dir: extDir });
      expect(st.ok).toBe(false);
      expect(st.files[retiredName]).toBe("missing");
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(1);
      expect(cli(["uninstall", "--dir", extDir]).code).toBe(1);
    });

    const dummyHash = "a".repeat(64);
    test.for([
      { label: "empty files", json: manifestJson({}) },
      { label: "parent traversal", json: manifestJson({ "../evil": dummyHash }) },
      { label: "nested path", json: manifestJson({ "sub/file.ts": dummyHash }) },
      { label: "dotdot", json: manifestJson({ "..": dummyHash }) },
      { label: "dot", json: manifestJson({ ".": dummyHash }) },
      { label: "manifest filename", json: manifestJson({ [MANIFEST_FILE_NAME]: dummyHash }) },
      { label: "constructor key", json: manifestJson({ constructor: dummyHash }) },
      { label: "prototype key", json: manifestJson({ prototype: dummyHash }) },
      {
        label: "__proto__ key",
        json: `{"managed_by":${JSON.stringify(OWNER_MARKER)},"version":${JSON.stringify(CORVUS_VERSION)},"files":{"__proto__":${JSON.stringify(dummyHash)}}}`,
      },
    ])("rejects unsafe manifest key: $label", ({ json }, { tmpDir }) => {
      const { extDir, homeDir, memBin, target } = makeLayout(tmpDir);
      const cli = createTestCli();
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(0);

      writeFileSync(join(target, MANIFEST_FILE_NAME), json);
      const st = statusExtension({ dir: extDir });
      expect(st.ok).toBe(false);
      expect(st.installed).toBe(false);
      expect(st.invalidReason).toBeTruthy();
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(1);
      expect(cli(["uninstall", "--dir", extDir]).code).toBe(1);
    });

    test("keeps install intact when update fails on unwritable target", ({ tmpDir, cleanup }) => {
      if (process.getuid?.() === 0) {
        return;
      }
      const { extDir, homeDir, memBin, target } = makeLayout(tmpDir);
      const cli = createTestCli();
      expect(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(0);

      const beforeManifest = readFileSync(join(target, MANIFEST_FILE_NAME), "utf8");
      const beforeConfig = readFileSync(join(target, CONFIG_FILE_NAME), "utf8");

      chmodSync(target, 0o555);
      cleanup.add(() => chmodSync(target, 0o755));

      const res = cli([
        "install",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--session-start-injection",
      ]);
      expect(res.code).toBe(1);
      expect(res.stderr).toMatch(/nothing was changed/);

      chmodSync(target, 0o755);
      expect(readFileSync(join(target, MANIFEST_FILE_NAME), "utf8")).toBe(beforeManifest);
      expect(readFileSync(join(target, CONFIG_FILE_NAME), "utf8")).toBe(beforeConfig);
      expect(cli(["status", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code).toBe(0);
    });
  });

  describe("status and uninstall", () => {
    test("reports not-installed, installed text/JSON, and clean uninstall", ({ tmpDir }) => {
      const { extDir, homeDir, memBin, target } = makeLayout(tmpDir);
      const cli = createTestCli();

      const st0 = cli(["status", "--dir", extDir]);
      expect(st0.code).toBe(1);
      expect(st0.stdout).toMatch(/not installed/);

      expect(
        cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir, "--port", "9555"])
          .code,
      ).toBe(0);

      const st1 = cli([
        "status",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--port",
        "9555",
      ]);
      expect(st1.code, st1.stdout).toBe(0);
      for (const file of [...EXTENSION_SOURCE_FILES, CONFIG_FILE_NAME]) {
        expect(st1.stdout).toMatch(new RegExp(`${file}\\s+installed`));
      }
      expect(st1.stdout).toMatch(
        /sessionStartInjection: disabled \(maxChars=2400, maxItems=12, timeoutMs=1500\)/,
      );

      const stJson0 = cli(["status", "--dir", extDir, "--json"]);
      expect(stJson0.code).toBe(0);
      const parsedJson0 = JSON.parse(stJson0.stdout) as {
        sessionStartInjection: boolean | null;
        sessionStart: {
          enabled: boolean;
          maxChars: number;
          maxItems: number;
          timeoutMs: number;
        } | null;
      };
      expect(parsedJson0.sessionStartInjection).toBe(false);
      expect(parsedJson0.sessionStart).toEqual({
        enabled: false,
        maxChars: 2400,
        maxItems: 12,
        timeoutMs: 1500,
      });

      const uninst = cli(["uninstall", "--dir", extDir]);
      expect(uninst.code, uninst.stderr).toBe(0);
      expect(uninst.stdout).toMatch(/removed corvus extension/);
      expect(existsSync(target)).toBe(false);
      expect(statSync(extDir).isDirectory()).toBe(true);

      const reuninst = cli(["uninstall", "--dir", extDir]);
      expect(reuninst.code).toBe(0);
      expect(reuninst.stdout).toMatch(/not installed/);
    });

    test("returns structured result from programmatic uninstallExtension", ({ tmpDir }) => {
      const { extDir, homeDir, memBin } = makeLayout(tmpDir);
      expect(
        createTestCli()(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code,
      ).toBe(0);

      const uninst = uninstallExtension({ dir: extDir });
      expect(uninst).toEqual({
        target: join(extDir, MANAGED_EXTENSION_DIR_NAME),
        removed: true,
        otherExtensionsCount: 0,
      });
      expect(uninstallExtension({ dir: extDir }).removed).toBe(false);
    });

    test("leaves sibling extensions and files in --dir untouched", ({ tmpDir }) => {
      const { extDir, homeDir, memBin } = makeLayout(tmpDir);
      const cli = createTestCli();
      const siblingFile = join(extDir, "custom-guard.ts");
      writeFileSync(siblingFile, "export default function () {}\n");
      const siblingDir = join(extDir, "agent-memory");
      mkdirSync(siblingDir);
      writeFileSync(join(siblingDir, "index.ts"), "// existing extension\n");

      const inst = cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]);
      expect(inst.code, inst.stderr).toBe(0);
      expect(inst.stdout).toMatch(/2 other extensions were left alone/);
      expect(readFileSync(siblingFile, "utf8")).toBe("export default function () {}\n");
      expect(readFileSync(join(siblingDir, "index.ts"), "utf8")).toBe("// existing extension\n");

      const uninst = cli(["uninstall", "--dir", extDir]);
      expect(uninst.code, uninst.stderr).toBe(0);
      expect(uninst.stdout).toMatch(/2 other extensions were left alone/);
      expect(readFileSync(siblingFile, "utf8")).toBe("export default function () {}\n");
      expect(readFileSync(join(siblingDir, "index.ts"), "utf8")).toBe("// existing extension\n");
    });

    test("warns on legacy sibling conflict without modifying it", ({ tmpDir }) => {
      const { extDir, homeDir, memBin } = makeLayout(tmpDir);
      const cli = createTestCli();
      const siblingDir = join(extDir, LEGACY_EXTENSION_DIR_NAME);
      const siblingEntry = join(siblingDir, "index.ts");
      const siblingContent = "// legacy agent-memory extension\n";
      mkdirSync(siblingDir);
      writeFileSync(siblingEntry, siblingContent);

      const installRes = installExtension({ dir: extDir, mem: memBin, home: homeDir });
      expect(installRes.action).toBe("installed");
      expect(installRes.siblingConflict).toBe(siblingDir);
      expect(installRes.otherExtensionsCount).toBe(1);
      expect(installRes.warnings).toHaveLength(1);
      expect(installRes.warnings[0]).toMatch(/agent-memory/);
      expect(installRes.warnings[0]).toMatch(/mem extension uninstall/);
      expect(readFileSync(siblingEntry, "utf8")).toBe(siblingContent);

      const cliInst = cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]);
      expect(cliInst.code, cliInst.stderr).toBe(0);
      expect(cliInst.stderr).toMatch(/warning:.*agent-memory/);
      expect(cliInst.stderr).toMatch(/mem extension uninstall/);
      expect(readFileSync(siblingEntry, "utf8")).toBe(siblingContent);

      const stResult = statusExtension({ dir: extDir });
      expect(stResult.ok).toBe(true);
      expect(stResult.siblingConflict).toBe(siblingDir);
      expect(stResult.warnings).toHaveLength(1);
      expect(stResult.warnings[0]).toMatch(/mem extension uninstall/);

      const cliStatus = cli(["status", "--dir", extDir]);
      expect(cliStatus.code, cliStatus.stderr).toBe(0);
      expect(cliStatus.stdout).toMatch(/warning:.*agent-memory/);
      expect(cliStatus.stdout).toMatch(/mem extension uninstall/);

      const cliStatusJson = cli(["status", "--dir", extDir, "--json"]);
      expect(cliStatusJson.code, cliStatusJson.stderr).toBe(0);
      const parsedJson = JSON.parse(cliStatusJson.stdout) as {
        ok: boolean;
        siblingConflict: string | null;
        warnings: string[];
      };
      expect(parsedJson.ok).toBe(true);
      expect(parsedJson.siblingConflict).toBe(siblingDir);
      expect(parsedJson.warnings).toHaveLength(1);
      expect(parsedJson.warnings[0]).toMatch(/agent-memory/);

      rmSync(siblingDir, { recursive: true, force: true });
      const cleanStatusResult = statusExtension({ dir: extDir });
      expect(cleanStatusResult.ok).toBe(true);
      expect(cleanStatusResult.siblingConflict).toBeNull();
      expect(cleanStatusResult.warnings).toEqual([]);

      const cleanCliStatus = cli(["status", "--dir", extDir]);
      expect(cleanCliStatus.code, cleanCliStatus.stderr).toBe(0);
      expect(cleanCliStatus.stdout).not.toMatch(/warning:/);
    });
  });
});

describe("extension config", () => {
  test("parses timeout, positive int, and env override helpers", () => {
    for (const { input, expected } of [
      { input: 250, expected: 250 },
      { input: " 1500 ", expected: 1500 },
      { input: 0, expected: undefined },
      { input: -5, expected: undefined },
      { input: "abc", expected: undefined },
    ]) {
      expect(parsePositiveTimeout(input), `parsePositiveTimeout(${String(input)})`).toBe(expected);
    }

    for (const { input, expected } of [
      { input: 42, expected: 42 },
      { input: 1.5, expected: 10 },
      { input: 0, expected: 10 },
      { input: "42", expected: 10 },
    ]) {
      expect(positiveIntOrDefault(input, 10), `positiveIntOrDefault(${String(input)})`).toBe(
        expected,
      );
    }

    for (const { input, expected } of [
      { input: "1", expected: true },
      { input: "TRUE", expected: true },
      { input: "0", expected: false },
      { input: "False", expected: false },
      { input: "", expected: undefined },
      { input: "maybe", expected: undefined },
    ]) {
      expect(
        parseSessionStartEnvOverride(input),
        `parseSessionStartEnvOverride(${String(input)})`,
      ).toBe(expected);
    }
  });

  test("fills defaults in toSessionStartConfig", () => {
    expect(
      toSessionStartConfig({
        sessionStartInjection: true,
        sessionStartMaxChars: 0,
        sessionStartMaxItems: 8,
        sessionStartTimeoutMs: 500,
      }),
    ).toEqual({
      enabled: true,
      maxChars: DEFAULT_SESSION_START_CONFIG.maxChars,
      maxItems: 8,
      timeoutMs: 500,
    });
  });

  test("resolves env defaults and reports missing/broken/directory reads", ({ tmpDir }) => {
    process.env.AGENT_MEMORY_MEM = "/custom/mem";
    process.env.AGENT_MEMORY_HOME = "/custom/home";
    process.env.AGENT_MEMORY_PORT = "9123";
    process.env.AGENT_MEMORY_SPOOL_ONLY = "1";
    process.env.CORVUS_TOOL_TIMEOUT_MS = "4200";

    const envCfg = envExtensionConfig();
    expect(envCfg).toEqual({
      mem: "/custom/mem",
      home: "/custom/home",
      port: 9123,
      spoolOnly: true,
      toolTimeoutMs: 4200,
      sessionStartInjection: false,
      sessionStartMaxChars: 2400,
      sessionStartMaxItems: 12,
      sessionStartTimeoutMs: 1500,
      perTurnRecall: false,
      perTurnRecallMaxChars: 900,
      perTurnRecallMaxItems: 4,
      perTurnRecallTimeoutMs: 300,
      perTurnRecallMinScore: 0.1,
      autoCapture: false,
    });

    expect(loadExtensionConfig(join(tmpDir, "missing.json")).config).toEqual(envCfg);

    const brokenPath = join(tmpDir, "broken.json");
    writeFileSync(brokenPath, "{broken");
    expect(loadExtensionConfig(brokenPath).error ?? "").toMatch(/invalid JSON/);
    expect(loadExtensionConfig(tmpDir).error ?? "").toMatch(/could not read/);
  });

  test("rejects invalid parseExtensionConfigObject inputs", () => {
    for (const { label, input, pattern } of [
      { label: "null", input: null as unknown, pattern: /JSON object/ },
      { label: "array", input: [] as unknown, pattern: /JSON object/ },
      {
        label: "blank mem",
        input: { mem: "   " } as unknown,
        pattern: /missing a valid "mem" path/,
      },
    ]) {
      expect(parseExtensionConfigObject(input, "cfg.json").error ?? "", label).toMatch(pattern);
    }
  });

  test("coerces invalid optional fields and parses valid config", () => {
    const coerced = parseExtensionConfigObject(
      {
        mem: "/bin/mem",
        port: -1,
        sessionStartInjection: "yes",
        sessionStartMaxChars: 0,
      },
      "cfg.json",
    );
    expect(coerced.config?.port).toBeUndefined();
    expect(coerced.config?.sessionStartInjection).toBe(false);
    expect(coerced.config?.sessionStartMaxChars).toBe(DEFAULT_SESSION_START_CONFIG.maxChars);

    const parsed = parseExtensionConfigObject(
      {
        mem: "/bin/mem",
        home: "/tmp/ledger",
        port: 9999,
        spoolOnly: true,
        tool_timeout_ms: 8000,
        sessionStartInjection: true,
        sessionStartMaxChars: 3000,
        sessionStartMaxItems: 5,
        sessionStartTimeoutMs: 900,
        perTurnRecall: true,
        perTurnRecallMaxChars: 1200,
        perTurnRecallMaxItems: 6,
        perTurnRecallTimeoutMs: 450,
        perTurnRecallMinScore: 0.25,
        autoCapture: true,
      },
      "cfg.json",
    );
    expect(parsed.config).toEqual({
      mem: "/bin/mem",
      home: "/tmp/ledger",
      port: 9999,
      spoolOnly: true,
      toolTimeoutMs: 8000,
      sessionStartInjection: true,
      sessionStartMaxChars: 3000,
      sessionStartMaxItems: 5,
      sessionStartTimeoutMs: 900,
      perTurnRecall: true,
      perTurnRecallMaxChars: 1200,
      perTurnRecallMaxItems: 6,
      perTurnRecallTimeoutMs: 450,
      perTurnRecallMinScore: 0.25,
      autoCapture: true,
    });
  });

  test("round-trips serializeExtensionConfig through parseInstalledConfig", () => {
    const serialized = serializeExtensionConfig({
      managedBy: OWNER_MARKER,
      mem: "/bin/mem",
      home: "/tmp/ledger",
      port: 9494,
      spoolOnly: false,
      sessionStartInjection: true,
      sessionStartMaxChars: 1500,
      sessionStartMaxItems: 7,
      sessionStartTimeoutMs: 1200,
      perTurnRecall: true,
      perTurnRecallMaxChars: 800,
      perTurnRecallMaxItems: 3,
      perTurnRecallTimeoutMs: 250,
      autoCapture: true,
    });
    expect(serialized.toString("utf8").endsWith("\n")).toBe(true);
    expect(parseInstalledConfig(JSON.parse(serialized.toString("utf8")))).toEqual({
      mem: "/bin/mem",
      home: "/tmp/ledger",
      port: 9494,
      spoolOnly: false,
      sessionStart: {
        enabled: true,
        maxChars: 1500,
        maxItems: 7,
        timeoutMs: 1200,
      },
      perTurnRecall: {
        enabled: true,
        maxChars: 800,
        maxItems: 3,
        timeoutMs: 250,
        minScore: 0.1,
      },
      autoCapture: {
        enabled: true,
      },
    });
  });

  test("returns null from parseInstalledConfig for non-objects", () => {
    for (const { label, input } of [
      { label: "null", input: null as unknown },
      { label: "array", input: [] as unknown },
      { label: "string", input: "str" as unknown },
      { label: "number", input: 42 as unknown },
    ]) {
      expect(parseInstalledConfig(input), label).toBeNull();
    }
  });
});
