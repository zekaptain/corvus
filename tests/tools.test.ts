import { describe, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import corvusExtension, {
  type CaptureRuntime,
  type ExtensionOptions,
  createRuntime,
} from "../src/extension/index.ts";
import type { OmpContext, OmpToolDefinition, OmpToolResult } from "../src/extension/omp.ts";
import { MEMORY_TOOL_NAMES } from "../src/extension/tools.ts";
import { FakePi, FakeSessionManager } from "./helpers/fake-omp.ts";
import { type CleanupRegistry, mustDefine, test } from "./helpers/fixtures.ts";
import { InMemoryBridge } from "./helpers/in-memory-bridge.ts";

const EXPECTED_TOOL_ORDER = [
  "memory_search",
  "memory_inspect",
  "memory_write",
  "memory_review",
] as const;

const MEMORY_TYPES = ["fact", "preference", "decision", "procedure", "observation", "profile"];

function mustTool(pi: FakePi, name: string): OmpToolDefinition {
  return mustDefine(pi.tools.get(name), `tool ${name}`);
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

function schemaProps(tool: OmpToolDefinition): Record<string, Record<string, unknown>> {
  return tool.parameters.properties as Record<string, Record<string, unknown>>;
}

function intBounds(prop: Record<string, unknown>): [unknown, unknown, unknown] {
  return [prop.minimum, prop.maximum, prop.default];
}

function assertDegradedPayload(
  res: OmpToolResult,
  expectedWithoutReason: Record<string, unknown>,
  expectedIsError = false,
): void {
  expect(res.isError).toBe(expectedIsError);
  const { reason, ...rest } = res.details ?? {};
  expect(typeof reason).toBe("string");
  expect(String(reason).length).toBeGreaterThan(0);
  expect(rest).toEqual(expectedWithoutReason);
}

function setupTools(
  cleanup: CleanupRegistry,
  options: ExtensionOptions,
): { runtime: CaptureRuntime; pi: FakePi } {
  const runtime = cleanup.track(createRuntime(options), (rt) => rt.closeNow());
  const pi = new FakePi();
  runtime.attach(pi);
  return { runtime, pi };
}

describe("Native omp memory tools", () => {
  describe("registration and schemas", () => {
    test("registers 4 tools in canonical order without load side effects", () => {
      const pi = new FakePi();
      corvusExtension(pi);
      expect(pi.actionMethodCalls).toEqual([]);
      expect([...MEMORY_TOOL_NAMES]).toEqual([...EXPECTED_TOOL_ORDER]);
      expect([...pi.tools.keys()]).toEqual([...EXPECTED_TOOL_ORDER]);
    });

    test("declares strict schemas for all 4 memory tools", () => {
      const pi = new FakePi();
      corvusExtension(pi);
      for (const { name, required } of [
        { name: "memory_search", required: undefined },
        { name: "memory_inspect", required: undefined },
        { name: "memory_write", required: undefined },
        { name: "memory_review", required: ["action", "memory_id", "reason"] },
      ]) {
        const tool = mustTool(pi, name);
        expect(tool.parameters.type, name).toBe("object");
        expect(tool.parameters.additionalProperties, name).toBe(false);
        expect(tool.promptSnippet, name).toBeUndefined();
        expect(tool.promptGuidelines, name).toBeUndefined();
        expect(tool.parameters.required, name).toEqual(required);
      }
    });

    test("defines expected bounds and disallows approve action", () => {
      const pi = new FakePi();
      corvusExtension(pi);

      const search = mustTool(pi, "memory_search");
      expect(search.description).toMatch(/\[\[mem:<id>\]\]/);
      expect(search.description).toMatch(/structured lesson claims/);
      const searchProps = schemaProps(search);
      expect(intBounds(searchProps.limit)).toEqual([1, 50, 8]);
      expect(intBounds(searchProps.max_chars)).toEqual([200, 16000, 6000]);
      expect((searchProps.types.items as Record<string, unknown>).enum).toEqual(MEMORY_TYPES);

      const inspectProps = schemaProps(mustTool(pi, "memory_inspect"));
      expect({
        before: intBounds(inspectProps.before),
        after: intBounds(inspectProps.after),
        first: intBounds(inspectProps.first),
        last: intBounds(inspectProps.last),
        hops: intBounds(inspectProps.hops),
        limit: intBounds(inspectProps.limit),
        max_events: intBounds(inspectProps.max_events),
        max_chars: intBounds(inspectProps.max_chars),
      }).toEqual({
        before: [0, 10, 2],
        after: [0, 10, 2],
        first: [0, 10, 3],
        last: [0, 10, 3],
        hops: [1, 3, 1],
        limit: [1, 100, 25],
        max_events: [1, 25, 8],
        max_chars: [200, 16000, 6000],
      });

      const writeProps = schemaProps(mustTool(pi, "memory_write"));
      expect(writeProps.type.enum).toEqual(MEMORY_TYPES);
      expect((writeProps.relation as Record<string, unknown>).additionalProperties).toBe(false);
      expect(
        ((writeProps.items as Record<string, unknown>).items as Record<string, unknown>)
          .additionalProperties,
      ).toBe(false);

      const reviewProps = schemaProps(mustTool(pi, "memory_review"));
      expect(reviewProps.action.enum).toEqual([
        "retire",
        "quarantine",
        "confirm",
        "flag_contradiction",
      ]);
      expect(reviewProps.action.enum as string[]).not.toContain("approve");
    });
  });

  describe("tool operations", () => {
    test("applies memory_search defaults, clamping, and citations", async ({ cleanup }) => {
      const memUuid = "aaaa1111-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      const graphUuid = "bbbb2222-cccc-4ddd-8eee-ffffffffffff";
      const evUuid = "cccc3333-dddd-4eee-8fff-111111111111";
      const retId = "99999999-8888-4777-8666-555555555555";

      const bridge = new InMemoryBridge({
        handlers: {
          memory_search: () => ({
            ok: true,
            result: {
              degraded: false,
              retrieval_id: retId,
              request_event_id: "evt-1",
              strategy: "omni_recall_v1",
              memories: [
                { memory_id: memUuid, content: "Use bun test", scope: "corvus", type: "fact" },
              ],
              graph: [{ memory_id: graphUuid, triple: "corvus -> uses -> bun" }],
              events: [{ event_id: evUuid, content: "We switched to bun test" }],
              returned_memories: 1,
              returned_graph: 1,
              returned_events: 1,
              truncated: false,
            },
          }),
        },
      });
      const { runtime, pi } = setupTools(cleanup, { config: { mem: "mem" }, bridge });
      const ctx: OmpContext = {
        cwd: "/tmp/corvus",
        sessionManager: new FakeSessionManager("sid-search"),
      };

      const res1 = await execTool(pi, "memory_search", {}, ctx);
      expect(res1.isError).toBe(false);
      expect(bridge.calls[0].args).toEqual({
        query: "",
        limit: 8,
        include_events: true,
        include_graph: true,
        include_tools: false,
        max_chars: 6000,
      });

      expect(runtime.citations.resolveTag("sid-search", "mem", "aaaa1111")).toEqual({
        kind: "mem",
        fullId: memUuid,
        retrievalId: retId,
      });
      expect(runtime.citations.resolveTag("sid-search", "mem", "bbbb2222")).toEqual({
        kind: "mem",
        fullId: graphUuid,
        retrievalId: retId,
      });
      expect(runtime.citations.resolveTag("sid-search", "ev", "cccc3333")).toEqual({
        kind: "ev",
        fullId: evUuid,
        retrievalId: retId,
      });

      await execTool(
        pi,
        "memory_search",
        {
          query: "NDJSON bridge",
          scopes: ["corvus", "global"],
          types: ["decision", "fact"],
          limit: 999,
          include_events: false,
          include_graph: false,
          include_tools: true,
          since: "2026-01-01T00:00:00Z",
          max_chars: 50,
        },
        ctx,
      );
      expect(bridge.calls[1].args).toEqual({
        query: "NDJSON bridge",
        scopes: ["corvus", "global"],
        types: ["decision", "fact"],
        limit: 50,
        include_events: false,
        include_graph: false,
        include_tools: true,
        since: "2026-01-01T00:00:00Z",
        max_chars: 200,
      });
    });

    test("supports all 5 memory_inspect modes and citation tracking", async ({ cleanup }) => {
      const retId = "12121212-3434-4565-8787-909090909090";
      const linkedEv = "dede1111-2222-4333-8444-555555555555";
      const memId = "abab1111-2222-4333-8444-555555555555";
      const bridge = new InMemoryBridge({
        handlers: {
          memory_inspect: ({ args }) => {
            if (args.memory_id) {
              return {
                ok: true,
                result: {
                  degraded: false,
                  mode: "memory_sources",
                  retrieval_id: retId,
                  memory_id: args.memory_id,
                  events: [{ event_id: linkedEv, content: "source event" }],
                  found: true,
                },
              };
            }
            return { ok: true, result: { ok: true, mode: "ok" } };
          },
        },
      });
      const { runtime, pi } = setupTools(cleanup, { config: { mem: "mem" }, bridge });
      const ctx: OmpContext = {
        cwd: "/tmp/corvus",
        sessionManager: new FakeSessionManager("sid-inspect"),
      };

      await execTool(
        pi,
        "memory_inspect",
        { memory_id: memId, include_tools: true, max_events: 99, max_chars: 99999 },
        ctx,
      );
      expect(bridge.calls[0].args).toEqual({
        memory_id: memId,
        include_tools: true,
        max_events: 25,
        max_chars: 16000,
      });
      expect(runtime.citations.resolveTag("sid-inspect", "ev", "dede1111")).toEqual({
        kind: "ev",
        fullId: linkedEv,
        retrievalId: retId,
      });

      await execTool(pi, "memory_inspect", { event_id: linkedEv, before: -1, after: 40 }, ctx);
      expect(bridge.calls[1].args).toEqual({
        event_id: linkedEv,
        include_tools: false,
        before: -1,
        after: 40,
      });

      await execTool(pi, "memory_inspect", { session_id: "sess-1", first: 0, last: 20 }, ctx);
      expect(bridge.calls[2].args).toEqual({
        session_id: "sess-1",
        include_tools: false,
        first: 0,
        last: 20,
      });

      await execTool(
        pi,
        "memory_inspect",
        { entity: "corvus", hops: 9, limit: 0, scopes: ["corvus"], types: ["fact"] },
        ctx,
      );
      expect(bridge.calls[3].args).toEqual({
        entity: "corvus",
        scopes: ["corvus"],
        include_tools: false,
        hops: 3,
        limit: 1,
        types: ["fact"],
      });

      await execTool(pi, "memory_inspect", { status: true }, ctx);
      expect(bridge.calls[4].args).toEqual({ status: true, include_tools: false });
    });

    test("supports memory_write single, relation, and batch items", async ({ cleanup }) => {
      const bridge = new InMemoryBridge({
        handlers: {
          memory_write: () => ({ ok: true, result: { status: "active", memory_id: "m-1" } }),
        },
      });
      const { pi } = setupTools(cleanup, { config: { mem: "mem" }, bridge });
      const ctx: OmpContext = {
        cwd: "/tmp/corvus",
        sessionManager: new FakeSessionManager("sid-write"),
      };

      await execTool(
        pi,
        "memory_write",
        {
          content: "Prefer Bun for corvus tests",
          type: "preference",
          scope: "corvus",
          key: "test-runner",
          confidence: 1.5,
          importance: -0.2,
          trust_level: "user",
          supersedes: "old-id",
          source_event_ids: ["ev-1"],
          valid_from: "2026-01-01T00:00:00Z",
          expires_at: "2027-01-01T00:00:00Z",
          valid_to: "2027-01-01T00:00:00Z",
        },
        ctx,
      );
      expect(bridge.calls[0].args).toEqual({
        content: "Prefer Bun for corvus tests",
        type: "preference",
        scope: "corvus",
        key: "test-runner",
        confidence: 1.5,
        importance: -0.2,
        trust_level: "user",
        supersedes: "old-id",
        source_event_ids: ["ev-1"],
        valid_from: "2026-01-01T00:00:00Z",
        expires_at: "2027-01-01T00:00:00Z",
        valid_to: "2027-01-01T00:00:00Z",
      });

      await execTool(
        pi,
        "memory_write",
        {
          relation: {
            subject: "corvus",
            predicate: "talks to",
            object: "mem bridge",
            subject_type: "SERVICE",
            object_type: "SERVICE",
          },
          trust_level: "user",
        },
        ctx,
      );
      expect(bridge.calls[1].args).toEqual({
        relation: {
          subject: "corvus",
          predicate: "talks to",
          object: "mem bridge",
          subject_type: "SERVICE",
          object_type: "SERVICE",
        },
        trust_level: "user",
      });

      await execTool(
        pi,
        "memory_write",
        {
          items: [
            { content: "Fact A", type: "fact" },
            { relation: { subject: "A", predicate: "uses", object: "B" } },
          ],
        },
        ctx,
      );
      expect(bridge.calls[2].args).toEqual({
        items: [
          { content: "Fact A", type: "fact" },
          { relation: { subject: "A", predicate: "uses", object: "B" } },
        ],
      });
    });

    test.for([{ action: "approve" }, { action: "APPROVE" }, { action: " Approve " }])(
      "blocks memory_review action '$action' without calling bridge",
      async (row, { cleanup }) => {
        const bridge = new InMemoryBridge({});
        const { pi } = setupTools(cleanup, { config: { mem: "mem" }, bridge });
        const ctx: OmpContext = {
          cwd: "/tmp/corvus",
          sessionManager: new FakeSessionManager("sid-review"),
        };

        const blocked = await execTool(
          pi,
          "memory_review",
          { action: row.action, memory_id: "mem-1", reason: "attempt" },
          ctx,
        );
        expect(blocked.isError).toBe(true);
        expect(blocked.details?.error).toBe("validation_error");
        expect(String(blocked.details?.message)).toMatch(/mem review/);
        expect(bridge.calls).toHaveLength(0);
      },
    );

    test("forwards valid memory_review actions to review op", async ({ cleanup }) => {
      const bridge = new InMemoryBridge({
        handlers: {
          review: ({ args }) => ({
            ok: true,
            result: { action: args.action, memory_id: args.memory_id, status: "retired" },
          }),
        },
      });
      const { pi } = setupTools(cleanup, { config: { mem: "mem" }, bridge });
      const ctx: OmpContext = {
        cwd: "/tmp/corvus",
        sessionManager: new FakeSessionManager("sid-review"),
      };

      const okRes = await execTool(
        pi,
        "memory_review",
        {
          action: "flag_contradiction",
          memory_id: "mem-1",
          reason: "conflicts with new policy",
          related_memory_id: "mem-2",
        },
        ctx,
      );
      expect(okRes.isError).toBe(false);
      expect(bridge.calls).toHaveLength(1);
      expect(bridge.calls[0].op).toBe("review");
      expect(bridge.calls[0].args).toEqual({
        action: "flag_contradiction",
        memory_id: "mem-1",
        reason: "conflicts with new policy",
        related_memory_id: "mem-2",
      });
    });

    test("tracks active sessionId and cwd across switches", async ({ cleanup }) => {
      const bridge = new InMemoryBridge({
        handlers: {
          memory_search: () => ({ ok: true, result: { degraded: false, memories: [] } }),
          memory_inspect: () => ({ ok: true, result: { reachable: true } }),
          memory_write: () => ({ ok: true, result: { status: "active" } }),
          review: () => ({ ok: true, result: { status: "retired" } }),
        },
      });
      const { pi } = setupTools(cleanup, { config: { mem: "mem" }, bridge });

      const ctx1: OmpContext = {
        cwd: "/work/alpha",
        sessionManager: new FakeSessionManager("sid-a"),
      };
      const ctx2: OmpContext = {
        cwd: "/work/beta",
        sessionManager: new FakeSessionManager("sid-b"),
      };

      await execTool(pi, "memory_search", { query: "q" }, ctx1);
      await execTool(pi, "memory_inspect", { status: true }, ctx2);
      await execTool(pi, "memory_write", { content: "x" }, ctx1);
      await execTool(
        pi,
        "memory_review",
        { action: "retire", memory_id: "m1", reason: "old" },
        ctx2,
      );

      expect(bridge.calls.map((c) => [c.op, c.session])).toEqual([
        ["memory_search", { harnessSessionId: "sid-a", cwd: "/work/alpha", project: "alpha" }],
        ["memory_inspect", { harnessSessionId: "sid-b", cwd: "/work/beta", project: "beta" }],
        ["memory_write", { harnessSessionId: "sid-a", cwd: "/work/alpha", project: "alpha" }],
        ["review", { harnessSessionId: "sid-b", cwd: "/work/beta", project: "beta" }],
      ]);
    });
  });

  describe("degradation and validation", () => {
    test("surfaces degraded, spooled, and error responses", async ({ cleanup }) => {
      const bridge = new InMemoryBridge({
        handlers: {
          memory_search: () => ({
            ok: true,
            result: {
              degraded: true,
              reason: "server offline",
              memories: [],
              graph: [],
              events: [],
            },
          }),
          memory_write: () => ({
            ok: true,
            result: { queued: true, spooled: true },
          }),
          memory_inspect: () => ({
            ok: false,
            error: { code: "unknown_op", message: "unknown op: memory_inspect" },
            transportFailure: false,
          }),
          review: () => ({
            ok: false,
            error: { code: "validation_error", message: "bad memory_id" },
            transportFailure: false,
          }),
        },
      });
      const { pi } = setupTools(cleanup, { config: { mem: "mem" }, bridge });
      const ctx: OmpContext = {
        cwd: "/tmp/corvus",
        sessionManager: new FakeSessionManager("sid-err"),
      };

      const s = await execTool(pi, "memory_search", { query: "test" }, ctx);
      expect(s.isError).toBe(false);
      expect(s.details?.degraded).toBe(true);

      const w = await execTool(pi, "memory_write", { content: "note" }, ctx);
      expect(w.isError).toBe(false);
      expect(w.details?.queued).toBe(true);

      const i = await execTool(pi, "memory_inspect", { entity: "foo" }, ctx);
      expect(i.isError).toBe(true);
      expect(i.details?.error).toBe("unknown_op");

      const r = await execTool(
        pi,
        "memory_review",
        { action: "retire", memory_id: "bad", reason: "old" },
        ctx,
      );
      expect(r.isError).toBe(true);
      expect(r.details?.error).toBe("validation_error");
    });

    test("degrades all 4 tools on missing mem and notifies once", async ({ tmpDir, cleanup }) => {
      const uiNotices: Array<{ msg: string; level?: string }> = [];
      const missingBin = join(tmpDir, "definitely-missing-mem");
      const { pi } = setupTools(cleanup, { config: { mem: missingBin } });
      const ctx: OmpContext = {
        cwd: "/tmp/corvus",
        hasUI: true,
        ui: { notify: (msg, level) => uiNotices.push({ msg, level }) },
        sessionManager: new FakeSessionManager("sid-missing-bin"),
      };

      const searchRes = await execTool(pi, "memory_search", { query: "x" }, ctx);
      assertDegradedPayload(searchRes, {
        degraded: true,
        retrieval_id: null,
        request_event_id: null,
        strategy: "omni_recall_v1",
        memories: [],
        graph: [],
        events: [],
        returned_memories: 0,
        returned_graph: 0,
        returned_events: 0,
        truncated: false,
        char_count: 0,
      });

      const statusRes = await execTool(pi, "memory_inspect", {}, ctx);
      assertDegradedPayload(statusRes, { mode: "status", reachable: false });

      const inspectEntityRes = await execTool(pi, "memory_inspect", { entity: "corvus" }, ctx);
      assertDegradedPayload(inspectEntityRes, {
        degraded: true,
        retrieval_id: null,
        request_event_id: null,
        mode: "graph",
        found: false,
        items: [],
        events: [],
        truncated: false,
      });

      const writeRes = await execTool(pi, "memory_write", { content: "x" }, ctx);
      expect(writeRes.isError).toBe(true);
      expect(writeRes.details?.queued).toBe(false);

      const reviewRes = await execTool(
        pi,
        "memory_review",
        { action: "retire", memory_id: "m1", reason: "old" },
        ctx,
      );
      expect(reviewRes.isError).toBe(true);

      expect(uiNotices).toHaveLength(1);
      expect(uiNotices[0].level).toBe("warning");
    });

    test("forwards toolTimeoutMs and AbortSignal to bridge", async ({ cleanup }) => {
      const bridge = new InMemoryBridge({
        handlers: {
          memory_search: () => ({
            ok: false,
            error: { code: "bridge_timeout", message: "timed out" },
            transportFailure: true,
          }),
        },
      });
      const { pi } = setupTools(cleanup, { config: { mem: "mem", toolTimeoutMs: 3210 }, bridge });
      const ctx: OmpContext = {
        cwd: "/tmp/corvus",
        sessionManager: new FakeSessionManager("sid-opts"),
      };
      const ac = new AbortController();
      const timeoutRes = await execTool(pi, "memory_search", { query: "q" }, ctx, ac.signal);
      expect(timeoutRes.isError).toBe(false);
      expect(timeoutRes.details?.degraded).toBe(true);
      expect(bridge.calls[0].options.timeoutMs).toBe(3210);
      expect(bridge.calls[0].options.signal).toBe(ac.signal);
    });

    test("refuses missing sessionId across all 4 tools without calling bridge", async ({
      cleanup,
    }) => {
      const bridge = new InMemoryBridge({});
      const { pi } = setupTools(cleanup, { config: { mem: "mem" }, bridge });
      for (const { name, params } of [
        { name: "memory_search", params: { query: "q" } },
        { name: "memory_inspect", params: { status: true } },
        { name: "memory_write", params: { content: "c" } },
        { name: "memory_review", params: { action: "retire", memory_id: "m1", reason: "r" } },
      ]) {
        const res = await execTool(pi, name, params, { cwd: "/tmp/corvus" });
        expect(res.isError, name).toBe(true);
        expect(res.details?.error, name).toBe("missing_session");
      }
      expect(bridge.calls).toHaveLength(0);
    });

    test("degrades cleanly when config.json is malformed", async ({ tmpDir, cleanup }) => {
      const badCfg = join(tmpDir, "bad.json");
      writeFileSync(badCfg, "{bad");
      const warnings: string[] = [];
      const { pi } = setupTools(cleanup, { configPath: badCfg, report: (m) => warnings.push(m) });
      const ctx: OmpContext = {
        cwd: "/tmp/corvus",
        sessionManager: new FakeSessionManager("sid-bad-cfg"),
      };
      expect(warnings).toHaveLength(1);

      const badSearch = await execTool(pi, "memory_search", { query: "q" }, ctx);
      expect(badSearch.isError).toBe(false);
      expect(badSearch.details?.degraded).toBe(true);

      const badStatus = await execTool(pi, "memory_inspect", {}, ctx);
      expect(badStatus.isError).toBe(false);
      expect(badStatus.details?.reachable).toBe(false);
    });
  });
});
