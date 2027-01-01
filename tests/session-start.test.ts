import { describe, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { DEFAULT_SESSION_START_CONFIG } from "../src/extension/config.ts";
import {
  type CaptureRuntime,
  type ExtensionOptions,
  createRuntime,
} from "../src/extension/index.ts";
import type { OmpContext, OmpHookPayload, OmpSessionEntry } from "../src/extension/omp.ts";
import {
  CORVUS_MEMORY_CUSTOM_TYPE,
  CORVUS_MEMORY_RULES,
  SessionStartInjector,
  type SessionStartPreviewResult,
} from "../src/extension/session-start.ts";
import { FakePi, FakeSessionManager } from "./helpers/fake-omp.ts";
import { type CleanupRegistry, mustDefine, test } from "./helpers/fixtures.ts";
import { InMemoryBridge, type InMemoryBridgeResponder } from "./helpers/in-memory-bridge.ts";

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

function makeBeforeAgentStartPayload(
  prompt = "Hello",
  reason = "prompt",
): OmpHookPayload & {
  prompt: string;
  systemPrompt: string[];
} {
  return {
    type: "before_agent_start",
    reason,
    prompt,
    systemPrompt: ["segment-1", "segment-2", "segment-3"],
  } as OmpHookPayload & { prompt: string; systemPrompt: string[] };
}

const MEM_UUID_1 = "019d4e5a-1b2c-7def-89ab-0001aaaa1111";
const MEM_UUID_2 = "019d4e5a-1b2c-7def-89ab-0002bbbb2222";
const MEM_UUID_3 = "019d4e5a-1b2c-7def-89ab-0003cccc3333";

const DEFAULT_MEMORIES_TEXT = [
  "# Active memories",
  `- [${MEM_UUID_1}] (corvus/decision) Always keep capture hooks strictly synchronous`,
  `- [${MEM_UUID_2}] (global/preference) Prefer concise NDJSON bridge envelopes`,
].join("\n");

const DEFAULT_RETRIEVAL_ID = "11111111-2222-4333-8444-555555555555";

function makeOkContextBridge(
  opts: {
    retrievalId?: string | null;
    memoriesText?: string;
    items?: Array<Record<string, unknown>>;
    shownCount?: number;
    notShownCount?: number;
    extraResult?: Record<string, unknown>;
    promptHandler?: InMemoryBridgeResponder;
  } = {},
): InMemoryBridge {
  const retrievalId = opts.retrievalId === undefined ? DEFAULT_RETRIEVAL_ID : opts.retrievalId;
  const memoriesText = opts.memoriesText ?? DEFAULT_MEMORIES_TEXT;
  const items =
    opts.items ??
    (memoriesText.trim()
      ? [
          {
            memory_id: MEM_UUID_1,
            scope: "corvus",
            type: "decision",
            content: "Always keep capture hooks strictly synchronous",
          },
          {
            memory_id: MEM_UUID_2,
            scope: "global",
            type: "preference",
            content: "Prefer concise NDJSON bridge envelopes",
          },
        ]
      : []);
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
          items,
          shown_count: opts.shownCount ?? items.length,
          not_shown_count: opts.notShownCount ?? 0,
          char_count: memoriesText.length,
          max_chars: typeof args.max_chars === "number" ? args.max_chars : 2400,
          ...(opts.extraResult ?? {}),
        },
      }),
      ...(opts.promptHandler ? { prompt_context: opts.promptHandler } : {}),
    },
  });
}

function assertInjectedMessage(
  result: unknown,
  expectedSubstring = "[mem:aaaa1111]",
): {
  customType: string;
  content: string;
  display: boolean;
  attribution: string;
} {
  expect(result && typeof result === "object", "expected injection object").toBe(true);
  const typed = result as {
    message?: { customType: string; content: string; display: boolean; attribution: string };
    systemPrompt?: unknown;
  };
  expect(typed.systemPrompt).toBeUndefined();
  const msg = mustDefine(typed.message, "result.message");
  expect(msg.customType).toBe(CORVUS_MEMORY_CUSTOM_TYPE);
  expect(msg.display).toBe(false);
  expect(msg.attribution).toBe("agent");
  expect(msg.content).toContain(expectedSubstring);
  return msg;
}

function mustOkPreview(
  preview: SessionStartPreviewResult | undefined,
): Extract<SessionStartPreviewResult, { kind: "ok" }> {
  expect(preview?.kind).toBe("ok");
  if (!preview || preview.kind !== "ok") {
    throw new Error(`expected ok preview, got ${preview?.kind}`);
  }
  return preview;
}

function setupRuntime(
  cleanup: CleanupRegistry,
  options: ExtensionOptions,
): { runtime: CaptureRuntime; pi: FakePi } {
  const runtime = cleanup.track(createRuntime(options), (rt) => rt.closeNow());
  const pi = new FakePi();
  runtime.attach(pi);
  return { runtime, pi };
}

describe("session-start injection", () => {
  test("stays off by default without calling bridge", async ({ tmpDir, cleanup }) => {
    const bridge = makeOkContextBridge();
    const cfgPath = join(tmpDir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ mem: "mem" }));

    const { pi } = setupRuntime(cleanup, { configPath: cfgPath, bridge, report: () => undefined });
    const sm = makeSessionManager("sid-default-off");
    const payload = makeBeforeAgentStartPayload("A detailed prompt longer than sixteen characters");
    const originalSysPrompt = [...payload.systemPrompt];
    const results = await pi.emitAsync("before_agent_start", payload, makeCtx(sm));

    expect(results).toEqual([undefined]);
    expect(payload.systemPrompt).toEqual(originalSysPrompt);
    expect(bridge.calls).toHaveLength(0);
  });

  test("applies CORVUS_SESSION_START_INJECTION env overrides", async ({ tmpDir, cleanup }) => {
    const bridge1 = makeOkContextBridge();
    const cfgDisabled = join(tmpDir, "cfg-disabled.json");
    writeFileSync(cfgDisabled, JSON.stringify({ mem: "mem", sessionStartInjection: false }));

    process.env.CORVUS_SESSION_START_INJECTION = "true";
    const { pi: pi1 } = setupRuntime(cleanup, {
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
    expect(bridge1.calls).toHaveLength(1);

    const bridge2 = makeOkContextBridge();
    const cfgEnabled = join(tmpDir, "cfg-enabled.json");
    writeFileSync(cfgEnabled, JSON.stringify({ mem: "mem", sessionStartInjection: true }));
    process.env.CORVUS_SESSION_START_INJECTION = "0";
    const { pi: pi2 } = setupRuntime(cleanup, {
      configPath: cfgEnabled,
      bridge: bridge2,
      report: () => undefined,
    });
    const res2 = await pi2.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      makeCtx(makeSessionManager("sid-env-off")),
    );
    expect(res2).toEqual([undefined]);
    expect(bridge2.calls).toHaveLength(0);
  });

  test("injects once on turn 1, populates citations, skips turn 2", async ({ tmpDir, cleanup }) => {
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
    const { runtime, pi } = setupRuntime(cleanup, {
      configPath: cfgPath,
      bridge,
      report: (m) => warnings.push(m),
    });

    const sid = "01a21959-5fc8-7591-89c4-66c0a6c50461";
    const ctx = makeCtx(makeSessionManager(sid), { cwd: "/tmp/my-repo" });
    const payload1 = makeBeforeAgentStartPayload("First prompt");
    const originalSys = [...payload1.systemPrompt];

    const res1 = await pi.emitAsync("before_agent_start", payload1, ctx);
    expect(res1).toHaveLength(1);
    const msg = assertInjectedMessage(res1[0], "# Corvus Memory");
    expect(payload1.systemPrompt).toEqual(originalSys);
    expect(msg.content.length).toBeLessThanOrEqual(2400);
    expect(msg.content).toContain("[mem:aaaa1111]");
    expect(msg.content).toContain("[mem:bbbb2222]");
    expect(msg.content).not.toContain("[retrieval_id:");

    expect(runtime.citations.resolveTag(sid, "mem", "aaaa1111")).toEqual({
      kind: "mem",
      fullId: MEM_UUID_1,
      retrievalId,
    });

    expect(bridge.calls).toHaveLength(1);
    expect(bridge.calls[0].op).toBe("session_context");
    expect(bridge.calls[0].session).toEqual({
      harnessSessionId: sid,
      cwd: "/tmp/my-repo",
      project: "my-repo",
    });
    expect(bridge.calls[0].args).toEqual({
      max_chars: 2400 - (CORVUS_MEMORY_RULES.length + 2),
      max_items: 10,
    });
    expect(bridge.calls[0].options).toEqual({ timeoutMs: 1200 });

    const res2 = await pi.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload("Second prompt longer than sixteen chars"),
      ctx,
    );
    expect(res2).toEqual([undefined]);
    expect(bridge.calls).toHaveLength(1);
    expect(warnings).toEqual([]);

    pi.emitSync("session_shutdown", {}, ctx);
  });

  test("enforces maxChars across rules, compact, and tiny budgets", async ({ cleanup }) => {
    const oversizedItems = [
      { memory_id: MEM_UUID_1, scope: "corvus", type: "fact", content: "A".repeat(80) },
      { memory_id: MEM_UUID_2, scope: "corvus", type: "fact", content: "B".repeat(80) },
      { memory_id: MEM_UUID_3, scope: "corvus", type: "fact", content: "C".repeat(80) },
    ];
    const oversizedText = [
      "# Active memories",
      `- [${MEM_UUID_1}] (corvus/fact) ${"A".repeat(80)}`,
      `- [${MEM_UUID_2}] (corvus/fact) ${"B".repeat(80)}`,
      `- [${MEM_UUID_3}] (corvus/fact) ${"C".repeat(80)}`,
    ].join("\n");

    const rulesPlusOne = CORVUS_MEMORY_RULES.length + 180;
    const { pi: piLarge } = setupRuntime(cleanup, {
      config: { mem: "mem", sessionStartInjection: true, sessionStartMaxChars: rulesPlusOne },
      bridge: makeOkContextBridge({
        memoriesText: oversizedText,
        items: oversizedItems,
        shownCount: 3,
      }),
      report: () => undefined,
    });
    const resLarge = await piLarge.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      makeCtx(makeSessionManager("sid-budget-rules")),
    );
    const largeMsg = assertInjectedMessage(resLarge[0], "# Corvus Memory");
    expect(largeMsg.content.length).toBeLessThanOrEqual(rulesPlusOne);
    expect(largeMsg.content).toContain("[mem:aaaa1111]");
    expect(largeMsg.content).not.toContain("[mem:bbbb2222]");

    const bridgeCompact = makeOkContextBridge({
      memoriesText: oversizedText,
      items: oversizedItems,
      shownCount: 3,
    });
    const { pi: piCompact } = setupRuntime(cleanup, {
      config: { mem: "mem", sessionStartInjection: true, sessionStartMaxChars: 220 },
      bridge: bridgeCompact,
      report: () => undefined,
    });
    const resCompact = await piCompact.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      makeCtx(makeSessionManager("sid-budget-compact")),
    );
    const compactMsg = assertInjectedMessage(resCompact[0], "[mem:aaaa1111]");
    expect(compactMsg.content.length).toBeLessThanOrEqual(220);
    expect(compactMsg.content).not.toContain("# Corvus Memory");
    expect(bridgeCompact.calls[0].args.max_chars).toBe(220);

    const { runtime: rtTiny, pi: piTiny } = setupRuntime(cleanup, {
      config: { mem: "mem", sessionStartInjection: true, sessionStartMaxChars: 45 },
      bridge: makeOkContextBridge({
        memoriesText: "# Active memories\n- [mem-1] (global/fact) Hello world",
        items: [{ memory_id: "mem-1", scope: "global", type: "fact", content: "Hello world" }],
      }),
      report: () => undefined,
    });
    const tinyPreview = mustOkPreview(
      await rtTiny.injector?.preview(makeCtx(makeSessionManager("sid-tiny"))),
    );
    expect(tinyPreview.content?.length).toBeLessThanOrEqual(45);

    const tinyInjected = await piTiny.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      makeCtx(makeSessionManager("sid-tiny")),
    );
    const tinyMsg = assertInjectedMessage(tinyInjected[0], "# Active memories");
    expect(tinyMsg.content.length).toBeLessThanOrEqual(45);
  });

  test("skips injection when resumed or forked session already has corvus-memory", async ({
    cleanup,
  }) => {
    for (const sid of ["sid-resumed", "sid-forked-new"]) {
      const bridge = makeOkContextBridge();
      const { runtime, pi } = setupRuntime(cleanup, {
        config: { mem: "mem", sessionStartInjection: true },
        bridge,
        report: () => undefined,
      });
      const sm = makeSessionManager(sid, [
        { type: "message", id: "u1", message: { role: "user", content: "earlier" } },
        { type: "custom_message", id: "m1", customType: CORVUS_MEMORY_CUSTOM_TYPE },
      ]);
      expect(
        await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), makeCtx(sm)),
        sid,
      ).toEqual([undefined]);
      expect(bridge.calls, sid).toHaveLength(0);
      expect(runtime.injector?.statusSnapshot(sid, makeCtx(sm)).injectedInCurrentSession, sid).toBe(
        true,
      );
    }
  });

  test("re-injects on uninjected branch and after each compaction", async ({ cleanup }) => {
    const bridge = makeOkContextBridge();
    const { runtime, pi } = setupRuntime(cleanup, {
      config: { mem: "mem", sessionStartInjection: true },
      bridge,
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
    assertInjectedMessage(
      (
        await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), makeCtx(branchSm))
      )[0],
    );

    const compSm = makeSessionManager("sid-compacted", [
      { type: "message", id: "u1", message: { role: "user", content: "turn 1" } },
      { type: "custom_message", id: "m1", customType: CORVUS_MEMORY_CUSTOM_TYPE },
      { type: "compaction", id: "comp-epoch-1" },
    ]);
    expect(
      runtime.injector?.statusSnapshot("sid-compacted", makeCtx(compSm)).injectedInCurrentSession,
    ).toBe(false);
    assertInjectedMessage(
      (
        await pi.emitAsync(
          "before_agent_start",
          makeBeforeAgentStartPayload("after compact 1"),
          makeCtx(compSm),
        )
      )[0],
    );
    expect(
      await pi.emitAsync(
        "before_agent_start",
        makeBeforeAgentStartPayload("after compact 2"),
        makeCtx(compSm),
      ),
    ).toEqual([undefined]);

    compSm.entries.push(
      { type: "custom_message", id: "m2", customType: CORVUS_MEMORY_CUSTOM_TYPE },
      { type: "compaction", id: "comp-epoch-2" },
    );
    assertInjectedMessage(
      (
        await pi.emitAsync(
          "before_agent_start",
          makeBeforeAgentStartPayload("after compact 3"),
          makeCtx(compSm),
        )
      )[0],
    );
    expect(
      await pi.emitAsync(
        "before_agent_start",
        makeBeforeAgentStartPayload("after compact 4"),
        makeCtx(compSm),
      ),
    ).toEqual([undefined]);

    expect(bridge.calls.map((c) => c.session.harnessSessionId)).toEqual([
      "sid-branched",
      "sid-compacted",
      "sid-compacted",
    ]);
  });

  test("injects rules-only block when memories are empty", async ({ cleanup }) => {
    const bridge = makeOkContextBridge({
      memoriesText: "",
      items: [],
      shownCount: 0,
      notShownCount: 0,
    });
    const warnings: string[] = [];
    const { pi } = setupRuntime(cleanup, {
      config: { mem: "mem", sessionStartInjection: true },
      bridge,
      report: (m) => warnings.push(m),
    });

    const ctx = makeCtx(makeSessionManager("sid-empty-memories"));
    const turn1 = await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), ctx);
    const msg = assertInjectedMessage(turn1[0], "# Corvus Memory");
    expect(msg.content).toBe(CORVUS_MEMORY_RULES);

    expect(await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), ctx)).toEqual([
      undefined,
    ]);
    expect(bridge.calls).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  test("fails open without double-reporting bridge transportFailure", async ({ cleanup }) => {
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
    const { pi } = setupRuntime(cleanup, {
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

    expect(await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), ctx)).toEqual([
      undefined,
    ]);
    expect(bridgeTimeout.calls[0].options.timeoutMs).toBe(80);
    expect(uiNotified).toHaveLength(0);

    expect(await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), ctx)).toEqual([
      undefined,
    ]);
    expect(bridgeTimeout.calls).toHaveLength(1);
  });

  test("warns via UI once on degraded and error_response responses", async ({ cleanup }) => {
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
      const { pi } = setupRuntime(cleanup, {
        config: {
          mem: "mem",
          sessionStartInjection: true,
          sessionStartTimeoutMs: 500,
        },
        bridge,
      });
      const ui = { notify: (msg: string, level?: string) => uiNotices.push({ msg, level }) };

      for (const sid of [`sid-${scenario}`, `sid-${scenario}-2`]) {
        expect(
          await pi.emitAsync(
            "before_agent_start",
            makeBeforeAgentStartPayload(),
            makeCtx(makeSessionManager(sid), { hasUI: true, ui }),
          ),
          sid,
        ).toEqual([undefined]);
      }
      expect(uiNotices, scenario).toHaveLength(1);
      expect(uiNotices[0].level, scenario).toBe("warning");
      expect(bridge.calls, scenario).toHaveLength(2);
    }
  });

  test("skips injection on missing sessionManager or blank sessionId", async ({ cleanup }) => {
    const bridge = makeOkContextBridge();
    const { pi } = setupRuntime(cleanup, {
      config: { mem: "mem", sessionStartInjection: true },
      bridge,
      report: () => undefined,
    });
    for (const { label, sm } of [
      { label: "missing sessionManager", sm: undefined },
      { label: "blank sessionId", sm: "" },
    ]) {
      const manager = sm === undefined ? undefined : makeSessionManager(sm);
      expect(
        await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), makeCtx(manager)),
        label,
      ).toEqual([undefined]);
    }
    expect(bridge.calls).toHaveLength(0);
  });

  test("still injects when getBranch throws", async ({ cleanup }) => {
    const bridge = makeOkContextBridge();
    const { pi } = setupRuntime(cleanup, {
      config: { mem: "mem", sessionStartInjection: true },
      bridge,
      report: () => undefined,
    });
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
    expect(bridge.calls).toHaveLength(1);
  });
});

describe("per-turn auto-recall", () => {
  test("gates recall, deduplicates epoch UUIDs, and respects override", async ({ cleanup }) => {
    const perTurnRetId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const bridge = makeOkContextBridge({
      promptHandler: ({ args }) => ({
        ok: true,
        result: {
          degraded: false,
          retrieval_id: perTurnRetId,
          strategy: "prompt_auto_v1",
          text: "# Relevant memories\n- [mem:cccc3333] (corvus/procedure) Run bun run ci before push",
          items: [
            {
              memory_id: MEM_UUID_3,
              scope: "corvus",
              type: "procedure",
              content: "Run bun run ci before push",
              injected: true,
            },
          ],
          shown_count: 1,
          not_shown_count: 0,
          max_chars: typeof args.max_chars === "number" ? args.max_chars : 900,
        },
      }),
    });

    const { runtime, pi } = setupRuntime(cleanup, {
      config: {
        mem: "mem",
        sessionStartInjection: true,
        perTurnRecall: true,
        perTurnRecallMaxChars: 900,
        perTurnRecallMaxItems: 4,
        perTurnRecallTimeoutMs: 250,
        perTurnRecallMinScore: 0.15,
      },
      bridge,
      report: () => undefined,
    });

    const sid = "sid-per-turn";
    const sm = makeSessionManager(sid);
    const ctx = makeCtx(sm, { cwd: "/tmp/corvus" });

    assertInjectedMessage(
      (
        await pi.emitAsync(
          "before_agent_start",
          makeBeforeAgentStartPayload("Initial turn prompt over sixteen chars"),
          ctx,
        )
      )[0],
      "# Corvus Memory",
    );
    expect(bridge.calls).toHaveLength(1);
    expect(bridge.calls[0].op).toBe("session_context");

    expect(
      await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload("short"), ctx),
    ).toEqual([undefined]);
    expect(
      await pi.emitAsync(
        "before_agent_start",
        makeBeforeAgentStartPayload("/corvus status check long command"),
        ctx,
      ),
    ).toEqual([undefined]);
    expect(
      await pi.emitAsync(
        "before_agent_start",
        makeBeforeAgentStartPayload("Revived long prompt over sixteen chars", "revive"),
        ctx,
      ),
    ).toEqual([undefined]);
    expect(
      await pi.emitAsync(
        "before_agent_start",
        makeBeforeAgentStartPayload("Subagent prompt longer than sixteen chars"),
        makeCtx(sm, { agent: { kind: "sub", depth: 1 } }),
      ),
    ).toEqual([undefined]);
    expect(bridge.calls).toHaveLength(1);

    const t2 = await pi.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload("How do we verify changes before pushing to main?"),
      ctx,
    );
    assertInjectedMessage(t2[0], "# Relevant memories").content.includes("[mem:cccc3333]");
    expect(bridge.calls).toHaveLength(2);
    expect(bridge.calls[1].op).toBe("prompt_context");
    expect(bridge.calls[1].args).toEqual({
      query: "How do we verify changes before pushing to main?",
      min_score: 0.15,
      max_items: 4,
      max_chars: 900,
      exclude_memory_ids: [MEM_UUID_1, MEM_UUID_2],
    });
    expect(bridge.calls[1].options).toEqual({ timeoutMs: 250 });

    expect(runtime.citations.resolveTag(sid, "mem", "cccc3333")).toEqual({
      kind: "mem",
      fullId: MEM_UUID_3,
      retrievalId: perTurnRetId,
    });

    await pi.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload("Another detailed follow-up question about CI checks"),
      ctx,
    );
    expect(bridge.calls[2].args.exclude_memory_ids).toEqual([MEM_UUID_1, MEM_UUID_2, MEM_UUID_3]);

    runtime.injector?.setEnabledOverride(false);
    expect(
      await pi.emitAsync(
        "before_agent_start",
        makeBeforeAgentStartPayload("Question while injection override is off"),
        ctx,
      ),
    ).toEqual([undefined]);
    expect(bridge.calls).toHaveLength(3);
  });

  test("lets session-start run after earlier per-turn custom_message", async ({ cleanup }) => {
    const bridge = makeOkContextBridge({
      promptHandler: () => ({
        ok: true,
        result: {
          degraded: false,
          retrieval_id: "55555555-6666-4777-8888-999999999999",
          text: "# Relevant memories\n- [mem:cccc3333] (corvus/fact) Relevant item",
          items: [{ memory_id: MEM_UUID_3, injected: true }],
        },
      }),
    });
    const { runtime, pi } = setupRuntime(cleanup, {
      config: { mem: "mem", sessionStartInjection: false, perTurnRecall: true },
      bridge,
      report: () => undefined,
    });
    const sm = makeSessionManager("sid-pt-then-ss");
    const ctx = makeCtx(sm);

    const t1 = await pi.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload("Detailed turn one query while session start is off"),
      ctx,
    );
    const t1Msg = assertInjectedMessage(t1[0], "# Relevant memories");
    sm.push({
      type: "custom_message",
      id: "cm-pt-1",
      customType: CORVUS_MEMORY_CUSTOM_TYPE,
      message: { role: "custom", content: t1Msg.content },
    });

    runtime.injector?.setEnabledOverride(true);
    const t2 = await pi.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload("Second turn after enabling session start"),
      ctx,
    );
    assertInjectedMessage(t2[0], "# Corvus Memory");
    expect(bridge.calls.map((c) => c.op)).toEqual(["prompt_context", "session_context"]);
  });
});

describe("preview diagnostics", () => {
  test("previews while disabled without mutating injection state", async ({ cleanup }) => {
    const retrievalId = "22222222-3333-4444-8555-666666666666";
    const bridgeOk = makeOkContextBridge({
      retrievalId,
      shownCount: 2,
      notShownCount: 3,
    });
    const warningsOk: string[] = [];
    const { runtime: rtOk, pi: piOk } = setupRuntime(cleanup, {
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
    const injectorOk = mustDefine(rtOk.injector, "injector");
    const ctx = makeCtx(makeSessionManager("sid-preview-1"), {
      cwd: "/tmp/repos/corvus/",
    });

    const preview1 = mustOkPreview(await injectorOk.preview(ctx));
    expect(preview1.retrievalId).toBe(retrievalId);
    expect(preview1.shownCount).toBe(2);
    expect(preview1.notShownCount).toBe(3);
    expect(preview1.maxChars).toBe(1000);
    expect(preview1.status.enabled).toBe(false);
    expect(preview1.status.source).toBe("config");
    expect(preview1.status.injectedInCurrentSession).toBe(false);
    expect(preview1.content).toContain("[mem:aaaa1111]");
    expect(preview1.content).toContain("# Corvus Memory");

    expect(bridgeOk.calls).toHaveLength(1);
    expect(bridgeOk.calls[0].session).toEqual({
      harnessSessionId: "sid-preview-1",
      cwd: "/tmp/repos/corvus/",
      project: "corvus",
    });

    injectorOk.setEnabledOverride(true);
    expect(injectorOk.statusSnapshot("sid-preview-1", ctx).injectedInCurrentSession).toBe(false);
    const liveRes = await piOk.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), ctx);
    assertInjectedMessage(liveRes[0], "[mem:aaaa1111]");
    expect(bridgeOk.calls).toHaveLength(2);
    expect(bridgeOk.calls[1].session).toEqual(bridgeOk.calls[0].session);
    expect(bridgeOk.calls[0].args.include_diagnostics).toBe(true);
    expect("include_diagnostics" in bridgeOk.calls[1].args).toBe(false);
    expect(injectorOk.statusSnapshot("sid-preview-1", ctx).injectedInCurrentSession).toBe(true);
    expect(warningsOk).toEqual([]);
  });

  test("includes stack guidance and previews per-turn recall without mutating", async ({
    cleanup,
  }) => {
    expect(CORVUS_MEMORY_RULES).toMatch(/stack:<name>/);
    expect(CORVUS_MEMORY_RULES).toMatch(/`global`/);

    const perTurnRetId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const bridge = makeOkContextBridge({
      extraResult: {
        scopes: ["corvus", "stack:bun", "stack:typescript", "global"],
        detected_stacks: ["stack:bun", "stack:typescript"],
        skipped_stack_count: 3,
        skipped_stacks: ["stack:marimo", "stack:python"],
      },
      promptHandler: ({ args }) => {
        if (args.query === "degraded query") {
          return { ok: true, result: { degraded: true, reason: "offline" } };
        }
        if (args.query === "error query") {
          return {
            ok: false,
            error: { code: "bridge_timeout", message: "timed out" },
            transportFailure: true,
          };
        }
        if (args.query === "empty query") {
          return {
            ok: true,
            result: {
              degraded: false,
              retrieval_id: perTurnRetId,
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
            retrieval_id: perTurnRetId,
            text: "# Relevant memories\n- [mem:cccc3333] (stack:marimo/fact) Never mutate globals across reactive cells",
            items: [{ memory_id: MEM_UUID_3, injected: true }],
            shown_count: 1,
            not_shown_count: 0,
          },
        };
      },
    });

    const { runtime } = setupRuntime(cleanup, {
      config: { mem: "mem", sessionStartInjection: false, perTurnRecall: true },
      bridge,
      report: () => undefined,
    });
    const injector = mustDefine(runtime.injector, "injector");
    const sid = "sid-preview-diag";
    const ctx = makeCtx(makeSessionManager(sid), { cwd: "/tmp/repos/corvus" });

    const resOk = mustOkPreview(await injector.preview(ctx, { query: "marimo reactive cells" }));
    expect(resOk.scopes).toEqual(["corvus", "stack:bun", "stack:typescript", "global"]);
    expect(resOk.detectedStacks).toEqual(["stack:bun", "stack:typescript"]);
    expect(resOk.skippedStackCount).toBe(3);
    expect(resOk.skippedStacks).toEqual(["stack:marimo", "stack:python"]);
    expect(resOk.perTurn?.kind).toBe("ok");
    if (resOk.perTurn?.kind === "ok") {
      expect(resOk.perTurn.query).toBe("marimo reactive cells");
      expect(resOk.perTurn.retrievalId).toBe(perTurnRetId);
      expect(resOk.perTurn.shownCount).toBe(1);
      expect(resOk.perTurn.content ?? "").toMatch(/stack:marimo\/fact/);
    }

    expect(bridge.calls).toHaveLength(2);
    expect(bridge.calls[0].op).toBe("session_context");
    expect(bridge.calls[0].args.include_diagnostics).toBe(true);
    expect(bridge.calls[1].op).toBe("prompt_context");
    expect(bridge.calls[1].args.query).toBe("marimo reactive cells");
    expect(bridge.calls[1].args.exclude_memory_ids).toEqual([MEM_UUID_1, MEM_UUID_2]);

    expect(injector.statusSnapshot(sid, ctx).injectedInCurrentSession).toBe(false);
    expect(runtime.citations.resolveTag(sid, "mem", "aaaa1111")).toBeNull();
    expect(runtime.citations.resolveTag(sid, "mem", "cccc3333")).toBeNull();

    const resEmpty = mustOkPreview(await injector.preview(ctx, { query: "empty query" }));
    expect(resEmpty.perTurn?.kind).toBe("ok");
    if (resEmpty.perTurn?.kind === "ok") {
      expect(resEmpty.perTurn.content).toBeNull();
    }

    const resDegraded = mustOkPreview(await injector.preview(ctx, { query: "degraded query" }));
    expect(resDegraded.perTurn?.kind).toBe("degraded");

    const resErr = mustOkPreview(await injector.preview(ctx, { query: "error query" }));
    expect(resErr.perTurn?.kind).toBe("error");
  });

  test("returns ok with null content when empty and no_session without ctx", async () => {
    const retrievalId = "22222222-3333-4444-8555-666666666666";
    const ctx = makeCtx(makeSessionManager("sid-preview-outcomes"), {
      cwd: "/tmp/repos/corvus/",
    });

    const bridgeEmpty = makeOkContextBridge({
      retrievalId,
      memoriesText: "   \n  ",
      items: [],
      shownCount: 0,
      notShownCount: 1,
    });
    const injEmpty = new SessionStartInjector(
      bridgeEmpty,
      { ...DEFAULT_SESSION_START_CONFIG, maxChars: 600 },
      () => undefined,
    );
    const emptyPreview = mustOkPreview(await injEmpty.preview(ctx));
    expect(emptyPreview.content).toBeNull();
    expect(emptyPreview.retrievalId).toBe(retrievalId);
    expect(emptyPreview.shownCount).toBe(0);
    expect(emptyPreview.notShownCount).toBe(1);
    expect(emptyPreview.maxChars).toBe(600);

    const missingSidBridge = makeOkContextBridge();
    const injNoSid = new SessionStartInjector(
      missingSidBridge,
      DEFAULT_SESSION_START_CONFIG,
      () => undefined,
    );
    const noSessionRes = await injNoSid.preview(undefined);
    expect(noSessionRes.kind).toBe("no_session");
    expect(missingSidBridge.calls).toHaveLength(0);
  });

  test("maps degraded, structured error, and rejected bridge calls without warning on preview", async () => {
    const ctx = makeCtx(makeSessionManager("sid-preview-fail"), { cwd: "/tmp/repos/corvus/" });
    const cases = [
      {
        label: "degraded response",
        makeBridge: () =>
          new InMemoryBridge({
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
        label: "structured error",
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
        expectedKind: "error" as const,
        expectedWarning: /internal_error: boom/,
      },
      {
        label: "rejected bridge call",
        makeBridge: () => ({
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
        }),
        expectedKind: "error" as const,
        expectedWarning: /unexpected socket crash/,
      },
    ];

    for (const { label, makeBridge, expectedKind, expectedWarning } of cases) {
      const warnings: string[] = [];
      const inj = new SessionStartInjector(
        makeBridge(),
        { ...DEFAULT_SESSION_START_CONFIG, enabled: true },
        (m) => warnings.push(m),
      );
      const preview = await inj.preview(ctx);
      expect(preview.kind, label).toBe(expectedKind);
      expect(warnings, label).toEqual([]);
      expect(await inj.handleBeforeAgentStart(ctx), label).toBeUndefined();
      expect(warnings, label).toHaveLength(1);
      expect(warnings[0], label).toMatch(expectedWarning);
    }
  });
});
