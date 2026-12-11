/**
 * Canonical configuration schema, defaults, environment resolution, parsing,
 * and serialization for the corvus omp extension.
 *
 * Kept self-contained inside `src/extension/` with zero `../` imports and zero
 * external runtime dependencies so both the installed extension and the CLI
 * share a single source of truth.
 */

import { readFileSync } from "node:fs";

export const DEFAULT_AGENT_ID = "oh-my-pi";
export const DEFAULT_MEM_COMMAND = "mem";
export const DEFAULT_AGENT_MEMORY_HOME = "~/.agent-memory";
export const DEFAULT_AGENT_MEMORY_PORT = 9494;
export const DEFAULT_TOOL_TIMEOUT_MS = 15_000;
export const DEFAULT_SESSION_START_INJECTION = false;
export const DEFAULT_SESSION_START_MAX_CHARS = 2400;
export const DEFAULT_SESSION_START_MAX_ITEMS = 12;
export const DEFAULT_SESSION_START_TIMEOUT_MS = 1500;

export interface SessionStartConfig {
  enabled: boolean;
  maxChars: number;
  maxItems: number;
  timeoutMs: number;
}

export const DEFAULT_SESSION_START_CONFIG: SessionStartConfig = {
  enabled: DEFAULT_SESSION_START_INJECTION,
  maxChars: DEFAULT_SESSION_START_MAX_CHARS,
  maxItems: DEFAULT_SESSION_START_MAX_ITEMS,
  timeoutMs: DEFAULT_SESSION_START_TIMEOUT_MS,
};

export interface ExtensionConfig {
  mem: string;
  home?: string;
  port?: number;
  spoolOnly?: boolean;
  stallTimeoutMs?: number;
  maxBufferedBytes?: number;
  closeDelayMs?: number;
  toolTimeoutMs?: number;
  sessionStartInjection?: boolean;
  sessionStartMaxChars?: number;
  sessionStartMaxItems?: number;
  sessionStartTimeoutMs?: number;
}

export interface SerializedConfigValues {
  managedBy: string;
  mem: string;
  home: string;
  port: number;
  spoolOnly: boolean;
  sessionStartInjection: boolean;
  sessionStartMaxChars: number;
  sessionStartMaxItems: number;
  sessionStartTimeoutMs: number;
}

export interface InstalledConfigValues {
  mem?: string;
  home?: string;
  port?: number;
  spoolOnly: boolean;
  sessionStart: SessionStartConfig;
}

interface StoredConfig {
  mem?: unknown;
  home?: unknown;
  port?: unknown;
  spool_only?: unknown;
  spoolOnly?: unknown;
  toolTimeoutMs?: unknown;
  tool_timeout_ms?: unknown;
  sessionStartInjection?: unknown;
  sessionStartMaxChars?: unknown;
  sessionStartMaxItems?: unknown;
  sessionStartTimeoutMs?: unknown;
}

export function parsePositiveTimeout(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

export function positiveIntOrDefault(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

export function parseSessionStartEnvOverride(
  raw: string | undefined = process.env.CORVUS_SESSION_START_INJECTION,
): boolean | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized === "1" || normalized === "true") {
    return true;
  }
  if (normalized === "0" || normalized === "false") {
    return false;
  }
  return undefined;
}

export function toSessionStartConfig(
  config: Pick<
    ExtensionConfig,
    | "sessionStartInjection"
    | "sessionStartMaxChars"
    | "sessionStartMaxItems"
    | "sessionStartTimeoutMs"
  >,
): SessionStartConfig {
  return {
    enabled:
      typeof config.sessionStartInjection === "boolean"
        ? config.sessionStartInjection
        : DEFAULT_SESSION_START_CONFIG.enabled,
    maxChars: positiveIntOrDefault(
      config.sessionStartMaxChars,
      DEFAULT_SESSION_START_CONFIG.maxChars,
    ),
    maxItems: positiveIntOrDefault(
      config.sessionStartMaxItems,
      DEFAULT_SESSION_START_CONFIG.maxItems,
    ),
    timeoutMs: positiveIntOrDefault(
      config.sessionStartTimeoutMs,
      DEFAULT_SESSION_START_CONFIG.timeoutMs,
    ),
  };
}

export function envExtensionConfig(): ExtensionConfig {
  const portRaw = process.env.AGENT_MEMORY_PORT;
  const portParsed = portRaw ? Number(portRaw) : undefined;
  const toolTimeoutMs = parsePositiveTimeout(process.env.CORVUS_TOOL_TIMEOUT_MS);
  return {
    mem: process.env.AGENT_MEMORY_MEM || DEFAULT_MEM_COMMAND,
    home: process.env.AGENT_MEMORY_HOME || undefined,
    port:
      portParsed !== undefined && Number.isInteger(portParsed) && portParsed > 0
        ? portParsed
        : undefined,
    spoolOnly: process.env.AGENT_MEMORY_SPOOL_ONLY === "1",
    ...(toolTimeoutMs !== undefined ? { toolTimeoutMs } : {}),
    sessionStartInjection: DEFAULT_SESSION_START_CONFIG.enabled,
    sessionStartMaxChars: DEFAULT_SESSION_START_CONFIG.maxChars,
    sessionStartMaxItems: DEFAULT_SESSION_START_CONFIG.maxItems,
    sessionStartTimeoutMs: DEFAULT_SESSION_START_CONFIG.timeoutMs,
  };
}

function parseStoredFields(
  parsed: unknown,
): (InstalledConfigValues & { toolTimeoutMs?: number }) | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const stored = parsed as StoredConfig;
  const mem = typeof stored.mem === "string" && stored.mem.trim() ? stored.mem : undefined;
  const home = typeof stored.home === "string" && stored.home.trim() ? stored.home : undefined;
  const port =
    typeof stored.port === "number" && Number.isInteger(stored.port) && stored.port > 0
      ? stored.port
      : undefined;
  const toolTimeoutMs =
    parsePositiveTimeout(stored.toolTimeoutMs) ??
    parsePositiveTimeout(stored.tool_timeout_ms) ??
    parsePositiveTimeout(process.env.CORVUS_TOOL_TIMEOUT_MS);
  const sessionStart = toSessionStartConfig(
    stored as Pick<
      ExtensionConfig,
      | "sessionStartInjection"
      | "sessionStartMaxChars"
      | "sessionStartMaxItems"
      | "sessionStartTimeoutMs"
    >,
  );
  return {
    mem,
    home,
    port,
    spoolOnly: stored.spool_only === true || stored.spoolOnly === true,
    ...(toolTimeoutMs !== undefined ? { toolTimeoutMs } : {}),
    sessionStart,
  };
}

export function parseExtensionConfigObject(
  parsed: unknown,
  sourceLabel: string,
): { config?: ExtensionConfig; error?: string } {
  const fields = parseStoredFields(parsed);
  if (!fields) {
    return { error: `${sourceLabel} must hold a JSON object` };
  }
  if (!fields.mem) {
    return { error: `${sourceLabel} is missing a valid "mem" path` };
  }
  return {
    config: {
      mem: fields.mem,
      home: fields.home,
      port: fields.port,
      spoolOnly: fields.spoolOnly,
      ...(fields.toolTimeoutMs !== undefined ? { toolTimeoutMs: fields.toolTimeoutMs } : {}),
      sessionStartInjection: fields.sessionStart.enabled,
      sessionStartMaxChars: fields.sessionStart.maxChars,
      sessionStartMaxItems: fields.sessionStart.maxItems,
      sessionStartTimeoutMs: fields.sessionStart.timeoutMs,
    },
  };
}

export function loadExtensionConfig(configPath: string): {
  config?: ExtensionConfig;
  error?: string;
} {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { config: envExtensionConfig() };
    }
    return { error: `could not read ${configPath} (${err instanceof Error ? err.message : err})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      error: `invalid JSON in ${configPath} (${err instanceof Error ? err.message : err})`,
    };
  }
  return parseExtensionConfigObject(parsed, configPath);
}

export function parseInstalledConfig(parsed: unknown): InstalledConfigValues | null {
  const fields = parseStoredFields(parsed);
  if (!fields) {
    return null;
  }
  return {
    mem: fields.mem,
    home: fields.home,
    port: fields.port,
    spoolOnly: fields.spoolOnly,
    sessionStart: fields.sessionStart,
  };
}

export function serializeExtensionConfig(values: SerializedConfigValues): Buffer {
  const payload = {
    managed_by: values.managedBy,
    mem: values.mem,
    home: values.home,
    port: values.port,
    spool_only: values.spoolOnly,
    sessionStartInjection: values.sessionStartInjection,
    sessionStartMaxChars: values.sessionStartMaxChars,
    sessionStartMaxItems: values.sessionStartMaxItems,
    sessionStartTimeoutMs: values.sessionStartTimeoutMs,
  };
  return Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
}
