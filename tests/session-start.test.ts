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
import type { OmpContext, OmpHookPayload, OmpSessionEntry } from "../src/extension/omp.ts";
import {
  CORVUS_MEMORY_CUSTOM_TYPE,
  CORVUS_MEMORY_RULES,
  SessionStartInjector,
} from "../src/extension/session-start.ts";
import { FakePi, FakeSessionManager } from "./helpers/fake-omp.ts";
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
    `expected content to include ${expectedSubstring}, got:\n${msg.content}`,
  );
  return msg;
}

describe("Session-start injection and gated per-turn auto-recall", () => {
  let tmpDir: string;
  let savedSessionEnv: string | undefined;
  let savedPerTurnEnv: string | undefined;
  let runtimes: CaptureRuntime[];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "corvus-inject-test-"));
    savedSessionEnv = process.env.CORVUS_SESSION_START_INJECTION;
    savedPerTurnEnv = process.env.CORVUS_PER_TURN_RECALL;
    Reflect.deleteProperty(process.env, "CORVUS_SESSION_START_INJECTION");
    Reflect.deleteProperty(process.env, "CORVUS_PER_TURN_RECALL");
    runtimes = [];
  });

  afterEach(() => {
    for (const rt of runtimes) {
      rt.closeNow();
    }
    if (savedSessionEnv === undefined) {
      Reflect.deleteProperty(process.env, "CORVUS_SESSION_START_INJECTION");
    } else {
      process.env.CORVUS_SESSION_START_INJECTION = savedSessionEnv;
    }
    if (savedPerTurnEnv === undefined) {
      Reflect.deleteProperty(process.env, "CORVUS_PER_TURN_RECALL");
    } else {
      process.env.CORVUS_PER_TURN_RECALL = savedPerTurnEnv;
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
    const payload = makeBeforeAgentStartPayload("A detailed prompt longer than sixteen characters");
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

  it("injects # Corvus Memory rules + 8-char memory IDs once on turn 1, populates CitationTracker, and skips turn 2", async () => {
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
    const { runtime, pi } = setupRuntime({
      configPath: cfgPath,
      bridge,
      report: (m) => warnings.push(m),
    });

    const sid = "01a21959-5fc8-7591-89c4-66c0a6c50461";
    const sm = makeSessionManager(sid);
    const ctx = makeCtx(sm, { cwd: "/tmp/my-repo" });
    const payload1 = makeBeforeAgentStartPayload("First prompt");
    const originalSys = [...payload1.systemPrompt];

    // Turn 1
    const res1 = await pi.emitAsync("before_agent_start", payload1, ctx);
    assert.equal(res1.length, 1);
    const msg = assertInjectedMessage(res1[0], "# Corvus Memory");
    assert.deepEqual(payload1.systemPrompt, originalSys);
    assert.ok(msg.content.length <= 2400);
    assert.ok(msg.content.includes("[mem:aaaa1111]"));
    assert.ok(msg.content.includes("[mem:bbbb2222]"));
    assert.equal(msg.content.includes("[retrieval_id:"), false);

    // CitationTracker knows the shown 8-char IDs and retrieval_id
    assert.deepEqual(runtime.citations.resolveTag(sid, "mem", "aaaa1111"), {
      kind: "mem",
      fullId: MEM_UUID_1,
      retrievalId,
    });

    // Verify bridge session ref and reserved rules budget
    assert.equal(bridge.calls.length, 1);
    assert.equal(bridge.calls[0].op, "session_context");
    assert.deepEqual(bridge.calls[0].session, {
      harnessSessionId: sid,
      cwd: "/tmp/my-repo",
      project: "my-repo",
    });
    assert.deepEqual(bridge.calls[0].args, {
      max_chars: 2400 - (CORVUS_MEMORY_RULES.length + 2),
      max_items: 10,
    });
    assert.deepEqual(bridge.calls[0].options, { timeoutMs: 1200 });

    // Turn 2 in same session (per-turn recall disabled): skips bridge
    const res2 = await pi.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload("Second prompt longer than sixteen chars"),
      ctx,
    );
    assert.deepEqual(res2, [undefined]);
    assert.equal(bridge.calls.length, 1);
    assert.deepEqual(warnings, []);

    pi.emitSync("session_shutdown", {}, ctx);
  });

  it("enforces configuredMaxChars across rules-budget, oversized, and tiny-budget cases", async () => {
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

    // Budget large enough for rules + 1 line
    const rulesPlusOne = CORVUS_MEMORY_RULES.length + 180;
    const bridgeLarge = makeOkContextBridge({
      memoriesText: oversizedText,
      items: oversizedItems,
      shownCount: 3,
    });
    const { pi: piLarge } = setupRuntime({
      config: {
        mem: "mem",
        sessionStartInjection: true,
        sessionStartMaxChars: rulesPlusOne,
      },
      bridge: bridgeLarge,
      report: () => undefined,
    });
    const resLarge = await piLarge.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      makeCtx(makeSessionManager("sid-budget-rules")),
    );
    const largeMsg = assertInjectedMessage(resLarge[0], "# Corvus Memory");
    assert.ok(largeMsg.content.length <= rulesPlusOne);
    assert.ok(largeMsg.content.includes("[mem:aaaa1111]"));
    assert.equal(largeMsg.content.includes("[mem:bbbb2222]"), false);

    // Compact budget (220 chars < rules + headroom): omits rules so memories still fit <= 220
    const bridgeCompact = makeOkContextBridge({
      memoriesText: oversizedText,
      items: oversizedItems,
      shownCount: 3,
    });
    const { pi: piCompact } = setupRuntime({
      config: {
        mem: "mem",
        sessionStartInjection: true,
        sessionStartMaxChars: 220,
      },
      bridge: bridgeCompact,
      report: () => undefined,
    });
    const resCompact = await piCompact.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      makeCtx(makeSessionManager("sid-budget-compact")),
    );
    const compactMsg = assertInjectedMessage(resCompact[0], "[mem:aaaa1111]");
    assert.ok(compactMsg.content.length <= 220);
    assert.equal(compactMsg.content.includes("# Corvus Memory"), false);
    assert.equal(bridgeCompact.calls[0].args.max_chars, 220);

    // Tiny budget (45 chars): hard-trims cleanly <= 45
    const bridgeTiny = makeOkContextBridge({
      memoriesText: "# Active memories\n- [mem-1] (global/fact) Hello world",
      items: [{ memory_id: "mem-1", scope: "global", type: "fact", content: "Hello world" }],
    });
    const { runtime: rtTiny, pi: piTiny } = setupRuntime({
      config: { mem: "mem", sessionStartInjection: true, sessionStartMaxChars: 45 },
      bridge: bridgeTiny,
      report: () => undefined,
    });
    const tinyPreview = await rtTiny.injector?.preview(makeCtx(makeSessionManager("sid-tiny")));
    assert.ok(tinyPreview && tinyPreview.kind === "ok");
    assert.ok(tinyPreview.content !== null && tinyPreview.content.length <= 45);

    const tinyInjected = await piTiny.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload(),
      makeCtx(makeSessionManager("sid-tiny")),
    );
    const tinyMsg = assertInjectedMessage(tinyInjected[0], "# Active memories");
    assert.ok(tinyMsg.content.length <= 45);
  });

  it("handles resume, fork, branch, and repeated compaction epochs", async () => {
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

  it("injects rules-only block on turn 1 when memories are empty, then skips turn 2 without warning", async () => {
    const bridge = makeOkContextBridge({
      memoriesText: "",
      items: [],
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
    const turn1 = await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), ctx);
    const msg = assertInjectedMessage(turn1[0], "# Corvus Memory");
    assert.equal(msg.content, CORVUS_MEMORY_RULES);

    assert.deepEqual(await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload(), ctx), [
      undefined,
    ]);
    assert.equal(bridge.calls.length, 1);
    assert.deepEqual(warnings, []);
  });

  it("runs gated per-turn prompt_context recall on turn 2+, deduplicating epoch UUIDs and failing open", async () => {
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

    const { runtime, pi } = setupRuntime({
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

    // Turn 1: session_context runs and records MEM_UUID_1 & MEM_UUID_2 in shownInEpoch
    const t1 = await pi.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload("Initial turn prompt over sixteen chars"),
      ctx,
    );
    assertInjectedMessage(t1[0], "# Corvus Memory");
    assert.equal(bridge.calls.length, 1);
    assert.equal(bridge.calls[0].op, "session_context");

    // Gated skips on turn 2+: short prompt, slash command, revive reason, and subagent context
    assert.deepEqual(
      await pi.emitAsync("before_agent_start", makeBeforeAgentStartPayload("short"), ctx),
      [undefined],
    );
    assert.deepEqual(
      await pi.emitAsync(
        "before_agent_start",
        makeBeforeAgentStartPayload("/corvus status check long command"),
        ctx,
      ),
      [undefined],
    );
    assert.deepEqual(
      await pi.emitAsync(
        "before_agent_start",
        makeBeforeAgentStartPayload("Revived long prompt over sixteen chars", "revive"),
        ctx,
      ),
      [undefined],
    );
    assert.deepEqual(
      await pi.emitAsync(
        "before_agent_start",
        makeBeforeAgentStartPayload("Subagent prompt longer than sixteen chars"),
        makeCtx(sm, { agent: { kind: "sub", depth: 1 } }),
      ),
      [undefined],
    );
    assert.equal(bridge.calls.length, 1);

    // Eligible turn 2 prompt triggers prompt_context excluding MEM_UUID_1 & MEM_UUID_2
    const t2 = await pi.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload("How do we verify changes before pushing to main?"),
      ctx,
    );
    const t2Msg = assertInjectedMessage(t2[0], "# Relevant memories");
    assert.ok(t2Msg.content.includes("[mem:cccc3333]"));
    assert.equal(bridge.calls.length, 2);
    assert.equal(bridge.calls[1].op, "prompt_context");
    assert.deepEqual(bridge.calls[1].args, {
      query: "How do we verify changes before pushing to main?",
      min_score: 0.15,
      max_items: 4,
      max_chars: 900,
      exclude_memory_ids: [MEM_UUID_1, MEM_UUID_2],
    });
    assert.deepEqual(bridge.calls[1].options, { timeoutMs: 250 });

    // CitationTracker resolves newly recalled 8-char ID
    assert.deepEqual(runtime.citations.resolveTag(sid, "mem", "cccc3333"), {
      kind: "mem",
      fullId: MEM_UUID_3,
      retrievalId: perTurnRetId,
    });

    // Turn 3 now excludes MEM_UUID_3 as well
    await pi.emitAsync(
      "before_agent_start",
      makeBeforeAgentStartPayload("Another detailed follow-up question about CI checks"),
      ctx,
    );
    assert.deepEqual(bridge.calls[2].args.exclude_memory_ids, [MEM_UUID_1, MEM_UUID_2, MEM_UUID_3]);

    // `/corvus inject off` disables per-turn recall too
    runtime.injector?.setEnabledOverride(false);
    assert.deepEqual(
      await pi.emitAsync(
        "before_agent_start",
        makeBeforeAgentStartPayload("Question while injection override is off"),
        ctx,
      ),
      [undefined],
    );
    assert.equal(bridge.calls.length, 3);
  });

  it("does not let a per-turn custom_message on turn 1 block session-start after /corvus inject on", async () => {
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
    const { runtime, pi } = setupRuntime({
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
    assert.deepEqual(
      bridge.calls.map((c) => c.op),
      ["prompt_context", "session_context"],
    );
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
    assert.ok(preview1.content?.includes("[mem:aaaa1111]"));
    assert.ok(preview1.content?.includes("# Corvus Memory"));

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
    assertInjectedMessage(liveRes[0], "[mem:aaaa1111]");
    assert.equal(bridgeOk.calls.length, 2);
    assert.deepEqual(bridgeOk.calls[1].session, bridgeOk.calls[0].session);
    assert.equal(bridgeOk.calls[0].args.include_diagnostics, true);
    assert.equal("include_diagnostics" in bridgeOk.calls[1].args, false);
    assert.equal(injectorOk.statusSnapshot("sid-preview-1", ctx).injectedInCurrentSession, true);
    assert.deepEqual(warningsOk, []);
  });

  it("includes scope guidance in CORVUS_MEMORY_RULES and previews stack diagnostics + per-turn recall without mutating state", async () => {
    assert.match(CORVUS_MEMORY_RULES, /stack:<name>/);
    assert.match(CORVUS_MEMORY_RULES, /`global`/);

    const perTurnRetId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const bridge = new InMemoryBridge({
      handlers: {
        session_context: ({ args }) => ({
          ok: true,
          result: {
            degraded: false,
            retrieval_id: DEFAULT_RETRIEVAL_ID,
            strategy: "session_start_v1",
            scopes: ["corvus", "stack:bun", "stack:typescript", "global"],
            detected_stacks: ["stack:bun", "stack:typescript"],
            skipped_stack_count: 3,
            skipped_stacks: ["stack:marimo", "stack:python"],
            text: DEFAULT_MEMORIES_TEXT,
            items: [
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
            ],
            shown_count: 2,
            not_shown_count: 0,
            char_count: DEFAULT_MEMORIES_TEXT.length,
            max_chars: typeof args.max_chars === "number" ? args.max_chars : 2400,
          },
        }),
        prompt_context: ({ args }) => {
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
      },
    });

    const { runtime } = setupRuntime({
      config: { mem: "mem", sessionStartInjection: false, perTurnRecall: true },
      bridge,
      report: () => undefined,
    });
    const injector = runtime.injector;
    assert.ok(injector);

    const sid = "sid-preview-diag";
    const ctx = makeCtx(makeSessionManager(sid), { cwd: "/tmp/repos/corvus" });

    const resOk = await injector.preview(ctx, { query: "marimo reactive cells" });
    assert.equal(resOk.kind, "ok");
    assert.deepEqual(resOk.scopes, ["corvus", "stack:bun", "stack:typescript", "global"]);
    assert.deepEqual(resOk.detectedStacks, ["stack:bun", "stack:typescript"]);
    assert.equal(resOk.skippedStackCount, 3);
    assert.deepEqual(resOk.skippedStacks, ["stack:marimo", "stack:python"]);
    assert.equal(resOk.perTurn?.kind, "ok");
    if (resOk.perTurn?.kind === "ok") {
      assert.equal(resOk.perTurn.query, "marimo reactive cells");
      assert.equal(resOk.perTurn.retrievalId, perTurnRetId);
      assert.equal(resOk.perTurn.shownCount, 1);
      assert.match(resOk.perTurn.content ?? "", /stack:marimo\/fact/);
    }

    // Bridge received include_diagnostics: true on session_context and excluded shown UUIDs on prompt_context.
    assert.equal(bridge.calls.length, 2);
    assert.equal(bridge.calls[0].op, "session_context");
    assert.equal(bridge.calls[0].args.include_diagnostics, true);
    assert.equal(bridge.calls[1].op, "prompt_context");
    assert.equal(bridge.calls[1].args.query, "marimo reactive cells");
    assert.deepEqual(bridge.calls[1].args.exclude_memory_ids, [MEM_UUID_1, MEM_UUID_2]);

    // Preview must not mutate injector state or CitationTracker.
    assert.equal(injector.statusSnapshot(sid, ctx).injectedInCurrentSession, false);
    assert.equal(runtime.citations.resolveTag(sid, "mem", "aaaa1111"), null);
    assert.equal(runtime.citations.resolveTag(sid, "mem", "cccc3333"), null);

    // Check empty, degraded, and error per-turn preview branches.
    const resEmpty = await injector.preview(ctx, { query: "empty query" });
    assert.equal(resEmpty.kind, "ok");
    assert.equal(resEmpty.perTurn?.kind, "ok");
    if (resEmpty.perTurn?.kind === "ok") {
      assert.equal(resEmpty.perTurn.content, null);
    }

    const resDegraded = await injector.preview(ctx, { query: "degraded query" });
    assert.equal(resDegraded.kind, "ok");
    assert.equal(resDegraded.perTurn?.kind, "degraded");

    const resErr = await injector.preview(ctx, { query: "error query" });
    assert.equal(resErr.kind, "ok");
    assert.equal(resErr.perTurn?.kind, "error");
  });

  it("returns structured preview outcomes for empty, no_session, degraded, error, and rejected calls", async () => {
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
    const emptyPreview = await injEmpty.preview(ctx);
    assert.equal(emptyPreview.kind, "ok");
    assert.equal(emptyPreview.content, null);
    assert.equal(emptyPreview.retrievalId, retrievalId);
    assert.equal(emptyPreview.shownCount, 0);
    assert.equal(emptyPreview.notShownCount, 1);
    assert.equal(emptyPreview.maxChars, 600);

    const missingSidBridge = makeOkContextBridge();
    const injNoSid = new SessionStartInjector(
      missingSidBridge,
      DEFAULT_SESSION_START_CONFIG,
      () => undefined,
    );
    const noSessionRes = await injNoSid.preview(undefined);
    assert.equal(noSessionRes.kind, "no_session");
    assert.equal(missingSidBridge.calls.length, 0);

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
    assert.equal(uiNotified.length, 0);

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
