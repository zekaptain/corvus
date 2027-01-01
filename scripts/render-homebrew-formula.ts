#!/usr/bin/env bun
/**
 * Render the Homebrew `corvus.rb` formula for `zekaptain/homebrew-tap`.
 *
 * Usage:
 *   bun run scripts/render-homebrew-formula.ts --version 0.1.0 --checksums dist/SHA256SUMS.txt [--repo zekaptain/corvus] [--out Formula/corvus.rb]
 *   bun run scripts/render-homebrew-formula.ts --version 0.1.0 --template [--out Formula/corvus.rb]
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const ASSETS = [
  "corvus-darwin-arm64",
  "corvus-darwin-x64",
  "corvus-linux-arm64",
  "corvus-linux-x64",
] as const;

type AssetName = (typeof ASSETS)[number];

const PLACEHOLDER_SHA256 = "REPLACE_WITH_RELEASE_SHA256";
const SHA256_RE = /^[0-9a-f]{64}$/;

export function parseChecksums(text: string): Record<AssetName, string> {
  const found = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([0-9a-fA-F]{64})\s+\*?(?:\.\/)?(\S+)$/);
    if (!match) continue;
    found.set(match[2], match[1].toLowerCase());
  }

  const out = {} as Record<AssetName, string>;
  for (const asset of ASSETS) {
    const sha = found.get(asset);
    if (!sha || !SHA256_RE.test(sha)) {
      throw new Error(`missing or invalid SHA-256 entry for ${asset} in checksums file`);
    }
    out[asset] = sha;
  }
  return out;
}

export function renderHomebrewFormula(options: {
  version: string;
  repo?: string;
  checksums: Record<AssetName, string>;
}): string {
  const version = options.version.replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`invalid version: ${options.version}`);
  }
  const repo = options.repo ?? "zekaptain/corvus";
  const base = `https://github.com/${repo}/releases/download/v${version}`;

  return `class Corvus < Formula
  desc "Standalone omp (oh-my-pi) memory extension backed by agent-memory"
  homepage "https://github.com/${repo}"
  version "${version}"
  license "Apache-2.0"

  depends_on "gum"
  depends_on "zekaptain/tap/agent-memory"

  on_macos do
    on_arm do
      url "${base}/corvus-darwin-arm64"
      sha256 "${options.checksums["corvus-darwin-arm64"]}"
    end
    on_intel do
      url "${base}/corvus-darwin-x64"
      sha256 "${options.checksums["corvus-darwin-x64"]}"
    end
  end

  on_linux do
    on_arm do
      url "${base}/corvus-linux-arm64"
      sha256 "${options.checksums["corvus-linux-arm64"]}"
    end
    on_intel do
      url "${base}/corvus-linux-x64"
      sha256 "${options.checksums["corvus-linux-x64"]}"
    end
  end

  def install
    os = OS.mac? ? "darwin" : "linux"
    arch = Hardware::CPU.arm? ? "arm64" : "x64"
    bin.install "corvus-#{os}-#{arch}" => "corvus"
  end

  test do
    assert_match "corvus #{version}", shell_output("#{bin}/corvus --version")
  end
end
`;
}

function parseCliArgs(argv: string[]): {
  version: string;
  repo: string;
  checksumsPath?: string;
  outPath?: string;
  template: boolean;
} {
  let version = "";
  let repo = "zekaptain/corvus";
  let checksumsPath: string | undefined;
  let outPath: string | undefined;
  let template = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--template") {
      template = true;
    } else if (arg === "--version") {
      version = argv[++i] ?? "";
    } else if (arg === "--repo") {
      repo = argv[++i] ?? "";
    } else if (arg === "--checksums") {
      checksumsPath = argv[++i];
    } else if (arg === "--out") {
      outPath = argv[++i];
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!version) {
    throw new Error("--version is required");
  }
  if (!template && !checksumsPath) {
    throw new Error("pass --checksums <SHA256SUMS.txt> or --template");
  }
  return { version, repo, checksumsPath, outPath, template };
}

if (import.meta.main) {
  const args = parseCliArgs(process.argv.slice(2));
  const checksums: Record<AssetName, string> = args.template
    ? {
        "corvus-darwin-arm64": PLACEHOLDER_SHA256,
        "corvus-darwin-x64": PLACEHOLDER_SHA256,
        "corvus-linux-arm64": PLACEHOLDER_SHA256,
        "corvus-linux-x64": PLACEHOLDER_SHA256,
      }
    : parseChecksums(readFileSync(resolve(args.checksumsPath as string), "utf8"));

  const rendered = renderHomebrewFormula({
    version: args.version,
    repo: args.repo,
    checksums,
  });

  if (args.outPath) {
    const out = resolve(args.outPath);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, rendered, "utf8");
    console.log(`Wrote ${out}`);
  } else {
    process.stdout.write(rendered);
  }
}
