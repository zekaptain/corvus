import { describe, expect, test } from "bun:test";

import {
  type OmpContext,
  OmpHost,
  projectOf,
  readBranchEntries,
  readEntries,
  readHeaderTimestamp,
  readLeafId,
  readSessionFile,
  readSessionId,
  readSessionRef,
} from "../src/extension/omp.ts";
import { FakePi, FakeSessionManager } from "./helpers/fake-omp.ts";

function fail(message = "boom"): () => never {
  return () => {
    throw new Error(message);
  };
}

function captureStderr(fn: () => void): string[] {
  const chunks: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stderr.write = origWrite;
  }
  return chunks;
}

describe("omp host adapter", () => {
  describe("projectOf", () => {
    test("extracts project name across path formats", () => {
      for (const { label, cwd, expected } of [
        { label: "POSIX path", cwd: "/tmp/repos/corvus", expected: "corvus" },
        { label: "trailing slashes", cwd: "/tmp/repos/corvus///", expected: "corvus" },
        { label: "Windows path", cwd: "C:\\work\\agent-memory\\", expected: "agent-memory" },
        { label: "root slash", cwd: "/", expected: undefined },
        { label: "empty string", cwd: "", expected: undefined },
        { label: "undefined", cwd: undefined, expected: undefined },
      ]) {
        expect(projectOf(cwd), label).toBe(expected);
      }
    });
  });

  describe("session readers", () => {
    test("reads session metadata from a valid sessionManager", () => {
      const sm = new FakeSessionManager("  sid-1  ", {
        sessionFile: "/tmp/sessions/sid-1.jsonl",
        entries: [{ type: "message", id: "e1" }],
        branchEntries: [{ type: "message", id: "b1" }],
        headerTs: "2026-11-25T03:00:00.000Z",
      });
      const validCtx: OmpContext = { cwd: "/tmp/repos/corvus/", sessionManager: sm };

      expect(readSessionRef(validCtx)).toEqual({
        harnessSessionId: "sid-1",
        cwd: "/tmp/repos/corvus/",
        project: "corvus",
      });
      expect(readSessionFile(validCtx)).toBe("/tmp/sessions/sid-1.jsonl");
      expect(readLeafId(validCtx)).toBe("b1");
      expect(readEntries(validCtx)).toEqual([{ type: "message", id: "e1" }]);
      expect(readBranchEntries(validCtx)).toEqual([{ type: "message", id: "b1" }]);
      expect(readHeaderTimestamp(validCtx)).toBe("2026-11-25T03:00:00.000Z");

      const entriesOnlyCtx: OmpContext = {
        sessionManager: { getEntries: () => [{ type: "message", id: "e-only" }] },
      };
      expect(readBranchEntries(entriesOnlyCtx)).toEqual([{ type: "message", id: "e-only" }]);
    });

    test("falls back safely when sessionManager methods throw", () => {
      const brokenCtx: OmpContext = {
        cwd: "   ",
        sessionManager: {
          getSessionId: fail(),
          getSessionFile: fail(),
          getLeafId: fail(),
          getEntries: fail(),
          getBranch: fail(),
          getHeader: fail(),
        },
      };

      expect(readSessionId(brokenCtx)).toBeUndefined();
      expect(readSessionRef(brokenCtx)).toEqual({
        harnessSessionId: undefined,
        cwd: undefined,
        project: undefined,
      });
      expect(readSessionFile(brokenCtx)).toBeUndefined();
      expect(readLeafId(brokenCtx)).toBeUndefined();
      expect(readEntries(brokenCtx)).toEqual([]);
      expect(readBranchEntries(brokenCtx)).toEqual([]);
      expect(readHeaderTimestamp(brokenCtx)).toBeUndefined();
    });
  });

  describe("warnings and command output", () => {
    test("deduplicates warnings per channel across reporter, UI, and stderr", () => {
      const reported: string[] = [];
      const customHost = new OmpHost((msg) => reported.push(msg));
      customHost.warnOnce("config", "corvus: bad config");
      customHost.warnOnce("config", "corvus: ignored duplicate");
      customHost.warnOnce("hook", "corvus: hook error");
      expect(reported).toEqual(["corvus: bad config", "corvus: hook error"]);

      const uiNotices: Array<{ msg: string; level?: string }> = [];
      const uiHost = new OmpHost();
      uiHost.rememberContext({
        hasUI: true,
        ui: { notify: (msg, level) => uiNotices.push({ msg, level }) },
      });
      uiHost.emitWarning("corvus: ui warning");
      expect(uiNotices).toEqual([{ msg: "corvus: ui warning", level: "warning" }]);

      const stderrChunks = captureStderr(() => {
        const throwingHost = new OmpHost();
        throwingHost.rememberContext({ hasUI: true, ui: { notify: fail("ui crashed") } });
        throwingHost.emitWarning("corvus: fallback stderr");
      });
      expect(stderrChunks).toEqual(["corvus: fallback stderr\n"]);
    });

    test("emits command output and tolerates throwing host callbacks", () => {
      const host = new OmpHost();
      const pi = new FakePi();
      const notices: Array<{ msg: string; level?: string }> = [];
      const statuses: Array<{ key: string; text: string | undefined }> = [];

      const okResult = host.emitCommandOutput(
        pi,
        {
          hasUI: true,
          ui: {
            notify: (msg, level) => notices.push({ msg, level }),
            setStatus: (key, text) => statuses.push({ key, text }),
          },
        },
        {
          customType: "corvus-command",
          content: "Corvus Status",
          summary: "corvus: ok",
          level: "info",
          statusKey: "corvus",
          uiStatus: "corvus: ok",
        },
      );
      expect(okResult).toEqual({ content: "Corvus Status" });
      expect(pi.sentMessages).toEqual([
        { customType: "corvus-command", content: "Corvus Status", display: true },
      ]);
      expect(notices).toEqual([{ msg: "corvus: ok", level: "info" }]);
      expect(statuses).toEqual([{ key: "corvus", text: "corvus: ok" }]);

      const safeResult = host.emitCommandOutput(
        { sendMessage: fail("send failed") },
        { hasUI: true, ui: { notify: fail("notify failed"), setStatus: fail("status failed") } },
        {
          customType: "corvus-command",
          content: "Still returned",
          summary: "summary",
          level: "warning",
          statusKey: "corvus",
          uiStatus: "corvus: degraded",
        },
      );
      expect(safeResult).toEqual({ content: "Still returned" });
    });
  });
});
