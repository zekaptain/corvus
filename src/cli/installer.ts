/**
 * Safe install / status / uninstall logic for corvus.
 *
 * Owns strictly `<extensionsDir>/<MANAGED_EXTENSION_DIR_NAME>/`, guarded by an ownership
 * manifest (`manifest.json`) storing the owner marker, version, and SHA-256 hashes of
 * every managed file. Refuses to modify or remove foreign directories, unexpected user
 * files, or user-modified managed files.
 */

import { createHash } from "node:crypto";
import {
  constants,
  accessSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_FILE_NAME,
  CORVUS_VERSION,
  DEFAULT_EXTENSIONS_DIR,
  EXTENSION_SOURCE_FILES,
  LEGACY_EXTENSION_DIR_NAME,
  MANAGED_EXTENSION_DIR_NAME,
  MANAGED_FILES,
  MANIFEST_FILE_NAME,
  OWNER_MARKER,
} from "../constants.ts";
import {
  DEFAULT_AGENT_MEMORY_HOME,
  DEFAULT_AGENT_MEMORY_PORT,
  DEFAULT_AUTO_CAPTURE,
  DEFAULT_AUTO_CAPTURE_CONFIG,
  DEFAULT_MEM_COMMAND,
  DEFAULT_PER_TURN_RECALL,
  DEFAULT_PER_TURN_RECALL_CONFIG,
  DEFAULT_PER_TURN_RECALL_MAX_CHARS,
  DEFAULT_PER_TURN_RECALL_MAX_ITEMS,
  DEFAULT_PER_TURN_RECALL_TIMEOUT_MS,
  DEFAULT_SESSION_START_CONFIG,
  DEFAULT_SESSION_START_INJECTION,
  DEFAULT_SESSION_START_MAX_CHARS,
  DEFAULT_SESSION_START_MAX_ITEMS,
  DEFAULT_SESSION_START_TIMEOUT_MS,
  type InstalledConfigValues,
  type SerializedConfigValues,
  parseInstalledConfig,
  serializeExtensionConfig,
} from "../extension/config.ts";
import { getEmbeddedExtensionFiles } from "./embedded-extension.ts";

const PAYLOAD_FILES = [...EXTENSION_SOURCE_FILES, CONFIG_FILE_NAME] as const;
const SHA256_RE = /^[0-9a-f]{64}$/;

export class InstallerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstallerError";
  }
}

export type PresetName = "full" | "capture-only";

export const PRESET_CONFIGS: Record<
  PresetName,
  {
    sessionStartInjection: boolean;
    perTurnRecall: boolean;
    autoCapture: boolean;
  }
> = {
  full: {
    sessionStartInjection: true,
    perTurnRecall: true,
    autoCapture: true,
  },
  "capture-only": {
    sessionStartInjection: false,
    perTurnRecall: false,
    autoCapture: false,
  },
};

export function resolvePreset(raw: string): PresetName {
  if (raw === "full" || raw === "capture-only") {
    return raw;
  }
  throw new InstallerError(`invalid --preset ${raw}; expected full or capture-only`);
}

export interface ExtensionTargetOptions {
  dir?: string;
  mem?: string;
  home?: string;
  port?: number;
  spoolOnly?: boolean;
  preset?: PresetName;
  sessionStartInjection?: boolean;
  sessionStartMaxChars?: number;
  sessionStartMaxItems?: number;
  sessionStartTimeoutMs?: number;
  perTurnRecall?: boolean;
  perTurnRecallMaxChars?: number;
  perTurnRecallMaxItems?: number;
  perTurnRecallTimeoutMs?: number;
  autoCapture?: boolean;
  /** Override source directory containing extension files (for tests). */
  sourceDir?: string;
}

export type InstallOptions = ExtensionTargetOptions;
export type StatusOptions = ExtensionTargetOptions;

export interface UninstallOptions {
  dir?: string;
}

export interface SessionStartStatus {
  enabled: boolean;
  maxChars: number;
  maxItems: number;
  timeoutMs: number;
}

export interface PerTurnRecallStatus {
  enabled: boolean;
  maxChars: number;
  maxItems: number;
  timeoutMs: number;
}

export interface AutoCaptureStatus {
  enabled: boolean;
}

export interface InstallResult {
  target: string;
  action: "installed" | "updated" | "unchanged";
  command: string;
  sessionStart: SessionStartStatus;
  perTurnRecall: PerTurnRecallStatus;
  autoCapture: AutoCaptureStatus;
  otherExtensionsCount: number;
  siblingConflict: string | null;
  warnings: string[];
}

export interface StatusResult {
  ok: boolean;
  installed: boolean;
  target: string;
  version: string | null;
  files: Record<string, string>;
  command: string | null;
  sessionStartInjection: boolean | null;
  sessionStart: SessionStartStatus | null;
  perTurnRecall: PerTurnRecallStatus | null;
  autoCapture: AutoCaptureStatus | null;
  siblingConflict: string | null;
  warnings: string[];
  otherExtensionsCount: number;
  invalidReason: string | null;
}

export interface UninstallResult {
  target: string;
  removed: boolean;
  otherExtensionsCount: number;
}

interface Manifest {
  managed_by: string;
  version: string;
  files: Record<string, string>;
}

type DesiredConfigValues = Omit<SerializedConfigValues, "managedBy">;

type InspectionResult =
  | { state: "absent" }
  | { state: "invalid"; reason: string }
  | {
      state: "managed";
      manifest: Manifest;
      modified: string[];
      missing: string[];
      diskBytes: Record<string, Buffer>;
    };

export function expandTilde(inputPath: string): string {
  if (inputPath === "~") {
    return homedir();
  }
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return join(homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function defaultSourceDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "extension");
}

export function findExecutableOnPath(command: string): string | undefined {
  if (command.includes("/") || command.includes("\\")) {
    const abs = resolve(expandTilde(command));
    return isExecutableFile(abs) ? abs : undefined;
  }
  const pathEnv = process.env.PATH ?? "";
  for (const entry of pathEnv.split(process.platform === "win32" ? ";" : ":")) {
    if (!entry) continue;
    const candidate = join(entry, command);
    if (isExecutableFile(candidate)) {
      return resolve(candidate);
    }
  }
  return undefined;
}

export function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveMemForInstall(given?: string): string {
  const candidate = given ?? process.env.AGENT_MEMORY_MEM;
  if (candidate) {
    const resolved =
      candidate.includes("/") || candidate.includes("\\")
        ? resolve(expandTilde(candidate))
        : findExecutableOnPath(candidate);
    if (!resolved || !isExecutableFile(resolved)) {
      throw new InstallerError(`${candidate} is not an executable mem command`);
    }
    return resolved;
  }
  const found = findExecutableOnPath(DEFAULT_MEM_COMMAND);
  if (!found) {
    throw new InstallerError(
      "could not find an executable `mem` command on PATH; pass --mem <path>",
    );
  }
  return found;
}

export function resolveHome(given?: string): string {
  const raw = given ?? process.env.AGENT_MEMORY_HOME ?? DEFAULT_AGENT_MEMORY_HOME;
  return resolve(expandTilde(raw));
}

export function resolvePort(given?: number): number {
  if (given !== undefined) {
    if (!Number.isInteger(given) || given <= 0 || given > 65535) {
      throw new InstallerError(`invalid --port ${given}; expected integer 1..65535`);
    }
    return given;
  }
  const envPort = process.env.AGENT_MEMORY_PORT;
  if (envPort) {
    const parsed = Number(envPort);
    if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
      throw new InstallerError(`invalid AGENT_MEMORY_PORT=${envPort}`);
    }
    return parsed;
  }
  return DEFAULT_AGENT_MEMORY_PORT;
}

export function resolveExtensionsDir(given?: string): string {
  const raw = given ?? DEFAULT_EXTENSIONS_DIR;
  return resolve(expandTilde(raw));
}

function resolvePositiveIntOption(
  given: number | undefined,
  flag: string,
  fallback: number,
): number {
  if (given === undefined) {
    return fallback;
  }
  if (!Number.isInteger(given) || given <= 0) {
    throw new InstallerError(`invalid ${flag} ${given}; expected positive integer`);
  }
  return given;
}

function buildDesiredFiles(
  sourceDir: string | undefined,
  cfg: DesiredConfigValues,
): Record<string, { data: Buffer; mode: number }> {
  const files: Record<string, { data: Buffer; mode: number }> = {};
  const hashes: Record<string, string> = {};
  const embedded = sourceDir === undefined ? getEmbeddedExtensionFiles() : null;

  for (const name of EXTENSION_SOURCE_FILES) {
    let data: Buffer;
    if (embedded && Object.hasOwn(embedded, name)) {
      data = Buffer.from(embedded[name]);
    } else {
      const srcPath = join(sourceDir ?? defaultSourceDir(), name);
      try {
        const st = statSync(srcPath);
        if (!st.isFile()) {
          throw new InstallerError(`bundled extension file ${srcPath} is missing`);
        }
        data = readFileSync(srcPath);
      } catch (err) {
        if (err instanceof InstallerError) throw err;
        throw new InstallerError(`bundled extension file ${srcPath} is missing`);
      }
    }
    files[name] = { data, mode: 0o644 };
    hashes[name] = sha256Hex(data);
  }

  const configData = serializeExtensionConfig({
    managedBy: OWNER_MARKER,
    ...cfg,
  });
  files[CONFIG_FILE_NAME] = { data: configData, mode: 0o600 };
  hashes[CONFIG_FILE_NAME] = sha256Hex(configData);

  const manifest: Manifest = {
    managed_by: OWNER_MARKER,
    version: CORVUS_VERSION,
    files: hashes,
  };
  files[MANIFEST_FILE_NAME] = {
    data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
    mode: 0o644,
  };

  return files;
}

function isSafeManifestFileName(name: string): boolean {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name === MANIFEST_FILE_NAME ||
    name === "__proto__" ||
    name === "constructor" ||
    name === "prototype"
  ) {
    return false;
  }
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) {
    return false;
  }
  return true;
}

function parseManifest(manifestPath: string): Manifest | null {
  try {
    const st = lstatSync(manifestPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.managed_by !== OWNER_MARKER) {
      return null;
    }
    if (typeof obj.version !== "string" || !obj.version.trim()) {
      return null;
    }
    if (!obj.files || typeof obj.files !== "object" || Array.isArray(obj.files)) {
      return null;
    }
    const rawFiles = obj.files as Record<string, unknown>;
    const fileKeys = Object.keys(rawFiles);
    if (fileKeys.length === 0) {
      return null;
    }
    const cleanFiles = Object.create(null) as Record<string, string>;
    for (const key of fileKeys) {
      if (!isSafeManifestFileName(key)) {
        return null;
      }
      const val = rawFiles[key];
      if (typeof val !== "string" || !SHA256_RE.test(val)) {
        return null;
      }
      cleanFiles[key] = val;
    }
    return {
      managed_by: OWNER_MARKER,
      version: obj.version,
      files: cleanFiles,
    };
  } catch {
    return null;
  }
}

export function readInstalledConfig(configPath: string): InstalledConfigValues | null {
  try {
    const st = lstatSync(configPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
    return parseInstalledConfig(parsed);
  } catch {
    return null;
  }
}

function inspectTarget(target: string): InspectionResult {
  let targetStat: ReturnType<typeof lstatSync>;
  try {
    targetStat = lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { state: "absent" };
    }
    return {
      state: "invalid",
      reason: `${target} cannot be inspected (${err instanceof Error ? err.message : err})`,
    };
  }

  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    return {
      state: "invalid",
      reason: `${target} exists and is not a ${OWNER_MARKER} extension directory`,
    };
  }

  const manifest = parseManifest(join(target, MANIFEST_FILE_NAME));
  if (!manifest) {
    return {
      state: "invalid",
      reason: `${target} was not installed by ${OWNER_MARKER} (missing or invalid ${MANIFEST_FILE_NAME})`,
    };
  }

  const manifestFiles = Object.keys(manifest.files);
  const managedSet = new Set<string>([...manifestFiles, MANIFEST_FILE_NAME]);
  const entries = readdirSync(target);
  const extras = entries.filter((name) => !managedSet.has(name)).sort();
  if (extras.length > 0) {
    return {
      state: "invalid",
      reason: `${target} contains files not managed by ${OWNER_MARKER} (${extras.join(", ")})`,
    };
  }

  const badEntries: string[] = [];
  for (const name of entries) {
    const entryPath = join(target, name);
    const st = lstatSync(entryPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      badEntries.push(name);
    }
  }
  if (badEntries.length > 0) {
    return {
      state: "invalid",
      reason: `${target} contains unexpected non-file entries (${badEntries.sort().join(", ")})`,
    };
  }

  const modified: string[] = [];
  const missing: string[] = [];
  const diskBytes: Record<string, Buffer> = {};

  for (const name of manifestFiles) {
    const filePath = join(target, name);
    let bytes: Buffer;
    try {
      bytes = readFileSync(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        missing.push(name);
        continue;
      }
      throw err;
    }
    diskBytes[name] = bytes;
    if (sha256Hex(bytes) !== manifest.files[name]) {
      modified.push(name);
    }
  }

  return {
    state: "managed",
    manifest,
    modified,
    missing,
    diskBytes,
  };
}

function writeAtomic(filePath: string, data: Buffer, mode: number): void {
  const dir = dirname(filePath);
  let tempDir: string | null = null;
  try {
    tempDir = mkdtempSync(join(dir, ".tmp-"));
    const tempFile = join(tempDir, "part");
    writeFileSync(tempFile, data);
    chmodSync(tempFile, mode);
    renameSync(tempFile, filePath);
  } catch (err) {
    throw new InstallerError(
      `${filePath} cannot be written (${err instanceof Error ? err.message : err}); nothing was changed`,
    );
  } finally {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

function assertCleanManagedDir(
  target: string,
  inspected: Extract<InspectionResult, { state: "managed" }>,
  verb: "overwrite" | "remove",
): void {
  if (inspected.missing.length === 0 && inspected.modified.length === 0) {
    return;
  }
  const problems: string[] = [];
  if (inspected.modified.length > 0) {
    problems.push(`user-modified file(s): ${inspected.modified.join(", ")}`);
  }
  if (inspected.missing.length > 0) {
    problems.push(`missing file(s): ${inspected.missing.join(", ")}`);
  }
  throw new InstallerError(
    `${target} has ${problems.join(" and ")}; refusing to ${verb}. Nothing was changed`,
  );
}

function uninstalledStatusResult(
  target: string,
  siblingConflict: string | null,
  warnings: string[],
  otherExtensionsCount: number,
  invalidReason: string | null,
): StatusResult {
  return {
    ok: false,
    installed: false,
    target,
    version: null,
    files: {},
    command: null,
    sessionStartInjection: null,
    sessionStart: null,
    perTurnRecall: null,
    autoCapture: null,
    siblingConflict,
    warnings,
    otherExtensionsCount,
    invalidReason,
  };
}

function countOtherExtensions(extensionsDir: string): number {
  try {
    if (!statSync(extensionsDir).isDirectory()) {
      return 0;
    }
    return readdirSync(extensionsDir).filter((name) => name !== MANAGED_EXTENSION_DIR_NAME).length;
  } catch {
    return 0;
  }
}

export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function detectSiblingConflict(extensionsDir: string): { path: string; warning: string } | null {
  const managedName: string = MANAGED_EXTENSION_DIR_NAME;
  if (managedName === LEGACY_EXTENSION_DIR_NAME) {
    return null;
  }
  const siblingPath = join(extensionsDir, LEGACY_EXTENSION_DIR_NAME);
  try {
    lstatSync(siblingPath);
  } catch {
    return null;
  }
  return {
    path: siblingPath,
    warning: `sibling ${LEGACY_EXTENSION_DIR_NAME} extension found at ${siblingPath}; omp auto-loads both extensions, causing duplicate session capture. Run \`mem extension uninstall\` to prevent duplicate capture`,
  };
}

function formatMemCommand(mem: string, home?: string, port?: number, spoolOnly?: boolean): string {
  const parts = [mem];
  if (home) {
    parts.push("--home", home);
  }
  if (port !== undefined) {
    parts.push("--port", String(port));
  }
  parts.push("records");
  if (spoolOnly) {
    parts.push("--spool-only");
  }
  return parts.map(shellQuote).join(" ");
}

export function installExtension(options: InstallOptions): InstallResult {
  const extensionsDir = resolveExtensionsDir(options.dir);
  const memPath = resolveMemForInstall(options.mem);
  const homePath = resolveHome(options.home);
  const port = resolvePort(options.port);
  const spoolOnly = Boolean(options.spoolOnly);
  const presetDefaults =
    options.preset !== undefined ? PRESET_CONFIGS[resolvePreset(options.preset)] : undefined;
  const sessionStartInjection =
    options.sessionStartInjection ??
    presetDefaults?.sessionStartInjection ??
    DEFAULT_SESSION_START_INJECTION;
  const sessionStartMaxChars = resolvePositiveIntOption(
    options.sessionStartMaxChars,
    "--session-start-max-chars",
    DEFAULT_SESSION_START_MAX_CHARS,
  );
  const sessionStartMaxItems = resolvePositiveIntOption(
    options.sessionStartMaxItems,
    "--session-start-max-items",
    DEFAULT_SESSION_START_MAX_ITEMS,
  );
  const sessionStartTimeoutMs = resolvePositiveIntOption(
    options.sessionStartTimeoutMs,
    "--session-start-timeout-ms",
    DEFAULT_SESSION_START_TIMEOUT_MS,
  );
  const perTurnRecall =
    options.perTurnRecall ?? presetDefaults?.perTurnRecall ?? DEFAULT_PER_TURN_RECALL;
  const perTurnRecallMaxChars = resolvePositiveIntOption(
    options.perTurnRecallMaxChars,
    "--per-turn-recall-max-chars",
    DEFAULT_PER_TURN_RECALL_MAX_CHARS,
  );
  const perTurnRecallMaxItems = resolvePositiveIntOption(
    options.perTurnRecallMaxItems,
    "--per-turn-recall-max-items",
    DEFAULT_PER_TURN_RECALL_MAX_ITEMS,
  );
  const perTurnRecallTimeoutMs = resolvePositiveIntOption(
    options.perTurnRecallTimeoutMs,
    "--per-turn-recall-timeout-ms",
    DEFAULT_PER_TURN_RECALL_TIMEOUT_MS,
  );
  const autoCapture = options.autoCapture ?? presetDefaults?.autoCapture ?? DEFAULT_AUTO_CAPTURE;
  const sourceDir = options.sourceDir;

  if (existsSync(extensionsDir)) {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(extensionsDir);
    } catch (err) {
      throw new InstallerError(
        `${extensionsDir} cannot be accessed (${err instanceof Error ? err.message : err})`,
      );
    }
    if (!st.isDirectory()) {
      throw new InstallerError(`${extensionsDir} exists and is not a directory`);
    }
  } else {
    const parent = dirname(extensionsDir);
    if (!existsSync(parent) || !statSync(parent).isDirectory()) {
      throw new InstallerError(
        `${parent} does not exist. omp reads ~/.omp/agent/extensions or a project's .omp/extensions; pass --dir`,
      );
    }
    try {
      mkdirSync(extensionsDir);
    } catch (err) {
      throw new InstallerError(
        `${extensionsDir} cannot be created (${err instanceof Error ? err.message : err})`,
      );
    }
  }

  const target = join(extensionsDir, MANAGED_EXTENSION_DIR_NAME);
  const desired = buildDesiredFiles(sourceDir, {
    mem: memPath,
    home: homePath,
    port,
    spoolOnly,
    sessionStartInjection,
    sessionStartMaxChars,
    sessionStartMaxItems,
    sessionStartTimeoutMs,
    perTurnRecall,
    perTurnRecallMaxChars,
    perTurnRecallMaxItems,
    perTurnRecallTimeoutMs,
    autoCapture,
  });
  const command = formatMemCommand(memPath, homePath, port, spoolOnly);
  const sessionStart: SessionStartStatus = {
    enabled: sessionStartInjection,
    maxChars: sessionStartMaxChars,
    maxItems: sessionStartMaxItems,
    timeoutMs: sessionStartTimeoutMs,
  };
  const perTurnRecallStatus: PerTurnRecallStatus = {
    enabled: perTurnRecall,
    maxChars: perTurnRecallMaxChars,
    maxItems: perTurnRecallMaxItems,
    timeoutMs: perTurnRecallTimeoutMs,
  };
  const autoCaptureStatus: AutoCaptureStatus = {
    enabled: autoCapture,
  };
  const inspected = inspectTarget(target);

  if (inspected.state === "invalid") {
    throw new InstallerError(`${inspected.reason}; nothing was changed`);
  }

  const sibling = detectSiblingConflict(extensionsDir);
  const warnings = sibling ? [sibling.warning] : [];

  if (inspected.state === "managed") {
    assertCleanManagedDir(target, inspected, "overwrite");

    const payloadSet = new Set<string>(PAYLOAD_FILES);
    const retiredFiles = Object.keys(inspected.manifest.files).filter(
      (name) => !payloadSet.has(name),
    );
    const unchanged =
      retiredFiles.length === 0 &&
      MANAGED_FILES.every((name) => {
        const onDisk =
          name === MANIFEST_FILE_NAME
            ? readFileSync(join(target, name))
            : inspected.diskBytes[name];
        return Boolean(onDisk?.equals(desired[name].data));
      });
    if (unchanged) {
      return {
        target,
        action: "unchanged",
        command,
        sessionStart,
        perTurnRecall: perTurnRecallStatus,
        autoCapture: autoCaptureStatus,
        otherExtensionsCount: countOtherExtensions(extensionsDir),
        siblingConflict: sibling?.path ?? null,
        warnings,
      };
    }

    const writtenRollbacks: Array<{
      path: string;
      previous?: Buffer;
      mode: number;
    }> = [];
    const removedRollbacks: Array<{
      path: string;
      previous: Buffer;
      mode: number;
    }> = [];
    try {
      for (const name of PAYLOAD_FILES) {
        const dest = join(target, name);
        const { data, mode } = desired[name];
        const previous = inspected.diskBytes[name];
        if (!previous?.equals(data)) {
          const prevMode = previous ? statSync(dest).mode & 0o777 : mode;
          writeAtomic(dest, data, mode);
          writtenRollbacks.push({ path: dest, previous, mode: prevMode });
        }
      }
      for (const name of retiredFiles) {
        const retiredPath = join(target, name);
        const prevBytes = inspected.diskBytes[name];
        let prevMode = 0o644;
        try {
          prevMode = statSync(retiredPath).mode & 0o777;
          unlinkSync(retiredPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
            continue;
          }
          throw new InstallerError(
            `${retiredPath} cannot be removed (${err instanceof Error ? err.message : err}); nothing was changed`,
          );
        }
        if (prevBytes !== undefined) {
          removedRollbacks.push({ path: retiredPath, previous: prevBytes, mode: prevMode });
        }
      }
      const manifestEntry = desired[MANIFEST_FILE_NAME];
      writeAtomic(join(target, MANIFEST_FILE_NAME), manifestEntry.data, manifestEntry.mode);
    } catch (err) {
      for (const removed of removedRollbacks.reverse()) {
        try {
          writeAtomic(removed.path, removed.previous, removed.mode);
        } catch {
          // Best-effort rollback.
        }
      }
      for (const written of writtenRollbacks.reverse()) {
        try {
          if (written.previous !== undefined) {
            writeAtomic(written.path, written.previous, written.mode);
          } else {
            unlinkSync(written.path);
          }
        } catch {
          // Best-effort rollback.
        }
      }
      throw err;
    }

    return {
      target,
      action: "updated",
      command,
      sessionStart,
      perTurnRecall: perTurnRecallStatus,
      autoCapture: autoCaptureStatus,
      otherExtensionsCount: countOtherExtensions(extensionsDir),
      siblingConflict: sibling?.path ?? null,
      warnings,
    };
  }

  // Fresh install: stage in a sibling temp directory and atomically rename into place.
  let staging: string | null = null;
  try {
    staging = mkdtempSync(join(extensionsDir, `.${MANAGED_EXTENSION_DIR_NAME}.`));
    for (const name of MANAGED_FILES) {
      const dest = join(staging, name);
      writeFileSync(dest, desired[name].data);
      chmodSync(dest, desired[name].mode);
    }
    renameSync(staging, target);
  } catch (err) {
    if (staging) {
      rmSync(staging, { recursive: true, force: true });
    }
    throw new InstallerError(
      `${target} cannot be written (${err instanceof Error ? err.message : err}); nothing was changed`,
    );
  }

  return {
    target,
    action: "installed",
    command,
    sessionStart,
    perTurnRecall: perTurnRecallStatus,
    autoCapture: autoCaptureStatus,
    otherExtensionsCount: countOtherExtensions(extensionsDir),
    siblingConflict: sibling?.path ?? null,
    warnings,
  };
}

export function statusExtension(options: StatusOptions): StatusResult {
  const presetDefaults =
    options.preset !== undefined ? PRESET_CONFIGS[resolvePreset(options.preset)] : undefined;
  const extensionsDir = resolveExtensionsDir(options.dir);
  const target = join(extensionsDir, MANAGED_EXTENSION_DIR_NAME);
  const sourceDir = options.sourceDir;
  const inspected = inspectTarget(target);
  const sibling = detectSiblingConflict(extensionsDir);
  const warnings = sibling ? [sibling.warning] : [];
  const otherExtensionsCount = countOtherExtensions(extensionsDir);

  if (inspected.state === "absent") {
    return uninstalledStatusResult(
      target,
      sibling?.path ?? null,
      warnings,
      otherExtensionsCount,
      null,
    );
  }

  if (inspected.state === "invalid") {
    return uninstalledStatusResult(
      target,
      sibling?.path ?? null,
      warnings,
      otherExtensionsCount,
      inspected.reason,
    );
  }

  const installedCfg = readInstalledConfig(join(target, CONFIG_FILE_NAME));
  const memForComparison =
    options.mem !== undefined
      ? resolveMemForStatus(options.mem)
      : process.env.AGENT_MEMORY_MEM
        ? resolveMemForStatus(process.env.AGENT_MEMORY_MEM)
        : (installedCfg?.mem ?? findExecutableOnPath(DEFAULT_MEM_COMMAND) ?? DEFAULT_MEM_COMMAND);

  const homePath = resolveHome(
    options.home ?? (process.env.AGENT_MEMORY_HOME ? undefined : installedCfg?.home),
  );
  const port = resolvePort(
    options.port ?? (process.env.AGENT_MEMORY_PORT ? undefined : installedCfg?.port),
  );
  const spoolOnly = options.spoolOnly ?? installedCfg?.spoolOnly ?? false;

  const installedSessionStart = installedCfg?.sessionStart ?? DEFAULT_SESSION_START_CONFIG;
  const comparedSessionStartInjection =
    options.sessionStartInjection ??
    presetDefaults?.sessionStartInjection ??
    installedSessionStart.enabled;
  const comparedMaxChars = resolvePositiveIntOption(
    options.sessionStartMaxChars,
    "--session-start-max-chars",
    installedSessionStart.maxChars,
  );
  const comparedMaxItems = resolvePositiveIntOption(
    options.sessionStartMaxItems,
    "--session-start-max-items",
    installedSessionStart.maxItems,
  );
  const comparedTimeoutMs = resolvePositiveIntOption(
    options.sessionStartTimeoutMs,
    "--session-start-timeout-ms",
    installedSessionStart.timeoutMs,
  );

  const installedPerTurn = installedCfg?.perTurnRecall ?? DEFAULT_PER_TURN_RECALL_CONFIG;
  const comparedPerTurnRecall =
    options.perTurnRecall ?? presetDefaults?.perTurnRecall ?? installedPerTurn.enabled;
  const comparedPerTurnMaxChars = resolvePositiveIntOption(
    options.perTurnRecallMaxChars,
    "--per-turn-recall-max-chars",
    installedPerTurn.maxChars,
  );
  const comparedPerTurnMaxItems = resolvePositiveIntOption(
    options.perTurnRecallMaxItems,
    "--per-turn-recall-max-items",
    installedPerTurn.maxItems,
  );
  const comparedPerTurnTimeoutMs = resolvePositiveIntOption(
    options.perTurnRecallTimeoutMs,
    "--per-turn-recall-timeout-ms",
    installedPerTurn.timeoutMs,
  );
  const installedAutoCapture = installedCfg?.autoCapture ?? DEFAULT_AUTO_CAPTURE_CONFIG;
  const comparedAutoCapture =
    options.autoCapture ?? presetDefaults?.autoCapture ?? installedAutoCapture.enabled;

  const desired = buildDesiredFiles(sourceDir, {
    mem: memForComparison,
    home: homePath,
    port,
    spoolOnly,
    sessionStartInjection: comparedSessionStartInjection,
    sessionStartMaxChars: comparedMaxChars,
    sessionStartMaxItems: comparedMaxItems,
    sessionStartTimeoutMs: comparedTimeoutMs,
    perTurnRecall: comparedPerTurnRecall,
    perTurnRecallMaxChars: comparedPerTurnMaxChars,
    perTurnRecallMaxItems: comparedPerTurnMaxItems,
    perTurnRecallTimeoutMs: comparedPerTurnTimeoutMs,
    autoCapture: comparedAutoCapture,
  });

  const fileStates: Record<string, string> = {};
  const payloadSet = new Set<string>(PAYLOAD_FILES);
  const missingSet = new Set<string>(inspected.missing);
  const modifiedSet = new Set<string>(inspected.modified);
  for (const name of PAYLOAD_FILES) {
    if (missingSet.has(name)) {
      fileStates[name] = "missing";
    } else if (modifiedSet.has(name)) {
      fileStates[name] = "modified";
    } else if (!Object.hasOwn(inspected.manifest.files, name)) {
      fileStates[name] = "out of date";
    } else if (inspected.diskBytes[name]?.equals(desired[name].data)) {
      fileStates[name] = "installed";
    } else {
      fileStates[name] = name === CONFIG_FILE_NAME ? "differs" : "out of date";
    }
  }
  for (const name of Object.keys(inspected.manifest.files)) {
    if (payloadSet.has(name)) {
      continue;
    }
    if (missingSet.has(name)) {
      fileStates[name] = "missing";
    } else if (modifiedSet.has(name)) {
      fileStates[name] = "modified";
    } else {
      fileStates[name] = "obsolete";
    }
  }

  const command = installedCfg?.mem
    ? formatMemCommand(
        installedCfg.mem,
        installedCfg.home,
        installedCfg.port,
        installedCfg.spoolOnly,
      )
    : null;

  const sessionStartStatus: SessionStartStatus = {
    enabled: installedSessionStart.enabled,
    maxChars: installedSessionStart.maxChars,
    maxItems: installedSessionStart.maxItems,
    timeoutMs: installedSessionStart.timeoutMs,
  };
  const perTurnRecallStatus: PerTurnRecallStatus = {
    enabled: installedPerTurn.enabled,
    maxChars: installedPerTurn.maxChars,
    maxItems: installedPerTurn.maxItems,
    timeoutMs: installedPerTurn.timeoutMs,
  };
  const autoCaptureStatus: AutoCaptureStatus = {
    enabled: installedAutoCapture.enabled,
  };

  const ok =
    inspected.manifest.version === CORVUS_VERSION &&
    Object.values(fileStates).every((state) => state === "installed");

  return {
    ok,
    installed: true,
    target,
    version: inspected.manifest.version,
    files: fileStates,
    command,
    sessionStartInjection: installedSessionStart.enabled,
    sessionStart: sessionStartStatus,
    perTurnRecall: perTurnRecallStatus,
    autoCapture: autoCaptureStatus,
    siblingConflict: sibling?.path ?? null,
    warnings,
    otherExtensionsCount,
    invalidReason: null,
  };
}

function resolveMemForStatus(given: string): string {
  if (isAbsolute(given) || given.includes("/") || given.includes("\\")) {
    return resolve(expandTilde(given));
  }
  return findExecutableOnPath(given) ?? given;
}

export function uninstallExtension(options: UninstallOptions): UninstallResult {
  const extensionsDir = resolveExtensionsDir(options.dir);
  const target = join(extensionsDir, MANAGED_EXTENSION_DIR_NAME);
  const inspected = inspectTarget(target);

  if (inspected.state === "absent") {
    return {
      target,
      removed: false,
      otherExtensionsCount: countOtherExtensions(extensionsDir),
    };
  }

  if (inspected.state === "invalid") {
    throw new InstallerError(`${inspected.reason}; nothing was changed`);
  }

  assertCleanManagedDir(target, inspected, "remove");

  try {
    for (const name of [...Object.keys(inspected.manifest.files), MANIFEST_FILE_NAME]) {
      const filePath = join(target, name);
      try {
        unlinkSync(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
      }
    }
    rmdirSync(target);
  } catch (err) {
    throw new InstallerError(
      `${target} cannot be removed (${err instanceof Error ? err.message : err})`,
    );
  }

  return {
    target,
    removed: true,
    otherExtensionsCount: countOtherExtensions(extensionsDir),
  };
}
