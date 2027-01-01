#!/usr/bin/env bun
/**
 * Compile a self-contained standalone `corvus` binary with all extension source
 * files embedded byte-for-byte via base64.
 *
 * Usage:
 *   bun run scripts/build-binary.ts [--target bun-darwin-arm64] [--outfile dist/corvus]
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXTENSION_SOURCE_FILES } from "../src/constants.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv: string[]): { target?: string; outfile: string } {
  let target: string | undefined;
  let outfile = join(REPO_ROOT, "dist", "corvus");

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target") {
      const next = argv[i + 1];
      if (!next) throw new Error("--target requires a value");
      target = next;
      i += 1;
    } else if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
    } else if (arg === "--outfile") {
      const next = argv[i + 1];
      if (!next) throw new Error("--outfile requires a value");
      outfile = resolve(next);
      i += 1;
    } else if (arg.startsWith("--outfile=")) {
      outfile = resolve(arg.slice("--outfile=".length));
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  return { target, outfile };
}

function buildEntrySource(): string {
  const srcDir = join(REPO_ROOT, "src", "extension");
  const embeddedModule = join(REPO_ROOT, "src", "cli", "embedded-extension.ts");
  const cliModule = join(REPO_ROOT, "src", "cli", "index.ts");
  const entries = EXTENSION_SOURCE_FILES.map((name) => {
    const bytes = readFileSync(join(srcDir, name));
    return `  ${JSON.stringify(name)}: Buffer.from(${JSON.stringify(bytes.toString("base64"))}, "base64"),`;
  });

  return [
    `import { registerEmbeddedExtensionFiles } from ${JSON.stringify(embeddedModule)};`,
    `import { runCliAsync } from ${JSON.stringify(cliModule)};`,
    "",
    "registerEmbeddedExtensionFiles({",
    ...entries,
    "});",
    "",
    "process.exitCode = await runCliAsync(process.argv.slice(2));",
    "",
  ].join("\n");
}

function main(): void {
  const { target, outfile } = parseArgs(process.argv.slice(2));
  mkdirSync(dirname(outfile), { recursive: true });

  const tempDir = mkdtempSync(join(tmpdir(), "corvus-compile-"));
  const entryPath = join(tempDir, "entry.ts");
  try {
    writeFileSync(entryPath, buildEntrySource(), "utf8");
    const cmd = [process.execPath, "build", "--compile", "--outfile", outfile];
    if (target) {
      cmd.push(`--target=${target}`);
    }
    cmd.push(entryPath);

    const res = Bun.spawnSync(cmd, {
      cwd: REPO_ROOT,
      stdio: ["ignore", "inherit", "inherit"],
    });
    if (res.exitCode !== 0) {
      process.exitCode = res.exitCode ?? 1;
      return;
    }
    console.log(`Built standalone binary: ${outfile}${target ? ` (${target})` : ""}`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main();
