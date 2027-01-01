import { describe, expect } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseChecksums, renderHomebrewFormula } from "../scripts/render-homebrew-formula.ts";
import { test } from "./helpers/fixtures.ts";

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

describe.skipIf(process.platform === "win32")("scripts/install.sh", () => {
  test("downloads, verifies SHA-256, installs, and executes", async ({ tmpDir, cleanup }) => {
    const asset = currentAssetName();
    const payload = Buffer.from('#!/bin/sh\necho "corvus 0.1.0-fixture"\n', "utf8");
    const checksum = sha256(payload);
    const sums = `${checksum}  ${asset}\n`;

    const server = cleanup.track(
      Bun.serve({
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
      }),
      (s) => s.stop(true),
    );

    const installDir = join(tmpDir, "custom-bin");
    const res = await runInstallScript({
      HOME: tmpDir,
      CORVUS_INSTALL_DIR: installDir,
      CORVUS_RELEASE_BASE_URL: server.url.toString(),
    });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/Installed corvus to/);
    expect(res.stdout).toMatch(/Next: corvus setup/);

    const installed = join(installDir, "corvus");
    expect(existsSync(installed)).toBe(true);
    expect(statSync(installed).mode & 0o777).toBe(0o755);
    expect(readFileSync(installed, "utf8")).toBe(payload.toString("utf8"));

    const exec = Bun.spawnSync([installed], { stdout: "pipe", stderr: "pipe" });
    expect(exec.exitCode).toBe(0);
    expect(exec.stdout.toString("utf8").trim()).toBe("corvus 0.1.0-fixture");
  });

  test("refuses to install when SHA-256 does not match", async ({ tmpDir, cleanup }) => {
    const asset = currentAssetName();
    const payload = Buffer.from('#!/bin/sh\necho "tampered"\n', "utf8");
    const wrongChecksum = "0".repeat(64);
    const sums = `${wrongChecksum}  ${asset}\n`;

    const server = cleanup.track(
      Bun.serve({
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
      }),
      (s) => s.stop(true),
    );

    const installDir = join(tmpDir, "bin");
    const res = await runInstallScript({
      HOME: tmpDir,
      CORVUS_INSTALL_DIR: installDir,
      CORVUS_RELEASE_BASE_URL: server.url.toString(),
    });
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toMatch(/SHA-256 mismatch/);
    expect(existsSync(join(installDir, "corvus"))).toBe(false);
  });

  test("fails cleanly on HTTP 404 or missing checksum entry", async ({ tmpDir, cleanup }) => {
    const asset = currentAssetName();
    const server = cleanup.track(
      Bun.serve({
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
      }),
      (s) => s.stop(true),
    );

    const installDir = join(tmpDir, "bin");
    const r404 = await runInstallScript({
      HOME: tmpDir,
      CORVUS_INSTALL_DIR: installDir,
      CORVUS_RELEASE_BASE_URL: new URL("/missing-bin", server.url).toString(),
    });
    expect(r404.exitCode).not.toBe(0);
    expect(r404.stderr).toMatch(/failed to download/);
    expect(existsSync(join(installDir, "corvus"))).toBe(false);

    const rMissingSum = await runInstallScript({
      HOME: tmpDir,
      CORVUS_INSTALL_DIR: installDir,
      CORVUS_RELEASE_BASE_URL: new URL("/missing-sum", server.url).toString(),
    });
    expect(rMissingSum.exitCode).not.toBe(0);
    expect(rMissingSum.stderr).toMatch(/checksum entry/);
    expect(existsSync(join(installDir, "corvus"))).toBe(false);
  });
});

describe("scripts/render-homebrew-formula.ts", () => {
  test("parses SHA256SUMS.txt and renders Homebrew formula", () => {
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
    expect(formula).toMatch(/class Corvus < Formula/);
    expect(formula).toMatch(/license "Apache-2\.0"/);
    expect(formula).toMatch(/depends_on "gum"/);
    expect(formula).toMatch(/depends_on "zekaptain\/tap\/agent-memory"/);
    expect(formula).toMatch(/releases\/download\/v0\.1\.0\/corvus-darwin-arm64/);
    expect(formula).toMatch(new RegExp(`sha256 "${s1}"`));
    expect(formula).toMatch(new RegExp(`sha256 "${s2}"`));
    expect(formula).toMatch(new RegExp(`sha256 "${s3}"`));
    expect(formula).toMatch(new RegExp(`sha256 "${s4}"`));
    expect(formula).toMatch(/test do/);

    expect(() => parseChecksums(`${s1}  corvus-darwin-arm64\n`)).toThrow(/corvus-darwin-x64/);
  });
});
