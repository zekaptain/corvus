import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";

import { CitationTracker, stripCitationTags } from "../src/extension/citations.ts";
import { type CaptureRuntime, createRuntime } from "../src/extension/index.ts";
import type { OmpAssistantMessageResult, OmpContext } from "../src/extension/omp.ts";
import { FakePi, FakeSessionManager } from "./helpers/fake-omp.ts";
import { InMemoryBridge } from "./helpers/in-memory-bridge.ts";

describe("Inline auto-citations and streaming stripping", () => {
  let runtimes: CaptureRuntime[];

  beforeEach(() => {
    runtimes = [];
  });

  afterEach(() => {
    for (const rt of runtimes) {
      rt.closeNow();
    }
  });

  it("strips [[mem:...]] and [[ev:...]] tags cleanly and handles partial tags during streaming", () => {
    const r1 = stripCitationTags(
      "Use Bun for unit tests [[mem:aaaa1111]].\n- Second line [[ev:bbbb2222]] continues cleanly.\n  Indented [[mem:cccc3333]]\n",
    );
    assert.equal(r1.stripped, true);
    assert.equal(
      r1.text,
      "Use Bun for unit tests.\n- Second line continues cleanly.\n  Indented\n",
    );
    assert.deepEqual(r1.tags, [
      { kind: "mem", rawId: "aaaa1111" },
      { kind: "ev", rawId: "bbbb2222" },
      { kind: "mem", rawId: "cccc3333" },
    ]);

    // Streaming hides partial tags at end of buffer without eating completed prose
    assert.equal(
      stripCitationTags("Grounded answer [[mem:abcd", { streaming: true }).text,
      "Grounded answer",
    );
    assert.equal(
      stripCitationTags("Grounded answer [[", { streaming: true }).text,
      "Grounded answer",
    );
    assert.equal(
      stripCitationTags("Literal [[mem:abcd", { streaming: false }).text,
      "Literal [[mem:abcd",
    );

    // No-op when no tags exist
    const plain = stripCitationTags("Plain markdown [link](https://example.com) and [[wiki]]");
    assert.equal(plain.stripped, false);
    assert.equal(plain.text, "Plain markdown [link](https://example.com) and [[wiki]]");
    assert.deepEqual(plain.tags, []);
  });

  it("resolves short IDs via ring buffer, preserves non-text blocks in assistant_message, and flushes grouped cites on turn_end", () => {
    const mem1 = "aaaa1111-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const mem2 = "bbbb2222-cccc-4ddd-8eee-ffffffffffff";
    const ev1 = "cccc3333-dddd-4eee-8fff-111111111111";
    const ret1 = "11111111-2222-4333-8444-555555555555";
    const ret2 = "22222222-3333-4444-8555-666666666666";
    const standaloneUuid = "99999999-aaaa-4bbb-8ccc-dddddddddddd";

    const bridge = new InMemoryBridge({
      handlers: {
        cite: () => ({ ok: true, result: { links: 2 } }),
      },
    });
    const runtime = createRuntime({ config: { mem: "mem" }, bridge, report: () => undefined });
    runtimes.push(runtime);
    const pi = new FakePi();
    runtime.attach(pi);

    // Streaming renderer is registered automatically
    assert.equal(pi.assistantTextRenderers.length, 1);
    assert.equal(
      pi.assistantTextRenderers[0]({
        message: { role: "assistant" },
        contentIndex: 0,
        text: "See [[mem:aaaa1111]] and [[ev:cc",
        streaming: true,
      }),
      "See and",
    );

    const sid = "sid-cite-e2e";
    const sm = new FakeSessionManager(sid);
    const ctx: OmpContext = { cwd: "/tmp/corvus", sessionManager: sm };
    pi.emitSync("session_start", { type: "session_start" }, ctx);

    runtime.citations.recordRetrieval(sid, ret1, { memoryIds: [mem1], eventIds: [ev1] });
    runtime.citations.recordRetrieval(sid, ret2, { memoryIds: [mem2] });

    // assistant_message strips tags only from text blocks and preserves non-text blocks + metadata
    const assistantMsg = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Keep [[mem:aaaa1111]] untouched in thinking block" },
        {
          type: "text",
          text: `Follow the bridge rule [[mem:aaaa1111]] [[ev:cccc3333]], plus [[mem:bbbb2222]], unknown [[mem:deadbeef]], and [[mem:${standaloneUuid}]].`,
          meta: "keep-me",
        },
        { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "README.md" } },
      ],
      stopReason: "stop",
      timestamp: 1_795_575_580_000,
    };

    const hookRes = pi.emitSync(
      "assistant_message",
      { type: "assistant_message", message: assistantMsg },
      ctx,
    )[0] as OmpAssistantMessageResult | undefined;

    assert.ok(hookRes?.content);
    assert.equal(hookRes.content.length, 3);
    assert.deepEqual(hookRes.content[0], assistantMsg.content[0]);
    assert.equal(hookRes.content[1].text, "Follow the bridge rule, plus, unknown, and.");
    assert.equal((hookRes.content[1] as Record<string, unknown>).meta, "keep-me");
    assert.deepEqual(hookRes.content[2], assistantMsg.content[2]);

    // Buffered until turn_end so answer_source_key matches recorded assistant_msg
    assert.equal(bridge.calls.length, 0);
    assert.equal(runtime.citations.pendingCount(sid), 4);

    // Emit message_end + turn_end with entry id "ast-entry-7"
    const strippedMsg = { ...assistantMsg, content: hookRes.content };
    sm.push({ type: "message", id: "ast-entry-7", message: strippedMsg });
    pi.emitSync("message_end", { type: "message_end", message: strippedMsg }, ctx);
    assert.equal(bridge.calls.length, 0);

    pi.emitSync("turn_end", { type: "turn_end", turnIndex: 0, message: strippedMsg }, ctx);
    assert.equal(runtime.citations.pendingCount(sid), 0);
    assert.equal(bridge.calls.length, 3);

    const byRet = new Map(bridge.calls.map((c) => [String(c.args.retrieval_id ?? ""), c.args]));
    assert.deepEqual(byRet.get(ret1), {
      from_hook: true,
      retrieval_id: ret1,
      memory_ids: [mem1],
      context_event_ids: [ev1],
      answer_source_key: "ast-entry-7",
    });
    assert.deepEqual(byRet.get(ret2), {
      from_hook: true,
      retrieval_id: ret2,
      memory_ids: [mem2],
      answer_source_key: "ast-entry-7",
    });
    assert.deepEqual(byRet.get(""), {
      from_hook: true,
      memory_ids: [standaloneUuid],
      answer_source_key: "ast-entry-7",
    });

    // Plain assistant_message returns undefined (no unnecessary rewrite)
    const plainRes = pi.emitSync(
      "assistant_message",
      {
        type: "assistant_message",
        message: { role: "assistant", content: [{ type: "text", text: "No tags here." }] },
      },
      ctx,
    )[0];
    assert.equal(plainRes, undefined);

    // Ring buffer eviction keeps newest entries and disambiguates shared-prefix UUIDv7 IDs
    const smallTracker = new CitationTracker(16);
    for (let i = 0; i < 20; i += 1) {
      const hex = i.toString(16).padStart(8, "0");
      smallTracker.recordRetrieval("s-ring", `ret-${i}`, {
        memoryIds: [`019d4e5a-1b2c-7def-89ab-0000${hex}`],
      });
    }
    assert.equal(smallTracker.resolveTag("s-ring", "mem", "00000000"), null);
    assert.equal(smallTracker.resolveTag("s-ring", "mem", "00000013")?.retrievalId, "ret-19");
    // Colliding UUIDv7 timestamp prefix must return null instead of misattributing
    assert.equal(smallTracker.resolveTag("s-ring", "mem", "019d4e5a"), null);
  });
});

describe("Non-blocking background auto-capture hooks", () => {
  let savedAutoEnv: string | undefined;
  let runtimes: CaptureRuntime[];

  beforeEach(() => {
    savedAutoEnv = process.env.CORVUS_AUTO_CAPTURE;
    Reflect.deleteProperty(process.env, "CORVUS_AUTO_CAPTURE");
    runtimes = [];
  });

  afterEach(() => {
    for (const rt of runtimes) {
      rt.closeNow();
    }
    if (savedAutoEnv === undefined) {
      Reflect.deleteProperty(process.env, "CORVUS_AUTO_CAPTURE");
    } else {
      process.env.CORVUS_AUTO_CAPTURE = savedAutoEnv;
    }
  });

  it("dispatches extract_turn on eligible main-session user messages and skips subagents, slash commands, and short prompts", () => {
    const bridge = new InMemoryBridge({
      handlers: {
        extract_turn: () => ({ ok: true, result: { queued: true } }),
      },
    });
    const runtime = createRuntime({
      config: { mem: "mem", autoCapture: true },
      bridge,
      report: () => undefined,
    });
    runtimes.push(runtime);
    const pi = new FakePi();
    runtime.attach(pi);

    const sm = new FakeSessionManager("sid-auto-1");
    const ctx: OmpContext = { cwd: "/tmp/corvus", sessionManager: sm };
    pi.emitSync("session_start", { type: "session_start" }, ctx);

    const sendUser = (id: string, text: string, overrideCtx: OmpContext = ctx) => {
      const msg = { role: "user", content: [{ type: "text", text }], timestamp: 1_795_575_580_000 };
      sm.push({ type: "message", id, message: msg });
      const res = pi.emitSync("message_end", { type: "message_end", message: msg }, overrideCtx);
      // Must return strictly synchronous undefined
      assert.deepEqual(res, [undefined]);
      return msg;
    };

    // Skipped cases
    sendUser("u-short", "too short");
    sendUser("u-slash", "/corvus inject preview please");
    sendUser("u-subagent", "Subagent prompt that is definitely longer than sixteen chars", {
      ...ctx,
      agent: { kind: "sub", depth: 1, parentId: "parent-1" },
    });
    assert.equal(bridge.calls.length, 0);

    // Eligible main-session user prompt
    const goodMsg = sendUser("u-good-1", "Never use console.log inside the capture sink hooks.");
    assert.equal(bridge.calls.length, 1);
    assert.equal(bridge.calls[0].op, "extract_turn");
    assert.deepEqual(bridge.calls[0].args, {
      user_text: "Never use console.log inside the capture sink hooks.",
      source_key: "u-good-1",
    });

    // Duplicate delivery for same source_key is deduped
    pi.emitSync("message_end", { type: "message_end", message: goodMsg }, ctx);
    assert.equal(bridge.calls.length, 1);
  });

  it("dispatches checkpoint_compact synchronously on compaction hooks and deduplicates overlapping hooks", () => {
    const bridge = new InMemoryBridge({
      handlers: {
        checkpoint_compact: () => ({ ok: true, result: { queued: true } }),
      },
    });
    process.env.CORVUS_AUTO_CAPTURE = "true";
    const runtime = createRuntime({
      config: { mem: "mem", autoCapture: false },
      bridge,
      report: () => undefined,
    });
    runtimes.push(runtime);
    const pi = new FakePi();
    runtime.attach(pi);

    const sm = new FakeSessionManager("sid-compact-1", {
      entries: [{ type: "message", id: "leaf-42", message: { role: "user", content: "hi" } }],
    });
    const ctx: OmpContext = { cwd: "/tmp/corvus", sessionManager: sm };

    const resBefore = pi.emitSync(
      "session_before_compact",
      {
        type: "session_before_compact",
        preparation: {
          previousSummary: "Earlier we migrated to Bun.",
          messagesToSummarize: [
            { role: "user", content: "Always keep Corvus at zero runtime dependencies." },
            { role: "assistant", content: "Understood, zero runtime npm dependencies." },
          ],
        },
      },
      ctx,
    );
    // Must return undefined so omp compaction is never cancelled or blocked
    assert.deepEqual(resBefore, [undefined]);
    assert.equal(bridge.calls.length, 1);
    assert.equal(bridge.calls[0].op, "checkpoint_compact");
    assert.equal(bridge.calls[0].args.source_key, "compact:leaf-42");
    assert.match(String(bridge.calls[0].args.summary), /Earlier we migrated to Bun/);
    assert.match(String(bridge.calls[0].args.summary), /zero runtime dependencies/);

    // Overlapping session.compacting for the same leaf is deduplicated
    const resCompacting = pi.emitSync(
      "session.compacting",
      {
        type: "session.compacting",
        sessionId: "sid-compact-1",
        messages: [{ role: "user", content: "Same compaction cycle messages" }],
      },
      ctx,
    );
    assert.deepEqual(resCompacting, [undefined]);
    assert.equal(bridge.calls.length, 1);

    // Subagent compaction is ignored
    sm.push({ type: "message", id: "leaf-43", message: { role: "user", content: "next" } });
    pi.emitSync(
      "session_before_compact",
      {
        type: "session_before_compact",
        preparation: { previousSummary: "Subagent compaction summary text" },
      },
      { ...ctx, agent: { parentId: "parent-1", depth: 1 } },
    );
    assert.equal(bridge.calls.length, 1);

    const snap = runtime.autoCapture?.statusSnapshot();
    assert.equal(snap?.enabled, true);
    assert.equal(snap?.source, "env");
    assert.equal(snap?.dispatchedCompactions, 1);
  });
});
