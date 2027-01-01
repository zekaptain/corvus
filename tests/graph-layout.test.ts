import { describe, expect, test } from "bun:test";
import {
  MAX_CANVAS_LABEL_LEN,
  MAX_CONSTELLATION_BODIES,
  MAX_FOCAL_EXPANDED,
  MAX_ORBITING_BODIES,
  type MemoryAtlasResult,
  applyIdleSway,
  availableTypeFilters,
  bodyPositionAtTime,
  buildClusterSystem,
  buildGalaxyScene,
  buildPalette,
  computeFocalLens,
  condenseCanvasLabel,
  contrastingOrbColor,
  createCameraSpring,
  easeOutCubic,
  eclipseAccentPair,
  galaxyCameraForCluster,
  interpolateCamera,
  parseMemoryAtlasResult,
  rgbDistance,
  stepCameraSpring,
} from "../src/extension/graph-layout.ts";
import { mustDefine } from "./helpers/fixtures.ts";

function sampleAtlas(): MemoryAtlasResult {
  return {
    degraded: false,
    retrieval_id: "ret-1",
    request_event_id: "ev-1",
    strategy: "memory_atlas_v1",
    project: "corvus",
    scopes: ["global", "corvus", "stack:*"],
    detected_stacks: ["stack:typescript", "stack:bun"],
    clusters: [
      {
        scope: "other-proj",
        kind: "other",
        detected: false,
        memory_count: 1,
        relation_count: 0,
        entity_count: 0,
      },
      {
        scope: "stack:rust",
        kind: "stack",
        detected: false,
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
      {
        scope: "stack:typescript",
        kind: "stack",
        detected: true,
        memory_count: 1,
        relation_count: 0,
        entity_count: 0,
      },
      {
        scope: "corvus",
        kind: "project",
        detected: false,
        memory_count: 4,
        relation_count: 2,
        entity_count: 3,
      },
    ],
    memories: [
      {
        memory_id: "m-rel-1",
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
        memory_id: "m-rel-2",
        type: "fact",
        key: "mem-bridge|reads|duckdb",
        content: "mem-bridge reads DuckDB",
        scope: "corvus",
        confidence: 0.85,
        importance: 0.8,
        trust_level: "agent",
        created_at: "2026-12-01T00:01:00Z",
        is_relation: true,
      },
      {
        memory_id: "m-dec-1",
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
        memory_id: "m-proc-1",
        type: "procedure",
        key: null,
        content: "Run bun run ci before committing",
        scope: "corvus",
        confidence: 0.8,
        importance: 0.7,
        trust_level: "agent",
        created_at: "2026-12-01T00:03:00Z",
        is_relation: false,
      },
      {
        memory_id: "m-ts-1",
        type: "procedure",
        key: null,
        content: "Prefer strict TypeScript without any",
        scope: "stack:typescript",
        confidence: 0.8,
        importance: 0.8,
        trust_level: "agent",
        created_at: "2026-12-01T00:04:00Z",
        is_relation: false,
      },
      {
        memory_id: "m-global-1",
        type: "preference",
        key: null,
        content: "Keep diffs concise",
        scope: "global",
        confidence: 0.9,
        importance: 0.7,
        trust_level: "user",
        created_at: "2026-12-01T00:05:00Z",
        is_relation: false,
      },
      {
        memory_id: "m-rust-1",
        type: "procedure",
        key: null,
        content: "Run cargo clippy",
        scope: "stack:rust",
        confidence: 0.7,
        importance: 0.6,
        trust_level: "agent",
        created_at: "2026-12-01T00:06:00Z",
        is_relation: false,
      },
      {
        memory_id: "m-other-1",
        type: "fact",
        key: null,
        content: "Other project fact",
        scope: "other-proj",
        confidence: 0.7,
        importance: 0.5,
        trust_level: "agent",
        created_at: "2026-12-01T00:07:00Z",
        is_relation: false,
      },
    ],
    relations: [
      {
        memory_id: "m-rel-1",
        subject: "corvus",
        subject_norm: "corvus",
        subject_type: "SERVICE",
        predicate: "queries",
        object: "mem-bridge",
        object_norm: "mem-bridge",
        object_type: "COMPONENT",
        aliases: ["corvus-ext"],
        triple: "(corvus) --[queries]--> (mem-bridge)",
        content: "corvus queries mem-bridge",
        scope: "corvus",
        confidence: 0.9,
        importance: 0.9,
        created_at: "2026-12-01T00:00:00Z",
      },
      {
        memory_id: "m-rel-2",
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
        confidence: 0.85,
        importance: 0.8,
        created_at: "2026-12-01T00:01:00Z",
      },
    ],
    total_memories: 8,
    total_relations: 2,
    limit: 250,
  };
}

function crowdedAtlas(): MemoryAtlasResult {
  const memories = Array.from({ length: 60 }, (_, idx) => ({
    memory_id: `m-crowd-${idx}`,
    type: ["decision", "procedure", "fact", "preference"][idx % 4],
    key: idx % 3 === 0 ? `very-long-memory-key-identifier-${idx}` : null,
    content: `Always prefer running validation step number ${idx} before merging changes`,
    scope: "crowded",
    confidence: 0.85,
    importance: 0.5 + (idx % 10) * 0.05,
    trust_level: "agent",
    created_at: "2026-12-01T00:00:00Z",
    is_relation: false,
  }));
  const relations = [
    {
      memory_id: "r-1",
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
      scope: "crowded",
      confidence: 0.9,
      importance: 0.95,
      created_at: "2026-12-01T00:00:00Z",
    },
    {
      memory_id: "r-2",
      subject: "corvus",
      subject_norm: "corvus",
      subject_type: "SERVICE",
      predicate: "writes",
      object: "spool-log",
      object_norm: "spool-log",
      object_type: "STORAGE",
      aliases: [],
      triple: "(corvus) --[writes]--> (spool-log)",
      content: "corvus writes spool-log",
      scope: "crowded",
      confidence: 0.9,
      importance: 0.9,
      created_at: "2026-12-01T00:01:00Z",
    },
  ];
  return {
    degraded: false,
    retrieval_id: "r-crowd",
    request_event_id: "e-crowd",
    strategy: "memory_atlas_v1",
    project: "crowded",
    scopes: ["crowded"],
    detected_stacks: [],
    clusters: [
      {
        scope: "crowded",
        kind: "project",
        detected: false,
        memory_count: 60,
        relation_count: 2,
        entity_count: 3,
      },
    ],
    memories,
    relations,
    total_memories: 60,
    total_relations: 2,
    limit: 250,
  };
}

describe("graph-layout", () => {
  describe("galaxy and cluster orbits", () => {
    test("orders clusters canonically with project front-and-center", () => {
      const atlas = sampleAtlas();
      const palette = buildPalette({ dark: true });
      const galaxy = buildGalaxyScene(atlas, { relationsOnly: false, filterQuery: "" }, palette);

      expect(galaxy.clusters.map((n) => n.cluster.scope)).toEqual([
        "corvus",
        "stack:typescript",
        "global",
        "stack:rust",
        "other-proj",
      ]);
      expect(galaxy.clusters[0].angle).toBe(0);
      expect(Math.abs(galaxy.clusters[0].position[0])).toBeLessThan(1e-6);
      expect(galaxy.clusters[0].position[2]).toBeGreaterThan(0);
    });

    test("places entities on inner orbits, memories on outer orbits, and respects relationsOnly", () => {
      const atlas = sampleAtlas();
      const palette = buildPalette({ dark: true });
      const corvusCluster = mustDefine(
        atlas.clusters.find((c) => c.scope === "corvus"),
        "corvus cluster",
      );

      const full = buildClusterSystem(
        atlas,
        corvusCluster,
        { relationsOnly: false, filterQuery: "" },
        palette,
      );
      const entities = full.bodies.filter((b) => b.kind === "entity");
      const memories = full.bodies.filter((b) => b.kind === "memory");
      expect(entities).toHaveLength(3);
      expect(memories).toHaveLength(2);
      expect(full.edges).toHaveLength(2);
      expect(full.hiddenBodyCount).toBe(0);

      const maxEntityR = Math.max(...entities.map((e) => e.orbitRadius));
      const minMemoryR = Math.min(...memories.map((m) => m.orbitRadius));
      expect(maxEntityR).toBeLessThan(minMemoryR);

      const relOnly = buildClusterSystem(
        atlas,
        corvusCluster,
        { relationsOnly: true, filterQuery: "" },
        palette,
      );
      expect(relOnly.bodies.filter((b) => b.kind === "memory")).toHaveLength(0);
      expect(relOnly.bodies.filter((b) => b.kind === "entity")).toHaveLength(3);
      expect(relOnly.edges).toHaveLength(2);
    });

    test("caps orbiting bodies at MAX_CONSTELLATION_BODIES", () => {
      expect(MAX_ORBITING_BODIES).toBeGreaterThan(0);
      expect(MAX_CONSTELLATION_BODIES).toBeGreaterThan(MAX_ORBITING_BODIES);

      const total = MAX_CONSTELLATION_BODIES + 19;
      const memories = Array.from({ length: total }, (_, idx) => ({
        memory_id: `m-${idx}`,
        type: idx % 2 === 0 ? "fact" : "decision",
        key: `k-${idx}`,
        content: `Memory item number ${idx}`,
        scope: "big-proj",
        confidence: 0.8,
        importance: (idx + 1) / total,
        trust_level: "agent",
        created_at: "2026-12-01T00:00:00Z",
        is_relation: false,
      }));
      const atlas: MemoryAtlasResult = {
        degraded: false,
        retrieval_id: "r-big",
        request_event_id: "e-big",
        strategy: "memory_atlas_v1",
        project: "big-proj",
        scopes: ["big-proj"],
        detected_stacks: [],
        clusters: [
          {
            scope: "big-proj",
            kind: "project",
            detected: false,
            memory_count: total,
            relation_count: 0,
            entity_count: 0,
          },
        ],
        memories,
        relations: [],
        total_memories: total,
        total_relations: 0,
        limit: 250,
      };
      const sys = buildClusterSystem(
        atlas,
        atlas.clusters[0],
        { relationsOnly: false, filterQuery: "" },
        buildPalette({ dark: true }),
      );
      expect(sys.bodies).toHaveLength(MAX_CONSTELLATION_BODIES);
      expect(sys.hiddenBodyCount).toBe(total - MAX_CONSTELLATION_BODIES);
    });

    test("contrasts orbiting satellites and bodies against their central sun", () => {
      const atlas = sampleAtlas();
      const darkPal = buildPalette({ dark: true });
      const galaxy = buildGalaxyScene(atlas, { relationsOnly: false, filterQuery: "" }, darkPal);

      for (const node of galaxy.clusters) {
        for (const sat of node.satellites) {
          expect(rgbDistance(sat.rgb, node.rgb)).toBeGreaterThanOrEqual(140);
        }
      }

      const shifted = contrastingOrbColor(darkPal.detectedStack, darkPal.detectedStack, 3, true);
      expect(rgbDistance(shifted, darkPal.detectedStack)).toBeGreaterThanOrEqual(145);

      for (const cluster of atlas.clusters.filter(
        (c) => c.kind === "project" || c.kind === "stack",
      )) {
        const sys = buildClusterSystem(
          atlas,
          cluster,
          { relationsOnly: false, filterQuery: "" },
          darkPal,
        );
        for (const body of sys.bodies) {
          expect(rgbDistance(body.rgb, sys.coreRgb)).toBeGreaterThanOrEqual(140);
        }
      }

      const corvusCluster = mustDefine(
        atlas.clusters.find((c) => c.scope === "corvus"),
        "corvus cluster",
      );
      const corvusSys = buildClusterSystem(
        atlas,
        corvusCluster,
        { relationsOnly: false, filterQuery: "" },
        darkPal,
      );
      const entityColors = new Set(
        corvusSys.bodies.filter((b) => b.kind === "entity").map((b) => b.rgb.join(",")),
      );
      expect(entityColors.size).toBeGreaterThanOrEqual(3);
    });
  });

  describe("focal lens, type filters, and labels", () => {
    test("expands focused entity, 1-hop neighbors, and nearest peers within cap", () => {
      const atlas = crowdedAtlas();
      const sys = buildClusterSystem(
        atlas,
        atlas.clusters[0],
        { relationsOnly: false, filterQuery: "" },
        buildPalette({ dark: true }),
      );
      expect(sys.bodies).toHaveLength(63);
      expect(sys.hiddenBodyCount).toBe(0);

      const corvusIdx = sys.bodies.findIndex((b) => b.id === "entity:corvus");
      expect(corvusIdx).toBeGreaterThanOrEqual(0);
      const lens = computeFocalLens(sys, corvusIdx, "");
      expect(lens.focusedId).toBe("entity:corvus");
      expect(lens.expandedIds.has("entity:corvus")).toBe(true);
      expect(lens.neighborIds.has("entity:mem-bridge")).toBe(true);
      expect(lens.neighborIds.has("entity:spool-log")).toBe(true);
      expect(lens.expandedIds.has("entity:mem-bridge")).toBe(true);
      expect(lens.expandedIds.has("entity:spool-log")).toBe(true);
      expect(lens.expandedIds.size).toBe(9);
      expect(lens.expandedIds.size).toBeLessThanOrEqual(MAX_FOCAL_EXPANDED);
    });

    test("includes explicit search hits in focal lens within MAX_FOCAL_EXPANDED", () => {
      const atlas = crowdedAtlas();
      const searched = buildClusterSystem(
        atlas,
        atlas.clusters[0],
        { relationsOnly: false, filterQuery: "identifier-57" },
        buildPalette({ dark: true }),
      );
      const searchLens = computeFocalLens(searched, 0, "identifier-57");
      expect(searchLens.expandedIds.has("mem:m-crowd-57")).toBe(true);
      expect(searchLens.expandedIds.size).toBeLessThanOrEqual(MAX_FOCAL_EXPANDED);
    });

    test("discovers non-empty type filters and filters bodies by typeFilter", () => {
      const atlas = sampleAtlas();
      const palette = buildPalette({ dark: true });
      const corvusCluster = mustDefine(
        atlas.clusters.find((c) => c.scope === "corvus"),
        "corvus cluster",
      );

      expect(availableTypeFilters(atlas, corvusCluster, false)).toEqual([
        "all",
        "entity",
        "decision",
        "procedure",
      ]);
      expect(availableTypeFilters(atlas, corvusCluster, true)).toEqual(["all", "entity"]);

      const decisionsOnly = buildClusterSystem(
        atlas,
        corvusCluster,
        { relationsOnly: false, filterQuery: "", typeFilter: "decision" },
        palette,
      );
      expect(decisionsOnly.bodies).toHaveLength(1);
      expect(decisionsOnly.bodies[0].memory?.type).toBe("decision");
      expect(decisionsOnly.edges).toHaveLength(0);

      const entitiesOnly = buildClusterSystem(
        atlas,
        corvusCluster,
        { relationsOnly: false, filterQuery: "", typeFilter: "entity" },
        palette,
      );
      expect(entitiesOnly.bodies).toHaveLength(3);
      expect(entitiesOnly.bodies.every((b) => b.kind === "entity")).toBe(true);
      expect(entitiesOnly.edges).toHaveLength(2);
    });

    test("condenses on-canvas labels while preserving fullLabel", () => {
      expect(condenseCanvasLabel("corvus")).toBe("corvus");
      const prose = condenseCanvasLabel("Always prefer running bun run ci before committing");
      expect(prose.length).toBeLessThanOrEqual(MAX_CANVAS_LABEL_LEN);
      expect(prose.toLowerCase().startsWith("always ")).toBe(false);

      const longSlug = condenseCanvasLabel("super-long-service-component-identifier");
      expect(longSlug.length).toBeLessThanOrEqual(MAX_CANVAS_LABEL_LEN);
      expect(longSlug.endsWith("..")).toBe(true);

      const atlas = sampleAtlas();
      const corvusCluster = mustDefine(
        atlas.clusters.find((c) => c.scope === "corvus"),
        "corvus cluster",
      );
      const sys = buildClusterSystem(
        atlas,
        corvusCluster,
        { relationsOnly: false, filterQuery: "" },
        buildPalette({ dark: true }),
      );
      for (const body of sys.bodies) {
        expect(body.label.length).toBeLessThanOrEqual(MAX_CANVAS_LABEL_LEN);
        expect(body.fullLabel.length).toBeGreaterThanOrEqual(
          body.label.replace(/\.\.$/, "").length,
        );
      }
      const procBody = mustDefine(
        sys.bodies.find((b) => b.memory?.memory_id === "m-proc-1"),
        "procedure body",
      );
      expect(procBody.fullLabel).toBe("Run bun run ci before committing");
      expect(procBody.label.length).toBeLessThanOrEqual(MAX_CANVAS_LABEL_LEN);
    });
  });

  describe("query filtering", () => {
    test("matches by scope, alias, predicate, content, and misses cleanly", () => {
      const atlas = sampleAtlas();
      for (const { dimension, query, expectedScope, minMatches } of [
        {
          dimension: "scope",
          query: "stack:typescript",
          expectedScope: "stack:typescript",
          minMatches: 1,
        },
        {
          dimension: "entity alias",
          query: "corvus-ext",
          expectedScope: "corvus",
          minMatches: 1,
        },
        { dimension: "predicate", query: "queries", expectedScope: "corvus", minMatches: 1 },
        {
          dimension: "memory content",
          query: "Zero runtime npm dependencies",
          expectedScope: "corvus",
          minMatches: 1,
        },
        {
          dimension: "non-matching query",
          query: "zzz-no-match",
          expectedScope: null,
          minMatches: 0,
        },
      ]) {
        const galaxy = buildGalaxyScene(
          atlas,
          { relationsOnly: false, filterQuery: query },
          buildPalette({ dark: true }),
        );

        if (expectedScope === null) {
          expect(galaxy.totalMatches, dimension).toBe(0);
          expect(
            galaxy.clusters.every((n) => n.matchCount === 0),
            dimension,
          ).toBe(true);
          continue;
        }

        expect(galaxy.totalMatches, dimension).toBeGreaterThanOrEqual(minMatches);
        const matched = mustDefine(
          galaxy.clusters.find((n) => n.cluster.scope === expectedScope),
          `cluster ${expectedScope} (${dimension})`,
        );
        expect(matched.matchCount, dimension).toBeGreaterThanOrEqual(minMatches);
        for (const other of galaxy.clusters.filter((n) => n.cluster.scope !== expectedScope)) {
          expect(other.matchCount, dimension).toBe(0);
        }
      }
    });
  });

  describe("camera motion and spring physics", () => {
    test("converges camera spring along shortest angular arc and preserves velocity on redirect", () => {
      const start = {
        yaw: 0.12,
        pitch: 0.25,
        zoom: 1,
        distance: 7,
        target: [0, 0, 0] as const,
      };
      const targetA = {
        yaw: Math.PI * 2 - 0.12,
        pitch: 0.35,
        zoom: 1.25,
        distance: 5.8,
        target: [1.0, 0.2, -0.5] as const,
      };
      let spring = createCameraSpring(start);
      spring = stepCameraSpring(spring, targetA, 0.033);
      expect(spring.settled).toBe(false);
      expect(Math.abs(Math.sin(spring.current.yaw))).toBeLessThan(0.15);
      expect(Math.abs(spring.velocity.yaw)).toBeGreaterThan(0);

      const targetB = { ...targetA, yaw: -0.6 };
      const redirected = stepCameraSpring(spring, targetB, 0.033);
      expect(redirected.settled).toBe(false);
      expect(Math.abs(redirected.velocity.yaw)).toBeGreaterThan(0);

      let s = redirected;
      for (let i = 0; i < 45; i += 1) {
        s = stepCameraSpring(s, targetB, 0.033);
      }
      expect(s.settled).toBe(true);
      expect(Math.abs(s.current.pitch - targetB.pitch)).toBeLessThan(1e-3);
      expect(Math.abs(s.current.distance - targetB.distance)).toBeLessThan(1e-3);

      const [p1, p2] = eclipseAccentPair(
        {
          scope: "global",
          kind: "global",
          detected: false,
          memory_count: 1,
          relation_count: 0,
          entity_count: 0,
        },
        buildPalette({ dark: true }),
      );
      expect(p1).not.toEqual(p2);
      const [l1, l2] = eclipseAccentPair(undefined, buildPalette({ dark: false }));
      expect(l1).not.toEqual(l2);
    });

    test("interpolates camera via easeOutCubic along shortest arc and respects pause", () => {
      expect(easeOutCubic(0)).toBe(0);
      expect(easeOutCubic(1)).toBe(1);
      expect(easeOutCubic(0.5)).toBeGreaterThan(0.8);

      const atlas = sampleAtlas();
      const palette = buildPalette({ dark: true });
      const galaxy = buildGalaxyScene(atlas, { relationsOnly: false, filterQuery: "" }, palette);
      const camA = { ...galaxyCameraForCluster(galaxy, 0), yaw: 0.1 };
      const camB = { ...galaxyCameraForCluster(galaxy, 4), yaw: Math.PI * 2 - 0.1 };
      const mid = interpolateCamera(camA, camB, 0.5);
      expect(Math.abs(Math.sin(mid.yaw))).toBeLessThan(0.12);

      const swayed = applyIdleSway(camA, 2.0, true);
      expect(swayed.yaw).not.toBe(camA.yaw);
      expect(applyIdleSway(camA, 2.0, false)).toEqual(camA);

      const sys = buildClusterSystem(
        atlas,
        atlas.clusters[0],
        { relationsOnly: false, filterQuery: "" },
        palette,
      );
      const body = sys.bodies[0];
      expect(bodyPositionAtTime(body, 5, false)).toEqual(body.basePosition);
      expect(bodyPositionAtTime(body, 5, true)).not.toEqual(body.basePosition);
    });
  });

  describe("parseMemoryAtlasResult", () => {
    test("parses valid partial payloads with defaults", () => {
      const parsed = parseMemoryAtlasResult({
        degraded: false,
        project: "demo",
        scopes: ["demo", "global"],
        detected_stacks: ["stack:python"],
        clusters: [
          {
            scope: "demo",
            kind: "project",
            detected: false,
            memory_count: 1,
            relation_count: 0,
            entity_count: 0,
          },
        ],
        memories: [{ memory_id: "id-1", scope: "demo", content: "hello", importance: 0.8 }],
        relations: [],
      });
      expect(parsed.project).toBe("demo");
      expect(parsed.clusters).toHaveLength(1);
      expect(parsed.memories).toHaveLength(1);
      expect(parsed.memories[0].type).toBe("fact");
      expect(parsed.memories[0].confidence).toBe(0.5);
      expect(parsed.memories[0].trust_level).toBe("agent");
    });

    test("applies safe defaults for an empty payload", () => {
      const parsed = parseMemoryAtlasResult({});
      expect(parsed.degraded).toBe(false);
      expect(parsed.strategy).toBe("memory_atlas_v1");
      expect(parsed.project).toBeNull();
      expect(parsed.scopes).toEqual([]);
      expect(parsed.detected_stacks).toEqual([]);
      expect(parsed.clusters).toEqual([]);
      expect(parsed.memories).toEqual([]);
      expect(parsed.relations).toEqual([]);
      expect(parsed.limit).toBe(250);
    });

    test("drops malformed items, coerces unknown kinds, and synthesizes missing triples", () => {
      const parsed = parseMemoryAtlasResult({
        degraded: "yes",
        limit: Number.NaN,
        scopes: ["corvus", 42, null, "global"],
        detected_stacks: ["stack:bun", false],
        clusters: [
          null,
          "bad",
          [],
          { kind: "project" },
          { scope: "weird", kind: "unknown-kind", detected: "yes", memory_count: "3" },
        ],
        memories: [
          null,
          123,
          { memory_id: "missing-scope" },
          { memory_id: "ok-1", scope: "corvus", is_relation: "true" },
        ],
        relations: [
          null,
          [],
          { memory_id: "incomplete", subject: "a" },
          {
            memory_id: "rel-1",
            subject: "Alpha",
            subject_norm: "alpha",
            predicate: "calls",
            object: "Beta",
            object_norm: "beta",
            scope: "corvus",
            aliases: ["a1", 99, null],
          },
        ],
      });

      expect(parsed.degraded).toBe(false);
      expect(parsed.limit).toBe(250);
      expect(parsed.scopes).toEqual(["corvus", "global"]);
      expect(parsed.detected_stacks).toEqual(["stack:bun"]);

      expect(parsed.clusters).toHaveLength(1);
      expect(parsed.clusters[0]).toEqual({
        scope: "weird",
        kind: "other",
        detected: false,
        memory_count: 0,
        relation_count: 0,
        entity_count: 0,
      });

      expect(parsed.memories).toHaveLength(1);
      expect(parsed.memories[0].memory_id).toBe("ok-1");
      expect(parsed.memories[0].is_relation).toBe(false);

      expect(parsed.relations).toHaveLength(1);
      expect(parsed.relations[0].aliases).toEqual(["a1"]);
      expect(parsed.relations[0].triple).toBe("(Alpha) --[calls]--> (Beta)");
    });
  });
});
