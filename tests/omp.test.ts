import { describe, it } from "bun:test";
import assert from "node:assert/strict";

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
    const sm = new FakeSessionManager("  sid-1  ", {
      sessionFile: "/tmp/sessions/sid-1.jsonl",
      entries: [{ type: "message", id: "e1" }],
      branchEntries: [{ type: "message", id: "b1" }],
      headerTs: "2026-11-25T03:00:00.000Z",
    });
    const validCtx: OmpContext = { cwd: "/tmp/repos/corvus/", sessionManager: sm };

    assert.deepEqual(readSessionRef(validCtx), {
      harnessSessionId: "sid-1",
      cwd: "/tmp/repos/corvus/",
      project: "corvus",
    });
    assert.equal(readSessionFile(validCtx), "/tmp/sessions/sid-1.jsonl");
    assert.equal(readLeafId(validCtx), "b1");
    assert.deepEqual(readEntries(validCtx), [{ type: "message", id: "e1" }]);
    assert.deepEqual(readBranchEntries(validCtx), [{ type: "message", id: "b1" }]);
    assert.equal(readHeaderTimestamp(validCtx), "2026-11-25T03:00:00.000Z");

    // Falls back from getBranch to getEntries when getBranch is absent
    const entriesOnlyCtx: OmpContext = {
      sessionManager: { getEntries: () => [{ type: "message", id: "e-only" }] },
    };
    assert.deepEqual(readBranchEntries(entriesOnlyCtx), [{ type: "message", id: "e-only" }]);

    // Defensive fallback when every sessionManager method throws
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
    const stderrChunks = captureStderr(() => {
      const throwingHost = new OmpHost();
      throwingHost.rememberContext({ hasUI: true, ui: { notify: fail("ui crashed") } });
      throwingHost.emitWarning("corvus: fallback stderr");
    });
    assert.deepEqual(stderrChunks, ["corvus: fallback stderr\n"]);
  });

  it("emits command output via sendMessage, notify, and setStatus while tolerating throwing host callbacks", () => {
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
    assert.deepEqual(okResult, { content: "Corvus Status" });
    assert.deepEqual(pi.sentMessages, [
      { customType: "corvus-command", content: "Corvus Status", display: true },
    ]);
    assert.deepEqual(notices, [{ msg: "corvus: ok", level: "info" }]);
    assert.deepEqual(statuses, [{ key: "corvus", text: "corvus: ok" }]);

    // Throwing host callbacks never crash command emission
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
    assert.deepEqual(safeResult, { content: "Still returned" });
  });
});
