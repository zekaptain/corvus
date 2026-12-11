import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import corvusExtension, {
  type CaptureRuntime,
  type ExtensionOptions,
  createRuntime,
} from "../src/extension/index.ts";
import type { OmpContext } from "../src/extension/mapper.ts";
import type { OmpToolDefinition, OmpToolResult } from "../src/extension/tools.ts";
import { FakePi, FakeSessionManager } from "./helpers/fake-omp.ts";
import { InMemoryBridge } from "./helpers/in-memory-bridge.ts";

function mustTool(pi: FakePi, name: string): OmpToolDefinition {
  const tool = pi.tools.get(name);
  assert.ok(tool, `missing tool ${name}`);
  return tool;
}

function execTool(
  pi: FakePi,
  name: string,
  params: Record<string, unknown>,
  ctx: OmpContext,
  signal?: AbortSignal,
): Promise<OmpToolResult> {
  return mustTool(pi, name).execute(`tc-${name}`, params, signal, undefined, ctx);
}

describe("Native omp memory tools (MEM-40)", () => {
  let tempDir: string;
  let runtimes: CaptureRuntime[];

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "corvus-tools-test-"));
    runtimes = [];
  });

  afterEach(() => {
    for (const rt of runtimes) {
      rt.closeNow();
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  function setupTools(options: ExtensionOptions): { runtime: CaptureRuntime; pi: FakePi } {
    const runtime = createRuntime(options);
    runtimes.push(runtime);
    const pi = new FakePi();
    runtime.attach(pi);
    return { runtime, pi };
  }

  it("registers all 5 tools without approve or load-time action calls", () => {
    const pi = new FakePi();
    // Should tolerate missing config.json and must not call pi.getAllTools() or spawn mem on load.
    corvusExtension(pi);
    assert.deepEqual(pi.actionMethodCalls, []);
    assert.deepEqual([...pi.tools.keys()], ["recall", "remember", "cite", "review", "status"]);

    const recall = mustTool(pi, "recall");
    assert.equal(recall.parameters.type, "object");
    assert.deepEqual(recall.parameters.required, ["query"]);

    const remember = mustTool(pi, "remember");
    assert.deepEqual(remember.parameters.required, ["content", "type"]);

    const review = mustTool(pi, "review");
    assert.deepEqual(review.parameters.required, ["action", "memory_id", "reason"]);
    const props = review.parameters.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(props.action.enum, ["retire", "quarantine", "confirm", "flag_contradiction"]);
    assert.equal((props.action.enum as string[]).includes("approve"), false);
  });

  it("applies defaults and tracks active sessionId and cwd across switches", async () => {
    const bridge = new InMemoryBridge({
      handlers: {
        recall: () => ({
          ok: true,
          result: {
            degraded: false,
            retrieval_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            request_event_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
            strategy: "text_match",
            candidates: 1,
            items: [{ memory_id: "cccccccc-cccc-cccc-cccc-cccccccccccc", content: "Use Bun" }],
          },
        }),
        cite: () => ({
          ok: true,
          result: {
            degraded: false,
            answer_event_id: "dddddddd-dddd-dddd-dddd-dddddddddddd",
            links: 2,
          },
        }),
        remember: () => ({
          ok: true,
          result: {
            memory_id: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee",
            deduplicated: false,
            queued: false,
            status: "active",
          },
        }),
        review: ({ args }) => ({
          ok: true,
          result: {
            memory_id: args.memory_id,
            action: args.action,
            queued: false,
            status: "retired",
          },
        }),
        status: ({ session }) => ({
          ok: true,
          result: {
            reachable: true,
            agent_id: "oh-my-pi",
            harness_session_id: session.harnessSessionId,
            project: session.project,
          },
        }),
      },
    });

    const cfgPath = join(tempDir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({ mem: "mem", home: "/tmp/h", port: 9555, toolTimeoutMs: 5000 }),
    );

    const warnings: string[] = [];
    const { runtime, pi } = setupTools({
      configPath: cfgPath,
      bridge,
      report: (msg) => warnings.push(msg),
    });

    const sm = new FakeSessionManager("01a21959-5fc8-7591-89c4-66c0a6c50461");
    // Include a bogus ctx.sessionId to prove ctx.sessionManager.getSessionId() is always used.
    const ctx1 = {
      cwd: "/tmp/repos/corvus",
      mode: "print",
      hasUI: false,
      sessionId: "wrong-direct-prop",
      sessionManager: sm,
    } as unknown as OmpContext;

    // 1. recall without limit -> defaults to 8; test clamping on out-of-range limits.
    const recallRes = await execTool(pi, "recall", { query: "bun runtime" }, ctx1);
    assert.equal(recallRes.isError, false);
    const recallParsed = JSON.parse(recallRes.content[0].text) as Record<string, unknown>;
    assert.equal(recallParsed.retrieval_id, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    assert.deepEqual(recallRes.details, recallParsed);

    await execTool(pi, "recall", { query: "clamp high", limit: 999 }, ctx1);
    await execTool(pi, "recall", { query: "clamp low", limit: -3 }, ctx1);

    // 2. remember without confidence/importance/trust_level -> applies defaults 0.7 / 0.5 / "agent".
    const rememberRes = await execTool(
      pi,
      "remember",
      { content: "corvus uses plain JSON schema", type: "fact" },
      ctx1,
    );
    assert.equal(rememberRes.isError, false);
    assert.equal(
      (rememberRes.details as Record<string, unknown>).memory_id,
      "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee",
    );

    // 3. Switch session & cwd on the same runtime -> forwards updated sessionId & cwd.
    sm.sessionId = "02b32060-6fd9-8602-90d5-77d1b7d61572";
    const ctx2: OmpContext = {
      cwd: "/tmp/repos/agent-memory",
      mode: "print",
      hasUI: false,
      sessionManager: sm,
    };

    const citeRes = await execTool(
      pi,
      "cite",
      {
        retrieval_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        memory_ids: ["cccccccc-cccc-cccc-cccc-cccccccccccc"],
      },
      ctx2,
    );
    assert.equal(citeRes.isError, false);
    const citeParsed = JSON.parse(citeRes.content[0].text) as Record<string, unknown>;
    assert.equal(citeParsed.answer_event_id, "dddddddd-dddd-dddd-dddd-dddddddddddd");

    const reviewRes = await execTool(
      pi,
      "review",
      {
        action: "retire",
        memory_id: "cccccccc-cccc-cccc-cccc-cccccccccccc",
        reason: "superseded",
      },
      ctx2,
    );
    assert.equal(reviewRes.isError, false);

    const statusRes = await execTool(pi, "status", {}, ctx2);
    assert.equal(statusRes.isError, false);
    assert.equal(
      (statusRes.details as Record<string, unknown>).harness_session_id,
      "02b32060-6fd9-8602-90d5-77d1b7d61572",
    );

    const sent = bridge.calls;
    assert.equal(sent.length, 7);

    assert.equal(sent[0].session.harnessSessionId, "01a21959-5fc8-7591-89c4-66c0a6c50461");
    assert.equal(sent[0].session.cwd, "/tmp/repos/corvus");
    assert.equal(sent[0].session.project, "corvus");
    assert.equal(sent[0].options.timeoutMs, 5000);
    assert.deepEqual(sent[0].args, { query: "bun runtime", limit: 8 });

    assert.deepEqual(sent[1].args, { query: "clamp high", limit: 50 });
    assert.deepEqual(sent[2].args, { query: "clamp low", limit: 1 });

    assert.deepEqual(sent[3].args, {
      content: "corvus uses plain JSON schema",
      type: "fact",
      confidence: 0.7,
      importance: 0.5,
      trust_level: "agent",
    });

    assert.equal(sent[4].session.harnessSessionId, "02b32060-6fd9-8602-90d5-77d1b7d61572");
    assert.equal(sent[4].session.cwd, "/tmp/repos/agent-memory");
    assert.equal(sent[4].session.project, "agent-memory");
    assert.deepEqual(sent[4].args, {
      retrieval_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      memory_ids: ["cccccccc-cccc-cccc-cccc-cccccccccccc"],
    });

    assert.deepEqual(sent[5].args, {
      action: "retire",
      memory_id: "cccccccc-cccc-cccc-cccc-cccccccccccc",
      reason: "superseded",
    });
    assert.deepEqual(sent[6].args, {});

    assert.deepEqual(warnings, []);
    // session_shutdown disconnects the idle bridge synchronously.
    pi.emit("session_shutdown", {}, ctx2);
    assert.equal(bridge.disconnectIdleCount, 1);
    assert.equal(runtime.bridge?.statusSnapshot().running, false);
    runtime.closeNow();
    assert.equal(bridge.closeCount, 1);
    assert.equal(runtime.bridge?.statusSnapshot().closed, true);
  });

  it("rejects review(action='approve') without calling bridge", async () => {
    const bridge = new InMemoryBridge();
    const { runtime, pi } = setupTools({ config: { mem: "mem" }, bridge, report: () => {} });

    const ctx: OmpContext = {
      cwd: "/tmp/proj",
      sessionManager: new FakeSessionManager("sid-no-approve"),
    };
    const res = await execTool(
      pi,
      "review",
      {
        action: "approve",
        memory_id: "cccccccc-cccc-cccc-cccc-cccccccccccc",
        reason: "self-approve attempt",
      },
      ctx,
    );

    assert.equal(res.isError, true);
    const parsed = JSON.parse(res.content[0].text) as { error: string; message: string };
    assert.equal(parsed.error, "validation_error");
    assert.match(parsed.message, /cannot approve/);
    assert.equal(bridge.calls.length, 0);
    assert.equal(runtime.bridge?.statusSnapshot().running, false);
    assert.equal(runtime.bridge?.statusSnapshot().totalCalls, 0);
  });

  it("surfaces degraded, spooled, and validation_error bridge responses", async () => {
    const bridge = new InMemoryBridge({
      handlers: {
        recall: () => ({
          ok: true,
          result: { degraded: true, reason: "server down", retrieval_id: null, items: [] },
        }),
        remember: ({ args }) => {
          if (args.content === "bad") {
            return {
              ok: false,
              error: { code: "validation_error", message: "invalid content" },
              transportFailure: false,
            };
          }
          return {
            ok: true,
            result: {
              queued: true,
              memory_id: "m-queued",
              deduplicated: false,
              reason: "spooled",
            },
          };
        },
        review: ({ args }) => ({
          ok: true,
          result: {
            queued: true,
            memory_id: args.memory_id,
            action: args.action,
            reason: "spooled",
          },
        }),
        cite: () => ({
          ok: true,
          result: { degraded: true, reason: "server down", links: 0 },
        }),
        status: ({ session }) => ({
          ok: true,
          result: {
            reachable: false,
            reason: "server down",
            harness_session_id: session.harnessSessionId,
          },
        }),
      },
    });

    const { pi } = setupTools({ config: { mem: "mem" }, bridge });
    const ctx: OmpContext = { cwd: "/tmp/p", sessionManager: new FakeSessionManager("sid-deg") };

    const recallDeg = await execTool(pi, "recall", { query: "q" }, ctx);
    assert.equal(recallDeg.isError, false);
    assert.equal(recallDeg.details?.degraded, true);

    const citeDeg = await execTool(pi, "cite", { retrieval_id: "r1" }, ctx);
    assert.equal(citeDeg.isError, false);
    assert.equal(citeDeg.details?.degraded, true);

    const statusDeg = await execTool(pi, "status", {}, ctx);
    assert.equal(statusDeg.isError, false);
    assert.equal(statusDeg.details?.reachable, false);

    // Spooled remember/review from mem bridge return isError: false.
    const remQueued = await execTool(
      pi,
      "remember",
      { content: "save offline", type: "fact" },
      ctx,
    );
    assert.equal(remQueued.isError, false);
    assert.equal(remQueued.details?.queued, true);

    const revQueued = await execTool(
      pi,
      "review",
      { action: "retire", memory_id: "m1", reason: "old" },
      ctx,
    );
    assert.equal(revQueued.isError, false);
    assert.equal(revQueued.details?.queued, true);

    // Bridge validation_error returns isError: true.
    const remBad = await execTool(pi, "remember", { content: "bad", type: "fact" }, ctx);
    assert.equal(remBad.isError, true);
    assert.equal(remBad.details?.error, "validation_error");
  });

  it("degrades on missing mem binary and notifies UI once", async () => {
    const uiNotices: Array<{ msg: string; level?: string }> = [];
    const { pi } = setupTools({ config: { mem: "/nonexistent/corvus-missing-mem" } });

    const ctx: OmpContext = {
      cwd: "/tmp/proj",
      hasUI: true,
      ui: {
        notify: (msg, level) => uiNotices.push({ msg, level }),
      },
      sessionManager: new FakeSessionManager("sid-missing-bin"),
    };

    const recallRes = await execTool(pi, "recall", { query: "test" }, ctx);
    assert.equal(recallRes.isError, false);
    assert.deepEqual(
      {
        degraded: recallRes.details?.degraded,
        retrieval_id: recallRes.details?.retrieval_id,
        items: recallRes.details?.items,
      },
      { degraded: true, retrieval_id: null, items: [] },
    );

    const citeRes = await execTool(pi, "cite", { memory_ids: ["m1"] }, ctx);
    assert.equal(citeRes.isError, false);
    assert.equal(citeRes.details?.degraded, true);
    assert.equal(citeRes.details?.links, 0);

    const statusRes = await execTool(pi, "status", {}, ctx);
    assert.equal(statusRes.isError, false);
    assert.equal(statusRes.details?.reachable, false);
    assert.equal(statusRes.details?.harness_session_id, "sid-missing-bin");

    const remRes = await execTool(pi, "remember", { content: "x", type: "fact" }, ctx);
    assert.equal(remRes.isError, true);
    assert.equal(remRes.details?.queued, false);
    assert.equal(remRes.details?.degraded, true);

    const revRes = await execTool(
      pi,
      "review",
      { action: "confirm", memory_id: "m1", reason: "still true" },
      ctx,
    );
    assert.equal(revRes.isError, true);
    assert.equal(revRes.details?.queued, false);
    assert.equal(revRes.details?.degraded, true);

    // Only one warning emitted across all 5 bridge calls.
    assert.equal(uiNotices.length, 1);
    assert.equal(uiNotices[0].level, "warning");
    assert.match(uiNotices[0].msg, /corvus:/);
  });

  it("forwards config toolTimeoutMs and AbortSignal and degrades on transport errors", async () => {
    const cfgPath = join(tempDir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ mem: "mem", toolTimeoutMs: 75 }));

    const bridge = new InMemoryBridge({
      handlers: {
        recall: () => ({
          ok: false,
          error: { code: "bridge_timeout", message: "mem bridge timed out after 75ms on recall" },
          transportFailure: true,
        }),
        remember: () => ({
          ok: false,
          error: { code: "aborted", message: "mem bridge remember aborted (user stopped)" },
          transportFailure: true,
        }),
      },
    });
    const { pi } = setupTools({ configPath: cfgPath, bridge, report: () => {} });
    const ctx: OmpContext = {
      cwd: "/tmp/proj",
      sessionManager: new FakeSessionManager("sid-hung"),
    };

    const res1 = await execTool(pi, "recall", { query: "hang" }, ctx);
    assert.equal(bridge.calls[0].options.timeoutMs, 75);
    assert.equal(res1.isError, false);
    assert.equal(res1.details?.degraded, true);
    assert.match(String(res1.details?.reason), /timed out/);

    const ac = new AbortController();
    const res2 = await execTool(
      pi,
      "remember",
      { content: "abort me", type: "fact" },
      ctx,
      ac.signal,
    );
    assert.equal(bridge.calls[1].options.timeoutMs, 75);
    assert.equal(bridge.calls[1].options.signal, ac.signal);
    assert.equal(res2.isError, true);
    assert.equal(res2.details?.queued, false);
    assert.equal(res2.details?.degraded, true);
    assert.match(String(res2.details?.reason), /user stopped/);
  });

  it("refuses tool calls when sessionId is missing", async () => {
    const bridge = new InMemoryBridge();
    const { runtime, pi } = setupTools({ config: { mem: "mem" }, bridge, report: () => {} });

    const res = await execTool(pi, "recall", { query: "hi" }, { cwd: "/tmp/proj" });
    assert.equal(res.isError, true);
    assert.equal(res.details?.error, "invalid_args");
    assert.equal(bridge.calls.length, 0);
    assert.equal(runtime.bridge?.statusSnapshot().totalCalls, 0);
  });

  it("forwards optional tool parameters and keeps bridge open until last session shuts down", async () => {
    const bridge = new InMemoryBridge({
      responder: (call) => ({ ok: true, result: { ok: true, op: call.op } }),
    });

    const { runtime, pi: mainPi } = setupTools({
      config: { mem: "mem" },
      bridge,
      report: () => {},
    });
    const subPi = new FakePi();
    runtime.attach(subPi);

    const mainCtx: OmpContext = {
      cwd: "/tmp/proj",
      sessionManager: new FakeSessionManager("sid-main"),
    };
    const subCtx: OmpContext = {
      cwd: "/tmp/proj",
      sessionManager: new FakeSessionManager("sid-sub"),
    };

    await execTool(
      mainPi,
      "recall",
      { query: "schema", scopes: ["global"], limit: 12, types: ["decision", "fact"] },
      mainCtx,
    );
    await execTool(
      mainPi,
      "remember",
      {
        content: "Prefer Bun for tests",
        type: "preference",
        scope: "corvus",
        key: "test-runner",
        confidence: 0.9,
        importance: 0.8,
        trust_level: "user",
        supersedes: "11111111-1111-1111-1111-111111111111",
        source_event_ids: ["22222222-2222-2222-2222-222222222222"],
        valid_from: "2026-11-01T00:00:00Z",
        expires_at: "2027-11-01T00:00:00Z",
        valid_to: "2027-12-01T00:00:00Z",
      },
      mainCtx,
    );
    await execTool(
      mainPi,
      "cite",
      {
        retrieval_id: "33333333-3333-3333-3333-333333333333",
        memory_ids: ["44444444-4444-4444-4444-444444444444"],
        context_event_ids: ["55555555-5555-5555-5555-555555555555"],
        answer_event_id: "66666666-6666-6666-6666-666666666666",
      },
      mainCtx,
    );
    await execTool(
      mainPi,
      "review",
      {
        action: "flag_contradiction",
        memory_id: "44444444-4444-4444-4444-444444444444",
        reason: "conflicts with newer decision",
        related_memory_id: "77777777-7777-7777-7777-777777777777",
      },
      mainCtx,
    );

    // Main shuts down while subagent is still active -> bridge stays alive.
    mainPi.emit("session_shutdown", {}, mainCtx);
    assert.equal(bridge.disconnectIdleCount, 0);
    assert.equal(runtime.bridge?.statusSnapshot().running, true);

    const subStatus = await execTool(subPi, "status", {}, subCtx);
    assert.equal(subStatus.isError, false);

    // Last active session shuts down -> bridge disconnects synchronously.
    subPi.emit("session_shutdown", {}, subCtx);
    assert.equal(bridge.disconnectIdleCount, 1);
    assert.equal(runtime.bridge?.statusSnapshot().running, false);

    const sent = bridge.calls;
    assert.deepEqual(sent[0].args, {
      query: "schema",
      scopes: ["global"],
      limit: 12,
      types: ["decision", "fact"],
    });
    assert.deepEqual(sent[1].args, {
      content: "Prefer Bun for tests",
      type: "preference",
      scope: "corvus",
      key: "test-runner",
      confidence: 0.9,
      importance: 0.8,
      trust_level: "user",
      supersedes: "11111111-1111-1111-1111-111111111111",
      source_event_ids: ["22222222-2222-2222-2222-222222222222"],
      valid_from: "2026-11-01T00:00:00Z",
      expires_at: "2027-11-01T00:00:00Z",
      valid_to: "2027-12-01T00:00:00Z",
    });
    assert.deepEqual(sent[2].args, {
      retrieval_id: "33333333-3333-3333-3333-333333333333",
      memory_ids: ["44444444-4444-4444-4444-444444444444"],
      context_event_ids: ["55555555-5555-5555-5555-555555555555"],
      answer_event_id: "66666666-6666-6666-6666-666666666666",
    });
    assert.deepEqual(sent[3].args, {
      action: "flag_contradiction",
      memory_id: "44444444-4444-4444-4444-444444444444",
      reason: "conflicts with newer decision",
      related_memory_id: "77777777-7777-7777-7777-777777777777",
    });
    assert.equal(sent[4].session.harnessSessionId, "sid-sub");
  });

  it("disables bridge and degrades tool calls on malformed config.json", async () => {
    const mainCtx: OmpContext = {
      cwd: "/tmp/proj",
      sessionManager: new FakeSessionManager("sid-main"),
    };
    const badCfg = join(tempDir, "bad-config.json");
    writeFileSync(badCfg, "{broken");
    const badErrors: string[] = [];
    const badBridge = new InMemoryBridge();
    const { runtime: badRuntime, pi: badPi } = setupTools({
      configPath: badCfg,
      bridge: badBridge,
      report: (m) => badErrors.push(m),
    });
    assert.equal(badRuntime.bridge, null);
    const badRecall = await execTool(badPi, "recall", { query: "x" }, mainCtx);
    assert.equal(badRecall.isError, false);
    assert.equal(badRecall.details?.degraded, true);
    const badRemember = await execTool(badPi, "remember", { content: "x", type: "fact" }, mainCtx);
    assert.equal(badRemember.isError, true);
    assert.equal(badRemember.details?.queued, false);
    assert.equal(badBridge.calls.length, 0);
    assert.equal(badErrors.length, 1);
  });
});
