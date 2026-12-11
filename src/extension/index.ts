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
import { registerCorvusCommands } from "./commands.ts";
import {
  DEFAULT_TOOL_TIMEOUT_MS,
  type ExtensionConfig,
  loadExtensionConfig,
  toSessionStartConfig,
} from "./config.ts";
import { OmpMapper } from "./mapper.ts";
import { type FailureReporter, type OmpExtensionAPI, OmpHost } from "./omp.ts";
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
  const toolTimeoutMs = resolvedConfig?.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;

  if (resolvedConfig) {
    sink = new RecordSink(resolvedConfig, host.emitWarning);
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
        host.emitWarning,
      );
    injector = new SessionStartInjector(bridge, sessionStartCfg, host.emitWarning);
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
        host,
      });

      registerCorvusCommands(pi, {
        sink,
        bridge,
        injector,
        disabledReason: configError,
        host,
      });

      pi.on("before_agent_start", async (_payload, ctx) => {
        host.rememberContext(ctx);
        if (!injector) {
          return undefined;
        }
        return injector.handleBeforeAgentStart(ctx);
      });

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
          } catch (err) {
            host.warnOnce(
              "hook",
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
