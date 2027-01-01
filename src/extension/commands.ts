/**
 * User-facing `/corvus` slash command registered via `pi.registerCommand`.
 *
 * - Registered as `/corvus` (never `/memory`).
 * - Emits formatted output via `pi.sendMessage({ customType: "corvus-command", content, display: true })`
 *   so it surfaces in both headless and interactive runs without misclassifying as `user_msg`.
 * - Notifies interactive UI concisely via `ctx.ui.notify` and `ctx.ui.setStatus` when `ctx.hasUI`.
 * - Supports `status`, `inject [status|on|off|preview]`, `capture [status|on|off]`, and `help`.
 * - Never exposes any `approve` subcommand (approval remains terminal-only via `mem review`).
 */

import type { AutoCaptureController, AutoCaptureStatusSnapshot } from "./auto-capture.ts";
import type { BridgePort, BridgeStatusSnapshot } from "./bridge.ts";
import {
  CORVUS_GRAPH_SHORTCUT_LABEL,
  formatGraphDocumentText,
  openGraphOverlay,
  resolveGraphDocument,
} from "./graph-overlay.ts";
import {
  type OmpCommandCompletion,
  type OmpCommandDefinition,
  type OmpCommandRegistrar,
  type OmpCommandResult,
  type OmpContext,
  OmpHost,
  readSessionRef,
} from "./omp.ts";
import {
  CORVUS_INSPECT_SHORTCUT_LABEL,
  formatCorvusStatusBadge,
  formatOverlayDocumentText,
  openInjectionOverlay,
  resolveInspectionDocument,
} from "./overlay.ts";
import type {
  PerTurnPreviewResult,
  SessionStartInjector,
  SessionStartStatusSnapshot,
} from "./session-start.ts";
import type { RecordSink, SinkStatusSnapshot } from "./sink.ts";

export const CORVUS_COMMAND_NAME = "corvus";
export const CORVUS_COMMAND_CUSTOM_TYPE = "corvus-command";
const DEFAULT_STATUS_TIMEOUT_MS = 2_000;

export interface CommandRegistrationOptions {
  sink: RecordSink | null;
  bridge: BridgePort | null;
  injector: SessionStartInjector | null;
  autoCapture?: AutoCaptureController | null;
  host?: OmpHost;
  disabledReason?: string;
  statusTimeoutMs?: number;
  onStatusSync?: (ctx: OmpContext | undefined) => void;
}

const COMMAND_COMPLETIONS: OmpCommandCompletion[] = [
  { value: "status", label: "status — Show ledger, capture, bridge, and injection status" },
  {
    value: "inject status",
    label: "inject status — Show session-start & per-turn recall settings",
  },
  { value: "inject on", label: "inject on — Enable memory injection for this session" },
  { value: "inject off", label: "inject off — Disable memory injection for this session" },
  {
    value: "inject show",
    label: `inject show — Inspect injected or upcoming memories (${CORVUS_INSPECT_SHORTCUT_LABEL})`,
  },
  {
    value: "inject preview",
    label: "inject preview [query] — Preview session-start & optional per-turn recall",
  },
  { value: "capture status", label: "capture status — Show background auto-capture status" },
  { value: "capture on", label: "capture on — Enable background auto-capture for this session" },
  { value: "capture off", label: "capture off — Disable background auto-capture for this session" },
  {
    value: "graph",
    label: `graph [scope|entity] — Explore 3D memory graph (${CORVUS_GRAPH_SHORTCUT_LABEL})`,
  },
  {
    value: "graph all",
    label: "graph all — Explore 3D memory graph across all scopes (*)",
  },
  { value: "help", label: "help — Show /corvus command usage" },
];

export function getCorvusArgumentCompletions(prefix: string): OmpCommandCompletion[] {
  const normalized = (prefix ?? "").trimStart().toLowerCase();
  if (!normalized) {
    return [...COMMAND_COMPLETIONS];
  }
  return COMMAND_COMPLETIONS.filter((item) => item.value.startsWith(normalized));
}

export function formatCorvusUsage(): string {
  return [
    "Corvus commands:",
    "  /corvus                  Show Corvus status and diagnostics",
    "  /corvus status           Show ledger, capture, bridge, and injection status",
    "  /corvus inject status    Show session-start injection and per-turn recall state",
    "  /corvus inject on        Enable memory injection for this session only",
    "  /corvus inject off       Disable memory injection for this session only",
    `  /corvus inject show      Inspect injected (or upcoming) session-start memories (${CORVUS_INSPECT_SHORTCUT_LABEL})`,
    "  /corvus inject preview [query]  Preview session-start memories, stack scopes, and optional per-turn recall",
    "  /corvus capture status   Show background auto-capture state",
    "  /corvus capture on       Enable background auto-capture for this session only",
    "  /corvus capture off      Disable background auto-capture for this session only",
    `  /corvus graph [scope|entity]  Explore 3D memory graph (${CORVUS_GRAPH_SHORTCUT_LABEL}; pass 'all' for all scopes)`,
    "  /corvus help             Show this help message",
    "",
    "Note: Memory approval is terminal-only via `mem review`.",
  ].join("\n");
}

function formatSinkSection(sinkSnap: SinkStatusSnapshot | null, disabledReason?: string): string[] {
  if (!sinkSnap) {
    return [`Capture sink: disabled (${disabledReason ?? "configuration unavailable"})`];
  }
  const state = sinkSnap.failed
    ? "failed"
    : sinkSnap.disabled
      ? "closed"
      : sinkSnap.alive
        ? "alive"
        : sinkSnap.started
          ? "idle"
          : "standby";
  const lines = [
    `Capture sink: ${state} (started=${sinkSnap.started}, spoolOnly=${sinkSnap.spoolOnly}, inFlightBytes=${sinkSnap.inFlightBytes})`,
  ];
  if (sinkSnap.lastError) {
    lines.push(`  lastError: ${sinkSnap.lastError}`);
  }
  return lines;
}

function formatBridgeSection(
  bridgeSnap: BridgeStatusSnapshot | null,
  disabledReason?: string,
): string[] {
  if (!bridgeSnap) {
    return [`Bridge client: disabled (${disabledReason ?? "configuration unavailable"})`];
  }
  const state = bridgeSnap.closed ? "closed" : bridgeSnap.healthy ? "healthy" : "degraded";
  const lines = [
    `Bridge client: ${state} (running=${bridgeSnap.running}, pid=${bridgeSnap.pid ?? "none"}, pending=${bridgeSnap.pendingRequests}, calls=${bridgeSnap.totalCalls}, failed=${bridgeSnap.failedCalls})`,
  ];
  if (bridgeSnap.lastError) {
    lines.push(`  lastError: ${bridgeSnap.lastError}`);
  }
  return lines;
}

function formatInjectionSection(snap: SessionStartStatusSnapshot | null): string[] {
  if (!snap) {
    return ["Session-start injection: disabled (configuration unavailable)"];
  }
  const lines = [
    `Session-start injection: ${snap.enabled ? "enabled" : "disabled"} (source=${snap.source}, maxChars=${snap.maxChars}, maxItems=${snap.maxItems}, timeoutMs=${snap.timeoutMs}, injectedInSession=${snap.injectedInCurrentSession})`,
    `Per-turn recall: ${snap.perTurnRecall.enabled ? "enabled" : "disabled"} (source=${snap.perTurnRecall.source}, maxChars=${snap.perTurnRecall.maxChars}, maxItems=${snap.perTurnRecall.maxItems}, timeoutMs=${snap.perTurnRecall.timeoutMs})`,
  ];
  if (snap.source === "override") {
    lines.push(
      `  in-session override active (config.json=${snap.configuredEnabled}; persistent change requires \`corvus install --${snap.enabled ? "session-start-injection" : "no-session-start-injection"}\`)`,
    );
  }
  return lines;
}

function formatAutoCaptureSection(snap: AutoCaptureStatusSnapshot | null): string[] {
  if (!snap) {
    return ["Auto-capture: disabled (configuration unavailable)"];
  }
  const lines = [
    `Auto-capture: ${snap.enabled ? "enabled" : "disabled"} (source=${snap.source}, turns=${snap.dispatchedTurns}, compactions=${snap.dispatchedCompactions})`,
  ];
  if (snap.source === "override") {
    lines.push(
      `  in-session override active (config.json=${snap.configuredEnabled}; persistent change requires \`corvus install --${snap.enabled ? "auto-capture" : "no-auto-capture"}\`)`,
    );
  }
  return lines;
}

function emitOutput(
  host: OmpHost,
  pi: OmpCommandRegistrar,
  ctx: OmpContext | undefined,
  content: string,
  summary: string,
  level: "info" | "warning" = "info",
  uiStatus?: string,
): OmpCommandResult {
  return host.emitCommandOutput(pi, ctx, {
    customType: CORVUS_COMMAND_CUSTOM_TYPE,
    content,
    summary,
    level,
    statusKey: CORVUS_COMMAND_NAME,
    uiStatus,
  });
}

async function handleStatus(
  host: OmpHost,
  pi: OmpCommandRegistrar,
  ctx: OmpContext | undefined,
  options: CommandRegistrationOptions,
): Promise<OmpCommandResult> {
  const session = readSessionRef(ctx);
  const sinkSnap = options.sink ? options.sink.statusSnapshot() : null;
  const bridgeSnapBefore = options.bridge ? options.bridge.statusSnapshot() : null;
  const injSnap = options.injector
    ? options.injector.statusSnapshot(session.harnessSessionId, ctx)
    : null;
  const captureSnap = options.autoCapture ? options.autoCapture.statusSnapshot() : null;

  let ledgerLines: string[];
  let ledgerReachable = false;
  let statusBadge = "corvus: degraded";

  if (!options.bridge) {
    ledgerLines = [`Ledger: unavailable (${options.disabledReason ?? "bridge disabled"})`];
    statusBadge = "corvus: disabled";
  } else if (!session.harnessSessionId) {
    ledgerLines = ["Ledger: not queried (no active session id from sessionManager)"];
    statusBadge = "corvus: no-session";
  } else {
    const res = await options.bridge.call<Record<string, unknown>>(
      "status",
      {
        harnessSessionId: session.harnessSessionId,
        cwd: session.cwd,
        project: session.project,
      },
      {},
      { timeoutMs: options.statusTimeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS },
    );

    if (!res.ok) {
      ledgerLines = [`Ledger: unreachable (${res.error.code}: ${res.error.message})`];
    } else {
      const s = res.result;
      ledgerReachable = s.reachable === true;
      const eventsStr =
        s.events_this_session && typeof s.events_this_session === "object"
          ? JSON.stringify(s.events_this_session)
          : "{}";
      if (ledgerReachable) {
        statusBadge = `corvus: ok (${injSnap?.enabled ? "inject:on" : "inject:off"})`;
        ledgerLines = [
          `Ledger: reachable (server=${String(s.server ?? "unknown")}, agent=${String(s.agent_id ?? "oh-my-pi")})`,
          `  session_id=${String(s.session_id ?? "none")} harness_session_id=${String(s.harness_session_id ?? session.harnessSessionId)} project=${String(s.project ?? session.project ?? "none")}`,
          `  events_this_session=${eventsStr}`,
          `  spool_pending_lines=${String(s.spool_pending_lines ?? 0)} spool_rejected_lines=${String(s.spool_rejected_lines ?? 0)}`,
        ];
      } else {
        ledgerLines = [
          `Ledger: unreachable (${String(s.reason ?? "unknown reason")})`,
          `  server=${String(s.server ?? "unknown")} agent=${String(s.agent_id ?? "oh-my-pi")} project=${String(s.project ?? session.project ?? "none")}`,
          `  spool_pending_lines=${String(s.spool_pending_lines ?? 0)} spool_rejected_lines=${String(s.spool_rejected_lines ?? 0)}`,
        ];
      }
    }
  }

  const bridgeSnapAfter = options.bridge ? options.bridge.statusSnapshot() : bridgeSnapBefore;
  const content = [
    "Corvus Status",
    ...ledgerLines,
    ...formatSinkSection(sinkSnap, options.disabledReason),
    ...formatBridgeSection(bridgeSnapAfter, options.disabledReason),
    ...formatInjectionSection(injSnap),
    ...formatAutoCaptureSection(captureSnap),
  ].join("\n");

  const sinkLabel = sinkSnap ? (sinkSnap.failed ? "failed" : "ok") : "disabled";
  const summary = `corvus: ledger=${ledgerReachable ? "reachable" : "unreachable"}, sink=${sinkLabel}, inject=${injSnap?.enabled ? "on" : "off"}, capture=${captureSnap?.enabled ? "on" : "off"}`;
  const level = ledgerReachable && !sinkSnap?.failed ? "info" : "warning";
  return emitOutput(host, pi, ctx, content, summary, level, statusBadge);
}

function formatPreviewMetaLine(preview: {
  retrievalId: string | null;
  shownCount: number;
  notShownCount: number;
  content: string | null;
  maxChars: number;
}): string {
  return `retrieval_id=${preview.retrievalId ?? "none"} shown_count=${preview.shownCount} not_shown_count=${preview.notShownCount} char_count=${preview.content ? preview.content.length : 0}/${preview.maxChars}`;
}

function formatPerTurnPreviewSection(
  perTurn: PerTurnPreviewResult,
  status: SessionStartStatusSnapshot,
): string[] {
  const ptCfg = status.perTurnRecall;
  const heading = `=== Per-turn recall preview (query=${JSON.stringify(perTurn.query)}, min_score=${ptCfg.minScore}, max_items=${ptCfg.maxItems}, max_chars=${ptCfg.maxChars}) ===`;
  if (perTurn.kind === "error") {
    return [heading, `Per-turn recall preview failed (${perTurn.code}: ${perTurn.message}).`];
  }
  if (perTurn.kind === "degraded") {
    return [
      heading,
      `Per-turn recall preview unavailable: memory ledger unreachable (${perTurn.reason}).`,
    ];
  }
  const meta = formatPreviewMetaLine(perTurn);
  if (!perTurn.content) {
    return [heading, meta, `No additional memories matched above min_score=${ptCfg.minScore}.`];
  }
  return [heading, meta, "---", perTurn.content];
}

async function handleInjectPreview(
  host: OmpHost,
  pi: OmpCommandRegistrar,
  ctx: OmpContext | undefined,
  options: CommandRegistrationOptions,
  query?: string,
): Promise<OmpCommandResult> {
  if (!options.injector) {
    const reason = options.disabledReason ?? "memory bridge is disabled";
    const msg = `Session-start injection preview unavailable (${reason}).`;
    return emitOutput(host, pi, ctx, msg, msg, "warning");
  }

  const preview = await options.injector.preview(ctx, query ? { query } : undefined);
  if (preview.kind === "no_session") {
    const msg =
      "Session-start injection preview unavailable (missing active session id from sessionManager).";
    return emitOutput(host, pi, ctx, msg, msg, "warning");
  }
  if (preview.kind === "error") {
    const msg = `Session-start injection preview failed (${preview.code}: ${preview.message}).`;
    return emitOutput(host, pi, ctx, msg, msg, "warning");
  }
  if (preview.kind === "degraded") {
    const msg = `Session-start injection preview unavailable: memory ledger unreachable (${preview.reason}).`;
    return emitOutput(host, pi, ctx, msg, msg, "warning");
  }

  const header = [
    `Session-start injection preview (enabled=${preview.status.enabled}, source=${preview.status.source})`,
    formatPreviewMetaLine(preview),
  ];

  if (preview.scopes !== undefined || preview.detectedStacks !== undefined) {
    const scopesStr =
      preview.scopes && preview.scopes.length > 0 ? preview.scopes.join(", ") : "none";
    const stacksStr =
      preview.detectedStacks && preview.detectedStacks.length > 0
        ? preview.detectedStacks.join(", ")
        : "none";
    header.push(`scopes=${scopesStr} (detected_stacks=${stacksStr})`);
  }
  if (preview.skippedStackCount !== undefined) {
    const skippedNames =
      preview.skippedStacks && preview.skippedStacks.length > 0
        ? ` (${preview.skippedStacks.join(", ")})`
        : "";
    header.push(`skipped_stack_memories=${preview.skippedStackCount}${skippedNames}`);
  }

  const bodyLines = preview.content
    ? [...header, "---", preview.content]
    : [
        ...header,
        "No active memories matched for this session/project (only rules block would be injected if enabled).",
      ];

  const baseSummary = preview.content
    ? `corvus inject preview: ${preview.shownCount} shown, ${preview.notShownCount} overflow (${preview.content.length}/${preview.maxChars} chars)`
    : `corvus inject preview: 0 memories (${preview.notShownCount} not shown)`;

  if (preview.perTurn) {
    const perTurnLines = formatPerTurnPreviewSection(preview.perTurn, preview.status);
    const content = [...bodyLines, "", ...perTurnLines].join("\n");
    const ptSuffix =
      preview.perTurn.kind === "ok"
        ? `; per-turn: ${preview.perTurn.shownCount} shown`
        : `; per-turn: ${preview.perTurn.kind}`;
    const level = preview.perTurn.kind === "ok" ? "info" : "warning";
    return emitOutput(host, pi, ctx, content, `${baseSummary}${ptSuffix}`, level);
  }

  return emitOutput(host, pi, ctx, bodyLines.join("\n"), baseSummary, "info");
}

export function buildCorvusCommand(
  pi: OmpCommandRegistrar,
  options: CommandRegistrationOptions,
): OmpCommandDefinition {
  const host = options.host ?? new OmpHost();
  return {
    description: "Inspect Corvus memory status or toggle memory injection and background capture",
    getArgumentCompletions: getCorvusArgumentCompletions,
    async handler(args: string, ctx?: OmpContext): Promise<OmpCommandResult> {
      host.rememberContext(ctx);

      const tokens = (args ?? "").trim().split(/\s+/).filter(Boolean);
      const sub = tokens[0]?.toLowerCase() ?? "status";

      if (sub === "status" && tokens.length <= 1) {
        return handleStatus(host, pi, ctx, options);
      }

      if (sub === "help" && tokens.length === 1) {
        const usage = formatCorvusUsage();
        return emitOutput(host, pi, ctx, usage, "corvus: usage printed", "info");
      }

      if (sub === "graph") {
        const initialTarget = tokens.length > 1 ? tokens.slice(1).join(" ") : undefined;
        const opened = await openGraphOverlay(ctx, options.bridge, {
          disabledReason: options.disabledReason,
          initialTarget,
        });
        if (opened) {
          return { content: "" };
        }
        const doc = await resolveGraphDocument(ctx, options.bridge, {
          disabledReason: options.disabledReason,
          initialTarget,
        });
        const text = formatGraphDocumentText(doc);
        return emitOutput(host, pi, ctx, text, `${doc.title}: ${doc.subtitle}`, doc.tone);
      }

      if (sub === "inject") {
        const action = tokens[1]?.toLowerCase() ?? "status";
        if (action === "preview") {
          const query = tokens.length > 2 ? tokens.slice(2).join(" ") : undefined;
          return handleInjectPreview(host, pi, ctx, options, query);
        }
        if (tokens.length > 2) {
          const content = `Unknown /corvus inject arguments: ${tokens.slice(1).join(" ")}\n\n${formatCorvusUsage()}`;
          return emitOutput(host, pi, ctx, content, "corvus: unknown inject arguments", "warning");
        }
        if (action === "show") {
          const opened = await openInjectionOverlay(ctx, options.injector, {
            disabledReason: options.disabledReason,
          });
          if (opened) {
            return { content: "" };
          }
          const doc = await resolveInspectionDocument(ctx, options.injector, {
            disabledReason: options.disabledReason,
          });
          const text = formatOverlayDocumentText(doc);
          return emitOutput(host, pi, ctx, text, `${doc.title}: ${doc.subtitle}`, doc.tone);
        }
        if (action === "status") {
          const session = readSessionRef(ctx);
          const snap = options.injector
            ? options.injector.statusSnapshot(session.harnessSessionId, ctx)
            : null;
          const content = formatInjectionSection(snap).join("\n");
          const summary = snap
            ? `corvus inject: ${snap.enabled ? "on" : "off"} (source=${snap.source})`
            : "corvus inject: disabled";
          return emitOutput(host, pi, ctx, content, summary, "info");
        }
        if (action === "on" || action === "off") {
          if (!options.injector) {
            const msg = `Cannot toggle session-start injection (${options.disabledReason ?? "extension disabled"}).`;
            return emitOutput(host, pi, ctx, msg, msg, "warning");
          }
          const next = action === "on";
          options.injector.setEnabledOverride(next);
          const session = readSessionRef(ctx);
          const snap = options.injector.statusSnapshot(session.harnessSessionId, ctx);
          const content = [
            `Session-start injection is now ${next ? "enabled" : "disabled"} for this session (in-session override; persistent config.json=${snap.configuredEnabled} was not modified).`,
            `Use \`corvus install --${next ? "session-start-injection" : "no-session-start-injection"}\` to persist across sessions.`,
            ...formatInjectionSection(snap),
          ].join("\n");
          const result = emitOutput(
            host,
            pi,
            ctx,
            content,
            `corvus inject: ${next ? "enabled" : "disabled"} (in-session)`,
            "info",
          );
          if (options.onStatusSync) {
            options.onStatusSync(ctx);
          } else {
            host.setStatus(
              ctx,
              CORVUS_COMMAND_NAME,
              formatCorvusStatusBadge(options.injector, ctx),
            );
          }
          return result;
        }
        const content = `Unknown /corvus inject subcommand: ${tokens[1]}\n\n${formatCorvusUsage()}`;
        return emitOutput(
          host,
          pi,
          ctx,
          content,
          `corvus: unknown subcommand inject ${tokens[1]}`,
          "warning",
        );
      }

      if (sub === "capture") {
        const action = tokens[1]?.toLowerCase() ?? "status";
        if (tokens.length > 2) {
          const content = `Unknown /corvus capture arguments: ${tokens.slice(1).join(" ")}\n\n${formatCorvusUsage()}`;
          return emitOutput(host, pi, ctx, content, "corvus: unknown capture arguments", "warning");
        }
        if (action === "status") {
          const snap = options.autoCapture ? options.autoCapture.statusSnapshot() : null;
          const content = formatAutoCaptureSection(snap).join("\n");
          const summary = snap
            ? `corvus capture: ${snap.enabled ? "on" : "off"} (source=${snap.source})`
            : "corvus capture: disabled";
          return emitOutput(host, pi, ctx, content, summary, "info");
        }
        if (action === "on" || action === "off") {
          if (!options.autoCapture) {
            const msg = `Cannot toggle auto-capture (${options.disabledReason ?? "extension disabled"}).`;
            return emitOutput(host, pi, ctx, msg, msg, "warning");
          }
          const next = action === "on";
          options.autoCapture.setEnabledOverride(next);
          const snap = options.autoCapture.statusSnapshot();
          const content = [
            `Auto-capture is now ${next ? "enabled" : "disabled"} for this session (in-session override; persistent config.json=${snap.configuredEnabled} was not modified).`,
            `Use \`corvus install --${next ? "auto-capture" : "no-auto-capture"}\` to persist across sessions.`,
            ...formatAutoCaptureSection(snap),
          ].join("\n");
          return emitOutput(
            host,
            pi,
            ctx,
            content,
            `corvus capture: ${next ? "enabled" : "disabled"} (in-session)`,
            "info",
            `corvus: capture:${next ? "on" : "off"}`,
          );
        }
        const content = `Unknown /corvus capture subcommand: ${tokens[1]}\n\n${formatCorvusUsage()}`;
        return emitOutput(
          host,
          pi,
          ctx,
          content,
          `corvus: unknown subcommand capture ${tokens[1]}`,
          "warning",
        );
      }

      const content = `Unknown /corvus subcommand: ${tokens.join(" ")}\n\n${formatCorvusUsage()}`;
      return emitOutput(
        host,
        pi,
        ctx,
        content,
        `corvus: unknown subcommand ${tokens.join(" ")}`,
        "warning",
      );
    },
  };
}

export function registerCorvusCommands(
  pi: OmpCommandRegistrar,
  options: CommandRegistrationOptions,
): void {
  if (typeof pi.registerCommand !== "function") {
    return;
  }
  pi.registerCommand(CORVUS_COMMAND_NAME, buildCorvusCommand(pi, options));
}
