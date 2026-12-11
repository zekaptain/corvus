/**
 * omp extension for corvus (backed by agent-memory's `mem records` and `mem bridge`).
 *
 * Loaded once by omp; omp invokes the default export once per session (main and each
 * spawned subagent) inside the same process. All sessions share one mapper (state keyed
 * by session id), one `mem records` capture sink, one lazily spawned `mem bridge` client,
 * and one session-start memory injector.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BridgeClient, type BridgePort } from "./bridge.ts";
import {
  type OmpCommandDefinition,
  type OmpCommandMessage,
  registerCorvusCommands,
} from "./commands.ts";
import {
  DEFAULT_TOOL_TIMEOUT_MS,
  type ExtensionConfig,
  loadExtensionConfig,
  toSessionStartConfig,
} from "./config.ts";
import { OmpMapper } from "./mapper.ts";
import type { OmpContext, OmpHookPayload } from "./mapper.ts";
import { SessionStartInjector } from "./session-start.ts";
import { type FailureReporter, RecordSink } from "./sink.ts";
import { type OmpToolDefinition, registerMemoryTools } from "./tools.ts";

export { type ExtensionConfig, loadExtensionConfig };

export interface OmpExtensionAPI {
  on: (event: string, handler: (payload: OmpHookPayload, ctx: OmpContext) => unknown) => void;
  registerTool?: (definition: OmpToolDefinition) => void;
  registerCommand?: (name: string, definition: OmpCommandDefinition) => void;
  sendMessage?: (message: OmpCommandMessage) => void;
  pi?: {
    VERSION?: string;
  };
}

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

export interface CaptureRuntime {
  attach: (pi: OmpExtensionAPI) => void;
  closeNow: () => void;
  readonly mapper: OmpMapper;
  readonly sink: RecordSink | null;
  readonly bridge: BridgePort | null;
  readonly injector: SessionStartInjector | null;
}

export function createRuntime(
  options: ExtensionOptions = {},
  harnessVersion?: string,
): CaptureRuntime {
  let lastCtx: OmpContext | undefined;

  const emitWarning: FailureReporter = (message) => {
    if (options.report) {
      options.report(message);
      return;
    }
    try {
      if (lastCtx?.hasUI && typeof lastCtx.ui?.notify === "function") {
        lastCtx.ui.notify(message, "warning");
        return;
      }
    } catch {
      // Fall back to stderr if UI notification throws.
    }
    try {
      process.stderr.write(`${message}\n`);
    } catch {
      // Ignore closed stderr.
    }
  };

  let sinkReported = false;
  const reportSink: FailureReporter = (message) => {
    if (sinkReported) {
      return;
    }
    sinkReported = true;
    emitWarning(message);
  };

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
  const toolTimeoutMs = resolvedConfig?.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;

  if (resolvedConfig) {
    sink = new RecordSink(resolvedConfig, reportSink);
    const sessionStartCfg = toSessionStartConfig(resolvedConfig);
    bridge =
      options.bridge ??
      new BridgeClient(
        {
          mem: resolvedConfig.mem,
          home: resolvedConfig.home,
          port: resolvedConfig.port,
          toolTimeoutMs,
        },
        emitWarning,
      );
    injector = new SessionStartInjector(bridge, sessionStartCfg, emitWarning);
  } else if (configError) {
    reportSink(`corvus: capture disabled; ${configError}`);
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
    closeNow: () => {
      process.off("beforeExit", onBeforeExit);
      sink?.closeNow();
      bridge?.close();
    },
    attach(pi: OmpExtensionAPI): void {
      const instanceId = nextInstanceId++;
      activeInstances += 1;
      let instanceClosed = false;

      registerMemoryTools(pi, bridge, {
        toolTimeoutMs,
        disabledReason: configError,
        onContext: (ctx) => {
          lastCtx = ctx;
        },
      });

      registerCorvusCommands(pi, {
        sink,
        bridge,
        injector,
        disabledReason: configError,
        onContext: (ctx) => {
          lastCtx = ctx;
        },
      });

      pi.on("before_agent_start", async (_payload, ctx) => {
        lastCtx = ctx;
        if (!injector) {
          return undefined;
        }
        return injector.handleBeforeAgentStart(ctx);
      });

      for (const eventName of HOOK_EVENTS) {
        pi.on(eventName, (payload, ctx) => {
          lastCtx = ctx;
          try {
            const records = mapper.handle(eventName, payload, ctx, instanceId);
            if (sink) {
              for (const rec of records) {
                sink.write(rec);
              }
            }
          } catch (err) {
            reportSink(
              `corvus: error handling ${eventName} (${err instanceof Error ? err.message : err})`,
            );
          }

          if (eventName === "session_shutdown" && !instanceClosed) {
            instanceClosed = true;
            activeInstances = Math.max(0, activeInstances - 1);
            if (activeInstances === 0) {
              sink?.scheduleClose();
              bridge?.disconnectIdle();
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
