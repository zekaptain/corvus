import { describe, expect } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  CORVUS_COMMAND_CUSTOM_TYPE,
  CORVUS_COMMAND_NAME,
  getCorvusArgumentCompletions,
} from "../src/extension/commands.ts";
import {
  type CaptureRuntime,
  type ExtensionOptions,
  HOOK_EVENTS,
  createRuntime,
} from "../src/extension/index.ts";
import { OmpMapper } from "../src/extension/mapper.ts";
import type { OmpCommandDefinition, OmpContext, OmpExtensionAPI } from "../src/extension/omp.ts";
import { FakePi, FakeSessionManager } from "./helpers/fake-omp.ts";
import { type CleanupRegistry, mustDefine, test } from "./helpers/fixtures.ts";
import { InMemoryBridge } from "./helpers/in-memory-bridge.ts";

function writeFakeRecordsSink(dir: string, opts: { exit1?: boolean } = {}): string {
  const memBin = join(dir, "mem");
  const body = opts.exit1
    ? `#!/bin/sh
case " $* " in *" records "*) ;; *) echo "unexpected non-records mem invocation" >&2; exit 2;; esac
echo "records sink down" >&2
exit 1
`
    : `#!/bin/sh
case " $* " in *" records "*) ;; *) echo "unexpected non-records mem invocation" >&2; exit 2;; esac
exec cat > /dev/null
`;
  writeFileSync(memBin, body, "utf8");
  chmodSync(memBin, 0o755);
  return memBin;
}

function setupCommand(
  cleanup: CleanupRegistry,
  options: ExtensionOptions,
): {
  runtime: CaptureRuntime;
  pi: FakePi;
  cmd: OmpCommandDefinition;
} {
  const runtime = cleanup.track(createRuntime({ report: () => undefined, ...options }), (rt) =>
    rt.closeNow(),
  );
  const pi = new FakePi();
  runtime.attach(pi);
  const cmd = mustDefine(pi.commands.get(CORVUS_COMMAND_NAME), "/corvus command");
  return { runtime, pi, cmd };
}

describe("/corvus slash command", () => {
  describe("registration and completions", () => {
    test("registers all hooks on minimal OmpExtensionAPI without optional methods", ({
      cleanup,
    }) => {
      const registeredEvents: string[] = [];
      const minimalPi: OmpExtensionAPI = {
        on: (event) => {
          registeredEvents.push(event);
        },
      };
      const rtMin = cleanup.track(
        createRuntime({ config: { mem: "mem" }, report: () => undefined }),
        (rt) => rt.closeNow(),
      );
      rtMin.attach(minimalPi);

      for (const event of HOOK_EVENTS) {
        expect(registeredEvents).toContain(event);
      }
    });

    test("registers /corvus (never /memory) and provides completions", ({ cleanup }) => {
      const { pi } = setupCommand(cleanup, { config: { mem: "mem" } });
      expect(pi.commands.has(CORVUS_COMMAND_NAME)).toBe(true);
      expect(pi.commands.has("memory")).toBe(false);

      const all = getCorvusArgumentCompletions("");
      expect(all.length).toBeGreaterThanOrEqual(6);
      expect(all.some((c) => c.value.includes("approve"))).toBe(false);
      expect(getCorvusArgumentCompletions("inject ").map((c) => c.value)).toEqual([
        "inject status",
        "inject on",
        "inject off",
        "inject show",
        "inject preview",
      ]);
      expect(getCorvusArgumentCompletions("s").map((c) => c.value)).toEqual(["status"]);
      expect(getCorvusArgumentCompletions("capture ").map((c) => c.value)).toEqual([
        "capture status",
        "capture on",
        "capture off",
      ]);
      expect(getCorvusArgumentCompletions("graph").map((c) => c.value)).toEqual([
        "graph",
        "graph all",
      ]);
      expect(getCorvusArgumentCompletions("nope")).toEqual([]);
    });

    test("prints usage for help", async ({ cleanup }) => {
      const { cmd } = setupCommand(cleanup, { config: { mem: "mem" } });
      const ctx: OmpContext = { sessionManager: new FakeSessionManager("sid-help") };

      const helpRes = await cmd.handler("help", ctx);
      expect(helpRes.content).toMatch(/Corvus commands:/);
      expect(helpRes.content).toMatch(/\/corvus inject preview \[query\]/);
      expect(helpRes.content).toMatch(/mem review/);
    });

    test.for(["unknown", "approve", "inject approve", "inject on extra"])(
      "rejects unknown or forbidden subcommand %s",
      async (badArgs, { cleanup }) => {
        const { cmd } = setupCommand(cleanup, { config: { mem: "mem" } });
        const ctx: OmpContext = { sessionManager: new FakeSessionManager("sid-help") };

        const badRes = await cmd.handler(badArgs, ctx);
        expect(badRes.content).toMatch(/Unknown \/corvus/);
        expect(badRes.content).toMatch(/Corvus commands:/);
      },
    );
  });

  describe("status reporting", () => {
    test("reports ledger, sink, bridge, and injection state", async ({ tmpDir, cleanup }) => {
      const memBin = writeFakeRecordsSink(tmpDir);
      const bridge = new InMemoryBridge({
        handlers: {
          status: ({ session }) => ({
            ok: true,
            result: {
              reachable: true,
              agent_id: "oh-my-pi",
              session_id: "sess-uuid-1",
              harness_session_id: session.harnessSessionId,
              project: session.project ?? "corvus",
              server: "http://127.0.0.1:9494",
              events_this_session: { session_start: 1, user_msg: 2 },
              spool_pending_lines: 0,
              spool_rejected_lines: 0,
            },
          }),
        },
      });
      const { pi, cmd } = setupCommand(cleanup, {
        config: {
          mem: memBin,
          sessionStartInjection: false,
          sessionStartMaxChars: 2400,
          sessionStartMaxItems: 12,
          sessionStartTimeoutMs: 1500,
        },
        bridge,
      });

      const sm = new FakeSessionManager("sid-cmd-1");
      const uiNotices: Array<{ msg: string; level?: string }> = [];
      const uiStatuses: Array<{ key: string; text: string | undefined }> = [];
      const ctx: OmpContext = {
        cwd: "/tmp/repos/corvus",
        hasUI: true,
        ui: {
          notify: (msg, level) => uiNotices.push({ msg, level }),
          setStatus: (key, text) => uiStatuses.push({ key, text }),
        },
        sessionManager: sm,
      };

      pi.emitSync("session_start", {}, ctx);

      const resEmpty = await cmd.handler("", ctx);
      expect.soft(resEmpty.content).toMatch(/Ledger: reachable/);
      expect.soft(resEmpty.content).toMatch(/harness_session_id=sid-cmd-1/);
      expect.soft(resEmpty.content).toMatch(/project=corvus/);
      expect
        .soft(resEmpty.content)
        .toMatch(/events_this_session=\{"session_start":1,"user_msg":2\}/);
      expect.soft(resEmpty.content).toMatch(/spool_pending_lines=0 spool_rejected_lines=0/);
      expect.soft(resEmpty.content).toMatch(/Capture sink: alive/);
      expect.soft(resEmpty.content).toMatch(/Bridge client: healthy/);
      expect
        .soft(resEmpty.content)
        .toMatch(
          /Session-start injection: disabled \(source=config, maxChars=2400, maxItems=12, timeoutMs=1500, injectedInSession=false\)/,
        );
      expect
        .soft(resEmpty.content)
        .toMatch(
          /Per-turn recall: disabled \(source=config, maxChars=900, maxItems=4, timeoutMs=300\)/,
        );
      expect
        .soft(resEmpty.content)
        .toMatch(/Auto-capture: disabled \(source=config, turns=0, compactions=0\)/);

      expect(pi.sentMessages).toHaveLength(1);
      expect(pi.sentMessages[0].customType).toBe(CORVUS_COMMAND_CUSTOM_TYPE);
      expect(pi.sentMessages[0].display).toBe(true);
      expect(pi.sentMessages[0].content).toBe(resEmpty.content);
      expect(uiNotices).toHaveLength(1);
      expect(uiNotices[0].level).toBe("info");
      expect(uiNotices[0].msg).toMatch(/ledger=reachable/);
      expect(uiStatuses[0]).toEqual({ key: "corvus", text: "corvus: ok (inject:off)" });

      const resExplicit = await cmd.handler("  status  ", ctx);
      expect(resExplicit.content).toMatch(/Ledger: reachable/);
      expect(bridge.calls).toHaveLength(2);
      expect(bridge.calls[0].op).toBe("status");
      expect(bridge.calls[0].session).toEqual({
        harnessSessionId: "sid-cmd-1",
        cwd: "/tmp/repos/corvus",
        project: "corvus",
      });
    });

    test("reports unreachable ledger and failed capture sink", async ({ tmpDir, cleanup }) => {
      const memBin = writeFakeRecordsSink(tmpDir, { exit1: true });
      const bridge = new InMemoryBridge({
        handlers: {
          status: ({ session }) => ({
            ok: true,
            result: {
              reachable: false,
              reason: "ConnectionRefusedError: server offline",
              agent_id: "oh-my-pi",
              session_id: "sess-uuid-1",
              harness_session_id: session.harnessSessionId,
              project: session.project ?? "corvus",
              server: "http://127.0.0.1:9494",
              spool_pending_lines: 3,
              spool_rejected_lines: 1,
            },
          }),
        },
      });
      const { runtime, pi, cmd } = setupCommand(cleanup, { config: { mem: memBin }, bridge });

      const ctx: OmpContext = {
        cwd: "/tmp/repos/corvus",
        hasUI: true,
        ui: { notify: () => undefined },
        sessionManager: new FakeSessionManager("sid-degraded"),
      };
      pi.emitSync("session_start", {}, ctx);
      await expect.poll(() => runtime.sink?.isFailed, { interval: 10, timeout: 2000 }).toBe(true);

      const res = await cmd.handler("status", ctx);
      expect.soft(res.content).toMatch(/Ledger: unreachable/);
      expect.soft(res.content).toMatch(/spool_pending_lines=3 spool_rejected_lines=1/);
      expect.soft(res.content).toMatch(/Capture sink: failed/);
      expect.soft(res.content).toMatch(/lastError:/);
    });

    test("reports disabled state on malformed config.json", async ({ tmpDir, cleanup }) => {
      const badCfg = join(tmpDir, "bad.json");
      writeFileSync(badCfg, "{bad");
      const { cmd } = setupCommand(cleanup, { configPath: badCfg });

      const badStatus = await cmd.handler("status", { cwd: "/tmp/p" });
      expect(badStatus.content).toMatch(/Ledger: unavailable/);
      expect(badStatus.content).toMatch(/Capture sink: disabled/);

      const badToggle = await cmd.handler("inject on", { cwd: "/tmp/p" });
      expect(badToggle.content).toMatch(/Cannot toggle session-start injection/);

      const badPreview = await cmd.handler("inject preview", { cwd: "/tmp/p" });
      expect(badPreview.content).toMatch(/preview unavailable/);
    });
  });

  describe("inject toggle, preview, and show", () => {
    test("toggles session-start injection without modifying config.json", async ({
      tmpDir,
      cleanup,
    }) => {
      const bridge = new InMemoryBridge({
        handlers: {
          session_context: ({ args }) => {
            const text =
              "# Active memories\n- [mem-101] (corvus/fact) Register /corvus instead of /memory";
            return {
              ok: true,
              result: {
                degraded: false,
                retrieval_id: "22222222-2222-4222-8222-222222222222",
                strategy: "session_start_v1",
                text,
                items: [{ memory_id: "mem-101" }],
                shown_count: 1,
                not_shown_count: 2,
                char_count: text.length,
                max_chars: typeof args.max_chars === "number" ? args.max_chars : 2400,
              },
            };
          },
        },
      });
      const cfgPath = join(tmpDir, "config.json");
      const initialCfg = JSON.stringify({ mem: "mem", sessionStartInjection: false }, null, 2);
      writeFileSync(cfgPath, initialCfg);

      const { pi, cmd } = setupCommand(cleanup, { configPath: cfgPath, bridge });
      const ctx1: OmpContext = {
        cwd: "/tmp/repos/corvus",
        hasUI: false,
        sessionManager: new FakeSessionManager("sid-toggle-1"),
      };

      expect(await pi.emitAsync("before_agent_start", {}, ctx1)).toEqual([undefined]);

      const st0 = await cmd.handler("inject status", ctx1);
      expect(st0.content).toMatch(/Session-start injection: disabled \(source=config/);

      const onRes = await cmd.handler("inject on", ctx1);
      expect(onRes.content).toMatch(/enabled for this session/);
      expect(onRes.content).toMatch(/config\.json=false was not modified/);
      expect(onRes.content).toMatch(/source=override/);

      const ctx2: OmpContext = {
        cwd: "/tmp/repos/corvus",
        hasUI: false,
        sessionManager: new FakeSessionManager("sid-toggle-2"),
      };
      const injected = await pi.emitAsync("before_agent_start", {}, ctx2);
      const injMsg = (injected[0] as { message?: { customType: string; content: string } })
        ?.message;
      expect(injMsg?.customType).toBe("corvus-memory");
      expect(injMsg?.content).toMatch(/mem-101/);
      const stAfter = await cmd.handler("inject", ctx2);
      expect(stAfter.content).toMatch(/enabled \(source=override.*injectedInSession=true/);

      const offRes = await cmd.handler("inject off", ctx2);
      expect(offRes.content).toMatch(/disabled for this session/);
      const ctx3: OmpContext = {
        cwd: "/tmp/repos/corvus",
        hasUI: false,
        sessionManager: new FakeSessionManager("sid-toggle-3"),
      };
      expect(await pi.emitAsync("before_agent_start", {}, ctx3)).toEqual([undefined]);
      expect(readFileSync(cfgPath, "utf8")).toBe(initialCfg);
    });

    test("formats /corvus inject preview for populated and empty memories", async ({ cleanup }) => {
      const uiNotices: Array<{ msg: string; level?: string }> = [];
      const ctx: OmpContext = {
        cwd: "/tmp/repos/corvus",
        hasUI: true,
        ui: { notify: (msg, level) => uiNotices.push({ msg, level }) },
        sessionManager: new FakeSessionManager("sid-preview"),
      };

      const bridgeOk = new InMemoryBridge({
        handlers: {
          session_context: ({ args }) => {
            const text =
              "# Active memories\n- [mem-101] (corvus/fact) Register /corvus instead of /memory";
            return {
              ok: true,
              result: {
                degraded: false,
                retrieval_id: "22222222-2222-4222-8222-222222222222",
                strategy: "session_start_v1",
                text,
                items: [{ memory_id: "mem-101" }],
                shown_count: 1,
                not_shown_count: 2,
                char_count: text.length,
                max_chars: typeof args.max_chars === "number" ? args.max_chars : 2400,
              },
            };
          },
        },
      });
      const {
        runtime: rtOk,
        pi: piOk,
        cmd: cmdOk,
      } = setupCommand(cleanup, {
        config: {
          mem: "mem",
          sessionStartInjection: false,
          sessionStartMaxChars: 500,
          sessionStartMaxItems: 5,
        },
        bridge: bridgeOk,
      });

      const previewRes = await cmdOk.handler("inject preview", ctx);
      expect(previewRes.content).toMatch(
        /Session-start injection preview \(enabled=false, source=config\)/,
      );
      expect(previewRes.content).toMatch(/retrieval_id=22222222-2222-4222-8222-222222222222/);
      expect(previewRes.content).toMatch(/shown_count=1 not_shown_count=2/);
      expect(previewRes.content).toMatch(/char_count=\d+\/500/);
      expect(previewRes.content).toMatch(/---\n# Active memories/);
      expect(previewRes.content).toMatch(/\[mem-101\]/);
      expect(uiNotices[0].level).toBe("info");
      expect(uiNotices[0].msg).toMatch(
        /^corvus inject preview: 1 shown, 2 overflow \(\d+\/500 chars\)$/,
      );
      expect(piOk.sentMessages[0].content).toBe(previewRes.content);
      expect(bridgeOk.calls).toHaveLength(1);
      expect(bridgeOk.calls[0].op).toBe("session_context");
      expect(bridgeOk.calls[0].session).toEqual({
        harnessSessionId: "sid-preview",
        cwd: "/tmp/repos/corvus",
        project: "corvus",
      });
      expect(rtOk.injector?.statusSnapshot("sid-preview", ctx).injectedInCurrentSession).toBe(
        false,
      );

      uiNotices.length = 0;
      const bridgeEmpty = new InMemoryBridge({
        handlers: {
          session_context: ({ args }) => ({
            ok: true,
            result: {
              degraded: false,
              retrieval_id: "11111111-1111-4111-8111-111111111111",
              strategy: "session_start_v1",
              text: "",
              items: [],
              shown_count: 0,
              not_shown_count: 0,
              char_count: 0,
              max_chars: typeof args.max_chars === "number" ? args.max_chars : 2400,
            },
          }),
        },
      });
      const { cmd: cmdEmpty } = setupCommand(cleanup, {
        config: { mem: "mem" },
        bridge: bridgeEmpty,
      });
      const emptyRes = await cmdEmpty.handler("inject preview", ctx);
      expect(emptyRes.content).toMatch(/No active memories matched/);
      expect(uiNotices[0].level).toBe("info");
      expect(uiNotices[0].msg).toBe("corvus inject preview: 0 memories (0 not shown)");

      {
        const diagNotices: Array<{ msg: string; level?: string }> = [];
        const mem1 = "019d4e5a-1b2c-7def-89ab-0001aaaa1111";
        const mem2 = "019d4e5a-1b2c-7def-89ab-0002bbbb2222";
        const bridge = new InMemoryBridge({
          handlers: {
            session_context: ({ args }) => ({
              ok: true,
              result: {
                degraded: false,
                retrieval_id: "33333333-3333-4333-8333-333333333333",
                strategy: "session_start_v1",
                scopes: ["corvus", "stack:bun", "stack:typescript", "global"],
                detected_stacks: ["stack:bun", "stack:typescript"],
                skipped_stack_count: 2,
                skipped_stacks: ["stack:marimo", "stack:python"],
                text: `# Active memories\n- [${mem1}] (corvus/fact) Run bun run ci before push`,
                items: [
                  {
                    memory_id: mem1,
                    scope: "corvus",
                    type: "fact",
                    content: "Run bun run ci before push",
                  },
                ],
                shown_count: 1,
                not_shown_count: 0,
                char_count: 64,
                max_chars: typeof args.max_chars === "number" ? args.max_chars : 2400,
              },
            }),
            prompt_context: ({ args }) => {
              if (args.query === "no hits here") {
                return {
                  ok: true,
                  result: {
                    degraded: false,
                    retrieval_id: "44444444-4444-4444-8444-444444444444",
                    text: "",
                    items: [],
                    shown_count: 0,
                    not_shown_count: 0,
                  },
                };
              }
              return {
                ok: true,
                result: {
                  degraded: false,
                  retrieval_id: "55555555-5555-4555-8555-555555555555",
                  text: "# Relevant memories\n- [mem:bbbb2222] (stack:marimo/fact) Keep cells pure",
                  items: [{ memory_id: mem2, injected: true }],
                  shown_count: 1,
                  not_shown_count: 0,
                },
              };
            },
          },
        });

        const { runtime, cmd } = setupCommand(cleanup, {
          config: { mem: "mem", sessionStartInjection: false, perTurnRecall: true },
          bridge,
        });
        const diagCtx: OmpContext = {
          cwd: "/tmp/repos/corvus",
          hasUI: true,
          ui: { notify: (msg, level) => diagNotices.push({ msg, level }) },
          sessionManager: new FakeSessionManager("sid-preview-query"),
        };

        const diagRes = await cmd.handler("inject preview", diagCtx);
        expect(diagRes.content).toMatch(
          /scopes=corvus, stack:bun, stack:typescript, global \(detected_stacks=stack:bun, stack:typescript\)/,
        );
        expect(diagRes.content).toMatch(/skipped_stack_memories=2 \(stack:marimo, stack:python\)/);
        expect(diagRes.content).not.toContain("Per-turn recall preview");
        expect(bridge.calls).toHaveLength(1);
        expect(bridge.calls[0].args.include_diagnostics).toBe(true);

        const queryRes = await cmd.handler("inject preview marimo reactive cells", diagCtx);
        expect(queryRes.content).toMatch(
          /=== Per-turn recall preview \(query="marimo reactive cells", min_score=/,
        );
        expect(queryRes.content).toMatch(/retrieval_id=55555555-5555-4555-8555-555555555555/);
        expect(queryRes.content).toMatch(/stack:marimo\/fact/);
        expect(diagNotices[1].level).toBe("info");
        expect(diagNotices[1].msg).toMatch(/per-turn: 1 shown/);
        expect(bridge.calls).toHaveLength(3);
        expect(bridge.calls[2].op).toBe("prompt_context");
        expect(bridge.calls[2].args.query).toBe("marimo reactive cells");
        expect(bridge.calls[2].args.exclude_memory_ids).toEqual([mem1]);
        expect(
          runtime.injector?.statusSnapshot("sid-preview-query", diagCtx).injectedInCurrentSession,
        ).toBe(false);
        expect(runtime.citations.resolveTag("sid-preview-query", "mem", "bbbb2222")).toBeNull();

        const emptyPtRes = await cmd.handler("inject preview no hits here", diagCtx);
        expect(emptyPtRes.content).toMatch(/No additional memories matched above min_score=/);
      }
    });

    test("warns on /corvus inject preview failures", async ({ cleanup }) => {
      const cases = [
        {
          label: "degraded ledger",
          hasSession: true,
          makeBridge: () =>
            new InMemoryBridge({
              handlers: {
                session_context: () => ({
                  ok: true,
                  result: { degraded: true, reason: "Quack offline", retrieval_id: null, text: "" },
                }),
              },
            }),
          expected:
            "Session-start injection preview unavailable: memory ledger unreachable (Quack offline).",
          expectedCalls: 1,
        },
        {
          label: "bridge error response",
          hasSession: true,
          makeBridge: () =>
            new InMemoryBridge({
              handlers: {
                session_context: () => ({
                  ok: false,
                  error: { code: "internal_error", message: "boom" },
                  transportFailure: false,
                }),
              },
            }),
          expected: "Session-start injection preview failed (internal_error: boom).",
          expectedCalls: 1,
        },
        {
          label: "missing session manager",
          hasSession: false,
          makeBridge: () => new InMemoryBridge(),
          expected:
            "Session-start injection preview unavailable (missing active session id from sessionManager).",
          expectedCalls: 0,
        },
      ];

      for (const { label, hasSession, makeBridge, expected, expectedCalls } of cases) {
        const uiNotices: Array<{ msg: string; level?: string }> = [];
        const ctx: OmpContext = {
          cwd: "/tmp/repos/corvus",
          hasUI: true,
          ui: { notify: (msg, level) => uiNotices.push({ msg, level }) },
          ...(hasSession ? { sessionManager: new FakeSessionManager("sid-preview") } : {}),
        };
        const bridge = makeBridge();
        const { cmd } = setupCommand(cleanup, { config: { mem: "mem" }, bridge });

        const res = await cmd.handler("inject preview", ctx);
        expect(res.content, label).toBe(expected);
        expect(uiNotices[0].level, label).toBe("warning");
        expect(bridge.calls, label).toHaveLength(expectedCalls);
      }
    });

    test("opens overlay for /corvus inject show and falls back to text when headless", async ({
      cleanup,
    }) => {
      const bridge = new InMemoryBridge({
        handlers: {
          session_context: () => ({
            ok: true,
            result: {
              degraded: false,
              retrieval_id: "ret-show-1",
              text: "# Active memories\n- [mem:55556666] Show me in overlay",
              items: [{ memory_id: "55556666-5555-4555-8555-555566666666" }],
              shown_count: 1,
              not_shown_count: 0,
            },
          }),
        },
      });
      const { pi, cmd } = setupCommand(cleanup, {
        config: { mem: "mem", sessionStartInjection: true },
        bridge,
      });
      const sm = new FakeSessionManager("sid-inject-show");

      await pi.emitAsync(
        "before_agent_start",
        { prompt: "hello" },
        { cwd: "/tmp/p", sessionManager: sm },
      );

      let overlayOpened = false;
      let overlayOutput = "";
      const uiCtx: OmpContext = {
        cwd: "/tmp/p",
        hasUI: true,
        sessionManager: sm,
        ui: {
          custom: (factory) =>
            new Promise((resolve) => {
              overlayOpened = true;
              const view = factory(
                { requestRender: () => undefined, size: () => ({ columns: 80, rows: 24 }) },
                { fg: (_c, t) => t, bold: (t) => t },
                undefined,
                resolve,
              ) as { render: (w: number) => string[]; handleInput?: (d: string) => void };
              overlayOutput = view.render(76).join("\n");
              view.handleInput?.("\x1b");
            }),
        },
      };
      const uiRes = await cmd.handler("inject show", uiCtx);
      expect(overlayOpened).toBe(true);
      expect(uiRes.content).toBe("");
      expect(pi.sentMessages).toHaveLength(0);
      expect(overlayOutput).toMatch(/Show me in overlay/);

      const headlessRes = await cmd.handler("inject show", {
        cwd: "/tmp/p",
        hasUI: false,
        sessionManager: sm,
      });
      expect(headlessRes.content).toMatch(/Corvus Memory Injection \(Turn 1 \(hidden\)\)/);
      expect(headlessRes.content).toMatch(/Show me in overlay/);
      expect(pi.sentMessages).toHaveLength(1);
      expect(pi.sentMessages[0].customType).toBe(CORVUS_COMMAND_CUSTOM_TYPE);
    });
  });

  describe("auto-capture toggle", () => {
    test("toggles /corvus capture in-session without modifying config.json", async ({
      tmpDir,
      cleanup,
    }) => {
      const bridge = new InMemoryBridge({
        handlers: {
          extract_turn: () => ({ ok: true, result: { queued: true } }),
        },
      });
      const cfgPath = join(tmpDir, "capture-config.json");
      const initialCfg = JSON.stringify({ mem: "mem", autoCapture: false }, null, 2);
      writeFileSync(cfgPath, initialCfg);

      const { pi, cmd } = setupCommand(cleanup, { configPath: cfgPath, bridge });
      const sm = new FakeSessionManager("sid-capture-cmd");
      const ctx: OmpContext = {
        cwd: "/tmp/repos/corvus",
        hasUI: false,
        sessionManager: sm,
      };

      const st0 = await cmd.handler("capture status", ctx);
      expect(st0.content).toMatch(
        /Auto-capture: disabled \(source=config, turns=0, compactions=0\)/,
      );

      const onRes = await cmd.handler("capture on", ctx);
      expect(onRes.content).toMatch(/Auto-capture is now enabled for this session/);
      expect(onRes.content).toMatch(/config\.json=false was not modified/);
      expect(onRes.content).toMatch(/source=override/);

      const userMsg = {
        role: "user",
        content: [{ type: "text", text: "Always run bun run ci before merging any pull request." }],
        timestamp: Date.now(),
      };
      pi.emitSync("session_start", { type: "session_start" }, ctx);
      sm.push({ type: "message", id: "u-cap-1", message: userMsg });
      pi.emitSync("message_end", { type: "message_end", message: userMsg }, ctx);

      expect(bridge.calls.filter((c) => c.op === "extract_turn")).toHaveLength(1);

      const st1 = await cmd.handler("capture", ctx);
      expect(st1.content).toMatch(
        /Auto-capture: enabled \(source=override, turns=1, compactions=0\)/,
      );

      const offRes = await cmd.handler("capture off", ctx);
      expect(offRes.content).toMatch(/Auto-capture is now disabled for this session/);

      const badCap = await cmd.handler("capture approve", ctx);
      expect(badCap.content).toMatch(/Unknown \/corvus capture subcommand/);

      expect(readFileSync(cfgPath, "utf8")).toBe(initialCfg);
    });
  });

  describe("3D graph command and Alt+Shift+G shortcut", () => {
    function makeGraphBridge() {
      const seenArgs: Array<Record<string, unknown>> = [];
      const bridge = new InMemoryBridge({
        handlers: {
          memory_atlas: ({ args }) => {
            seenArgs.push(args);
            return {
              ok: true,
              result: {
                degraded: false,
                retrieval_id: "ret-graph-cmd",
                request_event_id: "ev-graph-cmd",
                strategy: "memory_atlas_v1",
                project: "p",
                scopes: Array.isArray(args.scopes) ? args.scopes : ["global", "p", "stack:*"],
                detected_stacks: ["stack:typescript"],
                clusters: [
                  {
                    scope: "p",
                    kind: "project",
                    detected: false,
                    memory_count: 2,
                    relation_count: 1,
                    entity_count: 2,
                  },
                ],
                memories: [
                  {
                    memory_id: "00000000-0000-0000-0000-0000000000a1",
                    type: "fact",
                    key: "a|uses|b",
                    content: "Alpha uses Beta",
                    scope: "p",
                    confidence: 0.9,
                    importance: 0.9,
                    trust_level: "agent",
                    created_at: "2026-12-01T00:00:00Z",
                    is_relation: true,
                  },
                  {
                    memory_id: "00000000-0000-0000-0000-0000000000a2",
                    type: "decision",
                    key: null,
                    content: "Ship 3D memory graph",
                    scope: "p",
                    confidence: 0.9,
                    importance: 0.85,
                    trust_level: "user",
                    created_at: "2026-12-01T00:01:00Z",
                    is_relation: false,
                  },
                ],
                relations: [
                  {
                    memory_id: "00000000-0000-0000-0000-0000000000a1",
                    subject: "Alpha",
                    subject_norm: "alpha",
                    subject_type: "SERVICE",
                    predicate: "uses",
                    object: "Beta",
                    object_norm: "beta",
                    object_type: "DB",
                    aliases: [],
                    triple: "(Alpha) --[uses]--> (Beta)",
                    content: "Alpha uses Beta",
                    scope: "p",
                    confidence: 0.9,
                    importance: 0.9,
                    created_at: "2026-12-01T00:00:00Z",
                  },
                ],
                total_memories: 2,
                total_relations: 1,
                limit: 250,
              },
            };
          },
        },
      });
      return { bridge, seenArgs };
    }

    test("opens fullscreen overlay via /corvus graph and Alt+Shift+G shortcut", async ({
      tmpDir,
      cleanup,
    }) => {
      const memBin = writeFakeRecordsSink(tmpDir);
      const { bridge } = makeGraphBridge();
      const { pi, cmd } = setupCommand(cleanup, { config: { mem: memBin }, bridge });
      const sm = new FakeSessionManager("sid-graph-cmd");

      const shortcut = mustDefine(pi.shortcuts.get("alt+shift+g"), "alt+shift+g shortcut");
      let openCount = 0;
      let openedFullscreen = false;
      let renderedLines: string[] = [];
      const uiCtx: OmpContext = {
        cwd: "/tmp/p",
        hasUI: true,
        sessionManager: sm,
        ui: {
          custom: (factory, opts) =>
            new Promise((resolve) => {
              openCount += 1;
              openedFullscreen = Boolean(opts?.overlay && opts?.fullscreen);
              const view = factory(
                { requestRender: () => undefined, size: () => ({ columns: 84, rows: 24 }) },
                { depth: "plain" },
                undefined,
                resolve,
              );
              renderedLines = view.render(84);
              view.handleInput?.("q");
            }),
        },
      };

      const uiRes = await cmd.handler("graph", uiCtx);
      expect(openCount).toBe(1);
      expect(openedFullscreen).toBe(true);
      expect(renderedLines.length).toBeGreaterThan(0);
      expect(uiRes.content).toBe("");

      renderedLines = [];
      await shortcut.handler(uiCtx);
      expect(openCount).toBe(2);
      expect(renderedLines.length).toBeGreaterThan(0);
    });

    test("falls back to text summary for headless /corvus graph all", async ({
      tmpDir,
      cleanup,
    }) => {
      const memBin = writeFakeRecordsSink(tmpDir);
      const { bridge, seenArgs } = makeGraphBridge();
      const { cmd } = setupCommand(cleanup, { config: { mem: memBin }, bridge });
      const sm = new FakeSessionManager("sid-graph-cmd");

      const headlessRes = await cmd.handler("graph all", {
        cwd: "/tmp/p",
        hasUI: false,
        sessionManager: sm,
      });
      expect(headlessRes.content).toMatch(/Corvus Memory Graph/);
      expect(headlessRes.content).toMatch(/\(Alpha\) --\[uses\]--> \(Beta\)/);
      expect(headlessRes.content).toMatch(/Ship 3D memory graph/);
      expect(seenArgs[seenArgs.length - 1]?.scopes).toEqual(["*"]);
    });
  });

  describe("mapper isolation", () => {
    test("ignores corvus-command custom_message in OmpMapper", () => {
      const mapper = new OmpMapper();
      const sm = new FakeSessionManager("sid-cmd-mapper");
      const ctx: OmpContext = { cwd: "/tmp/p", sessionManager: sm };
      mapper.handle("session_start", {}, ctx, 1);

      const userMsg = { role: "user", content: "real prompt", timestamp: 1000 };
      const cmdMsg = {
        role: "custom",
        customType: CORVUS_COMMAND_CUSTOM_TYPE,
        content: "Corvus Status\nLedger: reachable",
        display: true,
        timestamp: 1010,
      };
      sm.entries.push({ type: "message", id: "u-1", message: userMsg });
      sm.entries.push({
        type: "custom_message",
        id: "c-1",
        customType: CORVUS_COMMAND_CUSTOM_TYPE,
        message: cmdMsg,
      });

      const userRecords = mapper.handle("message_end", { message: userMsg }, ctx, 1);
      expect(userRecords).toHaveLength(1);
      expect(userRecords[0].kind).toBe("user_msg");
      expect(userRecords[0].source_key).toBe("u-1");

      const cmdRecords = mapper.handle("message_end", { message: cmdMsg }, ctx, 1);
      expect(cmdRecords).toEqual([]);
    });
  });
});
