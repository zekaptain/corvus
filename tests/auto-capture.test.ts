import { describe, expect } from "bun:test";
import { AutoCaptureController, MIN_AUTO_CAPTURE_CHARS } from "../src/extension/auto-capture.ts";
import type { OmpContext, OmpHookPayload } from "../src/extension/omp.ts";
import { FakeSessionManager } from "./helpers/fake-omp.ts";
import { test } from "./helpers/fixtures.ts";
import { InMemoryBridge } from "./helpers/in-memory-bridge.ts";

describe("AutoCaptureController", () => {
  describe("enablement and statusSnapshot", () => {
    test("resolves precedence as sessionOverride > env > config", () => {
      const bridge = new InMemoryBridge();
      const ctrl = new AutoCaptureController(bridge, { enabled: false });

      expect(ctrl.statusSnapshot()).toEqual({
        enabled: false,
        source: "config",
        configuredEnabled: false,
        envOverride: null,
        sessionOverride: null,
        dispatchedTurns: 0,
        dispatchedCompactions: 0,
      });

      process.env.CORVUS_AUTO_CAPTURE = "true";
      expect(ctrl.effectiveEnabledState()).toEqual({ enabled: true, source: "env" });
      expect(ctrl.statusSnapshot().envOverride).toBe(true);

      ctrl.setEnabledOverride(false);
      expect(ctrl.effectiveEnabledState()).toEqual({ enabled: false, source: "override" });
      expect(ctrl.statusSnapshot().sessionOverride).toBe(false);

      ctrl.setEnabledOverride(null);
      expect(ctrl.effectiveEnabledState()).toEqual({ enabled: true, source: "env" });
    });
  });

  describe("onUserMessage", () => {
    test("skips disabled, subagent, empty, short, and slash prompts", () => {
      const cases = [
        {
          label: "disabled controller",
          enabled: false,
          text: "A valid prompt over 16 chars",
          sub: false,
        },
        {
          label: "subagent context",
          enabled: true,
          text: "A valid prompt over 16 chars",
          sub: true,
        },
        { label: "empty string", enabled: true, text: "", sub: false },
        { label: "whitespace only", enabled: true, text: "                 ", sub: false },
        {
          label: "prompt shorter than minimum",
          enabled: true,
          text: "x".repeat(MIN_AUTO_CAPTURE_CHARS - 1),
          sub: false,
        },
        { label: "slash command", enabled: true, text: "/corvus status --verbose", sub: false },
      ];

      for (const { label, enabled, text, sub } of cases) {
        const bridge = new InMemoryBridge();
        const ctrl = new AutoCaptureController(bridge, { enabled });
        const ctx: OmpContext = {
          cwd: "/tmp/corvus",
          ...(sub ? { agent: { kind: "sub", depth: 1, parentId: "p-1" } } : {}),
        };

        const dispatched = ctrl.onUserMessage(
          { harnessSessionId: "sid-1", cwd: "/tmp/corvus" },
          text,
          "msg-1",
          ctx,
        );
        expect(dispatched, label).toBe(false);
        expect(bridge.calls, label).toHaveLength(0);
      }
    });

    test("dispatches extract_turn with trimmed text and swallows rejected calls", async () => {
      const bridge = new InMemoryBridge({
        handlers: {
          extract_turn: () => Promise.reject(new Error("transport exploded")),
        },
      });
      const ctrl = new AutoCaptureController(bridge, { enabled: true });

      const ok = ctrl.onUserMessage(
        { harnessSessionId: "sid-1", cwd: "/tmp/corvus", project: "corvus" },
        "   Always validate migrations before running them.   ",
        "turn-1",
        { cwd: "/tmp/corvus" },
      );
      expect(ok).toBe(true);
      expect(ctrl.statusSnapshot().dispatchedTurns).toBe(1);
      expect(bridge.calls).toHaveLength(1);
      expect(bridge.calls[0].op).toBe("extract_turn");
      expect(bridge.calls[0].args).toEqual({
        user_text: "Always validate migrations before running them.",
        source_key: "turn-1",
      });

      const okNoKey = ctrl.onUserMessage(
        { harnessSessionId: "sid-1", cwd: "/tmp/corvus" },
        "Prompt without an explicit source key value.",
        undefined,
        { cwd: "/tmp/corvus" },
      );
      expect(okNoKey).toBe(true);
      expect(bridge.calls[1].args).toEqual({
        user_text: "Prompt without an explicit source key value.",
      });
      await Promise.resolve();
    });

    test("deduplicates per session and evicts oldest seen key after 256 entries", () => {
      const bridge = new InMemoryBridge();
      const ctrl = new AutoCaptureController(bridge, { enabled: true });
      const s1 = { harnessSessionId: "sid-1" };
      const s2 = { harnessSessionId: "sid-2" };

      expect(ctrl.onUserMessage(s1, "Durable preference number zero.", "k-0", {})).toBe(true);
      expect(ctrl.onUserMessage(s1, "Durable preference number zero.", "k-0", {})).toBe(false);
      // Same source_key on a distinct session is not deduplicated.
      expect(ctrl.onUserMessage(s2, "Durable preference number zero.", "k-0", {})).toBe(true);

      // Push 255 more unique keys so seenTurnKeys reaches capacity (256) and evicts s1:k-0.
      for (let i = 1; i <= 255; i += 1) {
        expect(ctrl.onUserMessage(s1, `Durable preference number ${i}.`, `k-${i}`, {})).toBe(true);
      }
      // s1:k-0 was evicted on entry #257 (s1:k-0 + s2:k-0 + 255 = 257 entries total).
      expect(ctrl.onUserMessage(s1, "Durable preference number zero.", "k-0", {})).toBe(true);
    });
  });

  describe("onCompacting", () => {
    test("extracts compaction summary across payload fallbacks", () => {
      const cases = [
        {
          label: "preparation previousSummary, messagesToSummarize, and turnPrefixMessages",
          payload: {
            preparation: {
              previousSummary: "Prior architecture decisions.",
              messagesToSummarize: [
                { role: "system", content: "ignored system prompt" },
                { role: "user", content: "Keep capture hooks synchronous." },
              ],
              turnPrefixMessages: [
                { role: "assistant", content: "Confirmed, returning undefined." },
              ],
            },
          } as OmpHookPayload,
          expectedSubstrings: [
            "Prior architecture decisions.",
            "[user]: Keep capture hooks synchronous.",
            "[assistant]: Confirmed, returning undefined.",
          ],
          forbiddenSubstrings: ["ignored system prompt"],
        },
        {
          label: "payload.messages fallback",
          payload: {
            messages: [
              { role: "toolResult", content: "ignored tool output" },
              { role: "user", content: "Use Bun test fixtures for cleanup." },
              { role: "assistant", content: "Will use test.extend fixtures." },
            ],
          } as OmpHookPayload,
          expectedSubstrings: [
            "[user]: Use Bun test fixtures for cleanup.",
            "[assistant]: Will use test.extend fixtures.",
          ],
          forbiddenSubstrings: ["ignored tool output"],
        },
        {
          label: "payload.branchEntries fallback",
          payload: {
            branchEntries: [
              { type: "custom", id: "c-1" },
              {
                type: "message",
                id: "m-1",
                message: { role: "user", content: "Branch entry preference text." },
              },
            ],
          } as OmpHookPayload,
          expectedSubstrings: ["[user]: Branch entry preference text."],
          forbiddenSubstrings: [],
        },
        {
          label: "compactionEntry.summary fallback",
          payload: {
            compactionEntry: {
              summary: "Full compaction summary text here.",
              shortSummary: "Short summary ignored when summary exists.",
            },
          } as OmpHookPayload,
          expectedSubstrings: ["Full compaction summary text here."],
          forbiddenSubstrings: ["Short summary ignored"],
        },
        {
          label: "compactionEntry.shortSummary fallback",
          payload: {
            compactionEntry: {
              shortSummary: "Short compaction fallback summary.",
            },
          } as OmpHookPayload,
          expectedSubstrings: ["Short compaction fallback summary."],
          forbiddenSubstrings: [],
        },
      ];

      for (const { label, payload, expectedSubstrings, forbiddenSubstrings } of cases) {
        const bridge = new InMemoryBridge();
        const ctrl = new AutoCaptureController(bridge, { enabled: true });
        const sm = new FakeSessionManager("sid-compact-src", {
          entries: [{ type: "message", id: "leaf-1", message: { role: "user", content: "hi" } }],
        });
        const ctx: OmpContext = { cwd: "/tmp/corvus", sessionManager: sm };

        expect(ctrl.onCompacting("session_before_compact", payload, ctx), label).toBe(true);
        expect(bridge.calls, label).toHaveLength(1);
        const summary = String(bridge.calls[0].args.summary);
        for (const sub of expectedSubstrings) {
          expect(summary, label).toContain(sub);
        }
        for (const sub of forbiddenSubstrings) {
          expect(summary, label).not.toContain(sub);
        }
      }
    });

    test("truncates compaction summaries at 8000 characters", () => {
      const bridge = new InMemoryBridge();
      const ctrl = new AutoCaptureController(bridge, { enabled: true });
      const ctx: OmpContext = {
        cwd: "/tmp/corvus",
        sessionManager: new FakeSessionManager("sid-trunc"),
      };

      const oversized = "A".repeat(9_500);
      expect(
        ctrl.onCompacting(
          "session_before_compact",
          { compactionEntry: { summary: oversized } },
          ctx,
        ),
      ).toBe(true);
      expect(String(bridge.calls[0].args.summary)).toHaveLength(8000);
    });

    test("falls back to payload.sessionId and skips missing session or short summary", () => {
      const bridge = new InMemoryBridge();
      const ctrl = new AutoCaptureController(bridge, { enabled: true });

      // Missing both sessionManager and payload.sessionId -> skipped.
      expect(
        ctrl.onCompacting(
          "session.compacting",
          { compactionEntry: { summary: "Long enough summary text here." } },
          { cwd: "/tmp/corvus" },
        ),
      ).toBe(false);

      // Summary shorter than minimum -> skipped.
      expect(
        ctrl.onCompacting(
          "session.compacting",
          { sessionId: "sid-fallback", compactionEntry: { summary: "too short" } },
          { cwd: "/tmp/corvus" },
        ),
      ).toBe(false);

      // Valid payload.sessionId without leafId uses 64-char prefix for deduplication.
      const summaryText = "Fallback session summary with enough characters for extraction.";
      expect(
        ctrl.onCompacting(
          "session.compacting",
          { sessionId: "  sid-fallback  ", compactionEntry: { summary: summaryText } },
          { cwd: "/tmp/corvus" },
        ),
      ).toBe(true);
      expect(bridge.calls).toHaveLength(1);
      expect(bridge.calls[0].session.harnessSessionId).toBe("sid-fallback");
      expect(bridge.calls[0].args.source_key).toBe(`compact:${summaryText.slice(0, 64)}`);

      // Repeated compaction with identical prefix is deduplicated.
      expect(
        ctrl.onCompacting(
          "session_before_compact",
          { sessionId: "sid-fallback", compactionEntry: { summary: summaryText } },
          { cwd: "/tmp/corvus" },
        ),
      ).toBe(false);
      expect(bridge.calls).toHaveLength(1);
    });
  });
});
