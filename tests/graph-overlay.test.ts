import { describe, it } from "bun:test";
import { strict as assert } from "node:assert";
import type { BridgeCallResult, BridgePort, BridgeSessionRef } from "../src/extension/bridge.ts";
import {
  createGraphView,
  formatGraphDocumentText,
  formatMetaGrid,
  openGraphOverlay,
  resolveGraphDocument,
} from "../src/extension/graph-overlay.ts";
import { stripAnsi, visibleWidth } from "../src/extension/graph-raster.ts";
import type { OmpContext, OmpSessionManager } from "../src/extension/omp.ts";

class StubSessionManager implements OmpSessionManager {
  constructor(private readonly id: string) {}
  getSessionId(): string {
    return this.id;
  }
}

interface RecordedCall {
  op: string;
  session: BridgeSessionRef;
  args: Record<string, unknown>;
}

function makeFakeBridge(
  handler: (op: string, args: Record<string, unknown>) => BridgeCallResult<Record<string, unknown>>,
): { bridge: BridgePort; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const bridge: BridgePort = {
    async call<T = Record<string, unknown>>(
      op: string,
      session: BridgeSessionRef,
      args: Record<string, unknown> = {},
    ): Promise<BridgeCallResult<T>> {
      calls.push({ op, session, args });
      return handler(op, args) as BridgeCallResult<T>;
    },
    statusSnapshot() {
      return {
        running: true,
        pid: 1234,
        pendingRequests: 0,
        totalCalls: calls.length,
        failedCalls: 0,
        closed: false,
        lastError: null,
        healthy: true,
      };
    },
    disconnectIdle() {},
    close() {},
  };
  return { bridge, calls };
}

function sampleAtlasPayload(allScopes = false): Record<string, unknown> {
  const clusters = [
    {
      scope: "corvus",
      kind: "project",
      detected: false,
      memory_count: 3,
      relation_count: 2,
      entity_count: 3,
    },
    {
      scope: "stack:typescript",
      kind: "stack",
      detected: true,
      memory_count: 1,
      relation_count: 0,
      entity_count: 0,
    },
    {
      scope: "global",
      kind: "global",
      detected: false,
      memory_count: 1,
      relation_count: 0,
      entity_count: 0,
    },
  ];
  const memories = [
    {
      memory_id: "00000000-0000-0000-0000-000000000001",
      type: "fact",
      key: "corvus|queries|mem-bridge",
      content: "corvus queries mem-bridge",
      scope: "corvus",
      confidence: 0.9,
      importance: 0.9,
      trust_level: "agent",
      created_at: "2026-12-01T00:00:00Z",
      is_relation: true,
    },
    {
      memory_id: "00000000-0000-0000-0000-000000000002",
      type: "fact",
      key: "mem-bridge|uses|duckdb",
      content: "mem-bridge uses DuckDB",
      scope: "corvus",
      confidence: 0.85,
      importance: 0.85,
      trust_level: "agent",
      created_at: "2026-12-01T00:01:00Z",
      is_relation: true,
    },
    {
      memory_id: "00000000-0000-0000-0000-000000000003",
      type: "decision",
      key: "zero-deps",
      content: "Zero runtime npm dependencies in corvus",
      scope: "corvus",
      confidence: 0.95,
      importance: 0.95,
      trust_level: "user",
      created_at: "2026-12-01T00:02:00Z",
      is_relation: false,
    },
    {
      memory_id: "00000000-0000-0000-0000-000000000004",
      type: "procedure",
      key: null,
      content: "Run bun run ci before push",
      scope: "stack:typescript",
      confidence: 0.8,
      importance: 0.8,
      trust_level: "agent",
      created_at: "2026-12-01T00:03:00Z",
      is_relation: false,
    },
    {
      memory_id: "00000000-0000-0000-0000-000000000005",
      type: "preference",
      key: null,
      content: "Keep diffs small",
      scope: "global",
      confidence: 0.9,
      importance: 0.7,
      trust_level: "user",
      created_at: "2026-12-01T00:04:00Z",
      is_relation: false,
    },
  ];
  const relations = [
    {
      memory_id: "00000000-0000-0000-0000-000000000001",
      subject: "corvus",
      subject_norm: "corvus",
      subject_type: "SERVICE",
      predicate: "queries",
      object: "mem-bridge",
      object_norm: "mem-bridge",
      object_type: "COMPONENT",
      aliases: [],
      triple: "(corvus) --[queries]--> (mem-bridge)",
      content: "corvus queries mem-bridge",
      scope: "corvus",
      confidence: 0.9,
      importance: 0.9,
      created_at: "2026-12-01T00:00:00Z",
    },
    {
      memory_id: "00000000-0000-0000-0000-000000000002",
      subject: "mem-bridge",
      subject_norm: "mem-bridge",
      subject_type: "COMPONENT",
      predicate: "uses",
      object: "DuckDB",
      object_norm: "duckdb",
      object_type: "DB",
      aliases: [],
      triple: "(mem-bridge) --[uses]--> (DuckDB)",
      content: "mem-bridge uses DuckDB",
      scope: "corvus",
      confidence: 0.85,
      importance: 0.85,
      created_at: "2026-12-01T00:01:00Z",
    },
  ];

  if (allScopes) {
    clusters.push({
      scope: "other-repo",
      kind: "other",
      detected: false,
      memory_count: 1,
      relation_count: 0,
      entity_count: 0,
    });
    memories.push({
      memory_id: "00000000-0000-0000-0000-000000000006",
      type: "fact",
      key: null,
      content: "Other repo note",
      scope: "other-repo",
      confidence: 0.8,
      importance: 0.6,
      trust_level: "agent",
      created_at: "2026-12-01T00:05:00Z",
      is_relation: false,
    });
  }

  return {
    degraded: false,
    retrieval_id: "ret-atlas-1",
    request_event_id: "ev-atlas-1",
    strategy: "memory_atlas_v1",
    project: "corvus",
    scopes: allScopes ? ["*"] : ["global", "corvus", "stack:*"],
    detected_stacks: ["stack:typescript"],
    clusters,
    memories,
    relations,
    total_memories: memories.length,
    total_relations: relations.length,
    limit: 250,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 5));
}

describe("graph-overlay interactive state machine and headless fallback", () => {
  it("navigates Galaxy -> Cluster -> NodeCard, toggles g/a/Space, filters with /, and cleans up timer on dispose", async () => {
    const { bridge, calls } = makeFakeBridge((_op, args) => ({
      ok: true,
      result: sampleAtlasPayload(Array.isArray(args.scopes) && args.scopes.includes("*")),
    }));

    const ctx: OmpContext = {
      cwd: "/tmp/corvus",
      hasUI: true,
      sessionManager: new StubSessionManager("sid-graph-1"),
    };

    let renderCount = 0;
    let doneCalled = false;
    let fakeNow = 10_000;
    const controller = createGraphView(
      ctx,
      bridge,
      {
        requestRender: () => {
          renderCount += 1;
        },
        size: () => ({ rows: 28, columns: 96 }),
      },
      { depth: "truecolor", dark: true },
      () => {
        doneCalled = true;
      },
      { now: () => fakeNow },
    );

    await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].op, "memory_atlas");
    assert.equal(controller.getState().loading, false);
    assert.equal(controller.getState().mode, "galaxy");
    assert.equal(controller.getState().timerActive, true);

    // Render galaxy frame and verify strict width clamping across every line.
    const galaxyLines = controller.view.render(90);
    assert.equal(galaxyLines.length, 28);
    for (const line of galaxyLines) {
      assert.equal(visibleWidth(line), 90);
    }

    // Circle right then left around galaxy ring.
    controller.view.handleInput?.("\x1b[C");
    assert.equal(controller.getState().selectedClusterIndex, 1);
    controller.view.handleInput?.("\x1b[D");
    assert.equal(controller.getState().selectedClusterIndex, 0);

    // Enter dives into ClusterSystem.
    controller.view.handleInput?.("\r");
    assert.equal(controller.getState().mode, "cluster");
    const clusterLines = controller.view.render(90);
    assert.equal(clusterLines.length, 28);
    for (const line of clusterLines) {
      assert.equal(visibleWidth(line), 90);
    }

    // Tab jumps along connected relation edge.
    const beforeTab = controller.getState().selectedBodyIndex;
    controller.view.handleInput?.("\t");
    assert.notEqual(controller.getState().selectedBodyIndex, beforeTab);

    // Enter opens NodeCard; up/down scrolls; Esc closes card back to cluster.
    controller.view.handleInput?.("\r");
    assert.equal(controller.getState().mode, "card");
    const cardLines = controller.view.render(90);
    assert.equal(cardLines.length, 28);
    for (const line of cardLines) {
      assert.equal(visibleWidth(line), 90);
    }
    controller.view.handleInput?.("\x1b[B");
    controller.view.handleInput?.("\x1b");
    assert.equal(controller.getState().mode, "cluster");

    // Backspace swoops back to GalaxyRing.
    controller.view.handleInput?.("\x7f");
    assert.equal(controller.getState().mode, "galaxy");

    // `g` toggles relations-only.
    controller.view.handleInput?.("g");
    assert.equal(controller.getState().relationsOnly, true);
    controller.view.handleInput?.("g");
    assert.equal(controller.getState().relationsOnly, false);

    // `a` toggles all scopes (`*`) and triggers bridge reload.
    controller.view.handleInput?.("a");
    await flushMicrotasks();
    assert.equal(controller.getState().allScopes, true);
    assert.deepEqual(calls[calls.length - 1].args.scopes, ["*"]);

    // `/` enters filter mode, typing filters, Enter jumps to matching cluster.
    controller.view.handleInput?.("/");
    assert.equal(controller.getState().filterEditing, true);
    for (const ch of "other-repo") {
      controller.view.handleInput?.(ch);
    }
    assert.equal(controller.getState().filterQuery, "other-repo");
    controller.view.handleInput?.("\r");
    assert.equal(controller.getState().filterEditing, false);
    assert.equal(controller.getState().mode, "cluster");

    // Space pauses motion; once transition elapses, timer turns off.
    fakeNow += 2_000;
    controller.view.handleInput?.(" ");
    assert.equal(controller.getState().paused, true);
    assert.equal(controller.getState().timerActive, false);

    // `q` closes overlay and stops timer cleanly.
    controller.view.handleInput?.("q");
    assert.equal(doneCalled, true);
    assert.equal(controller.getState().timerActive, false);
    assert.ok(renderCount > 0);
    assert.ok(
      calls.every((c) => c.op === "memory_atlas"),
      "graph overlay must remain strictly read-only",
    );
  });

  it("handles degraded/unreachable ledger cleanly in both overlay and headless fallback", async () => {
    const { bridge } = makeFakeBridge(() => ({
      ok: true,
      result: {
        degraded: true,
        reason: "Quack server refused connection",
        clusters: [],
        memories: [],
        relations: [],
      },
    }));

    const ctx: OmpContext = {
      cwd: "/tmp/corvus",
      hasUI: false,
      sessionManager: new StubSessionManager("sid-graph-down"),
    };

    const doc = await resolveGraphDocument(ctx, bridge);
    assert.equal(doc.tone, "warning");
    assert.equal(doc.subtitle, "Ledger unreachable");
    const text = formatGraphDocumentText(doc);
    assert.match(text, /Quack server refused connection/);

    // Also check interactive view renders degraded message and disposes cleanly.
    const ctrl = createGraphView(
      ctx,
      bridge,
      { requestRender: () => {}, size: () => ({ rows: 20, columns: 70 }) },
      { depth: "plain" },
      () => {},
    );
    await flushMicrotasks();
    assert.ok(ctrl.getState().errorMessage?.includes("Quack server refused connection"));
    const rendered = ctrl.view.render(70).map(stripAnsi).join("\n");
    assert.match(rendered, /Memory Graph Unavailable/);
    ctrl.view.dispose?.();
    assert.equal(ctrl.getState().timerActive, false);
  });

  it("returns false for headless/subagent contexts and formats populated headless graph text", async () => {
    const { bridge } = makeFakeBridge(() => ({
      ok: true,
      result: sampleAtlasPayload(false),
    }));

    const headlessCtx: OmpContext = {
      cwd: "/tmp/corvus",
      hasUI: false,
      sessionManager: new StubSessionManager("sid-headless"),
    };
    assert.equal(await openGraphOverlay(headlessCtx, bridge), false);

    const subagentCtx: OmpContext = {
      cwd: "/tmp/corvus",
      hasUI: true,
      agent: { kind: "sub", depth: 1 },
      sessionManager: new StubSessionManager("sid-sub"),
      ui: {
        custom: async () => undefined,
      },
    };
    assert.equal(await openGraphOverlay(subagentCtx, bridge), false);

    const doc = await resolveGraphDocument(headlessCtx, bridge, { initialTarget: "corvus" });
    assert.equal(doc.tone, "info");
    const formatted = formatGraphDocumentText(doc);
    assert.match(formatted, /Clusters:/);
    assert.match(formatted, /corvus \[project\]/);
    assert.match(formatted, /\(corvus\) --\[queries\]--> \(mem-bridge\)/);
    assert.match(formatted, /Zero runtime npm dependencies/);
  });

  it("mounts via ctx.ui.custom with { overlay: true, fullscreen: true } and guards re-entrancy", async () => {
    const { bridge } = makeFakeBridge(() => ({
      ok: true,
      result: sampleAtlasPayload(false),
    }));

    let mountedOptions: unknown;
    let releaseOverlay: (() => void) | undefined;
    let customCalls = 0;

    const uiCtx: OmpContext = {
      cwd: "/tmp/corvus",
      hasUI: true,
      sessionManager: new StubSessionManager("sid-ui-mount"),
      ui: {
        custom: (factory, opts) => {
          customCalls += 1;
          mountedOptions = opts;
          return new Promise<undefined>((resolve) => {
            const view = factory(
              { requestRender: () => {}, size: () => ({ rows: 24, columns: 80 }) },
              { depth: "plain" },
              undefined,
              () => resolve(undefined),
            );
            releaseOverlay = () => {
              view.handleInput?.("q");
            };
          }) as Promise<never>;
        },
      },
    };

    const first = openGraphOverlay(uiCtx, bridge);
    const second = await openGraphOverlay(uiCtx, bridge);
    assert.equal(second, true);
    assert.equal(customCalls, 1, "re-entrant call must not open a second overlay");
    assert.deepEqual(mountedOptions, { overlay: true, fullscreen: true });

    releaseOverlay?.();
    assert.equal(await first, true);
  });

  it("keeps NodeCard border/text zero-jitter across ticks, supports t type cycling, [/] leaps, focus-first labels, and adaptive timer", async () => {
    // Build a crowded 45-memory + 3-entity scope to verify focal lens, leaps, type filter, and card stability.
    const memories = Array.from({ length: 45 }, (_, idx) => ({
      memory_id: `00000000-0000-0000-0000-${String(idx + 10).padStart(12, "0")}`,
      type: idx % 3 === 0 ? "decision" : idx % 3 === 1 ? "procedure" : "fact",
      key: `crowded-memory-key-entry-${String(idx).padStart(2, "0")}`,
      content: `Detailed memory body number ${idx} explaining architecture choice and invariants.`,
      scope: "corvus",
      confidence: 0.88,
      importance: 0.5 + (idx % 10) * 0.04,
      trust_level: "agent",
      created_at: "2026-12-01T00:00:00Z",
      is_relation: false,
    }));
    const relations = [
      {
        memory_id: "00000000-0000-0000-0000-000000000001",
        subject: "corvus",
        subject_norm: "corvus",
        subject_type: "SERVICE",
        predicate: "queries",
        object: "mem-bridge",
        object_norm: "mem-bridge",
        object_type: "COMPONENT",
        aliases: [],
        triple: "(corvus) --[queries]--> (mem-bridge)",
        content: "corvus queries mem-bridge",
        scope: "corvus",
        confidence: 0.9,
        importance: 0.95,
        created_at: "2026-12-01T00:00:00Z",
      },
      {
        memory_id: "00000000-0000-0000-0000-000000000002",
        subject: "mem-bridge",
        subject_norm: "mem-bridge",
        subject_type: "COMPONENT",
        predicate: "reads",
        object: "DuckDB",
        object_norm: "duckdb",
        object_type: "DB",
        aliases: [],
        triple: "(mem-bridge) --[reads]--> (DuckDB)",
        content: "mem-bridge reads DuckDB",
        scope: "corvus",
        confidence: 0.9,
        importance: 0.9,
        created_at: "2026-12-01T00:01:00Z",
      },
    ];
    const crowdedAtlas = {
      degraded: false,
      retrieval_id: "ret-crowd",
      request_event_id: "ev-crowd",
      strategy: "memory_atlas_v1",
      project: "corvus",
      scopes: ["corvus"],
      detected_stacks: [],
      clusters: [
        {
          scope: "corvus",
          kind: "project",
          detected: false,
          memory_count: 45,
          relation_count: 2,
          entity_count: 3,
        },
      ],
      memories,
      relations,
      total_memories: 45,
      total_relations: 2,
      limit: 250,
    };

    const { bridge } = makeFakeBridge(() => ({ ok: true, result: crowdedAtlas }));
    const ctx: OmpContext = {
      cwd: "/tmp/corvus",
      hasUI: true,
      sessionManager: new StubSessionManager("sid-crowd"),
    };

    let fakeNow = 20_000;
    const ctrl = createGraphView(
      ctx,
      bridge,
      { requestRender: () => {}, size: () => ({ rows: 28, columns: 100 }) },
      { depth: "truecolor", dark: true },
      () => {},
      { now: () => fakeNow },
    );
    await flushMicrotasks();

    // Settled initial galaxy runs at calm idle cadence (50ms).
    assert.equal(ctrl.getState().timerActive, true);
    assert.equal(ctrl.getState().timerIntervalMs, 50);

    // Dive into crowded cluster -> spring activates 33ms cadence.
    ctrl.view.handleInput?.("\r");
    assert.equal(ctrl.getState().mode, "cluster");
    assert.equal(ctrl.getState().timerIntervalMs, 33);

    // Let spring settle -> steps back down to 50ms idle cadence.
    fakeNow += 1_500;
    const clusterFrame = ctrl.view.render(100);
    assert.equal(ctrl.getState().timerIntervalMs, 50);

    // Focus-first labels: distant memory keys must NOT clutter the canvas, while HUD shows fullLabel.
    const canvasPlain = clusterFrame.slice(1, -2).map(stripAnsi).join("\n");
    const hudPlain = stripAnsi(clusterFrame[clusterFrame.length - 2]);
    assert.ok(canvasPlain.includes("★ corvus"));
    assert.ok(canvasPlain.includes("▸ "));
    assert.ok(!canvasPlain.includes("crowded-memory-key-entry-25"));
    assert.ok(hudPlain.includes("[1/48]"));

    // Fast leaps with `]` (+5) and `[` (-5).
    ctrl.view.handleInput?.("]");
    assert.equal(ctrl.getState().selectedBodyIndex, 5);
    const leapedHud = stripAnsi(ctrl.view.render(100)[clusterFrame.length - 2]);
    assert.ok(
      leapedHud.includes("crowded-memory-key-entry-"),
      "HUD should show full untruncated key",
    );
    ctrl.view.handleInput?.("[");
    assert.equal(ctrl.getState().selectedBodyIndex, 0);

    // `t` cycles typeFilter across non-empty types and displays header pill.
    assert.equal(ctrl.getState().typeFilter, "all");
    ctrl.view.handleInput?.("t");
    assert.equal(ctrl.getState().typeFilter, "entity");
    const entityHeader = stripAnsi(ctrl.view.render(100)[0]);
    assert.ok(entityHeader.includes("type:entity"));
    ctrl.view.handleInput?.("t");
    assert.equal(ctrl.getState().typeFilter, "decision");
    const decHeader = stripAnsi(ctrl.view.render(100)[0]);
    assert.ok(decHeader.includes("type:decision"));

    // Open NodeCard and verify zero border/text jitter across advancing ticks.
    ctrl.view.handleInput?.("\r");
    assert.equal(ctrl.getState().mode, "card");
    fakeNow += 1_500; // settle spring so background drift continues while card is open

    const extractCardBox = (lines: string[]): string[] => {
      const plain = lines.map(stripAnsi);
      const topIdx = plain.findIndex((l) => l.includes("╭") && l.includes("╮"));
      const botIdx = plain.findIndex((l) => l.includes("╰") && l.includes("╯"));
      assert.ok(topIdx > 0 && botIdx > topIdx, "card box corners must be present");
      const leftCol = plain[topIdx].indexOf("╭");
      const rightCol = plain[topIdx].indexOf("╮");
      return plain.slice(topIdx, botIdx + 1).map((l) => l.slice(leftCol, rightCol + 1));
    };

    const cardFrame0 = ctrl.view.render(100);
    const box0 = extractCardBox(cardFrame0);
    fakeNow += 180;
    const cardFrame1 = ctrl.view.render(100);
    const box1 = extractCardBox(cardFrame1);
    fakeNow += 420;
    const cardFrame2 = ctrl.view.render(100);
    const box2 = extractCardBox(cardFrame2);

    assert.deepEqual(box1, box0, "card border and text cells must not shift across ticks");
    assert.deepEqual(box2, box0, "card border and text cells must not shift across ticks");

    // Top border ANSI colors shimmer across ticks while unpaused.
    const topIdx = cardFrame0.map(stripAnsi).findIndex((l) => l.includes("╭"));
    assert.notEqual(
      cardFrame0[topIdx],
      cardFrame2[topIdx],
      "rim shimmer should animate border color",
    );

    // Space freezes both background drift and rim shimmer, stopping the timer once settled.
    ctrl.view.handleInput?.(" ");
    assert.equal(ctrl.getState().paused, true);
    assert.equal(ctrl.getState().timerActive, false);
    assert.equal(ctrl.getState().timerIntervalMs, null);

    const frozenA = ctrl.view.render(100);
    fakeNow += 500;
    const frozenB = ctrl.view.render(100);
    assert.deepEqual(frozenB, frozenA, "paused card frame must be completely frozen");

    // Clean disposal.
    ctrl.view.dispose?.();
    assert.equal(ctrl.getState().timerActive, false);
  });

  it("formats NodeCard metadata subheaders as equally spaced columns and rows across wide and compact cards", async () => {
    // Direct unit checks on formatMetaGrid for 3-col, 2-col, and 1-col layouts.
    const items = [
      "Scope: corvus",
      "Type: decision",
      "ID: [mem:00000134]",
      "Importance: 0.57",
      "Confidence: 0.91",
      "Trust: agent",
    ];
    const wideRows = formatMetaGrid(items, 78, 3);
    assert.equal(wideRows.length, 2);
    for (const row of wideRows) {
      assert.ok(row.length <= 78);
    }
    const wideDiv0 = wideRows[0].indexOf(" │ ");
    const wideDiv1 = wideRows[0].indexOf(" │ ", wideDiv0 + 3);
    assert.ok(wideDiv0 > 0 && wideDiv1 > wideDiv0);
    assert.equal(wideRows[1].indexOf(" │ "), wideDiv0);
    assert.equal(wideRows[1].indexOf(" │ ", wideDiv0 + 3), wideDiv1);
    // Equal column widths: second column width matches first column width.
    assert.equal(wideDiv1 - (wideDiv0 + 3), wideDiv0);

    const compactRows = formatMetaGrid(items, 48, 2);
    assert.equal(compactRows.length, 3);
    const compactDiv = compactRows[0].indexOf(" │ ");
    assert.ok(compactDiv > 0);
    for (const row of compactRows) {
      assert.ok(row.length <= 48);
      assert.equal(row.indexOf(" │ "), compactDiv);
    }

    const narrowRows = formatMetaGrid(items, 24, 1);
    assert.equal(narrowRows.length, 6);
    for (const row of narrowRows) {
      assert.ok(row.length <= 24);
    }

    // Live rendered NodeCard aligns column dividers vertically on both wide (116) and compact (72) terminals.
    const { bridge } = makeFakeBridge(() => ({
      ok: true,
      result: sampleAtlasPayload(false),
    }));
    const ctx: OmpContext = {
      cwd: "/tmp/corvus",
      hasUI: true,
      sessionManager: new StubSessionManager("sid-meta-grid"),
    };
    let fakeNow = 50_000;
    const ctrl = createGraphView(
      ctx,
      bridge,
      { requestRender: () => {}, size: () => ({ rows: 30, columns: 116 }) },
      { depth: "truecolor", dark: true },
      () => {},
      { now: () => fakeNow },
    );
    await flushMicrotasks();
    ctrl.view.handleInput?.("\r"); // enter corvus cluster
    // Select first memory (decision/fact) rather than entity by cycling typeFilter or stepping.
    ctrl.view.handleInput?.("t"); // entity
    ctrl.view.handleInput?.("t"); // first memory type
    ctrl.view.handleInput?.("\r"); // open card
    fakeNow += 1_500;

    const cardInterior = (frame: string[]): string[] => {
      const plain = frame.map(stripAnsi);
      const topIdx = plain.findIndex((l) => l.includes("╭") && l.includes("╮"));
      const botIdx = plain.findIndex((l) => l.includes("╰") && l.includes("╯"));
      assert.ok(topIdx > 0 && botIdx > topIdx);
      const leftCol = plain[topIdx].indexOf("╭");
      const rightCol = plain[topIdx].indexOf("╮");
      return plain.slice(topIdx + 1, botIdx).map((l) => l.slice(leftCol + 1, rightCol));
    };

    const wideCardLines = cardInterior(ctrl.view.render(116));
    const scopeLineWide = wideCardLines.find((l) => l.includes("Scope: ") && l.includes("Type: "));
    const impLineWide = wideCardLines.find(
      (l) => l.includes("Importance: ") && l.includes("Confidence: "),
    );
    assert.ok(scopeLineWide && impLineWide, "wide card should render 3x2 metadata rows");
    const firstSep = scopeLineWide.indexOf(" │ ");
    const secondSep = scopeLineWide.indexOf(" │ ", firstSep + 3);
    assert.ok(firstSep > 0 && secondSep > firstSep);
    assert.equal(impLineWide.indexOf(" │ "), firstSep);
    assert.equal(impLineWide.indexOf(" │ ", firstSep + 3), secondSep);

    const compactCardLines = cardInterior(ctrl.view.render(72));
    const scopeLineCompact = compactCardLines.find(
      (l) => l.includes("Scope: ") && l.includes("Type: "),
    );
    const impLineCompact = compactCardLines.find(
      (l) => l.includes("Importance: ") && l.includes("Confidence: "),
    );
    const trustLineCompact = compactCardLines.find(
      (l) => l.includes("Trust: ") && l.includes("ID: "),
    );
    assert.ok(
      scopeLineCompact && impLineCompact && trustLineCompact,
      "compact card should render 2x3 metadata rows",
    );
    const cSep = scopeLineCompact.indexOf(" │ ");
    assert.ok(cSep > 0);
    assert.equal(impLineCompact.indexOf(" │ "), cSep);
    assert.equal(trustLineCompact.indexOf(" │ "), cSep);

    ctrl.view.dispose?.();
  });
});
