import { describe, expect } from "bun:test";
import { chmodSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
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
import { mustDefine, test } from "./helpers/fixtures.ts";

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

function killPidFromFile(pidFile: string): void {
  try {
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) {
      process.kill(pid, "SIGTERM");
    }
  } catch {
    // Process may have exited already or never started.
  }
}

function readNonEmptyLines(filePath: string): string[] {
  try {
    const text = readFileSync(filePath, "utf8").trim();
    return text.length > 0 ? text.split("\n") : [];
  } catch {
    return [];
  }
}

function readTrimmedFile(filePath: string): string {
  try {
    return readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

describe("Architecture constraints", () => {
  test("declares zero runtime deps and zero @oh-my-pi imports", () => {
    const repoRoot = resolve(import.meta.dir, "..");
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const runtimeDeps = pkg.dependencies ? Object.keys(pkg.dependencies) : [];
    expect(runtimeDeps).toEqual([]);

    const srcFiles = collectTsFiles(join(repoRoot, "src"));
    expect(srcFiles.length).toBeGreaterThanOrEqual(5);
    for (const file of srcFiles) {
      const content = readFileSync(file, "utf8");
      expect(/@oh-my-pi\//.test(content), `unexpected @oh-my-pi/* import in ${file}`).toBe(false);
    }
  });

  test("keeps extension files free of parent directory imports", () => {
    const repoRoot = resolve(import.meta.dir, "..");
    const extFiles = collectTsFiles(join(repoRoot, "src", "extension"));
    expect(extFiles.length).toBeGreaterThan(0);
    for (const file of extFiles) {
      const content = readFileSync(file, "utf8");
      expect(
        /from\s+["']\.\.\//.test(content),
        `extension file ${file} must stay self-contained without parent imports`,
      ).toBe(false);
    }
  });
});

describe("OmpMapper", () => {
  describe("event mapping", () => {
    test("maps session start, prompt, tool call/result, and reply", () => {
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
        content: [{ type: "text", text: "Check note.txt" }],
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

      expect(all.map((r) => [r.kind, r.source_key])).toEqual([
        ["session_start", sid],
        ["user_msg", "5f67c9db"],
        ["tool_call", "call_read_1"],
        ["tool_result", "call_read_1"],
        ["assistant_msg", "21a15f54"],
      ]);

      for (const rec of all) {
        expect(rec.v).toBe(RECORD_VERSION);
        expect(rec.agent_id).toBe(AGENT_ID);
        expect(rec.harness_session_id).toBe(sid);
        expect(rec.session?.harness_version).toBe("19.1.1");
        expect(rec.session?.project).toBe("demo-project");
        expect(rec.session?.model).toBe("ollama/gemma4:26b");
      }

      const reply = mustDefine(
        all.find((r) => r.kind === "assistant_msg"),
        "assistant_msg",
      );
      expect(reply.content).toBe("done");
      expect(reply.attribution).toEqual({ message_id: "21a15f54", has_tool_calls: false });
    });

    test("maps blocked error tools and MCP server metadata", () => {
      const mapper = new OmpMapper({ harnessVersion: "19.1.1", clock: fixedClock() });
      const sid = "sid-blocked-and-mcp";
      const sm = new FakeSessionManager(sid, `/tmp/sessions/${sid}.jsonl`);
      const ctx = makeCtx(sm);

      const all: CaptureRecord[] = [];
      const emit = (ev: string, payload: OmpHookPayload) => {
        all.push(...mapper.handle(ev, payload, ctx, 1));
      };

      emit("session_start", { type: "session_start" });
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

      const blocked = mustDefine(
        all.find((r) => r.kind === "tool_result" && r.source_key === "call_blocked_2"),
        "blocked tool_result",
      );
      expect(blocked.parent_key).toBe("call_blocked_2");
      expect(blocked.parent_kind).toBe("tool_call");
      expect(blocked.payload?.is_error).toBe(true);
      expect(blocked.content).toBe("guard: tool wait is not allowed");

      const mcp = mustDefine(
        all.find((r) => r.kind === "tool_result" && r.source_key === "call_mcp_3"),
        "MCP tool_result",
      );
      expect(mcp.payload?.mcp_server).toBe("rec");
      expect(mcp.payload?.mcp_tool_name).toBe("echo_back");
    });

    test("maps session_stop outcome, compaction, and shutdown", () => {
      const mapper = new OmpMapper({ harnessVersion: "19.1.1", clock: fixedClock() });
      const sid = "sid-stop-compact-shutdown";
      const sm = new FakeSessionManager(sid, `/tmp/sessions/${sid}.jsonl`);
      const ctx = makeCtx(sm);

      const all: CaptureRecord[] = [];
      const emit = (ev: string, payload: OmpHookPayload) => {
        all.push(...mapper.handle(ev, payload, ctx, 1));
      };

      emit("session_start", { type: "session_start" });
      const userMsg = {
        role: "user",
        content: [{ type: "text", text: "Finish up" }],
        attribution: "user",
        timestamp: 1795575570874,
      };
      sm.push({ type: "message", id: "5f67c9db", message: userMsg });
      emit("message_end", { type: "message_end", message: userMsg });

      const finalReply = {
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        stopReason: "stop",
        timestamp: 1795575573903,
      };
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

      expect(all.map((r) => [r.kind, r.source_key])).toEqual([
        ["session_start", sid],
        ["user_msg", "5f67c9db"],
        ["assistant_msg", "21a15f54"],
        ["outcome", "turn:5f67c9db"],
        ["compaction", "7512dd62"],
        ["session_end", "session_end:4a40a89a"],
      ]);

      const outcome = mustDefine(
        all.find((r) => r.kind === "outcome"),
        "outcome",
      );
      expect(outcome.payload?.closed_by).toBe("session_stop");
      expect(outcome.payload?.outcome_status).toBe("completed");
      expect(outcome.payload?.result_kind).toBe("text");
      expect(outcome.payload?.turn_id).toBe(1);

      const comp = mustDefine(
        all.find((r) => r.kind === "compaction"),
        "compaction",
      );
      expect(comp.content).toBe("Earlier conversation summarized.");
      expect(comp.payload?.tokens_before).toBe(2289);
      expect(comp.payload?.tokens_after).toBe(2121);
    });

    test("closes turn as interrupted on agent_end (--max-time)", () => {
      const mapper = new OmpMapper({ clock: fixedClock() });
      const sm = new FakeSessionManager("sid-maxtime", "/tmp/maxtime.jsonl");
      const ctx = makeCtx(sm);
      const out: CaptureRecord[] = [];
      const u1 = { role: "user", content: "sleep 30", timestamp: 1795575687961 };
      sm.push({ type: "message", id: "99ad21fd", message: u1 });
      out.push(...mapper.handle("message_end", { message: u1 }, ctx));
      out.push(
        ...mapper.handle(
          "tool_call",
          { toolName: "bash", toolCallId: "c1", input: { command: "sleep 30" } },
          ctx,
        ),
      );
      const a1 = {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "bash" }],
        stopReason: "toolUse",
        timestamp: 1795575687982,
      };
      sm.push({ type: "message", id: "ec94dec9", message: a1 });
      const r1 = {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        content: [{ type: "text", text: "Command aborted" }],
        isError: true,
        timestamp: 1795575691813,
      };
      sm.push({ type: "message", id: "39862a85", message: r1 });
      out.push(...mapper.handle("message_end", { message: r1 }, ctx));
      out.push(...mapper.handle("turn_end", { turnIndex: 0, message: a1 }, ctx));
      out.push(...mapper.handle("agent_end", {}, ctx));
      sm.push({ type: "custom", id: "d3288b5c", customType: "session_exit" });
      out.push(...mapper.handle("session_shutdown", {}, ctx));

      const outcomes = out.filter((r) => r.kind === "outcome");
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0].source_key).toBe("turn:99ad21fd");
      expect(outcomes[0].payload?.closed_by).toBe("agent_end");
      expect(outcomes[0].payload?.outcome_status).toBe("interrupted");
      expect(outcomes[0].payload?.result_kind).toBe("interrupted");
    });

    test("closes turn as cancelled on session_shutdown signal", () => {
      const mapper = new OmpMapper({ clock: fixedClock() });
      const sm = new FakeSessionManager("sid-sigint", "/tmp/sigint.jsonl");
      const ctx = makeCtx(sm);
      const out: CaptureRecord[] = [];
      const u2 = { role: "user", content: "sleep 30", timestamp: 1795575678119 };
      sm.push({ type: "message", id: "09bfb400", message: u2 });
      out.push(...mapper.handle("message_end", { message: u2 }, ctx));
      out.push(
        ...mapper.handle(
          "tool_call",
          { toolName: "bash", toolCallId: "c2", input: { command: "sleep 30" } },
          ctx,
        ),
      );
      out.push(...mapper.handle("session_shutdown", {}, ctx));
      const r2 = {
        role: "toolResult",
        toolCallId: "c2",
        toolName: "bash",
        content: [{ type: "text", text: "Command aborted" }],
        isError: true,
        timestamp: 1795575679054,
      };
      sm.push({ type: "message", id: "ef988c56", message: r2 });
      out.push(...mapper.handle("message_end", { message: r2 }, ctx));
      const abortedAssistant = {
        role: "assistant",
        content: [],
        stopReason: "aborted",
        errorMessage: "Request was aborted",
        timestamp: 1795575679057,
      };
      sm.push({ type: "message", id: "658fb734", message: abortedAssistant });
      out.push(...mapper.handle("turn_end", { turnIndex: 1, message: abortedAssistant }, ctx));

      expect(out.map((r) => r.kind)).toEqual([
        "user_msg",
        "tool_call",
        "outcome",
        "session_end",
        "tool_result",
      ]);
      const sigOutcome = mustDefine(
        out.find((r) => r.kind === "outcome"),
        "signal outcome",
      );
      expect(sigOutcome.source_key).toBe("turn:09bfb400");
      expect(sigOutcome.payload?.closed_by).toBe("session_shutdown");
      expect(sigOutcome.payload?.outcome_status).toBe("cancelled");
      expect(sigOutcome.payload?.result_kind).toBe("interrupted");
    });

    test("emits canonical outcome_status across stop reasons", () => {
      for (const { label, stopReason, closedBy, errorMessage, expectedStatus } of [
        {
          label: "aborted on agent_end",
          stopReason: "aborted",
          closedBy: "agent_end" as const,
          errorMessage: "Stopped by parent agent",
          expectedStatus: "cancelled" as string | undefined,
        },
        {
          label: "error on agent_end",
          stopReason: "error",
          closedBy: "agent_end" as const,
          errorMessage: "400 request exceeds context window",
          expectedStatus: "error" as string | undefined,
        },
        {
          label: "error on session_shutdown",
          stopReason: "error",
          closedBy: "session_shutdown" as const,
          errorMessage: "400 provider error",
          expectedStatus: "error" as string | undefined,
        },
        {
          label: "length on agent_end omits outcome_status",
          stopReason: "length",
          closedBy: "agent_end" as const,
          errorMessage: undefined,
          expectedStatus: undefined,
        },
      ]) {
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
        const outcome = mustDefine(
          out.find((r) => r.kind === "outcome"),
          `outcome (${label})`,
        );

        expect(outcome.payload?.closed_by, label).toBe(closedBy);
        expect(outcome.payload?.stop_reason, label).toBe(stopReason);
        if (expectedStatus === undefined) {
          expect(outcome.payload?.outcome_status, label).toBeUndefined();
          expect("outcome_status" in (outcome.payload ?? {}), label).toBe(false);
        } else {
          expect(outcome.payload?.outcome_status, label).toBe(expectedStatus);
        }
      }
    });
  });

  describe("session lifecycle", () => {
    test("links fork and branch transitions to parent sessions", () => {
      const mapper = new OmpMapper({ clock: fixedClock() });
      const sm = new FakeSessionManager("sid-1", "/tmp/s1.jsonl");
      const ctx = makeCtx(sm, { mode: "rpc" });

      const rStart = mapper.handle("session_start", {}, ctx, 1);
      expect(rStart).toHaveLength(1);
      expect(rStart[0].harness_session_id).toBe("sid-1");
      expect(rStart[0].source_key).toBe("sid-1");
      expect(rStart[0].payload?.source).toBe("startup");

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
      expect(rForkBranch[0].harness_session_id).toBe("sid-fork-branch");
      expect(rForkBranch[0].source_key).toBe("sid-fork-branch");
      expect(rForkBranch[0].payload?.source).toBe("fork");
      expect(rForkBranch[0].payload?.previous_session_id).toBe("sid-1");
      expect(rForkBranch[0].payload?.branch_entry_id).toBe("192d5005");
      expect(rForkBranch[0].session?.metadata?.parent_session_id).toBe("sid-1");

      mapper.handle("session_before_switch", { reason: "fork" }, ctx, 1);
      sm.sessionId = "sid-fork-switch";
      sm.sessionFile = "/tmp/s-fork-switch.jsonl";
      const rForkSwitch = mapper.handle(
        "session_switch",
        { reason: "fork", previousSessionFile: "/tmp/s-fork-branch.jsonl" },
        ctx,
        1,
      );
      expect(rForkSwitch[0].harness_session_id).toBe("sid-fork-switch");
      expect(rForkSwitch[0].payload?.source).toBe("fork");
      expect(rForkSwitch[0].payload?.previous_session_id).toBe("sid-fork-branch");

      mapper.handle("session_before_branch", { reason: "branch", entryId: "2e0f62ae" }, ctx, 1);
      sm.sessionId = "sid-branch";
      sm.sessionFile = "/tmp/s-branch.jsonl";
      const rBranch = mapper.handle(
        "session_branch",
        { reason: "branch", previousSessionFile: "/tmp/s-fork-switch.jsonl" },
        ctx,
        1,
      );
      expect(rBranch[0].harness_session_id).toBe("sid-branch");
      expect(rBranch[0].source_key).toBe("sid-branch");
      expect(rBranch[0].payload?.source).toBe("branch");
      expect(rBranch[0].payload?.branch_entry_id).toBe("2e0f62ae");
    });

    test("tracks new, resume, and clear session transitions", () => {
      const mapper = new OmpMapper({ clock: fixedClock() });
      const sm = new FakeSessionManager("sid-1", "/tmp/s1.jsonl");
      const ctx = makeCtx(sm, { mode: "rpc" });
      mapper.handle("session_start", {}, ctx, 1);

      mapper.handle("session_before_switch", { reason: "new" }, ctx, 1);
      sm.sessionId = "sid-new";
      sm.sessionFile = "/tmp/s-new.jsonl";
      sm.entries = [{ type: "model_change", id: "0ba27469" }];
      const rNew = mapper.handle(
        "session_switch",
        { reason: "new", previousSessionFile: "/tmp/s1.jsonl" },
        ctx,
        1,
      );
      expect(rNew[0].harness_session_id).toBe("sid-new");
      expect(rNew[0].source_key).toBe("sid-new");
      expect(rNew[0].payload?.source).toBe("new");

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
      expect(rResumeSwitch[0].harness_session_id).toBe("sid-1");
      expect(rResumeSwitch[0].source_key).toBe("session_switch:resume:2e0f62ae");
      expect(rResumeSwitch[0].payload?.source).toBe("resume");

      sm.sessionId = "sid-cleared";
      sm.sessionFile = "/tmp/s-cleared.jsonl";
      sm.entries = [{ type: "model_change", id: "aaaa1111" }];
      const rClearNew = mapper.handle("session_clear", {}, ctx, 1);
      expect(rClearNew[0].harness_session_id).toBe("sid-cleared");
      expect(rClearNew[0].source_key).toBe("sid-cleared");
      expect(rClearNew[0].payload?.source).toBe("clear");
      expect(rClearNew[0].payload?.previous_session_id).toBe("sid-1");

      sm.entries = [{ type: "model_change", id: "bbbb2222" }];
      const rClearSame = mapper.handle("session_clear", {}, ctx, 1);
      expect(rClearSame[0].harness_session_id).toBe("sid-cleared");
      expect(rClearSame[0].source_key).toBe("session_clear:bbbb2222");
    });

    test("detects resumed session_start from existing transcript", () => {
      const mapper = new OmpMapper({ clock: fixedClock() });
      const sm = new FakeSessionManager("sid-existing", "/tmp/existing.jsonl", [
        { type: "model_change", id: "11111111" },
        { type: "message", id: "885b6630", message: { role: "user", content: "hello" } },
        { type: "custom", id: "4a40a89a", customType: "session_exit" },
      ]);
      const records = mapper.handle("session_start", {}, makeCtx(sm), 1);
      expect(records).toHaveLength(1);
      expect(records[0].harness_session_id).toBe("sid-existing");
      expect(records[0].source_key).toBe("session_start:resume:4a40a89a");
      expect(records[0].payload?.source).toBe("resume");
    });
  });

  describe("subagents", () => {
    function makeSubagentHarness() {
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

      return { mapper, mainSm, sub1Sm, sub2Sm, mainCtx, sub1Ctx, sub2Ctx };
    }

    test("links depth-1 and depth-2 subagents to calling sessions", () => {
      const { mapper, mainCtx, sub1Ctx, sub2Ctx } = makeSubagentHarness();
      const out: CaptureRecord[] = [];

      out.push(...mapper.handle("session_start", {}, mainCtx, 1));
      mapper.handle(
        "before_subagent_spawn",
        { agent: "task", invocationKind: "task", spawnKey: "Worker" },
        mainCtx,
        1,
      );
      out.push(...mapper.handle("session_start", {}, sub1Ctx, 2));
      mapper.handle(
        "before_subagent_spawn",
        { agent: "task", invocationKind: "task", spawnKey: "Worker.Leaf" },
        sub1Ctx,
        2,
      );
      out.push(...mapper.handle("session_start", {}, sub2Ctx, 3));

      const mainStart = mustDefine(
        out.find((r) => r.kind === "session_start" && r.harness_session_id === "sid-main"),
        "main session_start",
      );
      const sub1Start = mustDefine(
        out.find((r) => r.kind === "session_start" && r.harness_session_id === "sid-sub1"),
        "sub1 session_start",
      );
      const sub2Start = mustDefine(
        out.find((r) => r.kind === "session_start" && r.harness_session_id === "sid-sub2"),
        "sub2 session_start",
      );

      expect(mainStart.session?.metadata?.agent_kind).toBe("main");
      expect(mainStart.session?.metadata?.calling_session_id).toBeUndefined();
      expect(mainStart.payload?.subagent).toBeUndefined();

      expect(sub1Start.session?.metadata?.agent_kind).toBe("sub");
      expect(sub1Start.session?.metadata?.agent_depth).toBe(1);
      expect(sub1Start.session?.metadata?.calling_session_id).toBe("sid-main");
      expect(sub1Start.payload?.calling_session_id).toBe("sid-main");
      expect(sub1Start.payload?.subagent).toEqual({
        id: "Worker",
        name: "task",
        depth: 1,
        parent_id: "Main",
        calling_session_id: "sid-main",
      });

      expect(sub2Start.session?.metadata?.agent_kind).toBe("sub");
      expect(sub2Start.session?.metadata?.agent_depth).toBe(2);
      expect(sub2Start.session?.metadata?.calling_session_id).toBe("sid-sub1");
      expect(sub2Start.payload?.calling_session_id).toBe("sid-sub1");
    });

    test("defers main outcome while awaiting async subagents", () => {
      const { mapper, mainSm, sub1Sm, sub2Sm, mainCtx, sub1Ctx, sub2Ctx } = makeSubagentHarness();
      const out: CaptureRecord[] = [];

      out.push(...mapper.handle("session_start", {}, mainCtx, 1));
      const mainPrompt = {
        role: "user",
        content: "delegate",
        attribution: "user",
        timestamp: 1000,
      };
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
      expect(waitOutcome).toHaveLength(0);

      const sub1Prompt = {
        role: "user",
        content: "do work",
        attribution: "agent",
        timestamp: 2000,
      };
      sub1Sm.push({ type: "message", id: "fa590a4b", message: sub1Prompt });
      out.push(...mapper.handle("message_end", { message: sub1Prompt }, sub1Ctx, 2));

      mapper.handle(
        "before_subagent_spawn",
        { agent: "task", invocationKind: "task", spawnKey: "Worker.Leaf" },
        sub1Ctx,
        2,
      );
      out.push(...mapper.handle("session_start", {}, sub2Ctx, 3));

      const sub2Prompt = {
        role: "user",
        content: "say sub",
        attribution: "agent",
        timestamp: 3000,
      };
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
      expect(mapper.handle("message_end", { message: asyncNotice }, mainCtx, 1)).toEqual([]);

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

      const outcomes = out.filter((r) => r.kind === "outcome");
      expect(
        outcomes.map((r) => [r.harness_session_id, r.source_key, r.payload?.closed_by]),
      ).toEqual([
        ["sid-sub2", "turn:a44aef06", "agent_end"],
        ["sid-sub1", "turn:fa590a4b", "agent_end"],
        ["sid-main", "turn:91b05380", "session_stop"],
      ]);
    });
  });

  describe("deterministic replay", () => {
    test("produces identical identity keys when replaying a session", () => {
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
      expect(keysOf(first)).toEqual(keysOf(second));
    });
  });

  describe("native tool tagging", () => {
    test("keeps CORVUS_NATIVE_TOOLS aligned with MEMORY_TOOL_NAMES", () => {
      expect(MEMORY_TOOL_NAMES).toHaveLength(4);
      expect([...CORVUS_NATIVE_TOOLS]).toEqual([...MEMORY_TOOL_NAMES]);
    });

    test("tags native tools and leaves generic built-ins untagged", () => {
      for (const toolName of CORVUS_NATIVE_TOOLS) {
        const mapper = new OmpMapper({ harnessVersion: "19.2.1", clock: fixedClock() });
        const sm = new FakeSessionManager(`sid-${toolName}`, `/tmp/${toolName}.jsonl`);
        const ctx = makeCtx(sm);
        mapper.handle("session_start", { type: "session_start" }, ctx, 1);

        const toolCallId = `call_${toolName}`;
        const callRecords = mapper.handle(
          "tool_call",
          {
            type: "tool_call",
            toolName,
            toolCallId,
            input: toolName === "memory_search" ? { query: "adr" } : {},
          },
          ctx,
          1,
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
        const resRecords = mapper.handle(
          "message_end",
          { type: "message_end", message: toolMsg },
          ctx,
          1,
        );

        expect(callRecords, toolName).toHaveLength(1);
        expect(resRecords, toolName).toHaveLength(1);
        expect(callRecords[0].payload?.extension, toolName).toBe("corvus");
        expect(callRecords[0].payload?.memory_op, toolName).toBe(toolName);
        expect(resRecords[0].payload?.extension, toolName).toBe("corvus");
        expect(resRecords[0].payload?.memory_op, toolName).toBe(toolName);
      }

      for (const toolName of ["bash", "read"]) {
        const mapper = new OmpMapper({ harnessVersion: "19.2.1", clock: fixedClock() });
        const sm = new FakeSessionManager(`sid-${toolName}`, `/tmp/${toolName}.jsonl`);
        const ctx = makeCtx(sm);
        mapper.handle("session_start", { type: "session_start" }, ctx, 1);

        const toolCallId = `call_${toolName}`;
        const callRecords = mapper.handle(
          "tool_call",
          { type: "tool_call", toolName, toolCallId, input: {} },
          ctx,
          1,
        );
        const toolMsg = {
          role: "toolResult",
          toolCallId,
          toolName,
          content: [{ type: "text", text: "ok" }],
          isError: false,
          timestamp: 1795575575000,
        };
        sm.push({ type: "message", id: `msg_${toolName}`, message: toolMsg });
        const resRecords = mapper.handle(
          "message_end",
          { type: "message_end", message: toolMsg },
          ctx,
          1,
        );

        expect(callRecords[0].payload?.extension, toolName).toBeUndefined();
        expect(callRecords[0].payload?.memory_op, toolName).toBeUndefined();
        expect(resRecords[0].payload?.extension, toolName).toBeUndefined();
        expect(resRecords[0].payload?.memory_op, toolName).toBeUndefined();
      }
    });

    test("does not misclassify MCP-shadowed memory tools as Corvus native", () => {
      for (const toolName of [
        "memory_search",
        "memory_inspect",
        "memory_write",
        "memory_review",
      ] as const) {
        const mapper = new OmpMapper({ harnessVersion: "19.2.1", clock: fixedClock() });
        const sm = new FakeSessionManager(`sid-mcp-${toolName}`, `/tmp/mcp-${toolName}.jsonl`);
        const ctx = makeCtx(sm);
        mapper.handle("session_start", { type: "session_start" }, ctx, 1);

        const mcpMsg = {
          role: "toolResult",
          toolCallId: `call_mcp_${toolName}`,
          toolName,
          content: [{ type: "text", text: "{}" }],
          details: { serverName: "other-mcp", mcpToolName: toolName },
          isError: false,
          timestamp: 1795575576000,
        };
        sm.push({ type: "message", id: `msg_mcp_${toolName}`, message: mcpMsg });
        const records = mapper.handle(
          "message_end",
          { type: "message_end", message: mcpMsg },
          ctx,
          1,
        );

        expect(records, toolName).toHaveLength(1);
        expect(records[0].payload?.mcp_server, toolName).toBe("other-mcp");
        expect(records[0].payload?.extension, toolName).toBeUndefined();
        expect(records[0].payload?.memory_op, toolName).toBeUndefined();
      }
    });
  });

  describe("custom message exclusion", () => {
    test("ignores corvus-memory custom_message even as leafId", () => {
      const mapper = new OmpMapper({ clock: fixedClock() });
      const sid = "sid-custom-mem-exclusion";
      const sm = new FakeSessionManager(sid, "/tmp/exclusion.jsonl");
      const ctx = makeCtx(sm);

      mapper.handle("session_start", {}, ctx, 1);

      // omp appends the user message then before_agent_start appends the corvus-memory
      // custom_message, so leafId already points to the custom_message when message_end fires.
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
      expect(sm.getLeafId()).toBe("f03b2ffc");

      const userRecords = mapper.handle("message_end", { message: userMsg }, ctx, 1);
      expect(userRecords).toHaveLength(1);
      expect(userRecords[0].kind).toBe("user_msg");
      expect(userRecords[0].source_key).toBe("9f7ba2a2");
      expect(userRecords[0].attribution).toEqual({ message_id: "9f7ba2a2" });

      // Even when timestamps differ (forcing Pass 2/3), leafId must never be chosen.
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
      expect(sm.getLeafId()).toBe("bbbb2222");
      const userRecords2 = mapper.handle("message_end", { message: userMsg2 }, ctx, 1);
      expect(userRecords2[0].source_key).toBe("aaaa1111");

      const customRecords = mapper.handle("message_end", { message: injectedCustomMsg }, ctx, 1);
      expect(customRecords).toEqual([]);
    });
  });

  describe("bash toolCommands", () => {
    test("extracts single-command toolCommands with field parity", () => {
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

      expect(records).toHaveLength(1);
      const tr = records[0];
      expect(tr.kind).toBe("tool_result");
      expect(tr.source_key).toBe("bash_single_1");
      expect(tr.payload?.tool_name).toBe("bash");
      expect(tr.payload?.is_error).toBe(false);
      expect(tr.payload?.mcp_server).toBeUndefined();
      expect(tr.payload?.mcp_tool_name).toBeUndefined();
      expect(tr.payload?.extension).toBeUndefined();
      expect(tr.payload?.memory_op).toBeUndefined();
      expect(tr.payload?.tool_commands).toEqual([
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

    test("preserves order across multi-command help and execute calls", () => {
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

      expect(records).toHaveLength(1);
      const cmds = records[0].payload?.tool_commands as Record<string, unknown>[];
      expect(cmds).toHaveLength(3);
      expect(cmds[0].mode).toBe("help");
      expect(cmds[0].has_inner).toBe(true);
      expect(cmds[0].args).toEqual({});
      expect("structured_content" in cmds[0]).toBe(false);
      expect(cmds[1].mode).toBe("execute");
      expect(cmds[1].mcp_tool_name).toBe("recall");
      expect(cmds[1].structured_content).toEqual({ retrieval_id: "ret-1", candidates: 1 });
      expect(cmds[2].mode).toBe("execute");
      expect(cmds[2].mcp_tool_name).toBe("cite");
      expect(cmds[2].structured_content).toEqual({ recorded: 1 });
    });

    test("emits has_inner false for pre-dispatch CLI arg errors", () => {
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

      expect(records).toHaveLength(1);
      const cmds = records[0].payload?.tool_commands as Record<string, unknown>[];
      expect(cmds).toHaveLength(3);
      expect(cmds[0]).toEqual({
        tool: "mcp__agent_memory_recall",
        mode: "execute",
        exit_code: 2,
        has_inner: false,
        args: {},
      });
      expect(cmds[1]).toEqual({
        tool: "mcp__agent_memory_cite",
        mode: "execute",
        exit_code: 2,
        has_inner: false,
        args: {},
      });
      expect(cmds[2]).toEqual({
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

    test("omits tool_commands for malformed details payloads", () => {
      for (const { label, details } of [
        { label: "string details", details: "not-an-object" as unknown },
        { label: "array details", details: ["not-an-object"] as unknown },
        { label: "null details", details: null as unknown },
        { label: "string toolCommands", details: { toolCommands: "not-an-array" } as unknown },
        { label: "object toolCommands", details: { toolCommands: { tool: "bad" } } as unknown },
        { label: "null toolCommands", details: { toolCommands: null } as unknown },
        { label: "empty toolCommands", details: { toolCommands: [] } as unknown },
        { label: "non-object items", details: { toolCommands: [null, "bad", 42, []] } as unknown },
      ]) {
        const mapper = new OmpMapper({ clock: fixedClock() });
        const sm = new FakeSessionManager("sid-malformed", "/tmp/malformed.jsonl");
        const ctx = makeCtx(sm);
        mapper.handle("session_start", {}, ctx, 1);

        const records = mapper.handle(
          "message_end",
          {
            message: {
              role: "toolResult",
              toolCallId: "bash_bad",
              toolName: "bash",
              isError: false,
              timestamp: 1795575583000,
              content: [{ type: "text", text: "ok" }],
              details: details as Record<string, unknown>,
            },
          },
          ctx,
          1,
        );
        expect(records, label).toHaveLength(1);
        expect("tool_commands" in (records[0].payload ?? {}), label).toBe(false);
      }
    });

    test("preserves top-level MCP metadata with sanitized commands", () => {
      const mapper = new OmpMapper({ clock: fixedClock() });
      const sm = new FakeSessionManager("sid-mixed", "/tmp/mixed.jsonl");
      const ctx = makeCtx(sm);
      mapper.handle("session_start", {}, ctx, 1);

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

      expect(mixed).toHaveLength(1);
      expect(mixed[0].payload?.mcp_server).toBe("top-server");
      expect(mixed[0].payload?.mcp_tool_name).toBe("top-tool");
      expect(mixed[0].payload?.tool_commands).toEqual([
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

  describe("helper formatting", () => {
    test("formats tool calls and extracts content deterministically", () => {
      expect(renderToolCall("read", { b: 2, a: 1 })).toBe('read {"a":1,"b":2}');
      expect(
        extractContentText([
          { type: "text", text: "a" },
          { type: "image", mimeType: "image/png" },
        ]),
      ).toEqual({ text: "a", hasToolCalls: false, nonTextTypes: ["image"] });
    });
  });
});

describe("RecordSink and CaptureRuntime", () => {
  describe("hooks and CLI args", () => {
    test("builds mem records arguments cleanly", () => {
      expect(buildMemArgs({ mem: "/bin/mem" })).toEqual(["records"]);
      expect(
        buildMemArgs({ mem: "/bin/mem", home: "/tmp/h", port: 9494, spoolOnly: true }),
      ).toEqual(["--home", "/tmp/h", "--port", "9494", "records", "--spool-only"]);
    });

    test("registers all 14 expected HOOK_EVENTS on attach", ({ cleanup }) => {
      const expectedEvents = [
        "session_start",
        "session_before_switch",
        "session_switch",
        "session_before_branch",
        "session_branch",
        "session_clear",
        "before_subagent_spawn",
        "message_end",
        "tool_call",
        "turn_end",
        "session_compact",
        "session_stop",
        "agent_end",
        "session_shutdown",
      ];
      expect([...HOOK_EVENTS] as string[]).toEqual(expectedEvents);

      const runtime = cleanup.track(
        createRuntime({ config: { mem: "/bin/true" }, report: () => {} }),
        (r) => r.closeNow(),
      );
      const pi = new FakePi();
      runtime.attach(pi);

      for (const event of expectedEvents) {
        const handlers = pi.handlers.get(event) ?? [];
        expect(handlers.length, `expected handler registered for ${event}`).toBeGreaterThanOrEqual(
          1,
        );
      }
    });
  });

  describe("failure handling and backpressure", () => {
    test("reports missing mem binary once without blocking hooks", async ({ cleanup }) => {
      const errors: string[] = [];
      const runtime = cleanup.track(
        createRuntime({
          config: { mem: "/nonexistent/path/to/mem-missing-binary" },
          report: (msg) => errors.push(msg),
          clock: fixedClock(),
        }),
        (r) => r.closeNow(),
      );
      const pi = new FakePi();
      runtime.attach(pi);
      const sm = new FakeSessionManager("sid-missing", "/tmp/m.jsonl");
      const ctx = makeCtx(sm);

      const start = Date.now();
      expect(pi.emit("session_start", {}, ctx)).toEqual([undefined]);
      const u = { role: "user", content: "hello", timestamp: 1795575492990 };
      sm.push({ type: "message", id: "885b6630", message: u });
      pi.emit("message_end", { message: u }, ctx);
      pi.emit("tool_call", { toolName: "read", toolCallId: "c1", input: { path: "x" } }, ctx);
      expect(Date.now() - start).toBeLessThan(200);

      await expect.poll(() => errors.length, { interval: 10 }).toBe(1);
      pi.emit("tool_call", { toolName: "read", toolCallId: "c2", input: { path: "y" } }, ctx);
      pi.emit("session_shutdown", {}, ctx);
      await Bun.sleep(40);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/corvus:/);
    });

    test("reports dead mem process once and keeps omp working", async ({ tmpDir, cleanup }) => {
      const deadScript = join(tmpDir, "mem");
      writeFileSync(deadScript, "#!/bin/sh\necho 'boom on stderr' >&2\nexit 1\n");
      chmodSync(deadScript, 0o755);

      const errors: string[] = [];
      const runtime = cleanup.track(
        createRuntime({
          config: { mem: deadScript },
          report: (msg) => errors.push(msg),
          clock: fixedClock(),
        }),
        (r) => r.closeNow(),
      );
      const pi = new FakePi();
      runtime.attach(pi);
      const sm = new FakeSessionManager("sid-dead", "/tmp/d.jsonl");
      const ctx = makeCtx(sm);

      pi.emit("session_start", {}, ctx);
      await expect.poll(() => errors.length, { interval: 10 }).toBe(1);
      pi.emit("tool_call", { toolName: "bash", toolCallId: "c1", input: { command: "ls" } }, ctx);
      pi.emit("session_shutdown", {}, ctx);
      await Bun.sleep(40);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/exit code 1|pipe failed/);
    });

    test("trips backpressure stall once for slow mem process", async ({ tmpDir, cleanup }) => {
      const pidFile = join(tmpDir, "slow.pid");
      const slowScript = join(tmpDir, "mem");
      writeFileSync(slowScript, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 2\n`);
      chmodSync(slowScript, 0o755);
      cleanup.add(() => killPidFromFile(pidFile));

      const errors: string[] = [];
      const sink = cleanup.track(
        new RecordSink(
          {
            mem: slowScript,
            stallTimeoutMs: 100,
            maxBufferedBytes: 512 * 1024,
          },
          (msg) => errors.push(msg),
        ),
        (s) => s.closeNow(),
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
      expect(Date.now() - t0).toBeLessThan(200);

      await expect.poll(() => errors.length, { interval: 10, timeout: 2000 }).toBe(1);
      sink.write({
        v: 1,
        agent_id: AGENT_ID,
        harness_session_id: "sid-slow",
        kind: "note",
        ts: "2026-11-25T03:00:01.000Z",
        source_key: "after-stall",
        content: "ignored",
      });
      await Bun.sleep(100);
      expect(errors).toHaveLength(1);
      expect(sink.isFailed).toBe(true);
    });

    test("enforces maxBufferedBytes and drains inFlightBytes", async ({ tmpDir, cleanup }) => {
      const catScript = join(tmpDir, "mem");
      writeFileSync(catScript, "#!/bin/sh\nexec cat > /dev/null\n");
      chmodSync(catScript, 0o755);

      const errors: string[] = [];
      const sink = cleanup.track(
        new RecordSink({ mem: catScript, maxBufferedBytes: 128 }, (msg) => errors.push(msg)),
        (s) => s.closeNow(),
      );

      // Single record over maxBufferedBytes fails immediately without looping.
      sink.write({
        v: 1,
        agent_id: AGENT_ID,
        harness_session_id: "sid-bytes",
        kind: "note",
        ts: "2026-11-25T03:00:00.000Z",
        source_key: "too-big",
        content: "a".repeat(200),
      });
      expect(sink.isFailed).toBe(true);
      expect(sink.inFlightBytes).toBe(0);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/not keeping up/);

      // Normal record drains cleanly back to 0 inFlightBytes.
      const errors2: string[] = [];
      const sink2 = cleanup.track(
        new RecordSink({ mem: catScript }, (msg) => errors2.push(msg)),
        (s) => s.closeNow(),
      );
      sink2.write({
        v: 1,
        agent_id: AGENT_ID,
        harness_session_id: "sid-bytes",
        kind: "note",
        ts: "2026-11-25T03:00:00.000Z",
        source_key: "small",
        content: "ok",
      });
      await expect.poll(() => sink2.inFlightBytes, { interval: 10 }).toBe(0);
      expect(errors2).toEqual([]);
    });

    test("unrefs child so long-lived mem does not block exit", ({ tmpDir, cleanup }) => {
      const pidFile = join(tmpDir, "child.pid");
      const hungScript = join(tmpDir, "mem");
      writeFileSync(hungScript, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 15\n`);
      chmodSync(hungScript, 0o755);
      cleanup.add(() => killPidFromFile(pidFile));

      const sinkPath = resolve(import.meta.dir, "../src/extension/sink.ts");
      const runner = join(tmpDir, "run.ts");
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
// Intentionally do not call closeNow(); process should exit promptly because child is unref'd.
setTimeout(() => {}, 20);
`,
      );

      const t0 = Date.now();
      const proc = Bun.spawnSync([process.execPath, runner], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const elapsed = Date.now() - t0;
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      expect(elapsed).toBeLessThan(2_000);
    });

    test("reports malformed config.json once and disables capture", ({ tmpDir, cleanup }) => {
      const badCfg = join(tmpDir, "config.json");
      writeFileSync(badCfg, "{not json");
      const loaded = loadExtensionConfig(badCfg);
      expect(loaded.error).toBeDefined();

      const errors: string[] = [];
      const runtime = cleanup.track(
        createRuntime({
          configPath: badCfg,
          report: (msg) => errors.push(msg),
        }),
        (r) => r.closeNow(),
      );
      const pi = new FakePi();
      runtime.attach(pi);
      expect(errors).toHaveLength(1);
      pi.emit("session_start", {}, makeCtx(new FakeSessionManager("sid-1", "/tmp/a.jsonl")));
      expect(errors).toHaveLength(1);
    });
  });

  describe("delivery and lifecycle", () => {
    test("delivers post-shutdown tail records across sessions", async ({ tmpDir, cleanup }) => {
      const outPath = join(tmpDir, "captured.jsonl");
      const donePath = join(tmpDir, "done");
      const fakeMem = join(tmpDir, "mem");
      writeFileSync(fakeMem, `#!/bin/sh\ncat > "${outPath}"\necho done > "${donePath}"\n`);
      chmodSync(fakeMem, 0o755);

      const errors: string[] = [];
      const runtime = cleanup.track(
        createRuntime(
          {
            config: { mem: fakeMem, closeDelayMs: 40 },
            report: (msg) => errors.push(msg),
            clock: fixedClock(),
          },
          "19.1.1",
        ),
        (r) => r.closeNow(),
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

      // Emit a late toolResult within closeDelayMs to prove post-shutdown tail delivery.
      await Bun.sleep(10);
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

      await expect
        .poll(() => readTrimmedFile(donePath), { interval: 10, timeout: 2000 })
        .toBe("done");

      expect(errors).toEqual([]);
      const lines = readNonEmptyLines(outPath).map((line) => JSON.parse(line) as CaptureRecord);
      expect(lines.map((r) => [r.harness_session_id, r.kind])).toEqual([
        ["sid-main", "session_start"],
        ["sid-sub", "session_start"],
        ["sid-main", "session_end"],
        ["sid-sub", "tool_call"],
        ["sid-sub", "session_end"],
        ["sid-sub", "tool_result"],
      ]);
    });

    test("respawns mem records for new session after idle drain", async ({ tmpDir, cleanup }) => {
      const outPath = join(tmpDir, "captured.jsonl");
      const countPath = join(tmpDir, "starts.log");
      const exitPath = join(tmpDir, "exits.log");
      const fakeMem = join(tmpDir, "mem");
      writeFileSync(
        fakeMem,
        `#!/bin/sh\necho start >> "${countPath}"\ncat >> "${outPath}"\necho exit >> "${exitPath}"\n`,
      );
      chmodSync(fakeMem, 0o755);

      const errors: string[] = [];
      const runtime = cleanup.track(
        createRuntime(
          {
            config: { mem: fakeMem, closeDelayMs: 15 },
            report: (msg) => errors.push(msg),
            clock: fixedClock(),
          },
          "19.2.1",
        ),
        (r) => r.closeNow(),
      );

      const pi1 = new FakePi();
      runtime.attach(pi1);
      const sm1 = new FakeSessionManager("sid-1", "/tmp/1.jsonl");
      const ctx1 = makeCtx(sm1);
      pi1.emit("session_start", {}, ctx1);
      pi1.emit("session_shutdown", {}, ctx1);

      await expect
        .poll(() => readNonEmptyLines(outPath).length, { interval: 10, timeout: 2000 })
        .toBe(2);
      await expect
        .poll(() => readNonEmptyLines(exitPath).length, { interval: 10, timeout: 2000 })
        .toBe(1);

      const pi2 = new FakePi();
      runtime.attach(pi2);
      const sm2 = new FakeSessionManager("sid-2", "/tmp/2.jsonl");
      const ctx2 = makeCtx(sm2);
      pi2.emit("session_start", {}, ctx2);
      pi2.emit("session_shutdown", {}, ctx2);

      await expect
        .poll(() => readNonEmptyLines(outPath).length, { interval: 10, timeout: 2000 })
        .toBe(4);
      await expect
        .poll(() => readNonEmptyLines(exitPath).length, { interval: 10, timeout: 2000 })
        .toBe(2);

      expect(errors).toEqual([]);
      const lines = readNonEmptyLines(outPath).map((line) => JSON.parse(line) as CaptureRecord);
      expect(lines.map((r) => [r.harness_session_id, r.kind])).toEqual([
        ["sid-1", "session_start"],
        ["sid-1", "session_end"],
        ["sid-2", "session_start"],
        ["sid-2", "session_end"],
      ]);
      expect(readNonEmptyLines(countPath)).toHaveLength(2);
    });
  });
});
