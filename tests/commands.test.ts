import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CORVUS_COMMAND_CUSTOM_TYPE,
  CORVUS_COMMAND_NAME,
  getCorvusArgumentCompletions,
} from "../src/extension/commands.ts";
import {
  type CaptureRuntime,
  type ExtensionOptions,
  createRuntime,
} from "../src/extension/index.ts";
import { OmpMapper } from "../src/extension/mapper.ts";
import type { OmpCommandDefinition, OmpContext, OmpExtensionAPI } from "../src/extension/omp.ts";
import { FakePi, FakeSessionManager } from "./helpers/fake-omp.ts";
import { InMemoryBridge } from "./helpers/in-memory-bridge.ts";

function writeFakeRecordsSink(dir: string, opts: { exit1?: boolean } = {}): string {
  const scriptPath = join(dir, "mem-records.ts");
  const memBin = join(dir, "mem");
  const exit1 = opts.exit1 ?? false;

  const script = `
const args = process.argv.slice(2);
if (!args.includes("records")) {
  process.stderr.write("unexpected non-records mem invocation: " + JSON.stringify(args) + "\\n");
  process.exit(2);
}
if (${JSON.stringify(exit1)}) {
  process.stderr.write("records sink down\\n");
  process.exit(1);
}
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`;

  writeFileSync(scriptPath, script, "utf8");
  writeFileSync(
    memBin,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
  );
  chmodSync(memBin, 0o755);
  return memBin;
}

describe("/corvus slash command (MEM-43)", () => {
  let tmpDir: string;
  let runtimes: CaptureRuntime[];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "corvus-cmd-test-"));
    runtimes = [];
  });

  afterEach(() => {
    for (const rt of runtimes) {
      rt.closeNow();
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function setupCommand(options: ExtensionOptions): {
    runtime: CaptureRuntime;
    pi: FakePi;
    cmd: OmpCommandDefinition;
  } {
    const runtime = createRuntime({ report: () => undefined, ...options });
    runtimes.push(runtime);
    const pi = new FakePi();
    runtime.attach(pi);
    const cmd = pi.commands.get(CORVUS_COMMAND_NAME);
    assert.ok(cmd);
    return { runtime, pi, cmd };
  }

  it("registers /corvus (never /memory) and provides completions", () => {
    const minimalPi: OmpExtensionAPI = {
      on: () => undefined,
    };
    const rtMin = createRuntime({ config: { mem: "mem" }, report: () => undefined });
    runtimes.push(rtMin);
    rtMin.attach(minimalPi);

    const { pi } = setupCommand({ config: { mem: "mem" } });
    assert.equal(pi.commands.has(CORVUS_COMMAND_NAME), true);
    assert.equal(pi.commands.has("memory"), false);

    const all = getCorvusArgumentCompletions("");
    assert.ok(all.length >= 6);
    assert.equal(
      all.some((c) => c.value.includes("approve")),
      false,
    );
    assert.deepEqual(
      getCorvusArgumentCompletions("inject ").map((c) => c.value),
      ["inject status", "inject on", "inject off", "inject show", "inject preview"],
    );
    assert.deepEqual(
      getCorvusArgumentCompletions("s").map((c) => c.value),
      ["status"],
    );
    assert.deepEqual(
      getCorvusArgumentCompletions("capture ").map((c) => c.value),
      ["capture status", "capture on", "capture off"],
    );
    assert.deepEqual(
      getCorvusArgumentCompletions("graph").map((c) => c.value),
      ["graph", "graph all"],
    );
    assert.deepEqual(getCorvusArgumentCompletions("nope"), []);
  });

  it("reports ledger, sink, bridge, and injection state for status", async () => {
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
    const { pi, cmd } = setupCommand({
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

    // Start real RecordSink subprocess by firing session_start
    pi.emitSync("session_start", {}, ctx);

    const resEmpty = await cmd.handler("", ctx);
    assert.match(resEmpty.content, /Ledger: reachable/);
    assert.match(resEmpty.content, /harness_session_id=sid-cmd-1/);
    assert.match(resEmpty.content, /project=corvus/);
    assert.match(resEmpty.content, /events_this_session=\{"session_start":1,"user_msg":2\}/);
    assert.match(resEmpty.content, /spool_pending_lines=0 spool_rejected_lines=0/);
    assert.match(resEmpty.content, /Capture sink: alive/);
    assert.match(resEmpty.content, /Bridge client: healthy/);
    assert.match(
      resEmpty.content,
      /Session-start injection: disabled \(source=config, maxChars=2400, maxItems=12, timeoutMs=1500, injectedInSession=false\)/,
    );
    assert.match(
      resEmpty.content,
      /Per-turn recall: disabled \(source=config, maxChars=900, maxItems=4, timeoutMs=300\)/,
    );
    assert.match(
      resEmpty.content,
      /Auto-capture: disabled \(source=config, turns=0, compactions=0\)/,
    );

    assert.equal(pi.sentMessages.length, 1);
    assert.equal(pi.sentMessages[0].customType, CORVUS_COMMAND_CUSTOM_TYPE);
    assert.equal(pi.sentMessages[0].display, true);
    assert.equal(pi.sentMessages[0].content, resEmpty.content);
    assert.equal(uiNotices.length, 1);
    assert.equal(uiNotices[0].level, "info");
    assert.match(uiNotices[0].msg, /ledger=reachable/);
    assert.deepEqual(uiStatuses[0], { key: "corvus", text: "corvus: ok (inject:off)" });

    const resExplicit = await cmd.handler("  status  ", ctx);
    assert.match(resExplicit.content, /Ledger: reachable/);
    assert.equal(bridge.calls.length, 2);
    assert.equal(bridge.calls[0].op, "status");
    assert.deepEqual(bridge.calls[0].session, {
      harnessSessionId: "sid-cmd-1",
      cwd: "/tmp/repos/corvus",
      project: "corvus",
    });
  });

  it("toggles session-start injection in-session without modifying config.json", async () => {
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

    const { pi, cmd } = setupCommand({ configPath: cfgPath, bridge });

    const ctx1: OmpContext = {
      cwd: "/tmp/repos/corvus",
      hasUI: false,
      sessionManager: new FakeSessionManager("sid-toggle-1"),
    };

    // Initially off -> before_agent_start returns undefined
    assert.deepEqual(await pi.emitAsync("before_agent_start", {}, ctx1), [undefined]);

    // `/corvus inject status`
    const st0 = await cmd.handler("inject status", ctx1);
    assert.match(st0.content, /Session-start injection: disabled \(source=config/);

    // `/corvus inject on` takes effect immediately on a fresh session
    const onRes = await cmd.handler("inject on", ctx1);
    assert.match(onRes.content, /enabled for this session/);
    assert.match(onRes.content, /config\.json=false was not modified/);
    assert.match(onRes.content, /source=override/);

    const ctx2: OmpContext = {
      cwd: "/tmp/repos/corvus",
      hasUI: false,
      sessionManager: new FakeSessionManager("sid-toggle-2"),
    };
    const injected = await pi.emitAsync("before_agent_start", {}, ctx2);
    const injMsg = (injected[0] as { message?: { customType: string; content: string } })?.message;
    assert.equal(injMsg?.customType, "corvus-memory");
    assert.match(injMsg?.content ?? "", /mem-101/);
    const stAfter = await cmd.handler("inject", ctx2);
    assert.match(stAfter.content, /enabled \(source=override.*injectedInSession=true/);

    // `/corvus inject off` disables injection for subsequent sessions
    const offRes = await cmd.handler("inject off", ctx2);
    assert.match(offRes.content, /disabled for this session/);
    const ctx3: OmpContext = {
      cwd: "/tmp/repos/corvus",
      hasUI: false,
      sessionManager: new FakeSessionManager("sid-toggle-3"),
    };
    assert.deepEqual(await pi.emitAsync("before_agent_start", {}, ctx3), [undefined]);

    // config.json on disk must remain untouched
    assert.equal(readFileSync(cfgPath, "utf8"), initialCfg);
  });

  it("formats /corvus inject preview for populated and empty memories", async () => {
    const uiNotices: Array<{ msg: string; level?: string }> = [];
    const ctx: OmpContext = {
      cwd: "/tmp/repos/corvus",
      hasUI: true,
      ui: {
        notify: (msg, level) => uiNotices.push({ msg, level }),
      },
      sessionManager: new FakeSessionManager("sid-preview"),
    };

    // 1. ok with memories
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
    } = setupCommand({
      config: {
        mem: "mem",
        sessionStartInjection: false,
        sessionStartMaxChars: 500,
        sessionStartMaxItems: 5,
      },
      bridge: bridgeOk,
    });

    const previewRes = await cmdOk.handler("inject preview", ctx);
    assert.match(
      previewRes.content,
      /Session-start injection preview \(enabled=false, source=config\)/,
    );
    assert.match(previewRes.content, /retrieval_id=22222222-2222-4222-8222-222222222222/);
    assert.match(previewRes.content, /shown_count=1 not_shown_count=2/);
    assert.match(previewRes.content, /char_count=\d+\/500/);
    assert.match(previewRes.content, /---\n# Active memories/);
    assert.match(previewRes.content, /\[mem-101\]/);
    assert.equal(uiNotices[0].level, "info");
    assert.match(
      uiNotices[0].msg,
      /^corvus inject preview: 1 shown, 2 overflow \(\d+\/500 chars\)$/,
    );
    assert.equal(piOk.sentMessages[0].content, previewRes.content);

    assert.equal(bridgeOk.calls.length, 1);
    assert.equal(bridgeOk.calls[0].op, "session_context");
    assert.deepEqual(bridgeOk.calls[0].session, {
      harnessSessionId: "sid-preview",
      cwd: "/tmp/repos/corvus",
      project: "corvus",
    });
    assert.equal(rtOk.injector?.statusSnapshot("sid-preview", ctx).injectedInCurrentSession, false);

    // 2. Empty active memories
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
    const { cmd: cmdEmpty } = setupCommand({ config: { mem: "mem" }, bridge: bridgeEmpty });
    const emptyRes = await cmdEmpty.handler("inject preview", ctx);
    assert.match(emptyRes.content, /No active memories matched/);
    assert.equal(uiNotices[0].level, "info");
    assert.equal(uiNotices[0].msg, "corvus inject preview: 0 memories (0 not shown)");
  });

  it("formats /corvus inject preview warnings for degraded, error, and missing-session cases", async () => {
    const uiNotices: Array<{ msg: string; level?: string }> = [];
    const baseUi = { notify: (msg: string, level?: string) => uiNotices.push({ msg, level }) };
    const ctxWithSid: OmpContext = {
      cwd: "/tmp/repos/corvus",
      hasUI: true,
      ui: baseUi,
      sessionManager: new FakeSessionManager("sid-preview"),
    };
    const ctxNoSid: OmpContext = { cwd: "/tmp/repos/corvus", hasUI: true, ui: baseUi };

    const cases = [
      {
        bridge: new InMemoryBridge({
          handlers: {
            session_context: () => ({
              ok: true,
              result: { degraded: true, reason: "Quack offline", retrieval_id: null, text: "" },
            }),
          },
        }),
        ctx: ctxWithSid,
        expected:
          "Session-start injection preview unavailable: memory ledger unreachable (Quack offline).",
        expectedCalls: 1,
      },
      {
        bridge: new InMemoryBridge({
          handlers: {
            session_context: () => ({
              ok: false,
              error: { code: "internal_error", message: "boom" },
              transportFailure: false,
            }),
          },
        }),
        ctx: ctxWithSid,
        expected: "Session-start injection preview failed (internal_error: boom).",
        expectedCalls: 1,
      },
      {
        bridge: new InMemoryBridge(),
        ctx: ctxNoSid,
        expected:
          "Session-start injection preview unavailable (missing active session id from sessionManager).",
        expectedCalls: 0,
      },
    ];

    for (const c of cases) {
      uiNotices.length = 0;
      const { cmd } = setupCommand({ config: { mem: "mem" }, bridge: c.bridge });
      const res = await cmd.handler("inject preview", c.ctx);
      assert.equal(res.content, c.expected);
      assert.equal(uiNotices[0].level, "warning");
      assert.equal(c.bridge.calls.length, c.expectedCalls);
    }
  });

  it("reports unreachable ledger and failed capture sink", async () => {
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
    const { runtime, pi, cmd } = setupCommand({ config: { mem: memBin }, bridge });

    const ctx: OmpContext = {
      cwd: "/tmp/repos/corvus",
      hasUI: true,
      ui: {
        notify: () => undefined,
      },
      sessionManager: new FakeSessionManager("sid-degraded"),
    };
    pi.emitSync("session_start", {}, ctx);
    const deadline = Date.now() + 2_000;
    while (!runtime.sink?.isFailed && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const res = await cmd.handler("status", ctx);
    assert.match(res.content, /Ledger: unreachable/);
    assert.match(res.content, /spool_pending_lines=3 spool_rejected_lines=1/);
    assert.match(res.content, /Capture sink: failed/);
    assert.match(res.content, /lastError:/);
  });

  it("reports disabled state on malformed config.json", async () => {
    const badCfg = join(tmpDir, "bad.json");
    writeFileSync(badCfg, "{bad");
    const { cmd: cmdBad } = setupCommand({ configPath: badCfg });

    const badStatus = await cmdBad.handler("status", { cwd: "/tmp/p" });
    assert.match(badStatus.content, /Ledger: unavailable/);
    assert.match(badStatus.content, /Capture sink: disabled/);

    const badToggle = await cmdBad.handler("inject on", { cwd: "/tmp/p" });
    assert.match(badToggle.content, /Cannot toggle session-start injection/);

    const badPreview = await cmdBad.handler("inject preview", { cwd: "/tmp/p" });
    assert.match(badPreview.content, /preview unavailable/);
  });

  it("prints usage for help and rejects unknown or forbidden subcommands", async () => {
    const { cmd } = setupCommand({ config: { mem: "mem" } });
    const ctx: OmpContext = { sessionManager: new FakeSessionManager("sid-help") };

    const helpRes = await cmd.handler("help", ctx);
    assert.match(helpRes.content, /Corvus commands:/);
    assert.match(helpRes.content, /\/corvus inject preview/);
    assert.match(helpRes.content, /mem review/);

    for (const badArgs of ["unknown", "approve", "inject approve", "inject on extra"]) {
      const badRes = await cmd.handler(badArgs, ctx);
      assert.match(badRes.content, /Unknown \/corvus/);
      assert.match(badRes.content, /Corvus commands:/);
    }
  });

  it("toggles background auto-capture in-session via /corvus capture without modifying config.json", async () => {
    const bridge = new InMemoryBridge({
      handlers: {
        extract_turn: () => ({ ok: true, result: { queued: true } }),
      },
    });
    const cfgPath = join(tmpDir, "capture-config.json");
    const initialCfg = JSON.stringify({ mem: "mem", autoCapture: false }, null, 2);
    writeFileSync(cfgPath, initialCfg);

    const { pi, cmd } = setupCommand({ configPath: cfgPath, bridge });
    const ctx: OmpContext = {
      cwd: "/tmp/repos/corvus",
      hasUI: false,
      sessionManager: new FakeSessionManager("sid-capture-cmd"),
    };

    const st0 = await cmd.handler("capture status", ctx);
    assert.match(st0.content, /Auto-capture: disabled \(source=config, turns=0, compactions=0\)/);

    const onRes = await cmd.handler("capture on", ctx);
    assert.match(onRes.content, /Auto-capture is now enabled for this session/);
    assert.match(onRes.content, /config\.json=false was not modified/);
    assert.match(onRes.content, /source=override/);

    const userMsg = {
      role: "user",
      content: [{ type: "text", text: "Always run bun run ci before merging any pull request." }],
      timestamp: Date.now(),
    };
    pi.emitSync("session_start", { type: "session_start" }, ctx);
    (ctx.sessionManager as FakeSessionManager).push({
      type: "message",
      id: "u-cap-1",
      message: userMsg,
    });
    pi.emitSync("message_end", { type: "message_end", message: userMsg }, ctx);

    assert.equal(bridge.calls.filter((c) => c.op === "extract_turn").length, 1);

    const st1 = await cmd.handler("capture", ctx);
    assert.match(st1.content, /Auto-capture: enabled \(source=override, turns=1, compactions=0\)/);

    const offRes = await cmd.handler("capture off", ctx);
    assert.match(offRes.content, /Auto-capture is now disabled for this session/);

    const badCap = await cmd.handler("capture approve", ctx);
    assert.match(badCap.content, /Unknown \/corvus capture subcommand/);

    assert.equal(readFileSync(cfgPath, "utf8"), initialCfg);
  });

  it("renders stack scope diagnostics and optional per-turn recall in /corvus inject preview [query]", async () => {
    const uiNotices: Array<{ msg: string; level?: string }> = [];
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

    const { runtime, cmd } = setupCommand({
      config: { mem: "mem", sessionStartInjection: false, perTurnRecall: true },
      bridge,
    });
    const ctx: OmpContext = {
      cwd: "/tmp/repos/corvus",
      hasUI: true,
      ui: {
        notify: (msg, level) => uiNotices.push({ msg, level }),
      },
      sessionManager: new FakeSessionManager("sid-preview-query"),
    };

    const diagRes = await cmd.handler("inject preview", ctx);
    assert.match(
      diagRes.content,
      /scopes=corvus, stack:bun, stack:typescript, global \(detected_stacks=stack:bun, stack:typescript\)/,
    );
    assert.match(diagRes.content, /skipped_stack_memories=2 \(stack:marimo, stack:python\)/);
    assert.equal(diagRes.content.includes("Per-turn recall preview"), false);
    assert.equal(bridge.calls.length, 1);
    assert.equal(bridge.calls[0].args.include_diagnostics, true);

    const queryRes = await cmd.handler("inject preview marimo reactive cells", ctx);
    assert.match(
      queryRes.content,
      /=== Per-turn recall preview \(query="marimo reactive cells", min_score=/,
    );
    assert.match(queryRes.content, /retrieval_id=55555555-5555-4555-8555-555555555555/);
    assert.match(queryRes.content, /stack:marimo\/fact/);
    assert.equal(uiNotices[1].level, "info");
    assert.match(uiNotices[1].msg, /per-turn: 1 shown/);
    assert.equal(bridge.calls.length, 3);
    assert.equal(bridge.calls[2].op, "prompt_context");
    assert.equal(bridge.calls[2].args.query, "marimo reactive cells");
    assert.deepEqual(bridge.calls[2].args.exclude_memory_ids, [mem1]);
    assert.equal(
      runtime.injector?.statusSnapshot("sid-preview-query", ctx).injectedInCurrentSession,
      false,
    );
    assert.equal(runtime.citations.resolveTag("sid-preview-query", "mem", "bbbb2222"), null);

    const emptyPtRes = await cmd.handler("inject preview no hits here", ctx);
    assert.match(emptyPtRes.content, /No additional memories matched above min_score=/);

    const helpRes = await cmd.handler("help", ctx);
    assert.match(helpRes.content, /\/corvus inject preview \[query\]/);
  });

  it("opens overlay for /corvus inject show in interactive UI and falls back to text when headless", async () => {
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
    const { pi, cmd } = setupCommand({
      config: { mem: "mem", sessionStartInjection: true },
      bridge,
    });
    const sm = new FakeSessionManager("sid-inject-show");

    // First inject on Turn 1 so cached record exists
    await pi.emitAsync(
      "before_agent_start",
      { prompt: "hello" },
      { cwd: "/tmp/p", sessionManager: sm },
    );

    // Interactive UI: opens overlay and emits zero messages into transcript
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
    assert.equal(overlayOpened, true);
    assert.equal(uiRes.content, "");
    assert.equal(pi.sentMessages.length, 0);
    assert.match(overlayOutput, /Show me in overlay/);

    // Headless fallback: prints formatted document via corvus-command
    const headlessRes = await cmd.handler("inject show", {
      cwd: "/tmp/p",
      hasUI: false,
      sessionManager: sm,
    });
    assert.match(headlessRes.content, /Corvus Memory Injection \(Turn 1 \(hidden\)\)/);
    assert.match(headlessRes.content, /Show me in overlay/);
    assert.equal(pi.sentMessages.length, 1);
    assert.equal(pi.sentMessages[0].customType, CORVUS_COMMAND_CUSTOM_TYPE);
  });

  it("ignores corvus-command custom_message in OmpMapper", () => {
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
    assert.equal(userRecords.length, 1);
    assert.equal(userRecords[0].kind, "user_msg");
    assert.equal(userRecords[0].source_key, "u-1");

    const cmdRecords = mapper.handle("message_end", { message: cmdMsg }, ctx, 1);
    assert.deepEqual(cmdRecords, []);
  });

  it("opens 3D graph overlay for /corvus graph & Alt+Shift+G and falls back to text when headless", async () => {
    const memBin = writeFakeRecordsSink(tmpDir);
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
    const { pi, cmd } = setupCommand({ config: { mem: memBin }, bridge });
    const sm = new FakeSessionManager("sid-graph-cmd");

    // Registers Alt+Shift+G shortcut alongside Alt+Shift+M.
    assert.equal(pi.shortcuts.has("alt+shift+g"), true);

    // Interactive UI opens fullscreen overlay cleanly.
    let openedFullscreen = false;
    const uiCtx: OmpContext = {
      cwd: "/tmp/p",
      hasUI: true,
      sessionManager: sm,
      ui: {
        custom: (factory, opts) =>
          new Promise((resolve) => {
            openedFullscreen = Boolean(opts?.overlay && opts?.fullscreen);
            const view = factory(
              { requestRender: () => undefined, size: () => ({ columns: 84, rows: 24 }) },
              { depth: "plain" },
              undefined,
              resolve,
            );
            view.render(84);
            view.handleInput?.("q");
          }),
      },
    };
    const uiRes = await cmd.handler("graph", uiCtx);
    assert.equal(openedFullscreen, true);
    assert.equal(uiRes.content, "");

    // Headless `/corvus graph all` queries with scopes=["*"] and emits text summary.
    const headlessRes = await cmd.handler("graph all", {
      cwd: "/tmp/p",
      hasUI: false,
      sessionManager: sm,
    });
    assert.match(headlessRes.content, /Corvus Memory Graph/);
    assert.match(headlessRes.content, /\(Alpha\) --\[uses\]--> \(Beta\)/);
    assert.match(headlessRes.content, /Ship 3D memory graph/);
    assert.deepEqual(seenArgs[seenArgs.length - 1]?.scopes, ["*"]);
  });
});
