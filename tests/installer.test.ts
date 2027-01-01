import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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

interface TestManifest {
  managed_by: string;
  version: string;
  files: Record<string, string>;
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

describe("corvus installer CLI", () => {
  let rootDir: string;
  let extDir: string;
  let homeDir: string;
  let memBin: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "corvus-cli-test-"));
    extDir = join(rootDir, "omp", "agent", "extensions");
    mkdirSync(extDir, { recursive: true });
    homeDir = join(rootDir, "ledger-home");
    mkdirSync(homeDir, { recursive: true });
    memBin = join(rootDir, "mem");
    writeFileSync(memBin, "#!/bin/sh\ncat > /dev/null\n");
    chmodSync(memBin, 0o755);
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("installs, reports status, updates cleanly, and uninstalls using --dir", () => {
    const cli = createTestCli();
    const target = join(extDir, MANAGED_EXTENSION_DIR_NAME);

    // Initially not installed
    const st0 = cli(["status", "--dir", extDir]);
    assert.equal(st0.code, 1);
    assert.match(st0.stdout, /not installed/);

    // Install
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
    assert.equal(inst.code, 0, inst.stderr);
    assert.match(inst.stdout, /installed corvus extension/);
    assert.ok(statSync(target).isDirectory());

    // Config permissions and manifest hashes
    assert.equal(statSync(join(target, CONFIG_FILE_NAME)).mode & 0o777, 0o600);
    const cfg = JSON.parse(readFileSync(join(target, CONFIG_FILE_NAME), "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(cfg.managed_by, OWNER_MARKER);
    assert.equal(cfg.mem, memBin);
    assert.equal(cfg.home, homeDir);
    assert.equal(cfg.port, 9555);
    assert.equal(cfg.spool_only, false);
    assert.equal(cfg.sessionStartInjection, false);
    assert.equal(cfg.sessionStartMaxChars, 2400);
    assert.equal(cfg.sessionStartMaxItems, 12);
    assert.equal(cfg.sessionStartTimeoutMs, 1500);

    const manifest = JSON.parse(readFileSync(join(target, MANIFEST_FILE_NAME), "utf8")) as {
      managed_by: string;
      version: string;
      files: Record<string, string>;
    };
    assert.equal(manifest.managed_by, OWNER_MARKER);
    assert.equal(manifest.version, CORVUS_VERSION);
    for (const file of [...EXTENSION_SOURCE_FILES, CONFIG_FILE_NAME]) {
      assert.equal(manifest.files[file], sha256Hex(readFileSync(join(target, file))));
    }

    // Status exits 0 and shows every payload file installed plus disabled injection state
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
    assert.equal(st1.code, 0, st1.stdout);
    for (const file of [...EXTENSION_SOURCE_FILES, CONFIG_FILE_NAME]) {
      assert.match(st1.stdout, new RegExp(`${file}\\s+installed`));
    }
    assert.match(
      st1.stdout,
      /sessionStartInjection: disabled \(maxChars=2400, maxItems=12, timeoutMs=1500\)/,
    );

    const stJson0 = cli(["status", "--dir", extDir, "--json"]);
    assert.equal(stJson0.code, 0);
    const parsedJson0 = JSON.parse(stJson0.stdout) as {
      sessionStartInjection: boolean | null;
      sessionStart: {
        enabled: boolean;
        maxChars: number;
        maxItems: number;
        timeoutMs: number;
      } | null;
    };
    assert.equal(parsedJson0.sessionStartInjection, false);
    assert.deepEqual(parsedJson0.sessionStart, {
      enabled: false,
      maxChars: 2400,
      maxItems: 12,
      timeoutMs: 1500,
    });

    // Idempotent reinstall leaves file inodes unchanged
    const inodesBefore = Object.fromEntries(
      MANAGED_FILES.map((name) => [name, statSync(join(target, name)).ino]),
    );
    const reinst = cli([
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
    assert.equal(reinst.code, 0, reinst.stderr);
    assert.match(reinst.stdout, /nothing to change/);
    const inodesAfter = Object.fromEntries(
      MANAGED_FILES.map((name) => [name, statSync(join(target, name)).ino]),
    );
    assert.deepEqual(inodesAfter, inodesBefore);

    // Changing port causes status to report differs, and reinstall updates cleanly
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
    assert.equal(stPort.code, 1);
    assert.match(stPort.stdout, /differs/);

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
    assert.equal(upd.code, 0, upd.stderr);
    assert.match(upd.stdout, /updated corvus extension/);
    const updatedCfg = JSON.parse(readFileSync(join(target, CONFIG_FILE_NAME), "utf8")) as {
      port: number;
    };
    assert.equal(updatedCfg.port, 9666);
    assert.equal(cli(["status", "--dir", extDir]).code, 0);

    // Uninstall removes managed directory and leaves extensions parent intact
    const uninst = cli(["uninstall", "--dir", extDir]);
    assert.equal(uninst.code, 0, uninst.stderr);
    assert.match(uninst.stdout, /removed corvus extension/);
    assert.equal(existsSync(target), false);
    assert.equal(statSync(extDir).isDirectory(), true);

    // Re-running uninstall is a clean no-op
    const reuninst = cli(["uninstall", "--dir", extDir]);
    assert.equal(reuninst.code, 0);
    assert.match(reuninst.stdout, /not installed/);
  });

  it("leaves sibling extensions and files in --dir untouched", () => {
    const cli = createTestCli();
    const siblingFile = join(extDir, "custom-guard.ts");
    writeFileSync(siblingFile, "export default function () {}\n");
    const siblingDir = join(extDir, "agent-memory");
    mkdirSync(siblingDir);
    writeFileSync(join(siblingDir, "index.ts"), "// existing extension\n");

    const inst = cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]);
    assert.equal(inst.code, 0, inst.stderr);
    assert.match(inst.stdout, /2 other extensions were left alone/);
    assert.equal(readFileSync(siblingFile, "utf8"), "export default function () {}\n");
    assert.equal(readFileSync(join(siblingDir, "index.ts"), "utf8"), "// existing extension\n");

    const uninst = cli(["uninstall", "--dir", extDir]);
    assert.equal(uninst.code, 0, uninst.stderr);
    assert.match(uninst.stdout, /2 other extensions were left alone/);
    assert.equal(readFileSync(siblingFile, "utf8"), "export default function () {}\n");
    assert.equal(readFileSync(join(siblingDir, "index.ts"), "utf8"), "// existing extension\n");
  });

  it("warns on sibling agent-memory extension in install and status without modifying it", () => {
    const cli = createTestCli();
    const siblingDir = join(extDir, LEGACY_EXTENSION_DIR_NAME);
    const siblingEntry = join(siblingDir, "index.ts");
    const siblingContent = "// legacy agent-memory extension\n";
    mkdirSync(siblingDir);
    writeFileSync(siblingEntry, siblingContent);

    // installExtension returns siblingConflict + warnings and leaves agent-memory/ untouched
    const installRes = installExtension({ dir: extDir, mem: memBin, home: homeDir });
    assert.equal(installRes.action, "installed");
    assert.equal(installRes.siblingConflict, siblingDir);
    assert.equal(installRes.otherExtensionsCount, 1);
    assert.equal(installRes.warnings.length, 1);
    assert.match(installRes.warnings[0] ?? "", /agent-memory/);
    assert.match(installRes.warnings[0] ?? "", /mem extension uninstall/);
    assert.equal(readFileSync(siblingEntry, "utf8"), siblingContent);

    // Re-running install via CLI also succeeds, warns on stderr, and keeps agent-memory/ untouched
    const cliInst = cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]);
    assert.equal(cliInst.code, 0, cliInst.stderr);
    assert.match(cliInst.stderr, /warning:.*agent-memory/);
    assert.match(cliInst.stderr, /mem extension uninstall/);
    assert.equal(readFileSync(siblingEntry, "utf8"), siblingContent);

    // statusExtension and CLI status (text and --json) report the sibling conflict warning
    const stResult = statusExtension({ dir: extDir });
    assert.equal(stResult.ok, true);
    assert.equal(stResult.siblingConflict, siblingDir);
    assert.equal(stResult.warnings.length, 1);
    assert.match(stResult.warnings[0] ?? "", /mem extension uninstall/);

    const cliStatus = cli(["status", "--dir", extDir]);
    assert.equal(cliStatus.code, 0, cliStatus.stderr);
    assert.match(cliStatus.stdout, /warning:.*agent-memory/);
    assert.match(cliStatus.stdout, /mem extension uninstall/);

    const cliStatusJson = cli(["status", "--dir", extDir, "--json"]);
    assert.equal(cliStatusJson.code, 0, cliStatusJson.stderr);
    const parsedJson = JSON.parse(cliStatusJson.stdout) as {
      ok: boolean;
      siblingConflict: string | null;
      warnings: string[];
    };
    assert.equal(parsedJson.ok, true);
    assert.equal(parsedJson.siblingConflict, siblingDir);
    assert.equal(parsedJson.warnings.length, 1);
    assert.match(parsedJson.warnings[0] ?? "", /agent-memory/);

    // Once sibling agent-memory/ is removed, status reports no conflict or warning
    rmSync(siblingDir, { recursive: true, force: true });
    const cleanStatusResult = statusExtension({ dir: extDir });
    assert.equal(cleanStatusResult.ok, true);
    assert.equal(cleanStatusResult.siblingConflict, null);
    assert.deepEqual(cleanStatusResult.warnings, []);

    const cleanCliStatus = cli(["status", "--dir", extDir]);
    assert.equal(cleanCliStatus.code, 0, cleanCliStatus.stderr);
    assert.doesNotMatch(cleanCliStatus.stdout, /warning:/);
  });

  it("creates missing extensions dir when parent exists and refuses when parent is missing", () => {
    const cli = createTestCli();
    const freshAgentDir = join(rootDir, "fresh-omp", "agent");
    mkdirSync(freshAgentDir, { recursive: true });
    const freshExtDir = join(freshAgentDir, "extensions");

    const inst = cli(["install", "--dir", freshExtDir, "--mem", memBin, "--home", homeDir]);
    assert.equal(inst.code, 0, inst.stderr);
    assert.equal(existsSync(join(freshExtDir, MANAGED_EXTENSION_DIR_NAME, "index.ts")), true);

    const missingParentExtDir = join(rootDir, "does-not-exist", "extensions");
    const bad = cli(["install", "--dir", missingParentExtDir, "--mem", memBin, "--home", homeDir]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /does not exist/);
  });

  it("refuses foreign directories, files, symlinks, and unexpected user files", () => {
    const cli = createTestCli();
    const target = join(extDir, MANAGED_EXTENSION_DIR_NAME);

    // 1. Foreign directory without manifest.json
    mkdirSync(target);
    writeFileSync(join(target, "index.ts"), "// user's own extension\n");
    assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 1);
    assert.equal(cli(["status", "--dir", extDir]).code, 1);
    assert.equal(cli(["uninstall", "--dir", extDir]).code, 1);
    assert.equal(readFileSync(join(target, "index.ts"), "utf8"), "// user's own extension\n");
    rmSync(target, { recursive: true, force: true });

    // 2. Foreign manifest with wrong owner marker
    mkdirSync(target);
    writeFileSync(
      join(target, MANIFEST_FILE_NAME),
      JSON.stringify({ managed_by: "someone-else", version: "1.0.0", files: {} }),
    );
    assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 1);
    assert.equal(cli(["uninstall", "--dir", extDir]).code, 1);
    rmSync(target, { recursive: true, force: true });

    // 3. Regular file at target path
    writeFileSync(target, "not a directory\n");
    assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 1);
    assert.equal(cli(["uninstall", "--dir", extDir]).code, 1);
    assert.equal(readFileSync(target, "utf8"), "not a directory\n");
    unlinkSync(target);

    // 4. Symlink at target path
    const realElsewhere = join(rootDir, "elsewhere");
    mkdirSync(realElsewhere);
    symlinkSync(realElsewhere, target);
    assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 1);
    assert.equal(cli(["uninstall", "--dir", extDir]).code, 1);
    unlinkSync(target);

    // 5. Unexpected user file inside an otherwise managed directory
    assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 0);
    const userNote = join(target, "notes.txt");
    writeFileSync(userNote, "keep me\n");
    assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 1);
    assert.equal(cli(["status", "--dir", extDir]).code, 1);
    assert.equal(cli(["uninstall", "--dir", extDir]).code, 1);
    assert.equal(readFileSync(userNote, "utf8"), "keep me\n");
  });

  it("refuses to overwrite or delete user-modified or missing managed files", () => {
    const cli = createTestCli();
    const target = join(extDir, MANAGED_EXTENSION_DIR_NAME);

    assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 0);

    // User edits mapper.ts
    const mapperPath = join(target, "mapper.ts");
    const modifiedContent = `${readFileSync(mapperPath, "utf8")}\n// local user edit\n`;
    writeFileSync(mapperPath, modifiedContent);

    const stMod = cli(["status", "--dir", extDir]);
    assert.equal(stMod.code, 1);
    assert.match(stMod.stdout, /mapper\.ts\s+modified/);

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
    assert.equal(instMod.code, 1);
    assert.match(instMod.stderr, /user-modified/);
    assert.equal(readFileSync(mapperPath, "utf8"), modifiedContent);

    const uninstMod = cli(["uninstall", "--dir", extDir]);
    assert.equal(uninstMod.code, 1);
    assert.match(uninstMod.stderr, /user-modified/);
    assert.equal(readFileSync(mapperPath, "utf8"), modifiedContent);

    // Missing managed file also refuses install and uninstall
    unlinkSync(mapperPath);
    const stMiss = cli(["status", "--dir", extDir]);
    assert.equal(stMiss.code, 1);
    assert.match(stMiss.stdout, /mapper\.ts\s+missing/);
    assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 1);
    assert.equal(cli(["uninstall", "--dir", extDir]).code, 1);
  });

  it("validates --mem, --port, and runs end-to-end via the CLI entrypoint", async () => {
    const cli = createTestCli();
    const badMem = join(rootDir, "not-executable");
    writeFileSync(badMem, "echo nope\n");

    const badMemRes = cli(["install", "--dir", extDir, "--mem", badMem, "--home", homeDir]);
    assert.equal(badMemRes.code, 1);
    assert.match(badMemRes.stderr, /not an executable/);

    const badPortRes = cli([
      "install",
      "--dir",
      extDir,
      "--mem",
      memBin,
      "--home",
      homeDir,
      "--port",
      "0",
    ]);
    assert.equal(badPortRes.code, 1);
    assert.match(badPortRes.stderr, /invalid --port/);

    // Validate session-start CLI flags and --no-session-start-injection toggling
    assert.equal(
      cli([
        "install",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--session-start-max-chars",
        "0",
      ]).code,
      1,
    );
    assert.equal(
      cli([
        "install",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--session-start-max-items",
        "-2",
      ]).code,
      1,
    );
    assert.equal(
      cli([
        "install",
        "--dir",
        extDir,
        "--mem",
        memBin,
        "--home",
        homeDir,
        "--session-start-timeout-ms=abc",
      ]).code,
      1,
    );
    assert.equal(cli(["uninstall", "--dir", extDir, "--session-start-injection"]).code, 1);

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
    assert.equal(optIn.code, 0, optIn.stderr);
    const stOptInText = cli(["status", "--dir", extDir]);
    assert.equal(stOptInText.code, 0);
    assert.match(
      stOptInText.stdout,
      /sessionStartInjection: enabled \(maxChars=1200, maxItems=6, timeoutMs=800\)/,
    );
    const stOptInJson = cli(["status", "--dir", extDir, "--json"]);
    assert.equal(stOptInJson.code, 0);
    assert.deepEqual(JSON.parse(stOptInJson.stdout).sessionStart, {
      enabled: true,
      maxChars: 1200,
      maxItems: 6,
      timeoutMs: 800,
    });
    assert.equal(cli(["status", "--dir", extDir, "--no-session-start-injection"]).code, 1);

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
    assert.equal(optOut.code, 0, optOut.stderr);
    assert.equal(
      JSON.parse(cli(["status", "--dir", extDir, "--json"]).stdout).sessionStartInjection,
      false,
    );
    assert.equal(cli(["uninstall", "--dir", extDir]).code, 0);

    // Drive the actual CLI script in a subprocess against a temp dir and capture records.
    const capturedPath = join(rootDir, "captured.jsonl");
    const fakeMem = join(rootDir, "fake-mem");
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
    assert.equal(proc.exitCode, 0, proc.stderr.toString());

    // Load the installed extension directly from `<extDir>/corvus/index.ts` in a subprocess.
    const installedIndex = join(extDir, MANAGED_EXTENSION_DIR_NAME, "index.ts");
    const runner = join(rootDir, "drive-installed.ts");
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
await new Promise((r) => setTimeout(r, 120));
`,
    );

    const extProc = Bun.spawnSync([process.execPath, runner], {
      stdout: "pipe",
      stderr: "pipe",
    });
    assert.equal(extProc.exitCode, 0, extProc.stderr.toString());
    const lines = readFileSync(capturedPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { kind: string; harness_session_id: string });
    assert.deepEqual(
      lines.map((l) => [l.kind, l.harness_session_id]),
      [
        ["session_start", "sid-installed-e2e"],
        ["session_end", "sid-installed-e2e"],
      ],
    );
  });

  it("upgrades older 7-file install missing config.ts", () => {
    const cli = createTestCli();
    const target = join(extDir, MANAGED_EXTENSION_DIR_NAME);
    assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 0);

    // Simulate an older 7-file install (without config.ts in disk or manifest.files).
    unlinkSync(join(target, "config.ts"));
    const manifest = readManifest(target);
    manifest.files = Object.fromEntries(
      Object.entries(manifest.files).filter(([name]) => name !== "config.ts"),
    );
    writeManifest(target, manifest);

    const st = statusExtension({ dir: extDir, mem: memBin, home: homeDir });
    assert.equal(st.installed, true);
    assert.equal(st.ok, false);
    assert.equal(st.files["config.ts"], "out of date");
    for (const file of EXTENSION_SOURCE_FILES) {
      if (file !== "config.ts") {
        assert.equal(st.files[file], "installed");
      }
    }

    const stCli = cli(["status", "--dir", extDir, "--mem", memBin, "--home", homeDir]);
    assert.equal(stCli.code, 1);
    assert.match(stCli.stdout, /config\.ts\s+out of date/);

    // Upgrade cleanly via install
    const upd = cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]);
    assert.equal(upd.code, 0, upd.stderr);
    assert.match(upd.stdout, /updated corvus extension/);
    assert.equal(existsSync(join(target, "config.ts")), true);

    assert.equal(
      readManifest(target).files["config.ts"],
      sha256Hex(readFileSync(join(target, "config.ts"))),
    );

    const stAfter = cli(["status", "--dir", extDir, "--mem", memBin, "--home", homeDir]);
    assert.equal(stAfter.code, 0, stAfter.stdout);
    assert.match(stAfter.stdout, /config\.ts\s+installed/);
  });

  it("marks retired manifest files obsolete and removes them on install/uninstall", () => {
    const cli = createTestCli();
    const target = join(extDir, MANAGED_EXTENSION_DIR_NAME);
    assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 0);

    const retiredName = "legacy-helper.ts";
    const retiredPath = join(target, retiredName);
    const retiredBytes = Buffer.from("// retired helper\n", "utf8");
    writeFileSync(retiredPath, retiredBytes);

    const manifest = readManifest(target);
    manifest.files[retiredName] = sha256Hex(retiredBytes);
    writeManifest(target, manifest);

    const st = statusExtension({ dir: extDir, mem: memBin, home: homeDir });
    assert.equal(st.installed, true);
    assert.equal(st.ok, false);
    assert.equal(st.files[retiredName], "obsolete");

    // Installing removes the retired file and updates manifest.json
    const upd = cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]);
    assert.equal(upd.code, 0, upd.stderr);
    assert.match(upd.stdout, /updated corvus extension/);
    assert.equal(existsSync(retiredPath), false);
    const updatedManifest = readManifest(target);
    assert.equal(Object.hasOwn(updatedManifest.files, retiredName), false);
    assert.equal(cli(["status", "--dir", extDir]).code, 0);

    // Uninstall with a retired file still present in manifest removes everything cleanly
    writeFileSync(retiredPath, retiredBytes);
    updatedManifest.files[retiredName] = sha256Hex(retiredBytes);
    writeManifest(target, updatedManifest);
    const uninst = cli(["uninstall", "--dir", extDir]);
    assert.equal(uninst.code, 0, uninst.stderr);
    assert.equal(existsSync(target), false);
  });

  it("blocks overwrite or uninstall when a manifest-recorded file is missing", () => {
    const cli = createTestCli();
    const target = join(extDir, MANAGED_EXTENSION_DIR_NAME);
    assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 0);

    // Even a retired file recorded in manifest that is missing on disk blocks overwrite/uninstall
    const retiredName = "retired.ts";
    const manifest = readManifest(target);
    manifest.files[retiredName] = sha256Hex(Buffer.from("// retired\n", "utf8"));
    writeManifest(target, manifest);

    const st = statusExtension({ dir: extDir });
    assert.equal(st.ok, false);
    assert.equal(st.files[retiredName], "missing");
    assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 1);
    assert.equal(cli(["uninstall", "--dir", extDir]).code, 1);
  });

  it("rejects unsafe, prototype, or empty manifest file keys", () => {
    const cli = createTestCli();
    const target = join(extDir, MANAGED_EXTENSION_DIR_NAME);
    assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 0);

    const manifestPath = join(target, MANIFEST_FILE_NAME);
    const dummyHash = "a".repeat(64);
    const badManifestJsons = [
      manifestJson({}),
      ...["../evil", "sub/file.ts", "..", ".", MANIFEST_FILE_NAME, "constructor", "prototype"].map(
        (key) => manifestJson({ [key]: dummyHash }),
      ),
      `{"managed_by":${JSON.stringify(OWNER_MARKER)},"version":${JSON.stringify(CORVUS_VERSION)},"files":{"__proto__":${JSON.stringify(dummyHash)}}}`,
    ];

    for (const badJson of badManifestJsons) {
      writeFileSync(manifestPath, badJson);
      const st = statusExtension({ dir: extDir });
      assert.equal(st.ok, false);
      assert.equal(st.installed, false);
      assert.ok(st.invalidReason);
      assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 1);
      assert.equal(cli(["uninstall", "--dir", extDir]).code, 1);
    }
  });

  it("supports --flag=value syntax, rejects invalid values, and projects canonical status --json keys", () => {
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

    // Absent target: JSON omits internal presentation fields
    const absentJson = cli(["status", `--dir=${extDir}`, "--json"]);
    assert.equal(absentJson.code, 1);
    assert.deepEqual(Object.keys(JSON.parse(absentJson.stdout)).sort(), expectedJsonKeys);

    // Install using --flag=value syntax including per-turn recall & auto-capture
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
    assert.equal(inst.code, 0, inst.stderr);
    assert.match(
      inst.stdout,
      /perTurnRecall: enabled \(maxChars=1100, maxItems=5, timeoutMs=450\)/,
    );
    assert.match(inst.stdout, /autoCapture: enabled/);

    const installedJson = cli(["status", `--dir=${extDir}`, "--json"]);
    assert.equal(installedJson.code, 0, installedJson.stdout);
    const parsed = JSON.parse(installedJson.stdout) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed).sort(), expectedJsonKeys);
    assert.deepEqual(parsed.sessionStart, {
      enabled: true,
      maxChars: 1800,
      maxItems: 6,
      timeoutMs: 900,
    });
    assert.deepEqual(parsed.perTurnRecall, {
      enabled: true,
      maxChars: 1100,
      maxItems: 5,
      timeoutMs: 450,
    });
    assert.deepEqual(parsed.autoCapture, { enabled: true });

    // Status with differing --no-per-turn-recall or --no-auto-capture reports config.json differs
    const diffStatus = cli(["status", `--dir=${extDir}`, "--no-auto-capture"]);
    assert.equal(diffStatus.code, 1);
    assert.match(diffStatus.stdout, /config\.json\s+differs/);

    // Reinstall disabling per-turn recall and auto-capture updates cleanly
    const updated = cli([
      "install",
      `--dir=${extDir}`,
      `--mem=${memBin}`,
      `--home=${homeDir}`,
      "--port=9612",
      "--no-per-turn-recall",
      "--no-auto-capture",
    ]);
    assert.equal(updated.code, 0, updated.stderr);
    assert.match(updated.stdout, /perTurnRecall: disabled/);
    assert.match(updated.stdout, /autoCapture: disabled/);

    // Programmatic uninstallExtension returns structured result without CliIO
    const uninst = uninstallExtension({ dir: extDir });
    assert.deepEqual(uninst, {
      target: join(extDir, MANAGED_EXTENSION_DIR_NAME),
      removed: true,
      otherExtensionsCount: 0,
    });
    assert.equal(uninstallExtension({ dir: extDir }).removed, false);

    // Invalid --flag=value and missing values fail cleanly
    for (const badArgs of [
      ["install", `--dir=${extDir}`, "--port=0"],
      ["install", `--dir=${extDir}`, "--port=70000"],
      ["install", `--dir=${extDir}`, "--session-start-max-chars=0"],
      ["install", `--dir=${extDir}`, "--per-turn-recall-max-chars=0"],
      ["install", `--dir=${extDir}`, "--per-turn-recall-max-items=-1"],
      ["install", `--dir=${extDir}`, "--per-turn-recall-timeout-ms=abc"],
      ["install", "--dir"],
      ["uninstall", `--dir=${extDir}`, "--json"],
    ]) {
      assert.equal(cli(badArgs).code, 1, `expected failure for ${badArgs.join(" ")}`);
    }
  });

  it("leaves existing install intact when update fails on an unwritable target", () => {
    if (process.getuid?.() === 0) {
      return;
    }
    const cli = createTestCli();
    const target = join(extDir, MANAGED_EXTENSION_DIR_NAME);
    assert.equal(cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 0);

    const beforeManifest = readFileSync(join(target, MANIFEST_FILE_NAME), "utf8");
    const beforeConfig = readFileSync(join(target, CONFIG_FILE_NAME), "utf8");

    chmodSync(target, 0o555);
    try {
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
      assert.equal(res.code, 1);
      assert.match(res.stderr, /nothing was changed/);
    } finally {
      chmodSync(target, 0o755);
    }

    assert.equal(readFileSync(join(target, MANIFEST_FILE_NAME), "utf8"), beforeManifest);
    assert.equal(readFileSync(join(target, CONFIG_FILE_NAME), "utf8"), beforeConfig);
    assert.equal(cli(["status", "--dir", extDir, "--mem", memBin, "--home", homeDir]).code, 0);
  });

  it("supports --preset full and capture-only with order-independent flag overrides", () => {
    const cli = createTestCli();
    const target = join(extDir, MANAGED_EXTENSION_DIR_NAME);
    const readCfg = () =>
      JSON.parse(readFileSync(join(target, CONFIG_FILE_NAME), "utf8")) as Record<string, unknown>;

    // Default install without --preset keeps all three opt-in features off
    const defaultInst = cli(["install", "--dir", extDir, "--mem", memBin, "--home", homeDir]);
    assert.equal(defaultInst.code, 0, defaultInst.stderr);
    assert.equal(readCfg().sessionStartInjection, false);
    assert.equal(readCfg().perTurnRecall, false);
    assert.equal(readCfg().autoCapture, false);

    // --preset full turns all three on
    const fullInst = cli([
      "install",
      "--dir",
      extDir,
      "--mem",
      memBin,
      "--home",
      homeDir,
      "--preset",
      "full",
    ]);
    assert.equal(fullInst.code, 0, fullInst.stderr);
    assert.equal(readCfg().sessionStartInjection, true);
    assert.equal(readCfg().perTurnRecall, true);
    assert.equal(readCfg().autoCapture, true);

    // status --preset full matches; status --preset capture-only reports config diff
    assert.equal(
      cli(["status", "--dir", extDir, "--mem", memBin, "--home", homeDir, "--preset", "full"]).code,
      0,
    );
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
    assert.equal(diffStatus.code, 1);
    assert.match(diffStatus.stdout, /config\.json\s+differs/);

    // Explicit flag AFTER --preset overrides preset
    const afterOverride = cli([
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
    ]);
    assert.equal(afterOverride.code, 0, afterOverride.stderr);
    assert.equal(readCfg().sessionStartInjection, true);
    assert.equal(readCfg().perTurnRecall, true);
    assert.equal(readCfg().autoCapture, false);

    // Explicit flag BEFORE --preset overrides preset identically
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
    assert.equal(beforeOverride.code, 0, beforeOverride.stderr);
    assert.match(beforeOverride.stdout, /already installed.*nothing to change/);
    assert.equal(readCfg().sessionStartInjection, true);
    assert.equal(readCfg().perTurnRecall, true);
    assert.equal(readCfg().autoCapture, false);

    // --preset capture-only disables all three, and explicit flags override in either order
    const captureOnly = cli([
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
    ]);
    assert.equal(captureOnly.code, 0, captureOnly.stderr);
    assert.equal(readCfg().sessionStartInjection, false);
    assert.equal(readCfg().perTurnRecall, true);
    assert.equal(readCfg().autoCapture, false);

    const captureOnlyAllOff = cli([
      "install",
      "--dir",
      extDir,
      "--mem",
      memBin,
      "--home",
      homeDir,
      "--preset",
      "capture-only",
    ]);
    assert.equal(captureOnlyAllOff.code, 0, captureOnlyAllOff.stderr);
    assert.equal(readCfg().sessionStartInjection, false);
    assert.equal(readCfg().perTurnRecall, false);
    assert.equal(readCfg().autoCapture, false);

    // Unknown preset fails cleanly on CLI and programmatic API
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
    assert.equal(badInstall.code, 1);
    assert.match(badInstall.stderr, /invalid --preset unknown/);

    const badStatus = cli(["status", "--dir", extDir, "--preset", "invalid"]);
    assert.equal(badStatus.code, 1);
    assert.match(badStatus.stderr, /invalid --preset invalid/);

    const badUninstall = cli(["uninstall", "--dir", extDir, "--preset", "full"]);
    assert.equal(badUninstall.code, 1);
    assert.match(badUninstall.stderr, /uninstall accepts only --dir/);

    assert.throws(
      () =>
        installExtension({
          dir: extDir,
          mem: memBin,
          home: homeDir,
          preset: "bogus" as "full",
        }),
      /invalid --preset bogus/,
    );
    assert.throws(
      () => statusExtension({ dir: extDir, preset: "bogus" as "full" }),
      /invalid --preset bogus/,
    );
  });
});

describe("corvus extension config module", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "corvus-config-test-"));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("parses positive timeouts, positive ints, and session-start env overrides", () => {
    for (const [input, expected] of [
      [250, 250],
      [" 1500 ", 1500],
      [0, undefined],
      [-5, undefined],
      ["abc", undefined],
    ] as const) {
      assert.equal(parsePositiveTimeout(input), expected);
    }

    for (const [input, expected] of [
      [42, 42],
      [1.5, 10],
      [0, 10],
      ["42", 10],
    ] as const) {
      assert.equal(positiveIntOrDefault(input, 10), expected);
    }

    for (const [input, expected] of [
      ["1", true],
      ["TRUE", true],
      ["0", false],
      ["False", false],
      ["", undefined],
      ["maybe", undefined],
    ] as const) {
      assert.equal(parseSessionStartEnvOverride(input), expected);
    }

    assert.deepEqual(
      toSessionStartConfig({
        sessionStartInjection: true,
        sessionStartMaxChars: 0,
        sessionStartMaxItems: 8,
        sessionStartTimeoutMs: 500,
      }),
      {
        enabled: true,
        maxChars: DEFAULT_SESSION_START_CONFIG.maxChars,
        maxItems: 8,
        timeoutMs: 500,
      },
    );
  });

  it("resolves env defaults when config file is absent and reports read or JSON errors", () => {
    const prevEnv = {
      AGENT_MEMORY_MEM: process.env.AGENT_MEMORY_MEM,
      AGENT_MEMORY_HOME: process.env.AGENT_MEMORY_HOME,
      AGENT_MEMORY_PORT: process.env.AGENT_MEMORY_PORT,
      AGENT_MEMORY_SPOOL_ONLY: process.env.AGENT_MEMORY_SPOOL_ONLY,
      CORVUS_TOOL_TIMEOUT_MS: process.env.CORVUS_TOOL_TIMEOUT_MS,
    };
    try {
      process.env.AGENT_MEMORY_MEM = "/custom/mem";
      process.env.AGENT_MEMORY_HOME = "/custom/home";
      process.env.AGENT_MEMORY_PORT = "9123";
      process.env.AGENT_MEMORY_SPOOL_ONLY = "1";
      process.env.CORVUS_TOOL_TIMEOUT_MS = "4200";

      const envCfg = envExtensionConfig();
      assert.deepEqual(envCfg, {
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

      assert.deepEqual(loadExtensionConfig(join(rootDir, "missing.json")).config, envCfg);

      const brokenPath = join(rootDir, "broken.json");
      writeFileSync(brokenPath, "{broken");
      assert.match(loadExtensionConfig(brokenPath).error ?? "", /invalid JSON/);

      // Reading a directory path surfaces a clean read error
      assert.match(loadExtensionConfig(rootDir).error ?? "", /could not read/);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  });

  it("validates config objects, coerces invalid optional fields, and round-trips serialization", () => {
    for (const [input, pattern] of [
      [null, /JSON object/],
      [[], /JSON object/],
      [{ mem: "   " }, /missing a valid "mem" path/],
    ] as const) {
      assert.match(parseExtensionConfigObject(input, "cfg.json").error ?? "", pattern);
    }

    const coerced = parseExtensionConfigObject(
      {
        mem: "/bin/mem",
        port: -1,
        sessionStartInjection: "yes",
        sessionStartMaxChars: 0,
      },
      "cfg.json",
    );
    assert.equal(coerced.config?.port, undefined);
    assert.equal(coerced.config?.sessionStartInjection, false);
    assert.equal(coerced.config?.sessionStartMaxChars, DEFAULT_SESSION_START_CONFIG.maxChars);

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
    assert.deepEqual(parsed.config, {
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
    assert.equal(serialized.toString("utf8").endsWith("\n"), true);
    assert.deepEqual(parseInstalledConfig(JSON.parse(serialized.toString("utf8"))), {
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
    for (const invalid of [null, [], "str", 42]) {
      assert.equal(parseInstalledConfig(invalid), null);
    }
  });
});
