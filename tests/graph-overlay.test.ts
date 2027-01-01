import { describe, expect } from "bun:test";
import {
  createGraphView,
  formatGraphDocumentText,
  formatMetaGrid,
  openGraphOverlay,
  resolveGraphDocument,
} from "../src/extension/graph-overlay.ts";
import { stripAnsi, visibleWidth } from "../src/extension/graph-raster.ts";
import type { OmpContext } from "../src/extension/omp.ts";
import { FakeSessionManager } from "./helpers/fake-omp.ts";
import { type CleanupRegistry, mustDefine, test } from "./helpers/fixtures.ts";
import { InMemoryBridge } from "./helpers/in-memory-bridge.ts";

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

function crowdedAtlasPayload(): Record<string, unknown> {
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
  return {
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
}

function makeAtlasBridge(payloadFactory?: (allScopes: boolean) => Record<string, unknown>) {
  const build = payloadFactory ?? sampleAtlasPayload;
  return new InMemoryBridge({
    handlers: {
      memory_atlas: ({ args }) => ({
        ok: true,
        result: build(Array.isArray(args.scopes) && args.scopes.includes("*")),
      }),
    },
  });
}

async function mountReadyView(
  cleanup: CleanupRegistry,
  bridge: InMemoryBridge,
  options: {
    sessionId?: string;
    rows?: number;
    columns?: number;
    depth?: string;
    now?: () => number;
    onRender?: () => void;
    onDone?: () => void;
  } = {},
) {
  const ctx: OmpContext = {
    cwd: "/tmp/corvus",
    hasUI: true,
    sessionManager: new FakeSessionManager(options.sessionId ?? "sid-graph"),
  };
  const controller = cleanup.track(
    createGraphView(
      ctx,
      bridge,
      {
        requestRender: options.onRender ?? (() => undefined),
        size: () => ({ rows: options.rows ?? 28, columns: options.columns ?? 96 }),
      },
      { depth: options.depth ?? "truecolor", dark: true },
      options.onDone ?? (() => undefined),
      options.now ? { now: options.now } : undefined,
    ),
    (ctrl) => ctrl.view.dispose?.(),
  );
  await expect.poll(() => controller.getState().loading, { interval: 5 }).toBe(false);
  return controller;
}

function extractCardBox(lines: string[]): string[] {
  const plain = lines.map(stripAnsi);
  const topIdx = plain.findIndex((l) => l.includes("╭") && l.includes("╮"));
  const botIdx = plain.findIndex((l) => l.includes("╰") && l.includes("╯"));
  expect(topIdx).toBeGreaterThan(0);
  expect(botIdx).toBeGreaterThan(topIdx);
  const leftCol = plain[topIdx].indexOf("╭");
  const rightCol = plain[topIdx].indexOf("╮");
  return plain.slice(topIdx, botIdx + 1).map((l) => l.slice(leftCol, rightCol + 1));
}

describe("graph-overlay", () => {
  describe("navigation and controls", () => {
    test("navigates Galaxy -> Cluster -> NodeCard with strict line widths", async ({ cleanup }) => {
      const bridge = makeAtlasBridge();
      const ctrl = await mountReadyView(cleanup, bridge, { sessionId: "sid-graph-nav" });

      expect(bridge.calls).toHaveLength(1);
      expect(bridge.calls[0].op).toBe("memory_atlas");
      expect(ctrl.getState().mode).toBe("galaxy");
      expect(ctrl.getState().timerActive).toBe(true);

      const galaxyLines = ctrl.view.render(90);
      expect(galaxyLines).toHaveLength(28);
      for (const line of galaxyLines) {
        expect(visibleWidth(line)).toBe(90);
      }

      ctrl.view.handleInput?.("\x1b[C");
      expect(ctrl.getState().selectedClusterIndex).toBe(1);
      ctrl.view.handleInput?.("\x1b[D");
      expect(ctrl.getState().selectedClusterIndex).toBe(0);

      ctrl.view.handleInput?.("\r");
      expect(ctrl.getState().mode).toBe("cluster");
      const clusterLines = ctrl.view.render(90);
      expect(clusterLines).toHaveLength(28);
      for (const line of clusterLines) {
        expect(visibleWidth(line)).toBe(90);
      }

      const beforeTab = ctrl.getState().selectedBodyIndex;
      ctrl.view.handleInput?.("\t");
      expect(ctrl.getState().selectedBodyIndex).not.toBe(beforeTab);

      ctrl.view.handleInput?.("\r");
      expect(ctrl.getState().mode).toBe("card");
      const cardLines = ctrl.view.render(90);
      expect(cardLines).toHaveLength(28);
      for (const line of cardLines) {
        expect(visibleWidth(line)).toBe(90);
      }

      ctrl.view.handleInput?.("\x1b[B");
      ctrl.view.handleInput?.("\x1b");
      expect(ctrl.getState().mode).toBe("cluster");

      ctrl.view.handleInput?.("\x7f");
      expect(ctrl.getState().mode).toBe("galaxy");
    });

    test("toggles g, a, / filter, Space pause, and q close while staying read-only", async ({
      cleanup,
    }) => {
      const bridge = makeAtlasBridge();
      let renderCount = 0;
      let doneCalled = false;
      let fakeNow = 10_000;
      const ctrl = await mountReadyView(cleanup, bridge, {
        sessionId: "sid-graph-controls",
        now: () => fakeNow,
        onRender: () => {
          renderCount += 1;
        },
        onDone: () => {
          doneCalled = true;
        },
      });

      ctrl.view.handleInput?.("g");
      expect(ctrl.getState().relationsOnly).toBe(true);
      ctrl.view.handleInput?.("g");
      expect(ctrl.getState().relationsOnly).toBe(false);

      ctrl.view.handleInput?.("a");
      await expect.poll(() => bridge.calls.length, { interval: 5 }).toBe(2);
      await expect.poll(() => ctrl.getState().loading, { interval: 5 }).toBe(false);
      expect(ctrl.getState().allScopes).toBe(true);
      expect(bridge.calls[bridge.calls.length - 1].args.scopes).toEqual(["*"]);

      ctrl.view.handleInput?.("/");
      expect(ctrl.getState().filterEditing).toBe(true);
      for (const ch of "other-repo") {
        ctrl.view.handleInput?.(ch);
      }
      expect(ctrl.getState().filterQuery).toBe("other-repo");
      ctrl.view.handleInput?.("\r");
      expect(ctrl.getState().filterEditing).toBe(false);
      expect(ctrl.getState().mode).toBe("cluster");

      fakeNow += 2_000;
      ctrl.view.handleInput?.(" ");
      expect(ctrl.getState().paused).toBe(true);
      expect(ctrl.getState().timerActive).toBe(false);

      ctrl.view.handleInput?.("q");
      expect(doneCalled).toBe(true);
      expect(ctrl.getState().timerActive).toBe(false);
      expect(renderCount).toBeGreaterThan(0);
      expect(bridge.calls.every((c) => c.op === "memory_atlas")).toBe(true);
    });
  });

  describe("crowded cluster lens, leaps, and NodeCard stability", () => {
    test("shows focus-first labels, supports [/] leaps, and cycles typeFilter with t", async ({
      cleanup,
    }) => {
      const bridge = makeAtlasBridge(() => crowdedAtlasPayload());
      let fakeNow = 20_000;
      const ctrl = await mountReadyView(cleanup, bridge, {
        sessionId: "sid-crowd-nav",
        columns: 100,
        now: () => fakeNow,
      });

      ctrl.view.handleInput?.("\r");
      fakeNow += 1_500;
      const clusterFrame = ctrl.view.render(100);
      const canvasPlain = clusterFrame.slice(1, -2).map(stripAnsi).join("\n");
      const hudPlain = stripAnsi(clusterFrame[clusterFrame.length - 2]);
      expect(canvasPlain).toContain("★ corvus");
      expect(canvasPlain).toContain("▸ ");
      expect(canvasPlain).not.toContain("crowded-memory-key-entry-25");
      expect(hudPlain).toContain("[1/48]");

      ctrl.view.handleInput?.("]");
      expect(ctrl.getState().selectedBodyIndex).toBe(5);
      const leapedHud = stripAnsi(ctrl.view.render(100)[clusterFrame.length - 2]);
      expect(leapedHud).toContain("crowded-memory-key-entry-");
      ctrl.view.handleInput?.("[");
      expect(ctrl.getState().selectedBodyIndex).toBe(0);

      expect(ctrl.getState().typeFilter).toBe("all");
      ctrl.view.handleInput?.("t");
      expect(ctrl.getState().typeFilter).toBe("entity");
      expect(stripAnsi(ctrl.view.render(100)[0])).toContain("type:entity");
      ctrl.view.handleInput?.("t");
      expect(ctrl.getState().typeFilter).toBe("decision");
      expect(stripAnsi(ctrl.view.render(100)[0])).toContain("type:decision");
    });

    test("adapts timer cadence between active spring and idle drift", async ({ cleanup }) => {
      const bridge = makeAtlasBridge(() => crowdedAtlasPayload());
      let fakeNow = 20_000;
      const ctrl = await mountReadyView(cleanup, bridge, {
        sessionId: "sid-crowd-timer",
        columns: 100,
        now: () => fakeNow,
      });

      expect(ctrl.getState().timerActive).toBe(true);
      const idleInterval = mustDefine(ctrl.getState().timerIntervalMs, "idle interval");

      ctrl.view.handleInput?.("\r");
      const activeInterval = mustDefine(ctrl.getState().timerIntervalMs, "active interval");
      expect(activeInterval).toBeLessThan(idleInterval);

      fakeNow += 1_500;
      ctrl.view.render(100);
      expect(ctrl.getState().timerIntervalMs).toBe(idleInterval);

      ctrl.view.handleInput?.(" ");
      expect(ctrl.getState().timerActive).toBe(false);
      expect(ctrl.getState().timerIntervalMs).toBeNull();
    });

    test("keeps NodeCard stationary across ticks and freezes completely when paused", async ({
      cleanup,
    }) => {
      const bridge = makeAtlasBridge(() => crowdedAtlasPayload());
      let fakeNow = 20_000;
      const ctrl = await mountReadyView(cleanup, bridge, {
        sessionId: "sid-crowd-card",
        columns: 100,
        now: () => fakeNow,
      });

      ctrl.view.handleInput?.("\r");
      ctrl.view.handleInput?.("\r");
      expect(ctrl.getState().mode).toBe("card");
      fakeNow += 1_500;

      const cardFrame0 = ctrl.view.render(100);
      const box0 = extractCardBox(cardFrame0);
      fakeNow += 180;
      const cardFrame1 = ctrl.view.render(100);
      const box1 = extractCardBox(cardFrame1);
      fakeNow += 420;
      const cardFrame2 = ctrl.view.render(100);
      const box2 = extractCardBox(cardFrame2);

      expect(box1).toEqual(box0);
      expect(box2).toEqual(box0);

      const topIdx = cardFrame0.map(stripAnsi).findIndex((l) => l.includes("╭"));
      expect(cardFrame0[topIdx]).not.toBe(cardFrame2[topIdx]);

      ctrl.view.handleInput?.(" ");
      const frozenA = ctrl.view.render(100);
      fakeNow += 500;
      const frozenB = ctrl.view.render(100);
      expect(frozenB).toEqual(frozenA);
    });
  });

  describe("metadata grid layout", () => {
    test("aligns formatMetaGrid columns for 3, 2, and 1 columns", () => {
      const items = [
        "Scope: corvus",
        "Type: decision",
        "ID: [mem:00000134]",
        "Importance: 0.57",
        "Confidence: 0.91",
        "Trust: agent",
      ];

      const wideRows = formatMetaGrid(items, 78, 3);
      expect(wideRows).toHaveLength(2);
      for (const row of wideRows) {
        expect(row.length).toBeLessThanOrEqual(78);
      }
      const wideDiv0 = wideRows[0].indexOf(" │ ");
      const wideDiv1 = wideRows[0].indexOf(" │ ", wideDiv0 + 3);
      expect(wideDiv0).toBeGreaterThan(0);
      expect(wideDiv1).toBeGreaterThan(wideDiv0);
      expect(wideRows[1].indexOf(" │ ")).toBe(wideDiv0);
      expect(wideRows[1].indexOf(" │ ", wideDiv0 + 3)).toBe(wideDiv1);
      expect(wideDiv1 - (wideDiv0 + 3)).toBe(wideDiv0);

      const compactRows = formatMetaGrid(items, 48, 2);
      expect(compactRows).toHaveLength(3);
      const compactDiv = compactRows[0].indexOf(" │ ");
      expect(compactDiv).toBeGreaterThan(0);
      for (const row of compactRows) {
        expect(row.length).toBeLessThanOrEqual(48);
        expect(row.indexOf(" │ ")).toBe(compactDiv);
      }

      const narrowRows = formatMetaGrid(items, 24, 1);
      expect(narrowRows).toHaveLength(6);
      for (const row of narrowRows) {
        expect(row.length).toBeLessThanOrEqual(24);
      }
    });

    test("aligns NodeCard metadata dividers on wide and compact terminals", async ({ cleanup }) => {
      const bridge = makeAtlasBridge();
      let fakeNow = 50_000;
      const ctrl = await mountReadyView(cleanup, bridge, {
        sessionId: "sid-meta-grid",
        rows: 30,
        columns: 116,
        now: () => fakeNow,
      });

      ctrl.view.handleInput?.("\r");
      ctrl.view.handleInput?.("t");
      ctrl.view.handleInput?.("t");
      ctrl.view.handleInput?.("\r");
      fakeNow += 1_500;

      const cardInterior = (frame: string[]): string[] => {
        const box = extractCardBox(frame);
        return box.slice(1, -1).map((line) => line.slice(1, -1));
      };

      const wideCardLines = cardInterior(ctrl.view.render(116));
      const scopeLineWide = mustDefine(
        wideCardLines.find((l) => l.includes("Scope: ") && l.includes("Type: ")),
        "wide scope line",
      );
      const impLineWide = mustDefine(
        wideCardLines.find((l) => l.includes("Importance: ") && l.includes("Confidence: ")),
        "wide importance line",
      );
      const firstSep = scopeLineWide.indexOf(" │ ");
      const secondSep = scopeLineWide.indexOf(" │ ", firstSep + 3);
      expect(firstSep).toBeGreaterThan(0);
      expect(secondSep).toBeGreaterThan(firstSep);
      expect(impLineWide.indexOf(" │ ")).toBe(firstSep);
      expect(impLineWide.indexOf(" │ ", firstSep + 3)).toBe(secondSep);

      const compactCardLines = cardInterior(ctrl.view.render(72));
      const scopeLineCompact = mustDefine(
        compactCardLines.find((l) => l.includes("Scope: ") && l.includes("Type: ")),
        "compact scope line",
      );
      const impLineCompact = mustDefine(
        compactCardLines.find((l) => l.includes("Importance: ") && l.includes("Confidence: ")),
        "compact importance line",
      );
      const trustLineCompact = mustDefine(
        compactCardLines.find((l) => l.includes("Trust: ") && l.includes("ID: ")),
        "compact trust line",
      );
      const cSep = scopeLineCompact.indexOf(" │ ");
      expect(cSep).toBeGreaterThan(0);
      expect(impLineCompact.indexOf(" │ ")).toBe(cSep);
      expect(trustLineCompact.indexOf(" │ ")).toBe(cSep);
    });
  });

  describe("headless fallback and overlay mounting", () => {
    test("handles degraded ledger in both overlay and headless text", async ({ cleanup }) => {
      const bridge = new InMemoryBridge({
        handlers: {
          memory_atlas: () => ({
            ok: true,
            result: {
              degraded: true,
              reason: "Quack server refused connection",
              clusters: [],
              memories: [],
              relations: [],
            },
          }),
        },
      });
      const ctx: OmpContext = {
        cwd: "/tmp/corvus",
        hasUI: false,
        sessionManager: new FakeSessionManager("sid-graph-down"),
      };

      const doc = await resolveGraphDocument(ctx, bridge);
      expect(doc.tone).toBe("warning");
      expect(doc.subtitle).toBe("Ledger unreachable");
      expect(formatGraphDocumentText(doc)).toMatch(/Quack server refused connection/);

      const ctrl = cleanup.track(
        createGraphView(
          ctx,
          bridge,
          { requestRender: () => undefined, size: () => ({ rows: 20, columns: 70 }) },
          { depth: "plain" },
          () => undefined,
        ),
        (c) => c.view.dispose?.(),
      );
      await expect.poll(() => ctrl.getState().loading, { interval: 5 }).toBe(false);
      expect(ctrl.getState().errorMessage).toContain("Quack server refused connection");
      const rendered = ctrl.view.render(70).map(stripAnsi).join("\n");
      expect(rendered).toMatch(/Memory Graph Unavailable/);
      ctrl.view.dispose?.();
      expect(ctrl.getState().timerActive).toBe(false);
    });

    test("returns false for headless and subagent contexts and formats text summary", async () => {
      const bridge = makeAtlasBridge();
      const headlessCtx: OmpContext = {
        cwd: "/tmp/corvus",
        hasUI: false,
        sessionManager: new FakeSessionManager("sid-headless"),
      };
      expect(await openGraphOverlay(headlessCtx, bridge)).toBe(false);

      const subagentCtx: OmpContext = {
        cwd: "/tmp/corvus",
        hasUI: true,
        agent: { kind: "sub", depth: 1 },
        sessionManager: new FakeSessionManager("sid-sub"),
        ui: { custom: async () => undefined },
      };
      expect(await openGraphOverlay(subagentCtx, bridge)).toBe(false);

      const doc = await resolveGraphDocument(headlessCtx, bridge, { initialTarget: "corvus" });
      expect(doc.tone).toBe("info");
      const formatted = formatGraphDocumentText(doc);
      expect(formatted).toMatch(/Clusters:/);
      expect(formatted).toMatch(/corvus \[project\]/);
      expect(formatted).toMatch(/\(corvus\) --\[queries\]--> \(mem-bridge\)/);
      expect(formatted).toMatch(/Zero runtime npm dependencies/);
    });

    test("mounts fullscreen overlay via ctx.ui.custom and guards re-entrancy", async () => {
      const bridge = makeAtlasBridge();
      let mountedOptions: unknown;
      let releaseOverlay: (() => void) | undefined;
      let customCalls = 0;

      const uiCtx: OmpContext = {
        cwd: "/tmp/corvus",
        hasUI: true,
        sessionManager: new FakeSessionManager("sid-ui-mount"),
        ui: {
          custom: (factory, opts) => {
            customCalls += 1;
            mountedOptions = opts;
            return new Promise<undefined>((resolve) => {
              const view = factory(
                { requestRender: () => undefined, size: () => ({ rows: 24, columns: 80 }) },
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
      expect(second).toBe(true);
      expect(customCalls).toBe(1);
      expect(mountedOptions).toEqual({ overlay: true, fullscreen: true });

      releaseOverlay?.();
      expect(await first).toBe(true);
    });
  });
});
