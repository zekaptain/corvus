import { describe, it } from "bun:test";
import assert from "node:assert/strict";

import {
  type OmpCommandMessage,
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

describe("omp host adapter and defensive readers", () => {
  it("extracts project name from POSIX and Windows paths", () => {
    for (const [cwd, expected] of [
      ["/tmp/repos/corvus", "corvus"],
      ["/tmp/repos/corvus///", "corvus"],
      ["C:\\work\\agent-memory\\", "agent-memory"],
      ["/", undefined],
      ["", undefined],
      [undefined, undefined],
    ] as const) {
      assert.equal(projectOf(cwd), expected);
    }
  });

  it("reads session ref and falls back safely when sessionManager throws", () => {
    const validCtx: OmpContext = {
      cwd: "/tmp/repos/corvus/",
      sessionManager: {
        getSessionId: () => "  sid-1  ",
        getSessionFile: () => "/tmp/sessions/sid-1.jsonl",
        getLeafId: () => "leaf-9",
        getEntries: () => [{ type: "message", id: "e1" }],
        getBranch: () => [{ type: "message", id: "b1" }],
        getHeader: () => ({ timestamp: "2026-11-25T03:00:00.000Z" }),
      },
    };

    assert.deepEqual(readSessionRef(validCtx), {
      harnessSessionId: "sid-1",
      cwd: "/tmp/repos/corvus/",
      project: "corvus",
    });
    assert.equal(readSessionFile(validCtx), "/tmp/sessions/sid-1.jsonl");
    assert.equal(readLeafId(validCtx), "leaf-9");
    assert.deepEqual(readEntries(validCtx), [{ type: "message", id: "e1" }]);
    assert.deepEqual(readBranchEntries(validCtx), [{ type: "message", id: "b1" }]);
    assert.equal(readHeaderTimestamp(validCtx), "2026-11-25T03:00:00.000Z");

    // Falls back from getBranch to getEntries when getBranch is absent
    const entriesOnlyCtx: OmpContext = {
      sessionManager: {
        getEntries: () => [{ type: "message", id: "e-only" }],
      },
    };
    assert.deepEqual(readBranchEntries(entriesOnlyCtx), [{ type: "message", id: "e-only" }]);

    // Defensive fallback when every sessionManager method throws
    const brokenCtx: OmpContext = {
      cwd: "   ",
      sessionManager: {
        getSessionId: () => {
          throw new Error("boom");
        },
        getSessionFile: () => {
          throw new Error("boom");
        },
        getLeafId: () => {
          throw new Error("boom");
        },
        getEntries: () => {
          throw new Error("boom");
        },
        getBranch: () => {
          throw new Error("boom");
        },
        getHeader: () => {
          throw new Error("boom");
        },
      },
    };

    assert.equal(readSessionId(brokenCtx), undefined);
    assert.deepEqual(readSessionRef(brokenCtx), {
      harnessSessionId: undefined,
      cwd: undefined,
      project: undefined,
    });
    assert.equal(readSessionFile(brokenCtx), undefined);
    assert.equal(readLeafId(brokenCtx), undefined);
    assert.deepEqual(readEntries(brokenCtx), []);
    assert.deepEqual(readBranchEntries(brokenCtx), []);
    assert.equal(readHeaderTimestamp(brokenCtx), undefined);
  });

  it("dispatches warnings to custom reporter, last UI context, or stderr and deduplicates per channel", () => {
    const reported: string[] = [];
    const customHost = new OmpHost((msg) => reported.push(msg));
    customHost.warnOnce("config", "corvus: bad config");
    customHost.warnOnce("config", "corvus: ignored duplicate");
    customHost.warnOnce("hook", "corvus: hook error");
    assert.deepEqual(reported, ["corvus: bad config", "corvus: hook error"]);

    const uiNotices: Array<{ msg: string; level?: string }> = [];
    const uiHost = new OmpHost();
    uiHost.rememberContext({
      hasUI: true,
      ui: { notify: (msg, level) => uiNotices.push({ msg, level }) },
    });
    uiHost.emitWarning("corvus: ui warning");
    assert.deepEqual(uiNotices, [{ msg: "corvus: ui warning", level: "warning" }]);

    // Falls back to stderr when ui.notify throws
    const stderrChunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const throwingHost = new OmpHost();
      throwingHost.rememberContext({
        hasUI: true,
        ui: {
          notify: () => {
            throw new Error("ui crashed");
          },
        },
      });
      throwingHost.emitWarning("corvus: fallback stderr");
    } finally {
      process.stderr.write = origWrite;
    }
    assert.deepEqual(stderrChunks, ["corvus: fallback stderr\n"]);
  });

  it("emits command output via sendMessage, notify, and setStatus while tolerating throwing host callbacks", () => {
    const host = new OmpHost();
    const sent: OmpCommandMessage[] = [];
    const notices: Array<{ msg: string; level?: string }> = [];
    const statuses: Array<{ key: string; text: string }> = [];

    const okResult = host.emitCommandOutput(
      { sendMessage: (msg) => sent.push(msg) },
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
    assert.deepEqual(okResult, { content: "Corvus Status" });
    assert.deepEqual(sent, [
      { customType: "corvus-command", content: "Corvus Status", display: true },
    ]);
    assert.deepEqual(notices, [{ msg: "corvus: ok", level: "info" }]);
    assert.deepEqual(statuses, [{ key: "corvus", text: "corvus: ok" }]);

    // Throwing host callbacks never crash command emission
    const safeResult = host.emitCommandOutput(
      {
        sendMessage: () => {
          throw new Error("send failed");
        },
      },
      {
        hasUI: true,
        ui: {
          notify: () => {
            throw new Error("notify failed");
          },
          setStatus: () => {
            throw new Error("status failed");
          },
        },
      },
      {
        customType: "corvus-command",
        content: "Still returned",
        summary: "summary",
        level: "warning",
        statusKey: "corvus",
        uiStatus: "corvus: degraded",
      },
    );
    assert.deepEqual(safeResult, { content: "Still returned" });
  });
});
