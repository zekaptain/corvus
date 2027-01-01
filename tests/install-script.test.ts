import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseChecksums, renderHomebrewFormula } from "../scripts/render-homebrew-formula.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const INSTALL_SCRIPT = join(REPO_ROOT, "scripts", "install.sh");

function currentAssetName(): string {
  const os = process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  return `corvus-${os}-${arch}`;
}

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

async function runInstallScript(env: Record<string, string>) {
  const proc = Bun.spawn(["sh", INSTALL_SCRIPT], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: env.HOME ?? tmpdir(),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

describe("scripts/install.sh", () => {
  let tmp: string;
  let server: ReturnType<typeof Bun.serve> | null = null;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "corvus-install-sh-test-"));
  });

  afterEach(() => {
    if (server) {
      server.stop(true);
      server = null;
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  it("downloads, verifies SHA-256, installs atomically into CORVUS_INSTALL_DIR, and executes", async () => {
    const asset = currentAssetName();
    const payload = Buffer.from('#!/bin/sh\necho "corvus 0.1.0-fixture"\n', "utf8");
    const checksum = sha256(payload);
    const sums = `${checksum}  ${asset}\n`;

    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/SHA256SUMS.txt") {
          return new Response(sums, { status: 200 });
        }
        if (path === `/${asset}`) {
          return new Response(payload, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const installDir = join(tmp, "custom-bin");
    const res = await runInstallScript({
      HOME: tmp,
      CORVUS_INSTALL_DIR: installDir,
      CORVUS_RELEASE_BASE_URL: server.url.toString(),
    });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.match(res.stdout, /Installed corvus to/);
    assert.match(res.stdout, /Next: corvus setup/);

    const installed = join(installDir, "corvus");
    assert.ok(existsSync(installed));
    assert.equal(statSync(installed).mode & 0o777, 0o755);
    assert.equal(readFileSync(installed, "utf8"), payload.toString("utf8"));

    const exec = Bun.spawnSync([installed], { stdout: "pipe", stderr: "pipe" });
    assert.equal(exec.exitCode, 0);
    assert.equal(exec.stdout.toString("utf8").trim(), "corvus 0.1.0-fixture");
  });

  it("refuses to install when SHA-256 does not match", async () => {
    const asset = currentAssetName();
    const payload = Buffer.from('#!/bin/sh\necho "tampered"\n', "utf8");
    const wrongChecksum = "0".repeat(64);
    const sums = `${wrongChecksum}  ${asset}\n`;

    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/SHA256SUMS.txt") {
          return new Response(sums, { status: 200 });
        }
        if (path === `/${asset}`) {
          return new Response(payload, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const installDir = join(tmp, "bin");
    const res = await runInstallScript({
      HOME: tmp,
      CORVUS_INSTALL_DIR: installDir,
      CORVUS_RELEASE_BASE_URL: server.url.toString(),
    });
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr, /SHA-256 mismatch/);
    assert.ok(!existsSync(join(installDir, "corvus")));
  });

  it("fails cleanly on HTTP 404 or missing checksum entry", async () => {
    const asset = currentAssetName();
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/missing-bin/SHA256SUMS.txt") {
          return new Response(`${"a".repeat(64)}  ${asset}\n`, { status: 200 });
        }
        if (path === "/missing-sum/SHA256SUMS.txt") {
          return new Response(`${"a".repeat(64)}  corvus-other-arch\n`, { status: 200 });
        }
        if (path === `/missing-sum/${asset}`) {
          return new Response("binary", { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const installDir = join(tmp, "bin");
    const r404 = await runInstallScript({
      HOME: tmp,
      CORVUS_INSTALL_DIR: installDir,
      CORVUS_RELEASE_BASE_URL: new URL("/missing-bin", server.url).toString(),
    });
    assert.notEqual(r404.exitCode, 0);
    assert.match(r404.stderr, /failed to download/);
    assert.ok(!existsSync(join(installDir, "corvus")));

    const rMissingSum = await runInstallScript({
      HOME: tmp,
      CORVUS_INSTALL_DIR: installDir,
      CORVUS_RELEASE_BASE_URL: new URL("/missing-sum", server.url).toString(),
    });
    assert.notEqual(rMissingSum.exitCode, 0);
    assert.match(rMissingSum.stderr, /checksum entry/);
    assert.ok(!existsSync(join(installDir, "corvus")));
  });
});

describe("scripts/render-homebrew-formula.ts", () => {
  it("parses SHA256SUMS.txt and renders a complete Homebrew formula", () => {
    const s1 = "1".repeat(64);
    const s2 = "2".repeat(64);
    const s3 = "3".repeat(64);
    const s4 = "4".repeat(64);
    const checksums = parseChecksums(
      [
        `${s1}  corvus-darwin-arm64`,
        `${s2} *corvus-darwin-x64`,
        `${s3}  ./corvus-linux-arm64`,
        `${s4}  corvus-linux-x64`,
      ].join("\n"),
    );

    const formula = renderHomebrewFormula({ version: "v0.1.0", checksums });
    assert.match(formula, /class Corvus < Formula/);
    assert.match(formula, /license "Apache-2\.0"/);
    assert.match(formula, /depends_on "gum"/);
    assert.match(formula, /depends_on "zekaptain\/tap\/agent-memory"/);
    assert.match(formula, /releases\/download\/v0\.1\.0\/corvus-darwin-arm64/);
    assert.match(formula, new RegExp(`sha256 "${s1}"`));
    assert.match(formula, new RegExp(`sha256 "${s2}"`));
    assert.match(formula, new RegExp(`sha256 "${s3}"`));
    assert.match(formula, new RegExp(`sha256 "${s4}"`));
    assert.match(formula, /test do/);

    assert.throws(() => parseChecksums(`${s1}  corvus-darwin-arm64\n`), /corvus-darwin-x64/);
  });
});
