import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { HOOK_EVENTS, createRuntime, loadExtensionConfig } from "../src/extension/index.ts";
import {
  AGENT_ID,
  CORVUS_NATIVE_TOOLS,
  type CaptureRecord,
  OmpMapper,
  RECORD_VERSION,
  extractContentText,
  renderToolCall,
} from "../src/extension/mapper.ts";
import type {
  OmpAgentInfo,
  OmpContext,
  OmpHookPayload,
  OmpSessionEntry,
} from "../src/extension/omp.ts";
import { RecordSink, buildMemArgs } from "../src/extension/sink.ts";
import { MEMORY_TOOL_NAMES } from "../src/extension/tools.ts";
import { FakeSessionManager as BaseFakeSessionManager, FakePi } from "./helpers/fake-omp.ts";

class FakeSessionManager extends BaseFakeSessionManager {
  constructor(
    sessionId: string,
    sessionFile: string,
    entries: OmpSessionEntry[] = [
      { type: "model_change", id: "11111111", timestamp: "2026-11-25T03:00:00.000Z" },
      { type: "thinking_level_change", id: "22222222", timestamp: "2026-11-25T03:00:00.001Z" },
    ],
  ) {
    super(sessionId, { sessionFile, entries });
  }
}

function makeCtx(sm: FakeSessionManager, overrides: Partial<OmpContext> = {}): OmpContext {
  return {
    cwd: "/tmp/demo-project",
    mode: "print",
    hasUI: false,
    agent: { kind: "main", id: "Main", name: "main", depth: 0 },
    model: { provider: "ollama", id: "gemma4:26b" },
    sessionManager: sm,
    ...overrides,
  };
}

function fixedClock(startMs = Date.parse("2026-11-25T03:00:00.000Z")): () => string {
  let current = startMs;
  return () => {
    const iso = new Date(current).toISOString();
    current += 10;
    return iso;
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`condition not met within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (full.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("Architecture constraints", () => {
  it("declares zero external runtime npm dependencies and zero @oh-my-pi/* imports", () => {
    const repoRoot = resolve(import.meta.dir, "..");
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const runtimeDeps = pkg.dependencies ? Object.keys(pkg.dependencies) : [];
    assert.deepEqual(runtimeDeps, []);

    const srcFiles = collectTsFiles(join(repoRoot, "src"));
    assert.ok(srcFiles.length >= 5);
    for (const file of srcFiles) {
      const content = readFileSync(file, "utf8");
      assert.equal(/@oh-my-pi\//.test(content), false, `unexpected @oh-my-pi/* import in ${file}`);
    }

    const extFiles = collectTsFiles(join(repoRoot, "src", "extension"));
    for (const file of extFiles) {
      const content = readFileSync(file, "utf8");
      assert.equal(
        /from\s+["']\.\.\//.test(content),
        false,
        `extension file ${file} must stay self-contained without parent imports`,
      );
    }
  });
});

describe("OmpMapper — verified event mapping", () => {
  it("maps session start, prompt, tool call/result (normal, blocked, MCP), reply, compaction, outcome, and shutdown", () => {
    const mapper = new OmpMapper({ harnessVersion: "19.1.1", clock: fixedClock() });
    const sid = "01a210a3-b133-705e-b720-09908b69e115";
    const sm = new FakeSessionManager(sid, `/tmp/sessions/${sid}.jsonl`);
    const ctx = makeCtx(sm);

    const all: CaptureRecord[] = [];
    const emit = (ev: string, payload: OmpHookPayload) => {
      all.push(...mapper.handle(ev, payload, ctx, 1));
    };

    emit("session_start", { type: "session_start" });

    const userMsg = {
      role: "user",
      content: [{ type: "text", text: "Check note.txt and call echo" }],
      attribution: "user",
      timestamp: 1795575570874,
    };
    sm.push({ type: "message", id: "5f67c9db", message: userMsg });
    emit("message_end", { type: "message_end", message: userMsg });

    emit("tool_call", {
      type: "tool_call",
      toolName: "read",
      toolCallId: "call_read_1",
      input: { path: "note.txt" },
    });
    const toolOnlyAssistant = {
      role: "assistant",
      content: [
        { type: "toolCall", id: "call_read_1", name: "read", arguments: { path: "note.txt" } },
      ],
      stopReason: "toolUse",
      model: "gemma4:26b",
      provider: "ollama",
      responseId: "resp_1",
      timestamp: 1795575570898,
    };
    emit("message_end", { type: "message_end", message: toolOnlyAssistant });

    sm.push({ type: "message", id: "6fb5082f", message: toolOnlyAssistant });
    const readResult = {
      role: "toolResult",
      toolCallId: "call_read_1",
      toolName: "read",
      content: [{ type: "text", text: "hello" }],
      isError: false,
      timestamp: 1795575573108,
    };
    sm.push({ type: "message", id: "97886fde", message: readResult });
    emit("message_end", { type: "message_end", message: readResult });
    emit("turn_end", { type: "turn_end", turnIndex: 0, message: toolOnlyAssistant });

    emit("tool_call", {
      type: "tool_call",
      toolName: "wait",
      toolCallId: "call_blocked_2",
      input: {},
    });
    const blockedResult = {
      role: "toolResult",
      toolCallId: "call_blocked_2",
      toolName: "wait",
      content: [{ type: "text", text: "guard: tool wait is not allowed" }],
      isError: true,
      timestamp: 1795575573400,
    };
    sm.push({ type: "message", id: "b5cc3364", message: blockedResult });
    emit("message_end", { type: "message_end", message: blockedResult });

    emit("tool_call", {
      type: "tool_call",
      toolName: "mcp__rec_echo_back",
      toolCallId: "call_mcp_3",
      input: { text: "hello" },
    });
    const mcpResult = {
      role: "toolResult",
      toolCallId: "call_mcp_3",
      toolName: "mcp__rec_echo_back",
      content: [{ type: "text", text: "echo: hello" }],
      details: { serverName: "rec", mcpToolName: "echo_back" },
      isError: false,
      timestamp: 1795575573600,
    };
    sm.push({ type: "message", id: "bd326b50", message: mcpResult });
    emit("message_end", { type: "message_end", message: mcpResult });

    const finalReply = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "private chain of thought" },
        { type: "text", text: "done" },
      ],
      stopReason: "stop",
      model: "gemma4:26b",
      provider: "ollama",
      responseId: "resp_2",
      usage: { input: 29, output: 3, totalTokens: 32 },
      timestamp: 1795575573903,
      completedAt: 1795575574144,
    };
    emit("message_end", { type: "message_end", message: finalReply });
    sm.push({ type: "message", id: "21a15f54", message: finalReply });
    emit("turn_end", { type: "turn_end", turnIndex: 1, message: finalReply });

    emit("session_stop", {
      type: "session_stop",
      session_id: sid,
      turn_id: 1,
      last_assistant_message: finalReply,
    });
    emit("agent_end", { type: "agent_end" });

    sm.push({ type: "compaction", id: "7512dd62", timestamp: "2026-11-25T03:03:10.654Z" });
    emit("session_compact", {
      type: "session_compact",
      fromExtension: false,
      compactionEntry: {
        id: "7512dd62",
        parentId: "21a15f54",
        timestamp: "2026-11-25T03:03:10.654Z",
        summary: "Earlier conversation summarized.",
        shortSummary: "Summary",
        firstKeptEntryId: "21a15f54",
        tokensBefore: 2289,
        tokensAfter: 2121,
        method: "soft",
      },
    });

    sm.push({ type: "custom", id: "4a40a89a", customType: "session_exit" });
    emit("session_shutdown", { type: "session_shutdown" });

    assert.deepEqual(
      all.map((r) => [r.kind, r.source_key]),
      [
        ["session_start", sid],
        ["user_msg", "5f67c9db"],
        ["tool_call", "call_read_1"],
        ["tool_result", "call_read_1"],
        ["tool_call", "call_blocked_2"],
        ["tool_result", "call_blocked_2"],
        ["tool_call", "call_mcp_3"],
        ["tool_result", "call_mcp_3"],
        ["assistant_msg", "21a15f54"],
        ["outcome", "turn:5f67c9db"],
        ["compaction", "7512dd62"],
        ["session_end", "session_end:4a40a89a"],
      ],
    );

    for (const rec of all) {
      assert.equal(rec.v, RECORD_VERSION);
      assert.equal(rec.agent_id, AGENT_ID);
      assert.equal(rec.harness_session_id, sid);
      assert.equal(rec.session?.harness_version, "19.1.1");
      assert.equal(rec.session?.project, "demo-project");
      assert.equal(rec.session?.model, "ollama/gemma4:26b");
    }

    const blocked = all.find((r) => r.kind === "tool_result" && r.source_key === "call_blocked_2");
    assert.ok(blocked);
    assert.equal(blocked.parent_key, "call_blocked_2");
    assert.equal(blocked.parent_kind, "tool_call");
    assert.equal(blocked.payload?.is_error, true);
    assert.equal(blocked.content, "guard: tool wait is not allowed");

    const mcp = all.find((r) => r.kind === "tool_result" && r.source_key === "call_mcp_3");
    assert.ok(mcp);
    assert.equal(mcp.payload?.mcp_server, "rec");
    assert.equal(mcp.payload?.mcp_tool_name, "echo_back");

    const reply = all.find((r) => r.kind === "assistant_msg");
    assert.ok(reply);
    assert.equal(reply.content, "done");
    assert.deepEqual(reply.attribution, { message_id: "21a15f54", has_tool_calls: false });

    const outcome = all.find((r) => r.kind === "outcome");
    assert.ok(outcome);
    assert.equal(outcome.payload?.closed_by, "session_stop");
    assert.equal(outcome.payload?.outcome_status, "completed");
    assert.equal(outcome.payload?.result_kind, "text");
    assert.equal(outcome.payload?.turn_id, 1);

    const comp = all.find((r) => r.kind === "compaction");
    assert.ok(comp);
    assert.equal(comp.content, "Earlier conversation summarized.");
    assert.equal(comp.payload?.tokens_before, 2289);
    assert.equal(comp.payload?.tokens_after, 2121);
  });

  it("closes turns on agent_end (--max-time) and session_shutdown (signal)", () => {
    const mapper1 = new OmpMapper({ clock: fixedClock() });
    const sm1 = new FakeSessionManager("sid-maxtime", "/tmp/maxtime.jsonl");
    const ctx1 = makeCtx(sm1);
    const out1: CaptureRecord[] = [];
    const u1 = { role: "user", content: "sleep 30", timestamp: 1795575687961 };
    sm1.push({ type: "message", id: "99ad21fd", message: u1 });
    out1.push(...mapper1.handle("message_end", { message: u1 }, ctx1));
    out1.push(
      ...mapper1.handle(
        "tool_call",
        { toolName: "bash", toolCallId: "c1", input: { command: "sleep 30" } },
        ctx1,
      ),
    );
    const a1 = {
      role: "assistant",
      content: [{ type: "toolCall", id: "c1", name: "bash" }],
      stopReason: "toolUse",
      timestamp: 1795575687982,
    };
    sm1.push({ type: "message", id: "ec94dec9", message: a1 });
    const r1 = {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "bash",
      content: [{ type: "text", text: "Command aborted" }],
      isError: true,
      timestamp: 1795575691813,
    };
    sm1.push({ type: "message", id: "39862a85", message: r1 });
    out1.push(...mapper1.handle("message_end", { message: r1 }, ctx1));
    out1.push(...mapper1.handle("turn_end", { turnIndex: 0, message: a1 }, ctx1));
    out1.push(...mapper1.handle("agent_end", {}, ctx1));
    sm1.push({ type: "custom", id: "d3288b5c", customType: "session_exit" });
    out1.push(...mapper1.handle("session_shutdown", {}, ctx1));

    const outcomes1 = out1.filter((r) => r.kind === "outcome");
    assert.equal(outcomes1.length, 1);
    assert.equal(outcomes1[0].source_key, "turn:99ad21fd");
    assert.equal(outcomes1[0].payload?.closed_by, "agent_end");
    assert.equal(outcomes1[0].payload?.outcome_status, "interrupted");
    assert.equal(outcomes1[0].payload?.result_kind, "interrupted");

    const mapper2 = new OmpMapper({ clock: fixedClock() });
    const sm2 = new FakeSessionManager("sid-sigint", "/tmp/sigint.jsonl");
    const ctx2 = makeCtx(sm2);
    const out2: CaptureRecord[] = [];
    const u2 = { role: "user", content: "sleep 30", timestamp: 1795575678119 };
    sm2.push({ type: "message", id: "09bfb400", message: u2 });
    out2.push(...mapper2.handle("message_end", { message: u2 }, ctx2));
    out2.push(
      ...mapper2.handle(
        "tool_call",
        { toolName: "bash", toolCallId: "c2", input: { command: "sleep 30" } },
        ctx2,
      ),
    );
    out2.push(...mapper2.handle("session_shutdown", {}, ctx2));
    const r2 = {
      role: "toolResult",
      toolCallId: "c2",
      toolName: "bash",
      content: [{ type: "text", text: "Command aborted" }],
      isError: true,
      timestamp: 1795575679054,
    };
    sm2.push({ type: "message", id: "ef988c56", message: r2 });
    out2.push(...mapper2.handle("message_end", { message: r2 }, ctx2));
    const abortedAssistant = {
      role: "assistant",
      content: [],
      stopReason: "aborted",
      errorMessage: "Request was aborted",
      timestamp: 1795575679057,
    };
    sm2.push({ type: "message", id: "658fb734", message: abortedAssistant });
    out2.push(...mapper2.handle("turn_end", { turnIndex: 1, message: abortedAssistant }, ctx2));

    assert.deepEqual(
      out2.map((r) => r.kind),
      ["user_msg", "tool_call", "outcome", "session_end", "tool_result"],
    );
    const sigOutcome = out2.find((r) => r.kind === "outcome");
    assert.ok(sigOutcome);
    assert.equal(sigOutcome.source_key, "turn:09bfb400");
    assert.equal(sigOutcome.payload?.closed_by, "session_shutdown");
    assert.equal(sigOutcome.payload?.outcome_status, "cancelled");
    assert.equal(sigOutcome.payload?.result_kind, "interrupted");
  });

  it("emits canonical outcome_status across aborted, error, shutdown-after-error, and length outcomes", () => {
    const runTurn = (
      stopReason: string,
      closedBy: "agent_end" | "session_shutdown",
      errorMessage?: string,
    ) => {
      const mapper = new OmpMapper({ clock: fixedClock() });
      const sm = new FakeSessionManager(
        `sid-${stopReason}-${closedBy}`,
        `/tmp/${stopReason}.jsonl`,
      );
      const ctx = makeCtx(sm);
      const u = { role: "user", content: "Do work", timestamp: 1795575700000 };
      sm.push({ type: "message", id: "u1", message: u });
      mapper.handle("message_end", { message: u }, ctx);
      const a = {
        role: "assistant",
        content: [{ type: "text", text: "Working" }],
        stopReason,
        ...(errorMessage ? { errorMessage } : {}),
        timestamp: 1795575701000,
      };
      sm.push({ type: "message", id: "a1", message: a });
      mapper.handle("turn_end", { turnIndex: 0, message: a }, ctx);
      const out = mapper.handle(closedBy, {}, ctx);
      const outcome = out.find((r) => r.kind === "outcome");
      assert.ok(outcome);
      return outcome;
    };

    const aborted = runTurn("aborted", "agent_end", "Stopped by parent agent");
    assert.equal(aborted.payload?.outcome_status, "cancelled");
    assert.equal(aborted.payload?.stop_reason, "aborted");

    const apiError = runTurn("error", "agent_end", "400 request exceeds context window");
    assert.equal(apiError.payload?.outcome_status, "error");
    assert.equal(apiError.payload?.stop_reason, "error");

    const shutdownAfterError = runTurn("error", "session_shutdown", "400 provider error");
    assert.equal(shutdownAfterError.payload?.outcome_status, "error");
    assert.equal(shutdownAfterError.payload?.closed_by, "session_shutdown");

    const length = runTurn("length", "agent_end");
    assert.equal(length.payload?.outcome_status, undefined);
    assert.equal("outcome_status" in (length.payload ?? {}), false);
  });
});

describe("OmpMapper — session lifecycle transitions", () => {
  it("follows omp session ids across resume, new, fork, branch, and clear", () => {
    const mapper = new OmpMapper({ clock: fixedClock() });
    const sm = new FakeSessionManager("sid-1", "/tmp/s1.jsonl");
    const ctx = makeCtx(sm, { mode: "rpc" });

    const rStart = mapper.handle("session_start", {}, ctx, 1);
    assert.equal(rStart.length, 1);
    assert.equal(rStart[0].harness_session_id, "sid-1");
    assert.equal(rStart[0].source_key, "sid-1");
    assert.equal(rStart[0].payload?.source, "startup");

    const u1 = { role: "user", content: "hi", timestamp: 1795575727141 };
    sm.push({ type: "message", id: "192d5005", message: u1 });
    mapper.handle("message_end", { message: u1 }, ctx, 1);

    mapper.handle("session_before_branch", { reason: "fork", entryId: "192d5005" }, ctx, 1);
    sm.sessionId = "sid-fork-branch";
    sm.sessionFile = "/tmp/s-fork-branch.jsonl";
    const rForkBranch = mapper.handle(
      "session_branch",
      { reason: "fork", previousSessionFile: "/tmp/s1.jsonl" },
      ctx,
      1,
    );
    assert.equal(rForkBranch[0].harness_session_id, "sid-fork-branch");
    assert.equal(rForkBranch[0].source_key, "sid-fork-branch");
    assert.equal(rForkBranch[0].payload?.source, "fork");
    assert.equal(rForkBranch[0].payload?.previous_session_id, "sid-1");
    assert.equal(rForkBranch[0].payload?.branch_entry_id, "192d5005");
    assert.equal(rForkBranch[0].session?.metadata?.parent_session_id, "sid-1");

    mapper.handle("session_before_switch", { reason: "fork" }, ctx, 1);
    sm.sessionId = "sid-fork-switch";
    sm.sessionFile = "/tmp/s-fork-switch.jsonl";
    const rForkSwitch = mapper.handle(
      "session_switch",
      { reason: "fork", previousSessionFile: "/tmp/s-fork-branch.jsonl" },
      ctx,
      1,
    );
    assert.equal(rForkSwitch[0].harness_session_id, "sid-fork-switch");
    assert.equal(rForkSwitch[0].payload?.source, "fork");
    assert.equal(rForkSwitch[0].payload?.previous_session_id, "sid-fork-branch");

    mapper.handle("session_before_switch", { reason: "new" }, ctx, 1);
    sm.sessionId = "sid-new";
    sm.sessionFile = "/tmp/s-new.jsonl";
    sm.entries = [{ type: "model_change", id: "0ba27469" }];
    const rNew = mapper.handle(
      "session_switch",
      { reason: "new", previousSessionFile: "/tmp/s-fork-switch.jsonl" },
      ctx,
      1,
    );
    assert.equal(rNew[0].harness_session_id, "sid-new");
    assert.equal(rNew[0].source_key, "sid-new");
    assert.equal(rNew[0].payload?.source, "new");

    mapper.handle(
      "session_before_switch",
      { reason: "resume", targetSessionFile: "/tmp/s1.jsonl" },
      ctx,
      1,
    );
    sm.sessionId = "sid-1";
    sm.sessionFile = "/tmp/s1.jsonl";
    sm.entries = [
      { type: "message", id: "2e0f62ae", message: { role: "assistant", content: "ok" } },
    ];
    const rResumeSwitch = mapper.handle(
      "session_switch",
      { reason: "resume", previousSessionFile: "/tmp/s-new.jsonl" },
      ctx,
      1,
    );
    assert.equal(rResumeSwitch[0].harness_session_id, "sid-1");
    assert.equal(rResumeSwitch[0].source_key, "session_switch:resume:2e0f62ae");
    assert.equal(rResumeSwitch[0].payload?.source, "resume");

    mapper.handle("session_before_branch", { reason: "branch", entryId: "2e0f62ae" }, ctx, 1);
    sm.sessionId = "sid-branch";
    sm.sessionFile = "/tmp/s-branch.jsonl";
    const rBranch = mapper.handle(
      "session_branch",
      { reason: "branch", previousSessionFile: "/tmp/s1.jsonl" },
      ctx,
      1,
    );
    assert.equal(rBranch[0].harness_session_id, "sid-branch");
    assert.equal(rBranch[0].source_key, "sid-branch");
    assert.equal(rBranch[0].payload?.source, "branch");
    assert.equal(rBranch[0].payload?.branch_entry_id, "2e0f62ae");

    sm.sessionId = "sid-cleared";
    sm.sessionFile = "/tmp/s-cleared.jsonl";
    sm.entries = [{ type: "model_change", id: "aaaa1111" }];
    const rClearNew = mapper.handle("session_clear", {}, ctx, 1);
    assert.equal(rClearNew[0].harness_session_id, "sid-cleared");
    assert.equal(rClearNew[0].source_key, "sid-cleared");
    assert.equal(rClearNew[0].payload?.source, "clear");
    assert.equal(rClearNew[0].payload?.previous_session_id, "sid-branch");

    sm.entries = [{ type: "model_change", id: "bbbb2222" }];
    const rClearSame = mapper.handle("session_clear", {}, ctx, 1);
    assert.equal(rClearSame[0].harness_session_id, "sid-cleared");
    assert.equal(rClearSame[0].source_key, "session_clear:bbbb2222");
  });

  it("detects resumed session_start (-c / -r) from existing transcript entries", () => {
    const mapper = new OmpMapper({ clock: fixedClock() });
    const sm = new FakeSessionManager("sid-existing", "/tmp/existing.jsonl", [
      { type: "model_change", id: "11111111" },
      { type: "message", id: "885b6630", message: { role: "user", content: "hello" } },
      { type: "custom", id: "4a40a89a", customType: "session_exit" },
    ]);
    const records = mapper.handle("session_start", {}, makeCtx(sm), 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].harness_session_id, "sid-existing");
    assert.equal(records[0].source_key, "session_start:resume:4a40a89a");
    assert.equal(records[0].payload?.source, "resume");
  });
});

describe("OmpMapper — subagents and concurrent sessions", () => {
  it("distinguishes main, depth-1, and depth-2 subagent sessions and links callers", () => {
    const mapper = new OmpMapper({ clock: fixedClock() });
    const mainSm = new FakeSessionManager("sid-main", "/tmp/main.jsonl");
    const sub1Sm = new FakeSessionManager("sid-sub1", "/tmp/main/Worker.jsonl");
    const sub2Sm = new FakeSessionManager("sid-sub2", "/tmp/main/Worker/Worker.Leaf.jsonl");

    const mainCtx = makeCtx(mainSm, {
      agent: { kind: "main", id: "Main", name: "main", depth: 0 },
    });
    const sub1Agent: OmpAgentInfo = {
      kind: "sub",
      id: "Worker",
      name: "task",
      depth: 1,
      parentId: "Main",
    };
    const sub1Ctx = makeCtx(sub1Sm, { agent: sub1Agent });
    const sub2Agent: OmpAgentInfo = {
      kind: "sub",
      id: "Worker.Leaf",
      name: "task",
      depth: 2,
      parentId: "Worker",
    };
    const sub2Ctx = makeCtx(sub2Sm, { agent: sub2Agent });

    const out: CaptureRecord[] = [];
    out.push(...mapper.handle("session_start", {}, mainCtx, 1));

    const mainPrompt = { role: "user", content: "delegate", attribution: "user", timestamp: 1000 };
    mainSm.push({ type: "message", id: "91b05380", message: mainPrompt });
    out.push(...mapper.handle("message_end", { message: mainPrompt }, mainCtx, 1));

    mapper.handle(
      "before_subagent_spawn",
      { agent: "task", invocationKind: "task", spawnKey: "Worker" },
      mainCtx,
      1,
    );
    out.push(...mapper.handle("session_start", {}, sub1Ctx, 2));

    const waitOutcome = mapper.handle(
      "agent_end",
      { willContinue: true, awaitingAsyncWork: true },
      mainCtx,
      1,
    );
    assert.equal(waitOutcome.length, 0);

    const sub1Prompt = { role: "user", content: "do work", attribution: "agent", timestamp: 2000 };
    sub1Sm.push({ type: "message", id: "fa590a4b", message: sub1Prompt });
    out.push(...mapper.handle("message_end", { message: sub1Prompt }, sub1Ctx, 2));
    mapper.handle(
      "before_subagent_spawn",
      { agent: "task", invocationKind: "task", spawnKey: "Worker.Leaf" },
      sub1Ctx,
      2,
    );
    out.push(...mapper.handle("session_start", {}, sub2Ctx, 3));

    const sub2Prompt = { role: "user", content: "say sub", attribution: "agent", timestamp: 3000 };
    sub2Sm.push({ type: "message", id: "a44aef06", message: sub2Prompt });
    out.push(...mapper.handle("message_end", { message: sub2Prompt }, sub2Ctx, 3));
    const sub2Reply = {
      role: "assistant",
      content: [{ type: "text", text: "sub" }],
      stopReason: "stop",
      timestamp: 3500,
    };
    sub2Sm.push({ type: "message", id: "b5c1fc25", message: sub2Reply });
    out.push(...mapper.handle("turn_end", { turnIndex: 0, message: sub2Reply }, sub2Ctx, 3));
    out.push(...mapper.handle("agent_end", {}, sub2Ctx, 3));

    const sub1Reply = {
      role: "assistant",
      content: [{ type: "text", text: "worker done" }],
      stopReason: "stop",
      timestamp: 4000,
    };
    sub1Sm.push({ type: "message", id: "d12479b8", message: sub1Reply });
    out.push(...mapper.handle("turn_end", { turnIndex: 1, message: sub1Reply }, sub1Ctx, 2));
    out.push(...mapper.handle("agent_end", {}, sub1Ctx, 2));

    const asyncNotice = {
      role: "custom",
      customType: "async-result",
      content: "Background job Worker completed",
      timestamp: 4500,
    };
    mainSm.push({ type: "custom_message", id: "bc69e2ff", message: asyncNotice });
    assert.deepEqual(mapper.handle("message_end", { message: asyncNotice }, mainCtx, 1), []);

    const mainReply = {
      role: "assistant",
      content: [{ type: "text", text: "all done" }],
      stopReason: "stop",
      timestamp: 5000,
    };
    mainSm.push({ type: "message", id: "78fb933b", message: mainReply });
    out.push(...mapper.handle("turn_end", { turnIndex: 0, message: mainReply }, mainCtx, 1));
    out.push(
      ...mapper.handle(
        "session_stop",
        { session_id: "sid-main", turn_id: 0, last_assistant_message: mainReply },
        mainCtx,
        1,
      ),
    );
    out.push(...mapper.handle("agent_end", {}, mainCtx, 1));

    const mainStart = out.find(
      (r) => r.kind === "session_start" && r.harness_session_id === "sid-main",
    );
    const sub1Start = out.find(
      (r) => r.kind === "session_start" && r.harness_session_id === "sid-sub1",
    );
    const sub2Start = out.find(
      (r) => r.kind === "session_start" && r.harness_session_id === "sid-sub2",
    );
    assert.ok(mainStart && sub1Start && sub2Start);

    assert.equal(mainStart.session?.metadata?.agent_kind, "main");
    assert.equal(mainStart.session?.metadata?.calling_session_id, undefined);
    assert.equal(mainStart.payload?.subagent, undefined);

    assert.equal(sub1Start.session?.metadata?.agent_kind, "sub");
    assert.equal(sub1Start.session?.metadata?.agent_depth, 1);
    assert.equal(sub1Start.session?.metadata?.calling_session_id, "sid-main");
    assert.equal(sub1Start.payload?.calling_session_id, "sid-main");
    assert.deepEqual(sub1Start.payload?.subagent, {
      id: "Worker",
      name: "task",
      depth: 1,
      parent_id: "Main",
      calling_session_id: "sid-main",
    });

    assert.equal(sub2Start.session?.metadata?.agent_kind, "sub");
    assert.equal(sub2Start.session?.metadata?.agent_depth, 2);
    assert.equal(sub2Start.session?.metadata?.calling_session_id, "sid-sub1");
    assert.equal(sub2Start.payload?.calling_session_id, "sid-sub1");

    const outcomes = out.filter((r) => r.kind === "outcome");
    assert.deepEqual(
      outcomes.map((r) => [r.harness_session_id, r.source_key, r.payload?.closed_by]),
      [
        ["sid-sub2", "turn:a44aef06", "agent_end"],
        ["sid-sub1", "turn:fa590a4b", "agent_end"],
        ["sid-main", "turn:91b05380", "session_stop"],
      ],
    );
  });
});

describe("OmpMapper — deterministic replay identity", () => {
  it("produces identical identity keys when a session is replayed a second time", () => {
    const runSession = (mapper: OmpMapper): CaptureRecord[] => {
      const sm = new FakeSessionManager("sid-replay", "/tmp/replay.jsonl");
      const ctx = makeCtx(sm);
      const out: CaptureRecord[] = [];
      out.push(...mapper.handle("session_start", {}, ctx, 1));
      const u = { role: "user", content: "ping", timestamp: 1795575492990 };
      sm.push({ type: "message", id: "885b6630", message: u });
      out.push(...mapper.handle("message_end", { message: u }, ctx, 1));
      out.push(
        ...mapper.handle(
          "tool_call",
          { toolName: "read", toolCallId: "call_1", input: { path: "a" } },
          ctx,
          1,
        ),
      );
      const tr = {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "read",
        content: "x",
        timestamp: 1795575493000,
      };
      sm.push({ type: "message", id: "97886fde", message: tr });
      out.push(...mapper.handle("message_end", { message: tr }, ctx, 1));
      const a = {
        role: "assistant",
        content: [{ type: "text", text: "pong" }],
        stopReason: "stop",
        responseId: "resp_1",
        timestamp: 1795575493018,
      };
      sm.push({ type: "message", id: "770ba432", message: a });
      out.push(...mapper.handle("turn_end", { turnIndex: 0, message: a }, ctx, 1));
      out.push(
        ...mapper.handle(
          "session_stop",
          { session_id: "sid-replay", turn_id: 0, last_assistant_message: a },
          ctx,
          1,
        ),
      );
      sm.push({ type: "compaction", id: "7512dd62", timestamp: "2026-11-25T03:03:10.654Z" });
      out.push(
        ...mapper.handle(
          "session_compact",
          {
            compactionEntry: {
              id: "7512dd62",
              timestamp: "2026-11-25T03:03:10.654Z",
              summary: "sum",
            },
          },
          ctx,
          1,
        ),
      );
      sm.push({ type: "custom", id: "dc90ca8b", customType: "session_exit" });
      out.push(...mapper.handle("session_shutdown", {}, ctx, 1));
      return out;
    };

    const first = runSession(new OmpMapper({ clock: fixedClock(1_000_000) }));
    const second = runSession(new OmpMapper({ clock: fixedClock(9_000_000) }));
    const keysOf = (list: CaptureRecord[]) =>
      list.map((r) => [
        r.agent_id,
        r.harness_session_id,
        r.kind,
        r.source_key,
        r.parent_key ?? null,
      ]);
    assert.deepEqual(keysOf(first), keysOf(second));
  });
});

describe("RecordSink & extension runtime — non-blocking, unref, byte tracking, and single-report failures", () => {
  it("builds mem records arguments cleanly", () => {
    assert.deepEqual(buildMemArgs({ mem: "/bin/mem" }), ["records"]);
    assert.deepEqual(
      buildMemArgs({ mem: "/bin/mem", home: "/tmp/h", port: 9494, spoolOnly: true }),
      ["--home", "/tmp/h", "--port", "9494", "records", "--spool-only"],
    );
  });

  it("reports missing mem binary strictly once and handlers return immediately", async () => {
    const errors: string[] = [];
    const runtime = createRuntime({
      config: { mem: "/nonexistent/path/to/mem-missing-binary" },
      report: (msg) => errors.push(msg),
      clock: fixedClock(),
    });
    const pi = new FakePi();
    runtime.attach(pi);
    const sm = new FakeSessionManager("sid-missing", "/tmp/m.jsonl");
    const ctx = makeCtx(sm);

    const start = Date.now();
    const res1 = pi.emit("session_start", {}, ctx);
    assert.deepEqual(res1, [undefined]);
    const u = { role: "user", content: "hello", timestamp: 1795575492990 };
    sm.push({ type: "message", id: "885b6630", message: u });
    pi.emit("message_end", { message: u }, ctx);
    pi.emit("tool_call", { toolName: "read", toolCallId: "c1", input: { path: "x" } }, ctx);
    assert.ok(Date.now() - start < 200, "handlers must return synchronously");

    await waitFor(() => errors.length === 1);
    pi.emit("tool_call", { toolName: "read", toolCallId: "c2", input: { path: "y" } }, ctx);
    pi.emit("session_shutdown", {}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(errors.length, 1);
    assert.match(errors[0], /corvus:/);
    runtime.closeNow();
  });

  it("reports dead mem process strictly once and keeps omp working", async () => {
    const dir = mkdtempSync(join(tmpdir(), "corvus-ext-dead-"));
    try {
      const deadScript = join(dir, "mem");
      writeFileSync(deadScript, "#!/bin/sh\necho 'boom on stderr' >&2\nexit 1\n");
      chmodSync(deadScript, 0o755);

      const errors: string[] = [];
      const runtime = createRuntime({
        config: { mem: deadScript },
        report: (msg) => errors.push(msg),
        clock: fixedClock(),
      });
      const pi = new FakePi();
      runtime.attach(pi);
      const sm = new FakeSessionManager("sid-dead", "/tmp/d.jsonl");
      const ctx = makeCtx(sm);

      pi.emit("session_start", {}, ctx);
      await waitFor(() => errors.length === 1);
      pi.emit("tool_call", { toolName: "bash", toolCallId: "c1", input: { command: "ls" } }, ctx);
      pi.emit("session_shutdown", {}, ctx);
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(errors.length, 1);
      assert.match(errors[0], /exit code 1|pipe failed/);
      runtime.closeNow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tracks in-flight bytes via write callbacks and trips backpressure/stall once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "corvus-ext-slow-"));
    try {
      const slowScript = join(dir, "mem");
      writeFileSync(slowScript, "#!/bin/sh\nsleep 2\n");
      chmodSync(slowScript, 0o755);

      const errors: string[] = [];
      const sink = new RecordSink(
        {
          mem: slowScript,
          stallTimeoutMs: 100,
          maxBufferedBytes: 512 * 1024,
        },
        (msg) => errors.push(msg),
      );

      const bigContent = "x".repeat(64 * 1024);
      const t0 = Date.now();
      for (let i = 0; i < 20; i += 1) {
        sink.write({
          v: 1,
          agent_id: AGENT_ID,
          harness_session_id: "sid-slow",
          kind: "note",
          ts: "2026-11-25T03:00:00.000Z",
          source_key: `k-${i}`,
          content: bigContent,
        });
      }
      assert.ok(Date.now() - t0 < 200, "writes must not block when mem is slow");

      await waitFor(() => errors.length === 1, 2000);
      sink.write({
        v: 1,
        agent_id: AGENT_ID,
        harness_session_id: "sid-slow",
        kind: "note",
        ts: "2026-11-25T03:00:01.000Z",
        source_key: "after-stall",
        content: "ignored",
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(errors.length, 1);
      assert.equal(sink.isFailed, true);
      sink.closeNow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("releases inFlightBytes after write callbacks complete and enforces maxBufferedBytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "corvus-ext-bytes-"));
    try {
      const catScript = join(dir, "mem");
      writeFileSync(catScript, "#!/bin/sh\ncat > /dev/null\n");
      chmodSync(catScript, 0o755);

      const errors: string[] = [];
      const sink = new RecordSink({ mem: catScript, maxBufferedBytes: 128 }, (msg) =>
        errors.push(msg),
      );

      // Single record over maxBufferedBytes is rejected immediately without spawning failure loops.
      sink.write({
        v: 1,
        agent_id: AGENT_ID,
        harness_session_id: "sid-bytes",
        kind: "note",
        ts: "2026-11-25T03:00:00.000Z",
        source_key: "too-big",
        content: "a".repeat(200),
      });
      assert.equal(sink.isFailed, true);
      assert.equal(sink.inFlightBytes, 0);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /not keeping up/);
      sink.closeNow();

      // Normal record drains cleanly back to 0 inFlightBytes.
      const errors2: string[] = [];
      const sink2 = new RecordSink({ mem: catScript }, (msg) => errors2.push(msg));
      sink2.write({
        v: 1,
        agent_id: AGENT_ID,
        harness_session_id: "sid-bytes",
        kind: "note",
        ts: "2026-11-25T03:00:00.000Z",
        source_key: "small",
        content: "ok",
      });
      await waitFor(() => sink2.inFlightBytes === 0);
      assert.deepEqual(errors2, []);
      sink2.closeNow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("unrefs the child process so a long-lived mem process never blocks process exit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "corvus-ext-unref-"));
    try {
      const pidFile = join(dir, "child.pid");
      const hungScript = join(dir, "mem");
      writeFileSync(hungScript, `#!/bin/sh\necho $$ > "${pidFile}"\nsleep 15\n`);
      chmodSync(hungScript, 0o755);

      const sinkPath = resolve(import.meta.dir, "../src/extension/sink.ts");
      const runner = join(dir, "run.ts");
      writeFileSync(
        runner,
        `import { RecordSink } from ${JSON.stringify(sinkPath)};
const sink = new RecordSink({ mem: ${JSON.stringify(hungScript)} }, () => {});
sink.write({
  v: 1,
  agent_id: "oh-my-pi",
  harness_session_id: "sid-unref",
  kind: "note",
  ts: "2026-11-25T03:00:00.000Z",
  source_key: "k1",
  content: "hello",
});
// Intentionally do not call closeNow(); process should still exit promptly because child is unref'd.
setTimeout(() => {}, 20);
`,
      );

      const t0 = Date.now();
      const proc = Bun.spawnSync([process.execPath, runner], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const elapsed = Date.now() - t0;
      assert.equal(proc.exitCode, 0, proc.stderr.toString());
      assert.ok(elapsed < 2_000, `expected prompt exit with unref'd child, took ${elapsed}ms`);

      try {
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0) {
          process.kill(pid, "SIGTERM");
        }
      } catch {
        // Child may already be gone.
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports malformed config.json once and disables capture cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "corvus-ext-cfg-"));
    try {
      const badCfg = join(dir, "config.json");
      writeFileSync(badCfg, "{not json");
      const loaded = loadExtensionConfig(badCfg);
      assert.ok(loaded.error);

      const errors: string[] = [];
      const runtime = createRuntime({
        configPath: badCfg,
        report: (msg) => errors.push(msg),
      });
      const pi = new FakePi();
      runtime.attach(pi);
      assert.equal(errors.length, 1);
      pi.emit("session_start", {}, makeCtx(new FakeSessionManager("sid-1", "/tmp/a.jsonl")));
      assert.equal(errors.length, 1);
      runtime.closeNow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("delivers all records including post-shutdown signal tail and waits for all sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "corvus-ext-pipe-"));
    try {
      const outPath = join(dir, "captured.jsonl");
      const donePath = join(dir, "done");
      const fakeMem = join(dir, "mem");
      writeFileSync(fakeMem, `#!/bin/sh\ncat > "${outPath}"\necho done > "${donePath}"\n`);
      chmodSync(fakeMem, 0o755);

      const errors: string[] = [];
      const runtime = createRuntime(
        {
          config: { mem: fakeMem, closeDelayMs: 40 },
          report: (msg) => errors.push(msg),
          clock: fixedClock(),
        },
        "19.1.1",
      );

      const mainPi = new FakePi();
      const subPi = new FakePi();
      runtime.attach(mainPi);
      runtime.attach(subPi);

      const mainSm = new FakeSessionManager("sid-main", "/tmp/m.jsonl");
      const subSm = new FakeSessionManager("sid-sub", "/tmp/m/Sub.jsonl");
      const mainCtx = makeCtx(mainSm);
      const subCtx = makeCtx(subSm, {
        agent: { kind: "sub", id: "Sub", name: "task", depth: 1, parentId: "Main" },
      });

      mainPi.emit("session_start", {}, mainCtx);
      subPi.emit("session_start", {}, subCtx);

      mainPi.emit("session_shutdown", {}, mainCtx);
      subPi.emit(
        "tool_call",
        { toolName: "bash", toolCallId: "c1", input: { command: "sleep 30" } },
        subCtx,
      );
      subPi.emit("session_shutdown", {}, subCtx);

      await new Promise((resolve) => setTimeout(resolve, 10));
      const abortedResult = {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        content: [{ type: "text", text: "Command aborted" }],
        isError: true,
        timestamp: 1795575679054,
      };
      subSm.push({ type: "message", id: "ef988c56", message: abortedResult });
      subPi.emit("message_end", { message: abortedResult }, subCtx);

      await waitFor(() => {
        try {
          return readFileSync(donePath, "utf8").trim() === "done";
        } catch {
          return false;
        }
      }, 2000);

      assert.deepEqual(errors, []);
      const lines = readFileSync(outPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as CaptureRecord);
      assert.deepEqual(
        lines.map((r) => [r.harness_session_id, r.kind]),
        [
          ["sid-main", "session_start"],
          ["sid-sub", "session_start"],
          ["sid-main", "session_end"],
          ["sid-sub", "tool_call"],
          ["sid-sub", "session_end"],
          ["sid-sub", "tool_result"],
        ],
      );
      runtime.closeNow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("respawns mem records for a subsequent session after idle shutdown drain", async () => {
    const dir = mkdtempSync(join(tmpdir(), "corvus-ext-respawn-"));
    try {
      const outPath = join(dir, "captured.jsonl");
      const countPath = join(dir, "starts.log");
      const fakeMem = join(dir, "mem");
      writeFileSync(fakeMem, `#!/bin/sh\necho start >> "${countPath}"\ncat >> "${outPath}"\n`);
      chmodSync(fakeMem, 0o755);

      const errors: string[] = [];
      const runtime = createRuntime(
        {
          config: { mem: fakeMem, closeDelayMs: 15 },
          report: (msg) => errors.push(msg),
          clock: fixedClock(),
        },
        "19.2.1",
      );

      const pi1 = new FakePi();
      runtime.attach(pi1);
      const sm1 = new FakeSessionManager("sid-1", "/tmp/1.jsonl");
      const ctx1 = makeCtx(sm1);
      pi1.emit("session_start", {}, ctx1);
      pi1.emit("session_shutdown", {}, ctx1);

      await waitFor(() => {
        try {
          const lines = readFileSync(outPath, "utf8").trim().split("\n");
          return lines.length === 2;
        } catch {
          return false;
        }
      }, 2000);

      // Give mem records a moment to exit 0 after stdin EOF.
      await new Promise((resolve) => setTimeout(resolve, 60));

      const pi2 = new FakePi();
      runtime.attach(pi2);
      const sm2 = new FakeSessionManager("sid-2", "/tmp/2.jsonl");
      const ctx2 = makeCtx(sm2);
      pi2.emit("session_start", {}, ctx2);
      pi2.emit("session_shutdown", {}, ctx2);

      await waitFor(() => {
        try {
          const lines = readFileSync(outPath, "utf8").trim().split("\n");
          return lines.length === 4;
        } catch {
          return false;
        }
      }, 2000);

      assert.deepEqual(errors, []);
      const lines = readFileSync(outPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as CaptureRecord);
      assert.deepEqual(
        lines.map((r) => [r.harness_session_id, r.kind]),
        [
          ["sid-1", "session_start"],
          ["sid-1", "session_end"],
          ["sid-2", "session_start"],
          ["sid-2", "session_end"],
        ],
      );
      assert.equal(readFileSync(countPath, "utf8").trim().split("\n").length, 2);
      runtime.closeNow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers exactly the expected hook events and formats helpers deterministically", () => {
    assert.ok(HOOK_EVENTS.includes("session_start"));
    assert.ok(HOOK_EVENTS.includes("tool_call"));
    assert.ok(HOOK_EVENTS.includes("turn_end"));
    assert.ok(HOOK_EVENTS.includes("session_compact"));
    assert.ok(HOOK_EVENTS.includes("session_stop"));
    assert.ok(HOOK_EVENTS.includes("session_shutdown"));
    assert.equal(renderToolCall("read", { b: 2, a: 1 }), 'read {"a":1,"b":2}');
    assert.deepEqual(
      extractContentText([
        { type: "text", text: "a" },
        { type: "image", mimeType: "image/png" },
      ]),
      { text: "a", hasToolCalls: false, nonTextTypes: ["image"] },
    );
  });

  it("tags Corvus native memory tool calls and results with extension and memory_op without tagging generic or MCP tools", () => {
    const mapper = new OmpMapper({ harnessVersion: "19.2.1", clock: fixedClock() });
    const sid = "01a210a3-b133-705e-b720-09908b69e222";
    const sm = new FakeSessionManager(sid, `/tmp/sessions/${sid}.jsonl`);
    const ctx = makeCtx(sm);

    const records: CaptureRecord[] = [];
    records.push(...mapper.handle("session_start", { type: "session_start" }, ctx, 1));

    for (const toolName of CORVUS_NATIVE_TOOLS) {
      const toolCallId = `call_${toolName}`;
      records.push(
        ...mapper.handle(
          "tool_call",
          {
            type: "tool_call",
            toolName,
            toolCallId,
            input: toolName === "memory_search" ? { query: "adr" } : {},
          },
          ctx,
          1,
        ),
      );
      const toolMsg = {
        role: "toolResult",
        toolCallId,
        toolName,
        content: [{ type: "text", text: JSON.stringify({ ok: true, op: toolName }) }],
        details: { ok: true, op: toolName },
        isError: false,
        timestamp: 1795575574000,
      };
      sm.push({ type: "message", id: `msg_${toolName}`, message: toolMsg });
      records.push(
        ...mapper.handle("message_end", { type: "message_end", message: toolMsg }, ctx, 1),
      );
    }

    // Generic built-in tools must NOT receive extension/memory_op tags.
    for (const nonCorvus of ["bash", "read"]) {
      const toolCallId = `call_${nonCorvus}`;
      records.push(
        ...mapper.handle(
          "tool_call",
          { type: "tool_call", toolName: nonCorvus, toolCallId, input: {} },
          ctx,
          1,
        ),
      );
      const toolMsg = {
        role: "toolResult",
        toolCallId,
        toolName: nonCorvus,
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: 1795575575000,
      };
      sm.push({ type: "message", id: `msg_${nonCorvus}`, message: toolMsg });
      records.push(
        ...mapper.handle("message_end", { type: "message_end", message: toolMsg }, ctx, 1),
      );
    }

    // MCP tool results carrying serverName must NOT be misclassified as Corvus native.
    const mcpShadowedNames = [
      "memory_search",
      "memory_inspect",
      "memory_write",
      "memory_review",
    ] as const;
    for (const mcpName of mcpShadowedNames) {
      const mcpMsg = {
        role: "toolResult",
        toolCallId: `call_mcp_${mcpName}`,
        toolName: mcpName,
        content: [{ type: "text", text: "{}" }],
        details: { serverName: "other-mcp", mcpToolName: mcpName },
        isError: false,
        timestamp: 1795575576000,
      };
      sm.push({ type: "message", id: `msg_mcp_${mcpName}`, message: mcpMsg });
      records.push(
        ...mapper.handle("message_end", { type: "message_end", message: mcpMsg }, ctx, 1),
      );
    }

    assert.equal(MEMORY_TOOL_NAMES.length, 4);
    assert.deepEqual([...CORVUS_NATIVE_TOOLS], [...MEMORY_TOOL_NAMES]);

    for (const toolName of MEMORY_TOOL_NAMES) {
      const callRec = records.find(
        (r) => r.kind === "tool_call" && r.source_key === `call_${toolName}`,
      );
      const resRec = records.find(
        (r) => r.kind === "tool_result" && r.source_key === `call_${toolName}`,
      );
      assert.ok(callRec, `missing tool_call for ${toolName}`);
      assert.ok(resRec, `missing tool_result for ${toolName}`);
      assert.equal(callRec.payload?.extension, "corvus");
      assert.equal(callRec.payload?.memory_op, toolName);
      assert.equal(resRec.payload?.extension, "corvus");
      assert.equal(resRec.payload?.memory_op, toolName);
    }

    for (const nonCorvus of ["bash", "read"]) {
      const callRec = records.find(
        (r) => r.kind === "tool_call" && r.source_key === `call_${nonCorvus}`,
      );
      const resRec = records.find(
        (r) => r.kind === "tool_result" && r.source_key === `call_${nonCorvus}`,
      );
      assert.ok(callRec);
      assert.ok(resRec);
      assert.equal(callRec.payload?.extension, undefined);
      assert.equal(callRec.payload?.memory_op, undefined);
      assert.equal(resRec.payload?.extension, undefined);
      assert.equal(resRec.payload?.memory_op, undefined);
    }

    for (const mcpName of mcpShadowedNames) {
      const mcpRec = records.find(
        (r) => r.kind === "tool_result" && r.source_key === `call_mcp_${mcpName}`,
      );
      assert.ok(mcpRec, `missing MCP tool_result for ${mcpName}`);
      assert.equal(mcpRec.payload?.mcp_server, "other-mcp");
      assert.equal(mcpRec.payload?.extension, undefined);
      assert.equal(mcpRec.payload?.memory_op, undefined);
    }
  });

  it("never misclassifies corvus-memory custom_message as user_msg even when leafId points to it", () => {
    const mapper = new OmpMapper({ clock: fixedClock() });
    const sid = "sid-custom-mem-exclusion";
    const sm = new FakeSessionManager(sid, "/tmp/exclusion.jsonl");
    const ctx = makeCtx(sm);

    mapper.handle("session_start", {}, ctx, 1);

    // Per MEM-41: omp appends the user message (`9f7ba2a2`), then before_agent_start appends
    // the `corvus-memory` custom_message (`f03b2ffc`), so leafId already points to `f03b2ffc`
    // when `message_end` fires for the user message and for the custom_message.
    const userMsg = {
      role: "user",
      content: [{ type: "text", text: "What do we know about Corvus?" }],
      attribution: "user",
      timestamp: 1795575570874,
    };
    const injectedCustomMsg = {
      role: "custom",
      customType: "corvus-memory",
      content: "# Active memories\n- [mem-1] (global/fact) Use NDJSON bridge",
      display: false,
      attribution: "agent",
      timestamp: 1795575570880,
    };
    sm.push({ type: "message", id: "9f7ba2a2", message: userMsg });
    sm.push({
      type: "custom_message",
      id: "f03b2ffc",
      customType: "corvus-memory",
      message: injectedCustomMsg,
    });
    assert.equal(sm.getLeafId(), "f03b2ffc");

    const userRecords = mapper.handle("message_end", { message: userMsg }, ctx, 1);
    assert.equal(userRecords.length, 1);
    assert.equal(userRecords[0].kind, "user_msg");
    assert.equal(userRecords[0].source_key, "9f7ba2a2");
    assert.deepEqual(userRecords[0].attribution, { message_id: "9f7ba2a2" });

    // Even if timestamps differed (forcing Pass 2/3), leafId (`f03b2ffc`) must never be chosen.
    const userMsg2 = {
      role: "user",
      content: "Follow-up prompt",
      attribution: "user",
      timestamp: 1795575571000,
    };
    sm.push({
      type: "message",
      id: "aaaa1111",
      message: { ...userMsg2, timestamp: 1795575570999 },
    });
    sm.push({
      type: "custom_message",
      id: "bbbb2222",
      customType: "corvus-memory",
      message: { ...injectedCustomMsg, timestamp: 1795575571001 },
    });
    assert.equal(sm.getLeafId(), "bbbb2222");
    const userRecords2 = mapper.handle("message_end", { message: userMsg2 }, ctx, 1);
    assert.equal(userRecords2[0].source_key, "aaaa1111");

    // `message_end` for `role: "custom"` / `customType: "corvus-memory"` emits zero records.
    const customRecords = mapper.handle("message_end", { message: injectedCustomMsg }, ctx, 1);
    assert.deepEqual(customRecords, []);
  });

  it("extracts single-command omp 19.9.1 bash toolCommands with exact field parity", () => {
    const mapper = new OmpMapper({ clock: fixedClock() });
    const sid = "sid-tool-commands-single";
    const sm = new FakeSessionManager(sid, "/tmp/tool-commands-single.jsonl");
    const ctx = makeCtx(sm);

    mapper.handle("session_start", {}, ctx, 1);

    const retrievalId = "00000000-0000-4000-8000-000000000aaa";
    const memoryId = "00000000-0000-4000-8000-000000000bbb";
    const rawContent = [{ type: "text", text: JSON.stringify({ retrieval_id: retrievalId }) }];
    const structuredContent = {
      degraded: false,
      retrieval_id: retrievalId,
      candidates: 1,
      items: [{ memory_id: memoryId }],
    };

    const records = mapper.handle(
      "message_end",
      {
        message: {
          role: "toolResult",
          toolCallId: "bash_single_1",
          toolName: "bash",
          isError: false,
          timestamp: 1795575580000,
          content: [{ type: "text", text: "ok" }],
          details: {
            toolCommands: [
              {
                tool: "mcp__agent_memory_recall",
                mode: "execute",
                exitCode: 0,
                args: { query: "server port" },
                inner: {
                  serverName: "agent-memory",
                  mcpToolName: "recall",
                  isError: false,
                  rawContent,
                  structuredContent,
                },
              },
            ],
          },
        },
      },
      ctx,
      1,
    );

    assert.equal(records.length, 1);
    const tr = records[0];
    assert.equal(tr.kind, "tool_result");
    assert.equal(tr.source_key, "bash_single_1");
    assert.equal(tr.payload?.tool_name, "bash");
    assert.equal(tr.payload?.is_error, false);
    assert.equal(tr.payload?.mcp_server, undefined);
    assert.equal(tr.payload?.mcp_tool_name, undefined);
    assert.equal(tr.payload?.extension, undefined);
    assert.equal(tr.payload?.memory_op, undefined);
    assert.deepEqual(tr.payload?.tool_commands, [
      {
        tool: "mcp__agent_memory_recall",
        mode: "execute",
        exit_code: 0,
        has_inner: true,
        args: { query: "server port" },
        mcp_server: "agent-memory",
        mcp_tool_name: "recall",
        is_error: false,
        raw_content: rawContent,
        structured_content: structuredContent,
      },
    ]);
  });

  it("preserves order and index across multi-command toolCommands including help mode", () => {
    const mapper = new OmpMapper({ clock: fixedClock() });
    const sid = "sid-tool-commands-multi";
    const sm = new FakeSessionManager(sid, "/tmp/tool-commands-multi.jsonl");
    const ctx = makeCtx(sm);

    mapper.handle("session_start", {}, ctx, 1);

    const records = mapper.handle(
      "message_end",
      {
        message: {
          role: "toolResult",
          toolCallId: "bash_multi_1",
          toolName: "bash",
          isError: false,
          timestamp: 1795575581000,
          content: [{ type: "text", text: "help and execute output" }],
          details: {
            toolCommands: [
              {
                tool: "mcp__agent_memory_recall",
                mode: "help",
                exitCode: 0,
                args: {},
                inner: {
                  serverName: "agent-memory",
                  mcpToolName: "recall",
                  isError: false,
                  rawContent: [{ type: "text", text: "usage" }],
                },
              },
              {
                tool: "mcp__agent_memory_recall",
                mode: "execute",
                exitCode: 0,
                args: { query: "port" },
                inner: {
                  serverName: "agent-memory",
                  mcpToolName: "recall",
                  isError: false,
                  structuredContent: { retrieval_id: "ret-1", candidates: 1 },
                },
              },
              {
                tool: "mcp__agent_memory_cite",
                mode: "execute",
                exitCode: 0,
                args: { retrieval_id: "ret-1", memory_ids: ["mem-1"] },
                inner: {
                  serverName: "agent-memory",
                  mcpToolName: "cite",
                  isError: false,
                  structuredContent: { recorded: 1 },
                },
              },
            ],
          },
        },
      },
      ctx,
      1,
    );

    assert.equal(records.length, 1);
    const cmds = records[0].payload?.tool_commands as Record<string, unknown>[];
    assert.equal(cmds.length, 3);
    assert.equal(cmds[0].mode, "help");
    assert.equal(cmds[0].has_inner, true);
    assert.deepEqual(cmds[0].args, {});
    assert.equal("structured_content" in cmds[0], false);
    assert.equal(cmds[1].mode, "execute");
    assert.equal(cmds[1].mcp_tool_name, "recall");
    assert.deepEqual(cmds[1].structured_content, { retrieval_id: "ret-1", candidates: 1 });
    assert.equal(cmds[2].mode, "execute");
    assert.equal(cmds[2].mcp_tool_name, "cite");
    assert.deepEqual(cmds[2].structured_content, { recorded: 1 });
  });

  it("emits has_inner: false without MCP metadata for pre-dispatch CLI arg errors", () => {
    const mapper = new OmpMapper({ clock: fixedClock() });
    const sid = "sid-tool-commands-predispatch";
    const sm = new FakeSessionManager(sid, "/tmp/tool-commands-predispatch.jsonl");
    const ctx = makeCtx(sm);

    mapper.handle("session_start", {}, ctx, 1);

    const records = mapper.handle(
      "message_end",
      {
        message: {
          role: "toolResult",
          toolCallId: "bash_err_1",
          toolName: "bash",
          isError: true,
          timestamp: 1795575582000,
          content: [{ type: "text", text: "error: missing required argument" }],
          details: {
            toolCommands: [
              {
                tool: "mcp__agent_memory_recall",
                mode: "execute",
                exitCode: 2,
                args: {},
              },
              {
                tool: "mcp__agent_memory_cite",
                mode: "execute",
                exitCode: 2,
                args: {},
                inner: null,
              },
              {
                tool: "mcp__agent_memory_recall",
                mode: "execute",
                exitCode: 1,
                args: { query: "boom" },
                inner: {
                  serverName: "agent-memory",
                  mcpToolName: "recall",
                  isError: true,
                },
              },
            ],
          },
        },
      },
      ctx,
      1,
    );

    assert.equal(records.length, 1);
    const cmds = records[0].payload?.tool_commands as Record<string, unknown>[];
    assert.equal(cmds.length, 3);
    assert.deepEqual(cmds[0], {
      tool: "mcp__agent_memory_recall",
      mode: "execute",
      exit_code: 2,
      has_inner: false,
      args: {},
    });
    assert.deepEqual(cmds[1], {
      tool: "mcp__agent_memory_cite",
      mode: "execute",
      exit_code: 2,
      has_inner: false,
      args: {},
    });
    assert.deepEqual(cmds[2], {
      tool: "mcp__agent_memory_recall",
      mode: "execute",
      exit_code: 1,
      has_inner: true,
      args: { query: "boom" },
      mcp_server: "agent-memory",
      mcp_tool_name: "recall",
      is_error: true,
    });
  });

  it("handles malformed or non-array details.toolCommands defensively and preserves top-level MCP metadata", () => {
    const mapper = new OmpMapper({ clock: fixedClock() });
    const sid = "sid-tool-commands-malformed";
    const sm = new FakeSessionManager(sid, "/tmp/tool-commands-malformed.jsonl");
    const ctx = makeCtx(sm);

    mapper.handle("session_start", {}, ctx, 1);

    const malformedDetails: unknown[] = [
      "not-an-object",
      ["not-an-object"],
      null,
      { toolCommands: "not-an-array" },
      { toolCommands: { tool: "bad" } },
      { toolCommands: null },
      { toolCommands: [] },
      { toolCommands: [null, "bad", 42, []] },
    ];

    malformedDetails.forEach((details, idx) => {
      const records = mapper.handle(
        "message_end",
        {
          message: {
            role: "toolResult",
            toolCallId: `bash_bad_${idx}`,
            toolName: "bash",
            isError: false,
            timestamp: 1795575583000 + idx,
            content: [{ type: "text", text: "ok" }],
            details: details as Record<string, unknown>,
          },
        },
        ctx,
        1,
      );
      assert.equal(records.length, 1);
      assert.equal("tool_commands" in (records[0].payload ?? {}), false);
    });

    // Preserves top-level serverName/mcpToolName alongside filtered/sanitized toolCommands.
    const mixed = mapper.handle(
      "message_end",
      {
        message: {
          role: "toolResult",
          toolCallId: "bash_mixed_1",
          toolName: "bash",
          isError: false,
          timestamp: 1795575584000,
          content: [{ type: "text", text: "ok" }],
          details: {
            serverName: "top-server",
            mcpToolName: "top-tool",
            toolCommands: [
              null,
              "ignored",
              {
                tool: 123,
                mode: false,
                exitCode: true,
                args: ["positional"],
                inner: "not-a-map",
              },
              {
                tool: "mcp__agent_memory_recall",
                exitCode: 1.5,
                args: null,
                inner: {
                  serverName: 99,
                  mcpToolName: null,
                  isError: null,
                  rawContent: null,
                  structuredContent: undefined,
                },
              },
            ],
          },
        },
      },
      ctx,
      1,
    );

    assert.equal(mixed.length, 1);
    assert.equal(mixed[0].payload?.mcp_server, "top-server");
    assert.equal(mixed[0].payload?.mcp_tool_name, "top-tool");
    assert.deepEqual(mixed[0].payload?.tool_commands, [
      {
        has_inner: false,
        args: ["positional"],
      },
      {
        tool: "mcp__agent_memory_recall",
        has_inner: true,
      },
    ]);
  });
});
