import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { BridgeClient, buildBridgeArgs } from "../src/extension/bridge.ts";

function writeFakeBridgeScript(dir: string, bodyTs: string, name = "mem"): string {
  const scriptTs = join(dir, `${name}-bridge.ts`);
  const wrapper = join(dir, name);
  writeFileSync(scriptTs, bodyTs);
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptTs)} "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  return wrapper;
}

describe("BridgeClient — NDJSON transport", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "corvus-bridge-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("builds mem bridge CLI args", () => {
    assert.deepEqual(buildBridgeArgs({ mem: "mem" }), ["bridge", "--agent", "oh-my-pi"]);
    assert.deepEqual(
      buildBridgeArgs({
        mem: "/opt/bin/mem",
        home: "/tmp/h",
        port: 9595,
        agentId: "custom-agent",
      }),
      ["--home", "/tmp/h", "--port", "9595", "bridge", "--agent", "custom-agent"],
    );
  });

  it("spawns lazily once and matches chunked out-of-order responses", async () => {
    const argvLog = join(tempDir, "argv.log");
    const spawnCountLog = join(tempDir, "spawns.log");
    const fakeMem = writeFakeBridgeScript(
      tempDir,
      `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
appendFileSync(${JSON.stringify(spawnCountLog)}, "spawn\\n");

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) handle(JSON.parse(line));
    idx = buf.indexOf("\\n");
  }
});

function handle(req: Record<string, unknown>) {
  if (req.op === "recall") {
    // Delay the first request slightly and emit its response in two chunks to test buffering & out-of-order ids.
    setTimeout(() => {
      const res = JSON.stringify({
        id: req.id,
        ok: true,
        result: {
          degraded: false,
          retrieval_id: "11111111-1111-1111-1111-111111111111",
          echoed: req,
          items: [],
        },
      }) + "\\n";
      const mid = Math.floor(res.length / 2);
      process.stdout.write(res.slice(0, mid));
      setTimeout(() => process.stdout.write(res.slice(mid)), 10);
    }, 35);
    return;
  }
  if (req.op === "review") {
    process.stdout.write(JSON.stringify({
      id: req.id,
      ok: false,
      error: { code: "validation_error", message: "agents cannot approve" },
    }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({
    id: req.id,
    ok: true,
    result: { reachable: true, echoed: req },
  }) + "\\n");
}
`,
    );

    const warnings: string[] = [];
    const client = new BridgeClient({ mem: fakeMem, home: "/tmp/ledger", port: 9696 }, (msg) =>
      warnings.push(msg),
    );

    // Lazy: nothing spawned before first call.
    assert.equal(client.statusSnapshot().running, false);

    // Concurrent calls: status finishes before chunked recall.
    const [r1, r2, r3] = await Promise.all([
      client.call(
        "recall",
        { harnessSessionId: "sid-1", cwd: "/work/repo", project: "repo" },
        { query: "adr" },
      ),
      client.call("status", { harnessSessionId: "sid-2", cwd: "/work/other" }, {}),
      client.call(
        "review",
        { harnessSessionId: "sid-1" },
        { action: "approve", memory_id: "m1", reason: "x" },
      ),
    ]);

    assert.equal(r1.ok, true);
    if (r1.ok) {
      assert.equal(r1.result.retrieval_id, "11111111-1111-1111-1111-111111111111");
      assert.deepEqual(r1.result.echoed, {
        id: "1",
        op: "recall",
        harness_session_id: "sid-1",
        cwd: "/work/repo",
        project: "repo",
        args: { query: "adr" },
      });
    }

    assert.equal(r2.ok, true);
    if (r2.ok) {
      assert.equal(r2.result.reachable, true);
      assert.deepEqual(r2.result.echoed, {
        id: "2",
        op: "status",
        harness_session_id: "sid-2",
        cwd: "/work/other",
        project: null,
        args: {},
      });
    }

    // Application-level validation_error does NOT tear down child or emit transport warnings.
    assert.equal(r3.ok, false);
    if (!r3.ok) {
      assert.equal(r3.transportFailure, false);
      assert.equal(r3.error.code, "validation_error");
      assert.equal(r3.error.message, "agents cannot approve");
    }

    assert.deepEqual(warnings, []);
    assert.equal(readFileSync(spawnCountLog, "utf8").trim().split("\n").length, 1);
    assert.deepEqual(JSON.parse(readFileSync(argvLog, "utf8").trim()), [
      "--home",
      "/tmp/ledger",
      "--port",
      "9696",
      "bridge",
      "--agent",
      "oh-my-pi",
    ]);

    const snap = client.statusSnapshot();
    assert.equal(snap.running, true);
    assert.ok(snap.pid !== null && snap.pid > 0);
    assert.equal(snap.totalCalls, 3);
    assert.equal(snap.failedCalls, 1);

    client.close();
    assert.equal(client.statusSnapshot().running, false);
    assert.equal(client.statusSnapshot().closed, true);
    const resAfterClose = await client.call("status", { harnessSessionId: "sid-1" });
    assert.equal(resAfterClose.ok, false);
    if (!resAfterClose.ok) {
      assert.equal(resAfterClose.error.code, "closed");
      assert.equal(resAfterClose.transportFailure, true);
    }
    assert.deepEqual(warnings, []);
  });

  it("rejects blank harnessSessionId without spawning", async () => {
    const spawnLog = join(tempDir, "should-not-exist");
    const fakeMem = writeFakeBridgeScript(
      tempDir,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(spawnLog)}, "spawned");
`,
    );

    const warnings: string[] = [];
    const client = new BridgeClient({ mem: fakeMem }, (msg) => warnings.push(msg));
    const res = await client.call("status", { harnessSessionId: "   " }, {});
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.code, "invalid_args");
      assert.equal(res.transportFailure, false);
    }
    assert.equal(client.statusSnapshot().running, false);
    assert.deepEqual(warnings, []);
    client.close();
  });

  it("kills wedged child on timeout, warns once, and respawns", async () => {
    const pidsFile = join(tempDir, "pids.log");
    const fakeMem = writeFakeBridgeScript(
      tempDir,
      `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(pidsFile)}, String(process.pid) + "\\n");

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) {
      const req = JSON.parse(line);
      if (req.args?.hang) {
        // Intentionally never respond to wedge this bridge process.
        return;
      }
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true, pid: process.pid } }) + "\\n");
    }
    idx = buf.indexOf("\\n");
  }
});
`,
    );

    const warnings: string[] = [];
    const client = new BridgeClient({ mem: fakeMem, toolTimeoutMs: 150 }, (msg) =>
      warnings.push(msg),
    );

    // Call 1 hangs and times out.
    const res1 = await client.call("recall", { harnessSessionId: "sid-timeout" }, { hang: true });
    assert.equal(res1.ok, false);
    if (!res1.ok) {
      assert.equal(res1.error.code, "bridge_timeout");
      assert.equal(res1.transportFailure, true);
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /timed out/);
    assert.equal(client.statusSnapshot().running, false);
    assert.equal(client.isHealthy(), false);

    // Call 2 hangs and times out too — warning must NOT repeat.
    const res2 = await client.call("recall", { harnessSessionId: "sid-timeout" }, { hang: true });
    assert.equal(res2.ok, false);
    assert.equal(warnings.length, 1);

    // Call 3 succeeds on a freshly spawned child.
    const res3 = await client.call(
      "status",
      { harnessSessionId: "sid-timeout" },
      {},
      { timeoutMs: 1000 },
    );
    assert.equal(res3.ok, true);
    assert.equal(client.isHealthy(), true);
    const pids = readFileSync(pidsFile, "utf8").trim().split("\n");
    assert.equal(pids.length, 3);
    assert.notEqual(pids[0], pids[2]);

    client.close();
  });

  it("cancels pre-aborted and mid-flight AbortSignal calls and respawns", async () => {
    const pidsFile = join(tempDir, "abort-pids.log");
    const bridgeSpawnMarker = join(tempDir, "bridge-spawned");
    const fakeMem = writeFakeBridgeScript(
      tempDir,
      `import { appendFileSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(bridgeSpawnMarker)}, "1\\n");
appendFileSync(${JSON.stringify(pidsFile)}, String(process.pid) + "\\n");

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) {
      const req = JSON.parse(line);
      if (req.args?.slow) {
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { late: true } }) + "\\n");
        }, 5000);
        return;
      }
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) + "\\n");
    }
    idx = buf.indexOf("\\n");
  }
});
`,
    );

    const warnings: string[] = [];
    const client = new BridgeClient({ mem: fakeMem, toolTimeoutMs: 5000 }, (msg) =>
      warnings.push(msg),
    );

    // Pre-aborted signal returns immediately without spawning.
    const preAborted = new AbortController();
    preAborted.abort(new Error("already cancelled"));
    const res0 = await client.call(
      "recall",
      { harnessSessionId: "sid-abort" },
      { query: "x" },
      { signal: preAborted.signal },
    );
    assert.equal(res0.ok, false);
    if (!res0.ok) {
      assert.equal(res0.error.code, "aborted");
      assert.equal(res0.transportFailure, true);
    }
    assert.equal(client.statusSnapshot().running, false);
    assert.equal(existsSync(bridgeSpawnMarker), false);

    // Mid-flight abort resolves promptly and tears down the wedged child.
    const controller = new AbortController();
    const pending = client.call(
      "recall",
      { harnessSessionId: "sid-abort" },
      { slow: true },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(new Error("deadline exceeded")), 40);
    const res1 = await pending;
    assert.equal(res1.ok, false);
    if (!res1.ok) {
      assert.equal(res1.error.code, "aborted");
      assert.equal(res1.transportFailure, true);
      assert.match(res1.error.message, /deadline exceeded/);
    }
    assert.equal(warnings.length, 1);

    // Subsequent normal call respawns and succeeds.
    const res2 = await client.call("status", { harnessSessionId: "sid-abort" }, {});
    assert.equal(res2.ok, true);
    client.close();
  });

  it("reports missing binary and crashing bridge once", async () => {
    const warnings1: string[] = [];
    const missingClient = new BridgeClient({ mem: "/nonexistent/mem-missing" }, (msg) =>
      warnings1.push(msg),
    );
    const m1 = await missingClient.call("recall", { harnessSessionId: "sid-m" }, { query: "a" });
    const m2 = await missingClient.call("status", { harnessSessionId: "sid-m" }, {});
    assert.equal(m1.ok, false);
    assert.equal(m2.ok, false);
    if (!m1.ok) assert.equal(m1.transportFailure, true);
    assert.equal(warnings1.length, 1);
    missingClient.close();

    const deadScript = join(tempDir, "dead-mem");
    writeFileSync(deadScript, "#!/bin/sh\necho 'bridge fatal' >&2\nexit 1\n");
    chmodSync(deadScript, 0o755);

    const warnings2: string[] = [];
    const deadClient = new BridgeClient({ mem: deadScript }, (msg) => warnings2.push(msg));
    const d1 = await deadClient.call("recall", { harnessSessionId: "sid-d" }, { query: "a" });
    const d2 = await deadClient.call("recall", { harnessSessionId: "sid-d" }, { query: "b" });
    assert.equal(d1.ok, false);
    assert.equal(d2.ok, false);
    assert.equal(warnings2.length, 1);
    assert.match(warnings2[0], /corvus:/);
    deadClient.close();
  });

  it("handles malformed and non-object JSON stdout as protocol_error and respawns", async () => {
    const modeFile = join(tempDir, "protocol-mode");
    const fakeMem = writeFakeBridgeScript(
      tempDir,
      `import { readFileSync } from "node:fs";
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) {
      const req = JSON.parse(line);
      const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
      if (mode === "bad-json") {
        process.stdout.write("{not-valid-json\\n");
      } else if (mode === "non-object") {
        process.stdout.write("[1, 2, 3]\\n");
      } else {
        process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { recovered: true } }) + "\\n");
      }
    }
    idx = buf.indexOf("\\n");
  }
});
`,
    );

    const warnings: string[] = [];
    const client = new BridgeClient({ mem: fakeMem }, (msg) => warnings.push(msg));

    writeFileSync(modeFile, "bad-json");
    const r1 = await client.call("status", { harnessSessionId: "sid-proto" });
    assert.equal(r1.ok, false);
    if (!r1.ok) {
      assert.equal(r1.error.code, "protocol_error");
      assert.equal(r1.transportFailure, true);
    }
    assert.equal(client.statusSnapshot().running, false);
    assert.equal(warnings.length, 1);

    writeFileSync(modeFile, "non-object");
    const r2 = await client.call("status", { harnessSessionId: "sid-proto" });
    assert.equal(r2.ok, false);
    if (!r2.ok) {
      assert.equal(r2.error.code, "protocol_error");
      assert.equal(r2.transportFailure, true);
    }
    assert.equal(warnings.length, 1);

    writeFileSync(modeFile, "ok");
    const r3 = await client.call("status", { harnessSessionId: "sid-proto" });
    assert.equal(r3.ok, true);
    if (r3.ok) {
      assert.equal(r3.result.recovered, true);
    }
    client.close();
  });

  it("keeps event loop alive during calls and exits promptly when idle", () => {
    const pidFile = join(tempDir, "live-bridge.pid");
    const fakeMem = writeFakeBridgeScript(
      tempDir,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) {
      const req = JSON.parse(line);
      // Delay slightly so the event loop would drain if no ref were held during the call.
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) + "\\n");
      }, 60);
    }
    idx = buf.indexOf("\\n");
  }
});
// Keep child alive waiting for stdin indefinitely.
setTimeout(() => {}, 15000);
`,
    );

    const bridgePath = resolve(import.meta.dir, "../src/extension/bridge.ts");
    const runner = join(tempDir, "run-unref.ts");
    writeFileSync(
      runner,
      `import { BridgeClient } from ${JSON.stringify(bridgePath)};
const client = new BridgeClient({ mem: ${JSON.stringify(fakeMem)} }, () => {});
let closedEarly = false;
process.once("beforeExit", () => {
  closedEarly = true;
  client.close();
});
const res = await client.call("status", { harnessSessionId: "sid-unref" }, {});
if (!res.ok || closedEarly) {
  console.error("unexpected failure", { res, closedEarly });
  process.exit(2);
}
console.log(JSON.stringify({ ok: res.ok, closedEarly }));
// Intentionally do not call client.close(); process should exit immediately after call settles.
`,
    );

    const t0 = Date.now();
    const proc = Bun.spawnSync([process.execPath, runner], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const elapsed = Date.now() - t0;
    assert.equal(proc.exitCode, 0, proc.stderr.toString());
    const out = JSON.parse(proc.stdout.toString().trim()) as { ok: boolean; closedEarly: boolean };
    assert.equal(out.ok, true);
    assert.equal(out.closedEarly, false);
    assert.ok(
      elapsed >= 40 && elapsed < 2_000,
      `expected prompt exit after response with unref'd bridge, took ${elapsed}ms`,
    );

    try {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        process.kill(pid, "SIGTERM");
      }
    } catch {
      // Child may already be gone.
    }
  });

  it("forwards memory_atlas op and scopes payload cleanly over NDJSON", async () => {
    const fakeMem = writeFakeBridgeScript(
      tempDir,
      `let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) {
      const req = JSON.parse(line);
      process.stdout.write(JSON.stringify({
        id: req.id,
        ok: true,
        result: {
          degraded: false,
          strategy: "memory_atlas_v1",
          echo_op: req.op,
          echo_scopes: req.args.scopes ?? null,
          clusters: [],
          memories: [],
          relations: [],
        },
      }) + "\\n");
    }
    idx = buf.indexOf("\\n");
  }
});
`,
    );

    const client = new BridgeClient({ mem: fakeMem }, () => {});
    const res = await client.call(
      "memory_atlas",
      { harnessSessionId: "sid-atlas-wire", project: "corvus" },
      { scopes: ["*"], limit: 100 },
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.result.echo_op, "memory_atlas");
      assert.deepEqual(res.result.echo_scopes, ["*"]);
    }
    client.close();
  });
});
