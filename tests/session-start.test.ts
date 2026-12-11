import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_SESSION_START_CONFIG } from "../src/extension/config.ts";
import {
  type CaptureRuntime,
  type ExtensionOptions,
  createRuntime,
} from "../src/extension/index.ts";
import type { OmpContext, OmpHookPayload, OmpSessionEntry } from "../src/extension/mapper.ts";
import { CORVUS_MEMORY_CUSTOM_TYPE, SessionStartInjector } from "../src/extension/session-start.ts";
import { FakePi, FakeSessionManager } from "./helpers/fake-omp.ts";
import { InMemoryBridge } from "./helpers/in-memory-bridge.ts";

function makeSessionManager(
  sessionId: string,
  entries: OmpSessionEntry[] = [],
  branchEntries?: OmpSessionEntry[],
): FakeSessionManager {
  return new FakeSessionManager(sessionId, { entries, branchEntries });
}

function makeCtx(
  sm: FakeSessionManager | undefined,
  overrides: Partial<OmpContext> = {},
): OmpContext {
  return {
    cwd: "/tmp/corvus-workspace",
    mode: "print",
    hasUI: false,
    sessionManager: sm,
    ...overrides,
  };
}

function makeBeforeAgentStartPayload(prompt = "Hello"): OmpHookPayload & {
  prompt: string;
  systemPrompt: string[];
} {
  return {
    type: "before_agent_start",
    reason: "prompt",
    prompt,
    systemPrompt: ["segment-1", "segment-2", "segment-3", "segment-4", "segment-5"],
  } as OmpHookPayload & { prompt: string; systemPrompt: string[] };
}

const DEFAULT_MEMORIES_TEXT = [
  "# Active memories",
  "- [mem-aaa-111] (corvus/decision) Always keep capture hooks strictly synchronous",
  "- [mem-bbb-222] (global/preference) Prefer concise NDJSON bridge envelopes",
].join("\n");

const DEFAULT_RETRIEVAL_ID = "11111111-2222-4333-8444-555555555555";

function makeOkContextBridge(
  opts: {
    retrievalId?: string;
    memoriesText?: string;
    shownCount?: number;
    notShownCount?: number;
  } = {},
): InMemoryBridge {
  const retrievalId = opts.retrievalId ?? DEFAULT_RETRIEVAL_ID;
  const memoriesText = opts.memoriesText ?? DEFAULT_MEMORIES_TEXT;
  return new InMemoryBridge({
    handlers: {
      session_context: ({ args }) => ({
        ok: true,
        result: {
          degraded: false,
          retrieval_id: retrievalId,
          request_event_id: "evt-1",
          strategy: "session_start_v1",
          text: memoriesText,
          items: [
            { memory_id: "mem-aaa-111", scope: "corvus", type: "decision" },
            { memory_id: "mem-bbb-222", scope: "global", type: "preference" },
          ],
          shown_count: opts.shownCount ?? 2,
          not_shown_count: opts.notShownCount ?? 0,
          char_count: memoriesText.length,
          max_chars: typeof args.max_chars === "number" ? args.max_chars : 2400,
        },
      }),
    },
  });
}

function expectedCitationFooter(retrievalId: string): string {
  return `\n\n[retrieval_id: ${retrievalId} — cite relied-upon memory IDs with cite]`;
}

function assertInjectedMessage(
  result: unknown,
  expectedSubstring = "mem-aaa-111",
): {
  customType: string;
  content: string;
  display: boolean;
  attribution: string;
} {
  assert.ok(result && typeof result === "object", "expected injection object");
  const msg = (
    result as {
      message?: { customType: string; content: string; display: boolean; attribution: string };
      systemPrompt?: unknown;
    }
  ).message;
  assert.equal((result as { systemPrompt?: unknown }).systemPrompt, undefined);
  assert.ok(msg, "expected result.message");
  assert.equal(msg.customType, CORVUS_MEMORY_CUSTOM_TYPE);
  assert.equal(msg.display, false);
  assert.equal(msg.attribution, "agent");
  assert.ok(
    msg.content.includes(expectedSubstring),
    `expected content to include ${expectedSubstring}`,
  );
  return msg;
}

describe("Session-start injection via before_agent_start (MEM-39)", () => {
  let tmpDir: string;
  let savedEnv: string | undefined;
  let runtimes: CaptureRuntime[];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "corvus-inject-test-"));
    savedEnv = process.env.CORVUS_SESSION_START_INJECTION;
    Reflect.deleteProperty(process.env, "CORVUS_SESSION_START_INJECTION");
    runtimes = [];
  });

  afterEach(() => {
    for (const rt of runtimes) {
      rt.closeNow();
    }
    if (savedEnv === undefined) {
      Reflect.deleteProperty(process.env, "CORVUS_SESSION_START_INJECTION");
    } else {
      process.env.CORVUS_SESSION_START_INJECTION = savedEnv;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function setupRuntime(options: ExtensionOptions): { runtime: CaptureRuntime; pi: FakePi } {
    const runtime = createRuntime(options);
    runtimes.push(runtime);
    const pi = new FakePi();
    runtime.attach(pi);
    return { runtime, pi };
  }

  it("stays off by default without calling bridge", async () => {
    const bridge = makeOkContextBridge();
    const cfgPath = join(tmpDir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ mem: "mem" }));

    const { pi } = setupRuntime({ configPath: cfgPath, bridge, report: () => undefined });
    const sm = makeSessionManager("sid-default-off");
    const payload = makeBeforeAgentStartPayload();
    const originalSysPrompt = [...payload.systemPrompt];
    const results = await pi.emitAsync("before_agent_start", payload, makeCtx(sm));

    assert.deepEqual(results, [undefined]);
    assert.deepEqual(payload.systemPrompt, originalSysPrompt);
    assert.equal(bridge.calls.length, 0);
  });

  it("applies CORVUS_SESSION_START_INJECTION env overrides over config.json", async () => {
    const bridge1 = makeOkContextBridge();
    const cfgDisabled = join(tmpDir, "cfg-disabled.json");
    writeFileSync(cfgDisabled, JSON.stringify({ mem: "mem", sessionStartInjection: false }));

    process.env.CORVUS_SESSION_START_INJECTION = "true";
    const { pi: pi1 } = setupRuntime({
      configPath: cfgDisabled,
      bridge: bridge1,
      report: () => undefined,
    });
    const res1 = await pi1.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      makeCtx(makeSessionManager("sid-env-on")),
    );
    assertInjectedMessage(res1[0]);
    assert.equal(bridge1.calls.length, 1);

    // Now config has true, but env "0" disables without calling bridge
    const bridge2 = makeOkContextBridge();
    const cfgEnabled = join(tmpDir, "cfg-enabled.json");
    writeFileSync(cfgEnabled, JSON.stringify({ mem: "mem", sessionStartInjection: true }));
    process.env.CORVUS_SESSION_START_INJECTION = "0";
    const { pi: pi2 } = setupRuntime({
      configPath: cfgEnabled,
      bridge: bridge2,
      report: () => undefined,
    });
    const res2 = await pi2.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      makeCtx(makeSessionManager("sid-env-off")),
    );
    assert.deepEqual(res2, [undefined]);
    assert.equal(bridge2.calls.length, 0);
  });

  it("injects once on turn 1 with project and citation footer, then skips turn 2", async () => {
    const retrievalId = "aaaa1111-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const bridge = makeOkContextBridge({ retrievalId });
    const cfgPath = join(tmpDir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        mem: "mem",
        home: join(tmpDir, "home"),
        port: 9555,
        sessionStartInjection: true,
        sessionStartMaxChars: 2400,
        sessionStartMaxItems: 10,
        sessionStartTimeoutMs: 1200,
      }),
    );

    const warnings: string[] = [];
    const { pi } = setupRuntime({
      configPath: cfgPath,
      bridge,
      report: (m) => warnings.push(m),
    });

    const sm = makeSessionManager("01a21959-5fc8-7591-89c4-66c0a6c50461");
    const ctx = makeCtx(sm, { cwd: "/tmp/my-repo" });
    const payload1 = makeBeforeAgentStartPayload("First prompt");
    const originalSys = [...payload1.systemPrompt];

    // Turn 1
    const res1 = await pi.emitAsync("before_agent_start", payload1, ctx);
    assert.equal(res1.length, 1);
    const msg = assertInjectedMessage(res1[0], "mem-aaa-111");
    assert.deepEqual(payload1.systemPrompt, originalSys);
    assert.ok(msg.content.length <= 2400);
    assert.match(msg.content, /mem-bbb-222/);
    assert.match(msg.content, new RegExp(retrievalId));

    // Verify bridge session ref (including project) and reserved footer budget
    assert.equal(bridge.calls.length, 1);
    assert.equal(bridge.calls[0].op, "session_context");
    assert.deepEqual(bridge.calls[0].session, {
      harnessSessionId: "01a21959-5fc8-7591-89c4-66c0a6c50461",
      cwd: "/tmp/my-repo",
      project: "my-repo",
    });
    assert.deepEqual(bridge.calls[0].args, {
      max_chars: 2400 - expectedCitationFooter(retrievalId).length,
      max_items: 10,
    });
    assert.deepEqual(bridge.calls[0].options, { timeoutMs: 1200 });

    // Turn 2 in same session: returns undefined without calling bridge again
    const res2 = await pi.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload("Second"),
      ctx,
    );
    assert.deepEqual(res2, [undefined]);
    assert.equal(bridge.calls.length, 1);
    assert.deepEqual(warnings, []);

    pi.emitSync("session_shutdown", {}, ctx);
  });

  it("enforces configuredMaxChars across oversized, tiny-budget, exact-fit, and null retrieval_id cases", async () => {
    const retrievalId = "11111111-2222-4333-8444-555555555555";
    const oversizedText = [
      "# Active memories",
      `- [mem-1] (corvus/fact) ${"A".repeat(80)}`,
      `- [mem-2] (corvus/fact) ${"B".repeat(80)}`,
      `- [mem-3] (corvus/fact) ${"C".repeat(80)}`,
      `- [mem-4] (corvus/fact) ${"D".repeat(80)}`,
    ].join("\n");

    const maxChars = 220;
    const bridgeOversized = makeOkContextBridge({
      retrievalId,
      memoriesText: oversizedText,
      shownCount: 4,
    });
    const { pi: piOversized } = setupRuntime({
      config: {
        mem: "mem",
        sessionStartInjection: true,
        sessionStartMaxChars: maxChars,
        sessionStartMaxItems: 12,
        sessionStartTimeoutMs: 1500,
      },
      bridge: bridgeOversized,
      report: () => undefined,
    });

    const res = await piOversized.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      makeCtx(makeSessionManager("sid-budget")),
    );
    const overMsg = assertInjectedMessage(res[0], "mem-1");
    assert.ok(overMsg.content.length <= maxChars);
    assert.match(overMsg.content, new RegExp(retrievalId));
    assert.equal(
      bridgeOversized.calls[0].args.max_chars,
      maxChars - expectedCitationFooter(retrievalId).length,
    );

    // Tiny budget (maxChars = 45): footer itself cannot fit with any line, still stays <= 45
    const tinyBlock = "# Active memories\n- [mem-1] (global/fact) Hello world";
    const bridgeTiny = makeOkContextBridge({ retrievalId, memoriesText: tinyBlock });
    const { runtime: rtTiny, pi: piTiny } = setupRuntime({
      config: { mem: "mem", sessionStartInjection: true, sessionStartMaxChars: 45 },
      bridge: bridgeTiny,
      report: () => undefined,
    });

    const tinyPreview = await rtTiny.injector?.preview(makeCtx(makeSessionManager("sid-tiny")));
    assert.ok(tinyPreview && tinyPreview.kind === "ok");
    assert.ok(tinyPreview.content !== null && tinyPreview.content.length <= 45);
    assert.equal(tinyPreview.content.includes(retrievalId), false);
    assert.equal(bridgeTiny.calls[0].args.max_chars, 45);

    const tinyInjected = await piTiny.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      makeCtx(makeSessionManager("sid-tiny")),
    );
    const tinyMsg = assertInjectedMessage(tinyInjected[0], "# Active memories");
    assert.ok(tinyMsg.content.length <= 45);
    assert.equal(tinyMsg.content.includes(retrievalId), false);

    // Exact-fit footer boundary: text.length + footer.length === configuredMaxChars
    const exactBlock = "# Active memories\n- [mem-1] (global/fact) Short";
    const exactMaxChars = exactBlock.length + expectedCitationFooter(retrievalId).length;
    const bridgeExact = makeOkContextBridge({ retrievalId, memoriesText: exactBlock });
    const { runtime: rtExact, pi: piExact } = setupRuntime({
      config: { mem: "mem", sessionStartInjection: true, sessionStartMaxChars: exactMaxChars },
      bridge: bridgeExact,
      report: () => undefined,
    });

    const exactPreview = await rtExact.injector?.preview(makeCtx(makeSessionManager("sid-exact")));
    assert.ok(exactPreview && exactPreview.kind === "ok");
    assert.equal(exactPreview.content, `${exactBlock}${expectedCitationFooter(retrievalId)}`);
    assert.equal(exactPreview.content?.length, exactMaxChars);

    const exactInjected = await piExact.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      makeCtx(makeSessionManager("sid-exact")),
    );
    const exactMsg = assertInjectedMessage(exactInjected[0], exactBlock);
    assert.equal(exactMsg.content, `${exactBlock}${expectedCitationFooter(retrievalId)}`);
    assert.equal(exactMsg.content.length, exactMaxChars);

    // Null retrieval_id: injects text without citation footer and still enforces maxChars
    const bridgeNoId = new InMemoryBridge({
      handlers: {
        session_context: () => ({
          ok: true,
          result: {
            degraded: false,
            retrieval_id: null,
            text: "# Active memories\n- [mem-1] (global/fact) No retrieval id",
            shown_count: 1,
            not_shown_count: 0,
          },
        }),
      },
    });
    const { pi: piNoId } = setupRuntime({
      config: { mem: "mem", sessionStartInjection: true, sessionStartMaxChars: 40 },
      bridge: bridgeNoId,
      report: () => undefined,
    });
    const noIdRes = await piNoId.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      makeCtx(makeSessionManager("sid-null-rid")),
    );
    const noIdMsg = assertInjectedMessage(noIdRes[0], "# Active memories");
    assert.ok(noIdMsg.content.length <= 40);
    assert.equal(noIdMsg.content.includes("retrieval_id"), false);
  });

  it("handles resume, fork, branch, and repeated compaction epochs", async () => {
    // 1. Resumed & forked sessions (custom_message already on active branch) -> skip without calling bridge
    for (const sid of ["sid-resumed", "sid-forked-new"]) {
      const bridge = makeOkContextBridge();
      const { runtime, pi } = setupRuntime({
        config: { mem: "mem", sessionStartInjection: true },
        bridge,
        report: () => undefined,
      });
      const sm = makeSessionManager(sid, [
        { type: "message", id: "u1", message: { role: "user", content: "earlier" } },
        { type: "custom_message", id: "m1", customType: CORVUS_MEMORY_CUSTOM_TYPE },
      ]);
      assert.deepEqual(
        await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), makeCtx(sm)),
        [undefined],
      );
      assert.equal(bridge.calls.length, 0);
      assert.equal(
        runtime.injector?.statusSnapshot(sid, makeCtx(sm)).injectedInCurrentSession,
        true,
      );
    }

    // 2. Branched session (branched before custom_message: absent from getBranch(), even if in getEntries()) -> injects
    const bridgeBranch = makeOkContextBridge();
    const { runtime: rtBranch, pi: piBranch } = setupRuntime({
      config: { mem: "mem", sessionStartInjection: true },
      bridge: bridgeBranch,
      report: () => undefined,
    });
    const branchSm = makeSessionManager(
      "sid-branched",
      [
        { type: "message", id: "u1", message: { role: "user", content: "root" } },
        { type: "custom_message", id: "m-other-branch", customType: CORVUS_MEMORY_CUSTOM_TYPE },
      ],
      [{ type: "message", id: "u1", message: { role: "user", content: "root" } }],
    );
    const branchRes = await piBranch.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      makeCtx(branchSm),
    );
    assertInjectedMessage(branchRes[0]);

    // 3. Post-compaction prompt: compaction entry after earlier custom_message -> injects once per epoch
    const compSm = makeSessionManager("sid-compacted", [
      { type: "message", id: "u1", message: { role: "user", content: "turn 1" } },
      { type: "custom_message", id: "m1", customType: CORVUS_MEMORY_CUSTOM_TYPE },
      { type: "compaction", id: "comp-epoch-1" },
    ]);
    assert.equal(
      rtBranch.injector?.statusSnapshot("sid-compacted", makeCtx(compSm)).injectedInCurrentSession,
      false,
    );
    const compRes1 = await piBranch.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload("after compact 1"),
      makeCtx(compSm),
    );
    assertInjectedMessage(compRes1[0]);
    const compRes2 = await piBranch.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload("after compact 2"),
      makeCtx(compSm),
    );
    assert.deepEqual(compRes2, [undefined]);

    // Second compaction starts a fresh epoch and injects once again
    compSm.entries.push(
      { type: "custom_message", id: "m2", customType: CORVUS_MEMORY_CUSTOM_TYPE },
      { type: "compaction", id: "comp-epoch-2" },
    );
    const compRes3 = await piBranch.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload("after compact 3"),
      makeCtx(compSm),
    );
    assertInjectedMessage(compRes3[0]);
    assert.deepEqual(
      await piBranch.emitAsync(
        "before_agent_start",
        makeBeforeAgentStartPayload("after compact 4"),
        makeCtx(compSm),
      ),
      [undefined],
    );

    assert.deepEqual(
      bridgeBranch.calls.map((c) => c.session.harnessSessionId),
      ["sid-branched", "sid-compacted", "sid-compacted"],
    );
  });

  it("skips turn 2 without warning when session_context returns empty text", async () => {
    const bridge = makeOkContextBridge({
      memoriesText: "",
      shownCount: 0,
      notShownCount: 0,
    });
    const warnings: string[] = [];
    const { pi } = setupRuntime({
      config: { mem: "mem", sessionStartInjection: true },
      bridge,
      report: (m) => warnings.push(m),
    });

    const ctx = makeCtx(makeSessionManager("sid-empty-memories"));
    assert.deepEqual(await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), ctx), [
      undefined,
    ]);
    assert.deepEqual(await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), ctx), [
      undefined,
    ]);

    assert.equal(bridge.calls.length, 1);
    assert.deepEqual(warnings, []);
  });

  it("previews while disabled without mutating injection or dedupe state", async () => {
    const retrievalId = "22222222-3333-4444-8555-666666666666";
    const bridgeOk = makeOkContextBridge({
      retrievalId,
      shownCount: 2,
      notShownCount: 3,
    });
    const warningsOk: string[] = [];
    const { runtime: rtOk, pi: piOk } = setupRuntime({
      config: {
        mem: "mem",
        sessionStartInjection: false,
        sessionStartMaxChars: 1000,
        sessionStartMaxItems: 7,
        sessionStartTimeoutMs: 900,
      },
      bridge: bridgeOk,
      report: (m) => warningsOk.push(m),
    });
    const injectorOk = rtOk.injector;
    assert.ok(injectorOk);

    const ctx = makeCtx(makeSessionManager("sid-preview-1"), {
      cwd: "/tmp/repos/corvus/",
    });

    const preview1 = await injectorOk.preview(ctx);
    assert.equal(preview1.kind, "ok");
    assert.equal(preview1.retrievalId, retrievalId);
    assert.equal(preview1.shownCount, 2);
    assert.equal(preview1.notShownCount, 3);
    assert.equal(preview1.maxChars, 1000);
    assert.equal(preview1.status.enabled, false);
    assert.equal(preview1.status.source, "config");
    assert.equal(preview1.status.injectedInCurrentSession, false);
    assert.ok(preview1.content?.includes("mem-aaa-111"));
    assert.ok(preview1.content?.includes(retrievalId));

    assert.equal(bridgeOk.calls.length, 1);
    assert.deepEqual(bridgeOk.calls[0].session, {
      harnessSessionId: "sid-preview-1",
      cwd: "/tmp/repos/corvus/",
      project: "corvus",
    });

    // Enable in-session after preview -> before_agent_start must still inject
    injectorOk.setEnabledOverride(true);
    assert.equal(injectorOk.statusSnapshot("sid-preview-1", ctx).injectedInCurrentSession, false);
    const liveRes = await piOk.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), ctx);
    assertInjectedMessage(liveRes[0], retrievalId);
    assert.equal(bridgeOk.calls.length, 2);
    assert.deepEqual(bridgeOk.calls[1].session, bridgeOk.calls[0].session);
    assert.equal(injectorOk.statusSnapshot("sid-preview-1", ctx).injectedInCurrentSession, true);
    assert.deepEqual(warningsOk, []);
  });

  it("returns structured preview outcomes for empty, no_session, degraded, error, and rejected calls", async () => {
    const retrievalId = "22222222-3333-4444-8555-666666666666";
    const ctx = makeCtx(makeSessionManager("sid-preview-outcomes"), {
      cwd: "/tmp/repos/corvus/",
    });

    // 1. ok with whitespace-only text
    const bridgeEmpty = makeOkContextBridge({
      retrievalId,
      memoriesText: "   \n  ",
      shownCount: 0,
      notShownCount: 1,
    });
    const injEmpty = new SessionStartInjector(
      bridgeEmpty,
      { ...DEFAULT_SESSION_START_CONFIG, maxChars: 600 },
      () => undefined,
    );
    const emptyPreview = await injEmpty.preview(ctx);
    assert.equal(emptyPreview.kind, "ok");
    assert.equal(emptyPreview.content, null);
    assert.equal(emptyPreview.retrievalId, retrievalId);
    assert.equal(emptyPreview.shownCount, 0);
    assert.equal(emptyPreview.notShownCount, 1);
    assert.equal(emptyPreview.maxChars, 600);

    // 2. no_session (no bridge call)
    const missingSidBridge = makeOkContextBridge();
    const injNoSid = new SessionStartInjector(
      missingSidBridge,
      DEFAULT_SESSION_START_CONFIG,
      () => undefined,
    );
    const noSessionRes = await injNoSid.preview(undefined);
    assert.equal(noSessionRes.kind, "no_session");
    assert.equal(missingSidBridge.calls.length, 0);

    // 3. degraded, error, and rejected bridge.call() never trip reportOnce during preview
    const failureCases = [
      {
        bridge: new InMemoryBridge({
          handlers: {
            session_context: () => ({
              ok: true,
              result: { degraded: true, reason: "Quack offline" },
            }),
          },
        }),
        expectedKind: "degraded" as const,
        expectedWarning: /Quack offline/,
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
        expectedKind: "error" as const,
        expectedWarning: /internal_error: boom/,
      },
      {
        bridge: {
          call: async () => {
            throw new Error("unexpected socket crash");
          },
          statusSnapshot: () => ({
            running: false,
            pid: null,
            pendingRequests: 0,
            totalCalls: 1,
            failedCalls: 1,
            closed: false,
            lastError: "unexpected socket crash",
            healthy: false,
          }),
          disconnectIdle: () => undefined,
          close: () => undefined,
        },
        expectedKind: "error" as const,
        expectedWarning: /unexpected socket crash/,
      },
    ];

    for (const fc of failureCases) {
      const warnings: string[] = [];
      const inj = new SessionStartInjector(
        fc.bridge,
        { ...DEFAULT_SESSION_START_CONFIG, enabled: true },
        (m) => warnings.push(m),
      );
      const preview = await inj.preview(ctx);
      assert.equal(preview.kind, fc.expectedKind);
      assert.deepEqual(warnings, []);
      assert.equal(await inj.handleBeforeAgentStart(ctx), undefined);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], fc.expectedWarning);
    }
  });

  it("fails open without double-reporting on bridge transportFailure and forwards timeoutMs", async () => {
    const uiNotified: Array<{ msg: string; level?: string }> = [];
    const bridgeTimeout = new InMemoryBridge({
      handlers: {
        session_context: () => ({
          ok: false,
          error: { code: "bridge_timeout", message: "mem bridge timed out after 80ms" },
          transportFailure: true,
        }),
      },
    });
    const { pi } = setupRuntime({
      config: {
        mem: "mem",
        sessionStartInjection: true,
        sessionStartTimeoutMs: 80,
      },
      bridge: bridgeTimeout,
    });
    const ctx = makeCtx(makeSessionManager("sid-timeout"), {
      hasUI: true,
      ui: { notify: (msg, level) => uiNotified.push({ msg, level }) },
    });

    assert.deepEqual(await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), ctx), [
      undefined,
    ]);
    assert.equal(bridgeTimeout.calls[0].options.timeoutMs, 80);
    // Transport failures are already reported by BridgeClient; SessionStartInjector must not double-report
    assert.equal(uiNotified.length, 0);

    // Turn 2 skips bridge call
    assert.deepEqual(await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), ctx), [
      undefined,
    ]);
    assert.equal(bridgeTimeout.calls.length, 1);
  });

  it("warns via ctx.ui.notify strictly once on degraded or error responses", async () => {
    for (const scenario of ["degraded", "error_response"] as const) {
      const uiNotices: Array<{ msg: string; level?: string }> = [];
      const bridge = new InMemoryBridge({
        handlers: {
          session_context: () =>
            scenario === "degraded"
              ? {
                  ok: true,
                  result: {
                    degraded: true,
                    reason: "Quack server unreachable",
                    retrieval_id: null,
                    text: "",
                    items: [],
                  },
                }
              : {
                  ok: false,
                  error: { code: "internal_error", message: "boom" },
                  transportFailure: false,
                },
        },
      });
      const { pi } = setupRuntime({
        config: {
          mem: "mem",
          sessionStartInjection: true,
          sessionStartTimeoutMs: 500,
        },
        bridge,
      });
      const ui = { notify: (msg: string, level?: string) => uiNotices.push({ msg, level }) };

      for (const sid of [`sid-${scenario}`, `sid-${scenario}-2`]) {
        assert.deepEqual(
          await pi.emitAsync(
            "before_agent_start",
            makeBeforeAgentStartPayload(),
            makeCtx(makeSessionManager(sid), { hasUI: true, ui }),
          ),
          [undefined],
        );
      }
      assert.equal(uiNotices.length, 1, `expected 1 UI warning for ${scenario}`);
      assert.equal(uiNotices[0].level, "warning");
      assert.equal(bridge.calls.length, 2);
    }
  });

  it("tolerates missing sessionManager, blank sessionId, and throwing getBranch", async () => {
    const bridge = makeOkContextBridge();
    const { pi } = setupRuntime({
      config: { mem: "mem", sessionStartInjection: true },
      bridge,
      report: () => undefined,
    });

    for (const sm of [undefined, makeSessionManager("")]) {
      assert.deepEqual(
        await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), makeCtx(sm)),
        [undefined],
      );
    }
    assert.equal(bridge.calls.length, 0);

    // Defensive host: throwing getBranch() still falls back to empty branch and injects cleanly
    const throwingCtx: OmpContext = {
      cwd: "/tmp/corvus-workspace",
      sessionManager: {
        getSessionId: () => "sid-throwing-branch",
        getBranch: () => {
          throw new Error("branch unavailable");
        },
      },
    };
    const res = await pi.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      throwingCtx,
    );
    assertInjectedMessage(res[0]);
    assert.equal(bridge.calls.length, 1);
  });
});
