import { describe, expect } from "bun:test";

import { CitationTracker, stripCitationTags } from "../src/extension/citations.ts";
import { createRuntime } from "../src/extension/index.ts";
import type { OmpAssistantMessageResult, OmpContext } from "../src/extension/omp.ts";
import { FakePi, FakeSessionManager } from "./helpers/fake-omp.ts";
import { mustDefine, test } from "./helpers/fixtures.ts";
import { InMemoryBridge } from "./helpers/in-memory-bridge.ts";

describe("inline auto-citations", () => {
  describe("stripCitationTags", () => {
    test("strips [[mem:...]] and [[ev:...]] tags and extracts tag metadata", () => {
      const r1 = stripCitationTags(
        "Use Bun for unit tests [[mem:aaaa1111]].\n- Second line [[ev:bbbb2222]] continues cleanly.\n  Indented [[mem:cccc3333]]\n",
      );
      expect(r1.stripped).toBe(true);
      expect(r1.text).toBe(
        "Use Bun for unit tests.\n- Second line continues cleanly.\n  Indented\n",
      );
      expect(r1.tags).toEqual([
        { kind: "mem", rawId: "aaaa1111" },
        { kind: "ev", rawId: "bbbb2222" },
        { kind: "mem", rawId: "cccc3333" },
      ]);
    });

    test("hides trailing partial tags only while streaming and leaves plain text intact", () => {
      expect(stripCitationTags("Grounded answer [[mem:abcd", { streaming: true }).text).toBe(
        "Grounded answer",
      );
      expect(stripCitationTags("Grounded answer [[", { streaming: true }).text).toBe(
        "Grounded answer",
      );
      expect(stripCitationTags("Literal [[mem:abcd", { streaming: false }).text).toBe(
        "Literal [[mem:abcd",
      );

      const plain = stripCitationTags("Plain markdown [link](https://example.com) and [[wiki]]");
      expect(plain.stripped).toBe(false);
      expect(plain.text).toBe("Plain markdown [link](https://example.com) and [[wiki]]");
      expect(plain.tags).toEqual([]);
    });
  });

  describe("runtime citation pipeline", () => {
    test("strips text blocks, preserves non-text blocks, and flushes grouped cites on turn_end", ({
      cleanup,
    }) => {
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
      const runtime = cleanup.track(
        createRuntime({ config: { mem: "mem" }, bridge, report: () => undefined }),
        (rt) => rt.closeNow(),
      );
      const pi = new FakePi();
      runtime.attach(pi);

      expect(pi.assistantTextRenderers).toHaveLength(1);
      expect(
        pi.assistantTextRenderers[0]({
          message: { role: "assistant" },
          contentIndex: 0,
          text: "See [[mem:aaaa1111]] and [[ev:cc",
          streaming: true,
        }),
      ).toBe("See and");

      const sid = "sid-cite-e2e";
      const sm = new FakeSessionManager(sid);
      const ctx: OmpContext = { cwd: "/tmp/corvus", sessionManager: sm };
      pi.emitSync("session_start", { type: "session_start" }, ctx);

      runtime.citations.recordRetrieval(sid, ret1, { memoryIds: [mem1], eventIds: [ev1] });
      runtime.citations.recordRetrieval(sid, ret2, { memoryIds: [mem2] });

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

      const hookRes = mustDefine(
        pi.emitSync(
          "assistant_message",
          { type: "assistant_message", message: assistantMsg },
          ctx,
        )[0] as OmpAssistantMessageResult | undefined,
        "assistant_message result",
      );
      const content = mustDefine(hookRes.content, "rewritten content");
      expect(content).toHaveLength(3);
      expect(content[0]).toEqual(assistantMsg.content[0]);
      expect(content[1].text).toBe("Follow the bridge rule, plus, unknown, and.");
      expect((content[1] as Record<string, unknown>).meta).toBe("keep-me");
      expect(content[2]).toEqual(assistantMsg.content[2]);

      expect(bridge.calls).toHaveLength(0);
      expect(runtime.citations.pendingCount(sid)).toBe(4);

      const strippedMsg = { ...assistantMsg, content };
      sm.push({ type: "message", id: "ast-entry-7", message: strippedMsg });
      pi.emitSync("message_end", { type: "message_end", message: strippedMsg }, ctx);
      expect(bridge.calls).toHaveLength(0);

      pi.emitSync("turn_end", { type: "turn_end", turnIndex: 0, message: strippedMsg }, ctx);
      expect(runtime.citations.pendingCount(sid)).toBe(0);
      expect(bridge.calls).toHaveLength(3);

      const byRet = new Map(bridge.calls.map((c) => [String(c.args.retrieval_id ?? ""), c.args]));
      expect(byRet.get(ret1)).toEqual({
        from_hook: true,
        retrieval_id: ret1,
        memory_ids: [mem1],
        context_event_ids: [ev1],
        answer_source_key: "ast-entry-7",
      });
      expect(byRet.get(ret2)).toEqual({
        from_hook: true,
        retrieval_id: ret2,
        memory_ids: [mem2],
        answer_source_key: "ast-entry-7",
      });
      expect(byRet.get("")).toEqual({
        from_hook: true,
        memory_ids: [standaloneUuid],
        answer_source_key: "ast-entry-7",
      });

      const plainRes = pi.emitSync(
        "assistant_message",
        {
          type: "assistant_message",
          message: { role: "assistant", content: [{ type: "text", text: "No tags here." }] },
        },
        ctx,
      )[0];
      expect(plainRes).toBeUndefined();
    });

    test("evicts oldest ring-buffer entries and refuses ambiguous UUIDv7 prefixes", () => {
      const smallTracker = new CitationTracker(16);
      for (let i = 0; i < 20; i += 1) {
        const hex = i.toString(16).padStart(8, "0");
        smallTracker.recordRetrieval("s-ring", `ret-${i}`, {
          memoryIds: [`019d4e5a-1b2c-7def-89ab-0000${hex}`],
        });
      }
      expect(smallTracker.resolveTag("s-ring", "mem", "00000000")).toBeNull();
      expect(smallTracker.resolveTag("s-ring", "mem", "00000013")?.retrievalId).toBe("ret-19");
      expect(smallTracker.resolveTag("s-ring", "mem", "019d4e5a")).toBeNull();
    });
  });
});

describe("background auto-capture runtime hooks", () => {
  test("delegates message_end and compaction hooks synchronously without blocking", ({
    cleanup,
  }) => {
    const bridge = new InMemoryBridge({
      handlers: {
        extract_turn: () => ({ ok: true, result: { queued: true } }),
        checkpoint_compact: () => ({ ok: true, result: { queued: true } }),
      },
    });
    const runtime = cleanup.track(
      createRuntime({ config: { mem: "mem", autoCapture: true }, bridge, report: () => undefined }),
      (rt) => rt.closeNow(),
    );
    const pi = new FakePi();
    runtime.attach(pi);

    const sm = new FakeSessionManager("sid-auto-wire");
    const ctx: OmpContext = { cwd: "/tmp/corvus", sessionManager: sm };
    pi.emitSync("session_start", { type: "session_start" }, ctx);

    const shortMsg = { role: "user", content: [{ type: "text", text: "short" }], timestamp: 1 };
    sm.push({ type: "message", id: "u-short", message: shortMsg });
    expect(pi.emitSync("message_end", { type: "message_end", message: shortMsg }, ctx)).toEqual([
      undefined,
    ]);
    expect(bridge.calls).toHaveLength(0);

    const goodMsg = {
      role: "user",
      content: [{ type: "text", text: "Never use console.log inside the capture sink hooks." }],
      timestamp: 2,
    };
    sm.push({ type: "message", id: "u-good-1", message: goodMsg });
    expect(pi.emitSync("message_end", { type: "message_end", message: goodMsg }, ctx)).toEqual([
      undefined,
    ]);
    expect(bridge.calls).toHaveLength(1);
    expect(bridge.calls[0].op).toBe("extract_turn");
    expect(bridge.calls[0].args.source_key).toBe("u-good-1");

    const beforeRes = pi.emitSync(
      "session_before_compact",
      {
        type: "session_before_compact",
        preparation: { previousSummary: "Summary delegated to AutoCaptureController." },
      },
      ctx,
    );
    const compactingRes = pi.emitSync(
      "session.compacting",
      {
        type: "session.compacting",
        sessionId: "sid-auto-wire",
        messages: [{ role: "user", content: "Overlapping compaction hook payload" }],
      },
      ctx,
    );
    expect(beforeRes).toEqual([undefined]);
    expect(compactingRes).toEqual([undefined]);
    expect(bridge.calls).toHaveLength(2);
    expect(bridge.calls[1].op).toBe("checkpoint_compact");
  });
});
