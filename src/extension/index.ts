/**
 * omp extension for corvus (backed by agent-memory's `mem records` and `mem bridge`).
 *
 * Loaded once by omp; omp invokes the default export once per session (main and each
 * spawned subagent) inside the same process. All sessions share one mapper (state keyed
 * by session id), one `mem records` capture sink, one lazily spawned `mem bridge` client,
 * one citation tracker, one non-blocking auto-capture controller, and one session-start /
 * per-turn memory injector.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AutoCaptureController } from "./auto-capture.ts";
import { BridgeClient, type BridgePort, type BridgeSessionRef } from "./bridge.ts";
import { CitationTracker } from "./citations.ts";
import { registerCorvusCommands } from "./commands.ts";
import {
  DEFAULT_TOOL_TIMEOUT_MS,
  type ExtensionConfig,
  loadExtensionConfig,
  toAutoCaptureConfig,
  toPerTurnRecallConfig,
  toSessionStartConfig,
} from "./config.ts";
import { CORVUS_GRAPH_SHORTCUT, openGraphOverlay } from "./graph-overlay.ts";
import { OmpMapper } from "./mapper.ts";
import {
  type FailureReporter,
  type OmpContext,
  type OmpExtensionAPI,
  OmpHost,
  isSubagentContext,
  readSessionRef,
} from "./omp.ts";
import {
  CORVUS_INSPECT_SHORTCUT,
  CORVUS_STATUS_KEY,
  formatCorvusStatusBadge,
  openInjectionOverlay,
} from "./overlay.ts";
import { SessionStartInjector } from "./session-start.ts";
import { RecordSink } from "./sink.ts";
import { registerMemoryTools } from "./tools.ts";

export { type ExtensionConfig, type OmpExtensionAPI, loadExtensionConfig };

export const HOOK_EVENTS = [
  "session_start",
  "session_before_switch",
  "session_switch",
  "session_before_branch",
  "session_branch",
  "session_clear",
  "before_subagent_spawn",
  "message_end",
  "tool_call",
  "turn_end",
  "session_compact",
  "session_stop",
  "agent_end",
  "session_shutdown",
] as const;

export interface ExtensionOptions {
  configPath?: string;
  config?: ExtensionConfig;
  bridge?: BridgePort;
  report?: FailureReporter;
  clock?: () => string;
}

function defaultConfigPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "config.json");
}

function bridgeSessionOf(ctx: OmpContext | undefined): BridgeSessionRef | null {
  const ref = readSessionRef(ctx);
  if (!ref.harnessSessionId) {
    return null;
  }
  return {
    harnessSessionId: ref.harnessSessionId,
    cwd: ref.cwd,
    project: ref.project,
  };
}

export interface CaptureRuntime {
  attach: (pi: OmpExtensionAPI) => void;
  closeNow: () => void;
  readonly mapper: OmpMapper;
  readonly sink: RecordSink | null;
  readonly bridge: BridgePort | null;
  readonly injector: SessionStartInjector | null;
  readonly citations: CitationTracker;
  readonly autoCapture: AutoCaptureController | null;
}

export function createRuntime(
  options: ExtensionOptions = {},
  harnessVersion?: string,
): CaptureRuntime {
  const host = new OmpHost(options.report);

  let resolvedConfig: ExtensionConfig | undefined;
  let configError: string | undefined;
  if (options.config) {
    resolvedConfig = options.config;
  } else {
    const loaded = loadExtensionConfig(options.configPath ?? defaultConfigPath());
    resolvedConfig = loaded.config;
    configError = loaded.error;
  }

  let sink: RecordSink | null = null;
  let bridge: BridgePort | null = null;
  let injector: SessionStartInjector | null = null;
  let autoCapture: AutoCaptureController | null = null;
  const citations = new CitationTracker();
  const toolTimeoutMs = resolvedConfig?.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;

  if (resolvedConfig) {
    sink = new RecordSink(resolvedConfig, host.emitWarning);
    const sessionStartCfg = toSessionStartConfig(resolvedConfig);
    const perTurnCfg = toPerTurnRecallConfig(resolvedConfig);
    const autoCaptureCfg = toAutoCaptureConfig(resolvedConfig);
    bridge =
      options.bridge ??
      new BridgeClient(
        {
          mem: resolvedConfig.mem,
          home: resolvedConfig.home,
          port: resolvedConfig.port,
          toolTimeoutMs,
        },
        host.emitWarning,
      );
    injector = new SessionStartInjector(bridge, sessionStartCfg, host.emitWarning, {
      perTurnRecall: perTurnCfg,
      citations,
      clock: options.clock,
    });
    autoCapture = new AutoCaptureController(bridge, autoCaptureCfg);
  } else if (configError) {
    host.warnOnce("config", `corvus: capture disabled; ${configError}`);
  }

  const mapper = new OmpMapper({
    harnessVersion,
    clock: options.clock,
  });

  let nextInstanceId = 1;
  let activeInstances = 0;

  const onBeforeExit = () => {
    sink?.closeNow();
    bridge?.close();
  };
  process.once("beforeExit", onBeforeExit);

  return {
    mapper,
    sink,
    bridge,
    injector,
    citations,
    autoCapture,
    closeNow: () => {
      process.off("beforeExit", onBeforeExit);
      sink?.closeNow();
      bridge?.close();
    },
    attach(pi: OmpExtensionAPI): void {
      const instanceId = nextInstanceId++;
      activeInstances += 1;
      let instanceClosed = false;
      let statusBadgeActive = false;

      const syncStatus = (ctx: OmpContext | undefined): void => {
        if (!ctx?.hasUI || isSubagentContext(ctx)) {
          return;
        }
        const badge = formatCorvusStatusBadge(injector, ctx);
        if (badge !== undefined) {
          host.setStatus(ctx, CORVUS_STATUS_KEY, badge);
          statusBadgeActive = true;
        } else if (statusBadgeActive) {
          host.setStatus(ctx, CORVUS_STATUS_KEY, undefined);
          statusBadgeActive = false;
        }
      };

      registerMemoryTools(pi, bridge, {
        toolTimeoutMs,
        disabledReason: configError,
        host,
        citations,
      });

      registerCorvusCommands(pi, {
        sink,
        bridge,
        injector,
        autoCapture,
        disabledReason: configError,
        host,
        onStatusSync: syncStatus,
      });

      if (typeof pi.registerShortcut === "function") {
        try {
          pi.registerShortcut(CORVUS_INSPECT_SHORTCUT, {
            description: "Inspect Corvus injected session-start memories",
            handler: (ctx) => {
              host.rememberContext(ctx);
              if (isSubagentContext(ctx)) {
                return undefined;
              }
              return openInjectionOverlay(ctx, injector, {
                disabledReason: configError,
              }).catch((err) => {
                host.warnOnce(
                  "overlay",
                  `corvus: failed to open injection overlay (${err instanceof Error ? err.message : err})`,
                );
              });
            },
          });
          pi.registerShortcut(CORVUS_GRAPH_SHORTCUT, {
            description: "Open Corvus 3D memory graph",
            handler: (ctx) => {
              host.rememberContext(ctx);
              if (isSubagentContext(ctx)) {
                return undefined;
              }
              return openGraphOverlay(ctx, bridge, {
                disabledReason: configError,
              }).catch((err) => {
                host.warnOnce(
                  "graph-overlay",
                  `corvus: failed to open memory graph (${err instanceof Error ? err.message : err})`,
                );
              });
            },
          });
        } catch {
          // Shortcut registration is optional across host environments.
        }
      }

      if (typeof pi.registerAssistantTextRenderer === "function") {
        try {
          pi.registerAssistantTextRenderer(citations.createAssistantTextRenderer());
        } catch {
          // Host renderer registration is optional; stripping still runs in assistant_message.
        }
      }

      pi.on("before_agent_start", async (payload, ctx) => {
        host.rememberContext(ctx);
        if (!injector) {
          return undefined;
        }
        const result = await injector.handleBeforeAgentStart(ctx, payload);
        syncStatus(ctx);
        return result;
      });

      pi.on("assistant_message", (payload, ctx) => {
        host.rememberContext(ctx);
        try {
          return citations.handleAssistantMessage(payload, ctx);
        } catch (err) {
          host.warnOnce(
            "hook",
            `corvus: error handling assistant_message (${err instanceof Error ? err.message : err})`,
          );
          return undefined;
        }
      });

      for (const compactEvent of ["session_before_compact", "session.compacting"] as const) {
        pi.on(compactEvent, (payload, ctx) => {
          host.rememberContext(ctx);
          try {
            autoCapture?.onCompacting(compactEvent, payload, ctx);
          } catch (err) {
            host.warnOnce(
              "hook",
              `corvus: error handling ${compactEvent} (${err instanceof Error ? err.message : err})`,
            );
          }
          // Strictly synchronous and non-blocking; never cancel compaction.
          return undefined;
        });
      }

      for (const eventName of HOOK_EVENTS) {
        pi.on(eventName, (payload, ctx) => {
          host.rememberContext(ctx);
          try {
            const records = mapper.handle(eventName, payload, ctx, instanceId);
            if (sink) {
              for (const rec of records) {
                sink.write(rec);
              }
            }

            if (eventName === "message_end") {
              const msg = payload?.message;
              const session = bridgeSessionOf(ctx);
              if (session && msg?.role === "user" && autoCapture) {
                const userRec = records.find((r) => r.kind === "user_msg");
                if (userRec) {
                  autoCapture.onUserMessage(session, userRec.content, userRec.source_key, ctx);
                }
              } else if (session && msg?.role === "assistant") {
                // Keep citations buffered until turn_end so answer_source_key binds to the
                // recorded assistant_msg entry; agent_end/session_stop/session_shutdown flush as fallback.
                citations.observeAssistantContent(session.harnessSessionId, msg.content);
              }
            } else if (eventName === "turn_end" && bridge) {
              const session = bridgeSessionOf(ctx);
              if (session) {
                if (payload?.message?.role === "assistant") {
                  citations.observeAssistantContent(
                    session.harnessSessionId,
                    payload.message.content,
                  );
                }
                const assistantRec = records.find((r) => r.kind === "assistant_msg");
                citations.flushPendingCitations(session, bridge, assistantRec?.source_key);
              }
            } else if (
              (eventName === "agent_end" ||
                eventName === "session_stop" ||
                eventName === "session_shutdown") &&
              bridge
            ) {
              const session = bridgeSessionOf(ctx);
              if (session) {
                citations.flushPendingCitations(session, bridge);
                if (eventName === "session_shutdown") {
                  citations.clearSession(session.harnessSessionId);
                }
              }
            }
          } catch (err) {
            host.warnOnce(
              "hook",
              `corvus: error handling ${eventName} (${err instanceof Error ? err.message : err})`,
            );
          }

          if (
            eventName === "session_start" ||
            eventName === "session_switch" ||
            eventName === "session_branch" ||
            eventName === "session_clear" ||
            eventName === "session_compact"
          ) {
            syncStatus(ctx);
          }

          if (eventName === "session_shutdown") {
            if (!isSubagentContext(ctx) && statusBadgeActive) {
              host.setStatus(ctx, CORVUS_STATUS_KEY, undefined);
              statusBadgeActive = false;
            }
            if (!instanceClosed) {
              instanceClosed = true;
              activeInstances = Math.max(0, activeInstances - 1);
              if (activeInstances === 0) {
                sink?.scheduleClose();
                bridge?.disconnectIdle();
              }
            }
          }
          // Return undefined so omp never treats this handler as blocking or mutating.
        });
      }
    },
  };
}

let sharedRuntime: CaptureRuntime | null = null;

export default function corvusExtension(pi: OmpExtensionAPI): void {
  if (!sharedRuntime) {
    sharedRuntime = createRuntime({}, pi?.pi?.VERSION);
  }
  sharedRuntime.attach(pi);
}
