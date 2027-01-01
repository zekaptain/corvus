import { describe, expect } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { BridgeClient, buildBridgeArgs } from "../src/extension/bridge.ts";
import { test } from "./helpers/fixtures.ts";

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

describe("BridgeClient", () => {
  describe("CLI args and NDJSON transport", () => {
    test("builds mem bridge CLI args", () => {
      expect(buildBridgeArgs({ mem: "mem" })).toEqual(["bridge", "--agent", "oh-my-pi"]);
      expect(
        buildBridgeArgs({
          mem: "/opt/bin/mem",
          home: "/tmp/h",
          port: 9595,
          agentId: "custom-agent",
        }),
      ).toEqual(["--home", "/tmp/h", "--port", "9595", "bridge", "--agent", "custom-agent"]);
    });

    test("spawns lazily once and matches chunked out-of-order responses", async ({
      tmpDir,
      cleanup,
    }) => {
      const argvLog = join(tmpDir, "argv.log");
      const spawnCountLog = join(tmpDir, "spawns.log");
      const fakeMem = writeFakeBridgeScript(
        tmpDir,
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
      const client = cleanup.track(
        new BridgeClient({ mem: fakeMem, home: "/tmp/ledger", port: 9696 }, (msg) =>
          warnings.push(msg),
        ),
        (c) => c.close(),
      );

      expect(client.statusSnapshot().running).toBe(false);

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

      expect(r1.ok).toBe(true);
      if (r1.ok) {
        expect(r1.result.retrieval_id).toBe("11111111-1111-1111-1111-111111111111");
        expect(r1.result.echoed).toEqual({
          id: "1",
          op: "recall",
          harness_session_id: "sid-1",
          cwd: "/work/repo",
          project: "repo",
          args: { query: "adr" },
        });
      }

      expect(r2.ok).toBe(true);
      if (r2.ok) {
        expect(r2.result.reachable).toBe(true);
        expect(r2.result.echoed).toEqual({
          id: "2",
          op: "status",
          harness_session_id: "sid-2",
          cwd: "/work/other",
          project: null,
          args: {},
        });
      }

      expect(r3.ok).toBe(false);
      if (!r3.ok) {
        expect(r3.transportFailure).toBe(false);
        expect(r3.error.code).toBe("validation_error");
        expect(r3.error.message).toBe("agents cannot approve");
      }

      expect(warnings).toEqual([]);
      expect(readFileSync(spawnCountLog, "utf8").trim().split("\n")).toHaveLength(1);
      expect(JSON.parse(readFileSync(argvLog, "utf8").trim())).toEqual([
        "--home",
        "/tmp/ledger",
        "--port",
        "9696",
        "bridge",
        "--agent",
        "oh-my-pi",
      ]);

      const snap = client.statusSnapshot();
      expect(snap.running).toBe(true);
      expect(snap.pid).toBeGreaterThan(0);
      expect(snap.totalCalls).toBe(3);
      expect(snap.failedCalls).toBe(1);

      client.close();
      expect(client.statusSnapshot().running).toBe(false);
      expect(client.statusSnapshot().closed).toBe(true);
      const resAfterClose = await client.call("status", { harnessSessionId: "sid-1" });
      expect(resAfterClose.ok).toBe(false);
      if (!resAfterClose.ok) {
        expect(resAfterClose.error.code).toBe("closed");
        expect(resAfterClose.transportFailure).toBe(true);
      }
      expect(warnings).toEqual([]);
    });

    test("forwards memory_atlas op and scopes payload over NDJSON", async ({ tmpDir, cleanup }) => {
      const fakeMem = writeFakeBridgeScript(
        tmpDir,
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

      const client = cleanup.track(new BridgeClient({ mem: fakeMem }, () => undefined), (c) =>
        c.close(),
      );
      const res = await client.call(
        "memory_atlas",
        { harnessSessionId: "sid-atlas-wire", project: "corvus" },
        { scopes: ["*"], limit: 100 },
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.result.echo_op).toBe("memory_atlas");
        expect(res.result.echo_scopes).toEqual(["*"]);
      }
    });

    test("rejects blank harnessSessionId without spawning", async ({ tmpDir, cleanup }) => {
      const spawnLog = join(tmpDir, "should-not-exist");
      const fakeMem = writeFakeBridgeScript(
        tmpDir,
        `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(spawnLog)}, "spawned");
`,
      );

      const warnings: string[] = [];
      const client = cleanup.track(
        new BridgeClient({ mem: fakeMem }, (msg) => warnings.push(msg)),
        (c) => c.close(),
      );
      const res = await client.call("status", { harnessSessionId: "   " }, {});
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("invalid_args");
        expect(res.transportFailure).toBe(false);
      }
      expect(client.statusSnapshot().running).toBe(false);
      expect(existsSync(spawnLog)).toBe(false);
      expect(warnings).toEqual([]);
    });
  });

  describe("transport failures and recovery", () => {
    test("kills wedged child on timeout, warns once, and respawns", async ({ tmpDir, cleanup }) => {
      const pidsFile = join(tmpDir, "pids.log");
      const fakeMem = writeFakeBridgeScript(
        tmpDir,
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
      const client = cleanup.track(
        new BridgeClient({ mem: fakeMem, toolTimeoutMs: 150 }, (msg) => warnings.push(msg)),
        (c) => c.close(),
      );

      const res1 = await client.call("recall", { harnessSessionId: "sid-timeout" }, { hang: true });
      expect(res1.ok).toBe(false);
      if (!res1.ok) {
        expect(res1.error.code).toBe("bridge_timeout");
        expect(res1.transportFailure).toBe(true);
      }
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/timed out/);
      expect(client.statusSnapshot().running).toBe(false);
      expect(client.isHealthy()).toBe(false);

      const res2 = await client.call("recall", { harnessSessionId: "sid-timeout" }, { hang: true });
      expect(res2.ok).toBe(false);
      expect(warnings).toHaveLength(1);

      const res3 = await client.call(
        "status",
        { harnessSessionId: "sid-timeout" },
        {},
        { timeoutMs: 1000 },
      );
      expect(res3.ok).toBe(true);
      expect(client.isHealthy()).toBe(true);
      const pids = readFileSync(pidsFile, "utf8").trim().split("\n");
      expect(pids).toHaveLength(3);
      expect(pids[0]).not.toBe(pids[2]);
    });

    test("cancels pre-aborted and mid-flight AbortSignal calls and respawns", async ({
      tmpDir,
      cleanup,
    }) => {
      const pidsFile = join(tmpDir, "abort-pids.log");
      const bridgeSpawnMarker = join(tmpDir, "bridge-spawned");
      const fakeMem = writeFakeBridgeScript(
        tmpDir,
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
      const client = cleanup.track(
        new BridgeClient({ mem: fakeMem, toolTimeoutMs: 5000 }, (msg) => warnings.push(msg)),
        (c) => c.close(),
      );

      const preAborted = new AbortController();
      preAborted.abort(new Error("already cancelled"));
      const res0 = await client.call(
        "recall",
        { harnessSessionId: "sid-abort" },
        { query: "x" },
        { signal: preAborted.signal },
      );
      expect(res0.ok).toBe(false);
      if (!res0.ok) {
        expect(res0.error.code).toBe("aborted");
        expect(res0.transportFailure).toBe(true);
      }
      expect(client.statusSnapshot().running).toBe(false);
      expect(existsSync(bridgeSpawnMarker)).toBe(false);

      const controller = new AbortController();
      const pending = client.call(
        "recall",
        { harnessSessionId: "sid-abort" },
        { slow: true },
        { signal: controller.signal },
      );
      setTimeout(() => controller.abort(new Error("deadline exceeded")), 40);
      const res1 = await pending;
      expect(res1.ok).toBe(false);
      if (!res1.ok) {
        expect(res1.error.code).toBe("aborted");
        expect(res1.transportFailure).toBe(true);
        expect(res1.error.message).toMatch(/deadline exceeded/);
      }
      expect(warnings).toHaveLength(1);

      const res2 = await client.call("status", { harnessSessionId: "sid-abort" }, {});
      expect(res2.ok).toBe(true);
    });

    test("reports missing binary and crashing bridge strictly once", async ({
      tmpDir,
      cleanup,
    }) => {
      const warnings1: string[] = [];
      const missingClient = cleanup.track(
        new BridgeClient({ mem: "/nonexistent/mem-missing" }, (msg) => warnings1.push(msg)),
        (c) => c.close(),
      );
      const m1 = await missingClient.call("recall", { harnessSessionId: "sid-m" }, { query: "a" });
      const m2 = await missingClient.call("status", { harnessSessionId: "sid-m" }, {});
      expect(m1.ok).toBe(false);
      expect(m2.ok).toBe(false);
      if (!m1.ok) expect(m1.transportFailure).toBe(true);
      expect(warnings1).toHaveLength(1);

      const deadScript = join(tmpDir, "dead-mem");
      writeFileSync(deadScript, "#!/bin/sh\necho 'bridge fatal' >&2\nexit 1\n");
      chmodSync(deadScript, 0o755);

      const warnings2: string[] = [];
      const deadClient = cleanup.track(
        new BridgeClient({ mem: deadScript }, (msg) => warnings2.push(msg)),
        (c) => c.close(),
      );
      const d1 = await deadClient.call("recall", { harnessSessionId: "sid-d" }, { query: "a" });
      const d2 = await deadClient.call("recall", { harnessSessionId: "sid-d" }, { query: "b" });
      expect(d1.ok).toBe(false);
      expect(d2.ok).toBe(false);
      expect(warnings2).toHaveLength(1);
      expect(warnings2[0]).toMatch(/corvus:/);
    });

    test("treats malformed and non-object stdout as protocol_error and respawns", async ({
      tmpDir,
      cleanup,
    }) => {
      const modeFile = join(tmpDir, "protocol-mode");
      const fakeMem = writeFakeBridgeScript(
        tmpDir,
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
      const client = cleanup.track(
        new BridgeClient({ mem: fakeMem }, (msg) => warnings.push(msg)),
        (c) => c.close(),
      );

      writeFileSync(modeFile, "bad-json");
      const r1 = await client.call("status", { harnessSessionId: "sid-proto" });
      expect(r1.ok).toBe(false);
      if (!r1.ok) {
        expect(r1.error.code).toBe("protocol_error");
        expect(r1.transportFailure).toBe(true);
      }
      expect(client.statusSnapshot().running).toBe(false);
      expect(warnings).toHaveLength(1);

      writeFileSync(modeFile, "non-object");
      const r2 = await client.call("status", { harnessSessionId: "sid-proto" });
      expect(r2.ok).toBe(false);
      if (!r2.ok) {
        expect(r2.error.code).toBe("protocol_error");
        expect(r2.transportFailure).toBe(true);
      }
      expect(warnings).toHaveLength(1);

      writeFileSync(modeFile, "ok");
      const r3 = await client.call("status", { harnessSessionId: "sid-proto" });
      expect(r3.ok).toBe(true);
      if (r3.ok) {
        expect(r3.result.recovered).toBe(true);
      }
    });
  });

  describe("event-loop unref", () => {
    test("keeps loop alive during calls and exits promptly when idle", ({ tmpDir, cleanup }) => {
      const pidFile = join(tmpDir, "live-bridge.pid");
      cleanup.add(() => {
        try {
          const pid = Number(readFileSync(pidFile, "utf8").trim());
          if (Number.isInteger(pid) && pid > 0) {
            process.kill(pid, "SIGTERM");
          }
        } catch {
          // Child may already be gone.
        }
      });

      const fakeMem = writeFakeBridgeScript(
        tmpDir,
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
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) + "\\n");
      }, 60);
    }
    idx = buf.indexOf("\\n");
  }
});
setTimeout(() => {}, 15000);
`,
      );

      const bridgePath = resolve(import.meta.dir, "../src/extension/bridge.ts");
      const runner = join(tmpDir, "run-unref.ts");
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
`,
      );

      const t0 = Date.now();
      const proc = Bun.spawnSync([process.execPath, runner], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const elapsed = Date.now() - t0;
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      const out = JSON.parse(proc.stdout.toString().trim()) as {
        ok: boolean;
        closedEarly: boolean;
      };
      expect(out.ok).toBe(true);
      expect(out.closedEarly).toBe(false);
      expect(elapsed).toBeGreaterThanOrEqual(40);
      expect(elapsed).toBeLessThan(2_000);
    });
  });
});
