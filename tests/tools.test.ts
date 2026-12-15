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
import type { OmpContext, OmpToolDefinition, OmpToolResult } from "../src/extension/omp.ts";
import { MEMORY_TOOL_NAMES } from "../src/extension/tools.ts";
import { FakePi, FakeSessionManager } from "./helpers/fake-omp.ts";
import { InMemoryBridge } from "./helpers/in-memory-bridge.ts";

const EXPECTED_TOOL_ORDER = [
  "memory_search",
  "memory_inspect",
  "memory_write",
  "memory_review",
] as const;

const MEMORY_TYPES = ["fact", "preference", "decision", "procedure", "observation", "profile"];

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
  assert.equal(res.isError, expectedIsError);
  const { reason, ...rest } = res.details ?? {};
  assert.equal(typeof reason, "string");
  assert.ok(String(reason).length > 0);
  assert.deepEqual(rest, expectedWithoutReason);
}

describe("Native omp memory tools (4-tool surface)", () => {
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

  it("registers all 4 tools in canonical order with strict schemas and no approve", () => {
    const pi = new FakePi();
    // Must tolerate missing config.json and must not call pi.getAllTools() or spawn mem on load.
    corvusExtension(pi);
    assert.deepEqual(pi.actionMethodCalls, []);
    assert.deepEqual([...MEMORY_TOOL_NAMES], [...EXPECTED_TOOL_ORDER]);
    assert.deepEqual([...pi.tools.keys()], [...EXPECTED_TOOL_ORDER]);

    for (const name of EXPECTED_TOOL_ORDER) {
      const tool = mustTool(pi, name);
      assert.equal(tool.parameters.type, "object", `${name} must declare object parameters`);
      assert.equal(
        tool.parameters.additionalProperties,
        false,
        `${name} must disallow additionalProperties`,
      );
      assert.equal(tool.promptSnippet, undefined, `${name} must not set promptSnippet`);
      assert.equal(tool.promptGuidelines, undefined, `${name} must not set promptGuidelines`);
    }

    const expectedRequired: Record<(typeof EXPECTED_TOOL_ORDER)[number], string[] | undefined> = {
      memory_search: undefined,
      memory_inspect: undefined,
      memory_write: undefined,
      memory_review: ["action", "memory_id", "reason"],
    };
    for (const [name, required] of Object.entries(expectedRequired)) {
      assert.deepEqual(mustTool(pi, name).parameters.required, required, `required for ${name}`);
    }

    const search = mustTool(pi, "memory_search");
    assert.match(search.description, /\[\[mem:<id>\]\]/);
    assert.match(search.description, /structured lesson claims/);
    const searchProps = schemaProps(search);
    assert.deepEqual(intBounds(searchProps.limit), [1, 50, 8]);
    assert.deepEqual(intBounds(searchProps.max_chars), [200, 16000, 6000]);
    assert.deepEqual((searchProps.types.items as Record<string, unknown>).enum, MEMORY_TYPES);

    const inspectProps = schemaProps(mustTool(pi, "memory_inspect"));
    assert.deepEqual(
      {
        before: intBounds(inspectProps.before),
        after: intBounds(inspectProps.after),
        first: intBounds(inspectProps.first),
        last: intBounds(inspectProps.last),
        hops: intBounds(inspectProps.hops),
        limit: intBounds(inspectProps.limit),
        max_events: intBounds(inspectProps.max_events),
        max_chars: intBounds(inspectProps.max_chars),
      },
      {
        before: [0, 10, 2],
        after: [0, 10, 2],
        first: [0, 10, 3],
        last: [0, 10, 3],
        hops: [1, 3, 1],
        limit: [1, 100, 25],
        max_events: [1, 25, 8],
        max_chars: [200, 16000, 6000],
      },
    );

    const writeProps = schemaProps(mustTool(pi, "memory_write"));
    assert.deepEqual(writeProps.type.enum, MEMORY_TYPES);
    assert.equal((writeProps.relation as Record<string, unknown>).additionalProperties, false);
    assert.equal(
      ((writeProps.items as Record<string, unknown>).items as Record<string, unknown>)
        .additionalProperties,
      false,
    );

    const reviewProps = schemaProps(mustTool(pi, "memory_review"));
    assert.deepEqual(reviewProps.action.enum, [
      "retire",
      "quarantine",
      "confirm",
      "flag_contradiction",
    ]);
    assert.equal((reviewProps.action.enum as string[]).includes("approve"), false);
  });

  it("applies memory_search defaults, clamping, optional filters, and records citations", async () => {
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
    const { runtime, pi } = setupTools({ config: { mem: "mem" }, bridge });
    const ctx: OmpContext = {
      cwd: "/tmp/corvus",
      sessionManager: new FakeSessionManager("sid-search"),
    };

    // Empty query browse with defaults
    const res1 = await execTool(pi, "memory_search", {}, ctx);
    assert.equal(res1.isError, false);
    assert.deepEqual(bridge.calls[0].args, {
      query: "",
      limit: 8,
      include_events: true,
      include_graph: true,
      include_tools: false,
      max_chars: 6000,
    });

    // Citations recorded automatically from memory_search result
    assert.deepEqual(runtime.citations.resolveTag("sid-search", "mem", "aaaa1111"), {
      kind: "mem",
      fullId: memUuid,
      retrievalId: retId,
    });
    assert.deepEqual(runtime.citations.resolveTag("sid-search", "mem", "bbbb2222"), {
      kind: "mem",
      fullId: graphUuid,
      retrievalId: retId,
    });
    assert.deepEqual(runtime.citations.resolveTag("sid-search", "ev", "cccc3333"), {
      kind: "ev",
      fullId: evUuid,
      retrievalId: retId,
    });

    // Clamping and optional parameters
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
    assert.deepEqual(bridge.calls[1].args, {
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

  it("supports all 5 memory_inspect modes, clamping, unclamped neighbor bounds, and citation tracking", async () => {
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
    const { runtime, pi } = setupTools({ config: { mem: "mem" }, bridge });
    const ctx: OmpContext = {
      cwd: "/tmp/corvus",
      sessionManager: new FakeSessionManager("sid-inspect"),
    };

    // 1. memory_id mode + clamping + citations
    await execTool(
      pi,
      "memory_inspect",
      { memory_id: memId, include_tools: true, max_events: 99, max_chars: 99999 },
      ctx,
    );
    assert.deepEqual(bridge.calls[0].args, {
      memory_id: memId,
      include_tools: true,
      max_events: 25,
      max_chars: 16000,
    });
    assert.deepEqual(runtime.citations.resolveTag("sid-inspect", "ev", "dede1111"), {
      kind: "ev",
      fullId: linkedEv,
      retrievalId: retId,
    });

    // 2. event_id mode passes before/after unclamped for Python validation
    await execTool(pi, "memory_inspect", { event_id: linkedEv, before: -1, after: 40 }, ctx);
    assert.deepEqual(bridge.calls[1].args, {
      event_id: linkedEv,
      include_tools: false,
      before: -1,
      after: 40,
    });

    // 3. session_id mode passes first/last unclamped
    await execTool(pi, "memory_inspect", { session_id: "sess-1", first: 0, last: 20 }, ctx);
    assert.deepEqual(bridge.calls[2].args, {
      session_id: "sess-1",
      include_tools: false,
      first: 0,
      last: 20,
    });

    // 4. entity mode clamps hops (1..3) and limit (1..100)
    await execTool(
      pi,
      "memory_inspect",
      { entity: "corvus", hops: 9, limit: 0, scopes: ["corvus"], types: ["fact"] },
      ctx,
    );
    assert.deepEqual(bridge.calls[3].args, {
      entity: "corvus",
      scopes: ["corvus"],
      include_tools: false,
      hops: 3,
      limit: 1,
      types: ["fact"],
    });

    // 5. status / empty args mode
    await execTool(pi, "memory_inspect", { status: true }, ctx);
    assert.deepEqual(bridge.calls[4].args, { status: true, include_tools: false });
  });

  it("supports memory_write single content, relation triple, and batch items with unclamped scores", async () => {
    const bridge = new InMemoryBridge({
      handlers: {
        memory_write: () => ({ ok: true, result: { status: "active", memory_id: "m-1" } }),
      },
    });
    const { pi } = setupTools({ config: { mem: "mem" }, bridge });
    const ctx: OmpContext = {
      cwd: "/tmp/corvus",
      sessionManager: new FakeSessionManager("sid-write"),
    };

    // Single memory write (scores passed unclamped for Python validation)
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
    assert.deepEqual(bridge.calls[0].args, {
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

    // Relation write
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
    assert.deepEqual(bridge.calls[1].args, {
      relation: {
        subject: "corvus",
        predicate: "talks to",
        object: "mem bridge",
        subject_type: "SERVICE",
        object_type: "SERVICE",
      },
      trust_level: "user",
    });

    // Batch write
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
    assert.deepEqual(bridge.calls[2].args, {
      items: [
        { content: "Fact A", type: "fact" },
        { relation: { subject: "A", predicate: "uses", object: "B" } },
      ],
    });
  });

  it("rejects memory_review(action='approve') without calling bridge and forwards valid actions to review op", async () => {
    const bridge = new InMemoryBridge({
      handlers: {
        review: ({ args }) => ({
          ok: true,
          result: { action: args.action, memory_id: args.memory_id, status: "retired" },
        }),
      },
    });
    const { pi } = setupTools({ config: { mem: "mem" }, bridge });
    const ctx: OmpContext = {
      cwd: "/tmp/corvus",
      sessionManager: new FakeSessionManager("sid-review"),
    };

    for (const action of ["approve", "APPROVE", " Approve "]) {
      const blocked = await execTool(
        pi,
        "memory_review",
        { action, memory_id: "mem-1", reason: "attempt" },
        ctx,
      );
      assert.equal(blocked.isError, true);
      assert.equal(blocked.details?.error, "validation_error");
      assert.match(String(blocked.details?.message), /mem review/);
    }
    assert.equal(bridge.calls.length, 0);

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
    assert.equal(okRes.isError, false);
    assert.equal(bridge.calls.length, 1);
    assert.equal(bridge.calls[0].op, "review");
    assert.deepEqual(bridge.calls[0].args, {
      action: "flag_contradiction",
      memory_id: "mem-1",
      reason: "conflicts with new policy",
      related_memory_id: "mem-2",
    });
  });

  it("tracks active sessionId and cwd across switches for all 4 tools", async () => {
    const bridge = new InMemoryBridge({
      handlers: {
        memory_search: () => ({ ok: true, result: { degraded: false, memories: [] } }),
        memory_inspect: () => ({ ok: true, result: { reachable: true } }),
        memory_write: () => ({ ok: true, result: { status: "active" } }),
        review: () => ({ ok: true, result: { status: "retired" } }),
      },
    });
    const { pi } = setupTools({ config: { mem: "mem" }, bridge });

    const sm1 = new FakeSessionManager("sid-a");
    const ctx1: OmpContext = { cwd: "/work/alpha", sessionManager: sm1 };
    const sm2 = new FakeSessionManager("sid-b");
    const ctx2: OmpContext = { cwd: "/work/beta", sessionManager: sm2 };

    await execTool(pi, "memory_search", { query: "q" }, ctx1);
    await execTool(pi, "memory_inspect", { status: true }, ctx2);
    await execTool(pi, "memory_write", { content: "x" }, ctx1);
    await execTool(pi, "memory_review", { action: "retire", memory_id: "m1", reason: "old" }, ctx2);

    assert.deepEqual(
      bridge.calls.map((c) => [c.op, c.session]),
      [
        ["memory_search", { harnessSessionId: "sid-a", cwd: "/work/alpha", project: "alpha" }],
        ["memory_inspect", { harnessSessionId: "sid-b", cwd: "/work/beta", project: "beta" }],
        ["memory_write", { harnessSessionId: "sid-a", cwd: "/work/alpha", project: "alpha" }],
        ["review", { harnessSessionId: "sid-b", cwd: "/work/beta", project: "beta" }],
      ],
    );
  });

  it("surfaces degraded, spooled, validation_error, and unknown_op responses cleanly", async () => {
    const bridge = new InMemoryBridge({
      handlers: {
        memory_search: () => ({
          ok: true,
          result: { degraded: true, reason: "server offline", memories: [], graph: [], events: [] },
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
    const { pi } = setupTools({ config: { mem: "mem" }, bridge });
    const ctx: OmpContext = {
      cwd: "/tmp/corvus",
      sessionManager: new FakeSessionManager("sid-err"),
    };

    const s = await execTool(pi, "memory_search", { query: "test" }, ctx);
    assert.equal(s.isError, false);
    assert.equal(s.details?.degraded, true);

    const w = await execTool(pi, "memory_write", { content: "note" }, ctx);
    assert.equal(w.isError, false);
    assert.equal(w.details?.queued, true);

    const i = await execTool(pi, "memory_inspect", { entity: "foo" }, ctx);
    assert.equal(i.isError, true);
    assert.equal(i.details?.error, "unknown_op");

    const r = await execTool(
      pi,
      "memory_review",
      { action: "retire", memory_id: "bad", reason: "old" },
      ctx,
    );
    assert.equal(r.isError, true);
    assert.equal(r.details?.error, "validation_error");
  });

  it("degrades all 4 tools on missing mem binary and notifies UI strictly once", async () => {
    const uiNotices: Array<{ msg: string; level?: string }> = [];
    const missingBin = join(tempDir, "definitely-missing-mem");
    const { pi } = setupTools({ config: { mem: missingBin } });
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
    assert.equal(writeRes.isError, true);
    assert.equal(writeRes.details?.queued, false);

    const reviewRes = await execTool(
      pi,
      "memory_review",
      { action: "retire", memory_id: "m1", reason: "old" },
      ctx,
    );
    assert.equal(reviewRes.isError, true);

    assert.equal(uiNotices.length, 1);
    assert.equal(uiNotices[0].level, "warning");
  });

  it("forwards toolTimeoutMs and AbortSignal, refuses missing sessionId, and degrades on malformed config.json", async () => {
    const bridge = new InMemoryBridge({
      handlers: {
        memory_search: () => ({
          ok: false,
          error: { code: "bridge_timeout", message: "timed out" },
          transportFailure: true,
        }),
      },
    });
    const { pi } = setupTools({ config: { mem: "mem", toolTimeoutMs: 3210 }, bridge });
    const ctx: OmpContext = {
      cwd: "/tmp/corvus",
      sessionManager: new FakeSessionManager("sid-opts"),
    };
    const ac = new AbortController();
    const timeoutRes = await execTool(pi, "memory_search", { query: "q" }, ctx, ac.signal);
    assert.equal(timeoutRes.isError, false);
    assert.equal(timeoutRes.details?.degraded, true);
    assert.equal(bridge.calls[0].options.timeoutMs, 3210);
    assert.equal(bridge.calls[0].options.signal, ac.signal);

    // Missing sessionId refused without calling bridge for every tool
    const noSidCtx: OmpContext = { cwd: "/tmp/corvus" };
    for (const [name, params] of [
      ["memory_search", { query: "q" }],
      ["memory_inspect", { status: true }],
      ["memory_write", { content: "c" }],
      ["memory_review", { action: "retire", memory_id: "m1", reason: "r" }],
    ] as const) {
      const res = await execTool(pi, name, params, noSidCtx);
      assert.equal(res.isError, true);
      assert.equal(res.details?.error, "missing_session");
    }
    assert.equal(bridge.calls.length, 1);

    // Malformed config.json disables bridge cleanly
    const badCfg = join(tempDir, "bad.json");
    writeFileSync(badCfg, "{bad");
    const warnings: string[] = [];
    const { pi: badPi } = setupTools({ configPath: badCfg, report: (m) => warnings.push(m) });
    assert.equal(warnings.length, 1);
    const badSearch = await execTool(badPi, "memory_search", { query: "q" }, ctx);
    assert.equal(badSearch.isError, false);
    assert.equal(badSearch.details?.degraded, true);
    const badStatus = await execTool(badPi, "memory_inspect", {}, ctx);
    assert.equal(badStatus.isError, false);
    assert.equal(badStatus.details?.reachable, false);
  });
});
