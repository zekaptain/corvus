import { describe, it } from "bun:test";
import { strict as assert } from "node:assert";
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

describe("graph-layout galaxy, solar system, filtering, and camera", () => {
  it("orders clusters canonically: project -> detected stacks -> global -> other stacks -> other", () => {
    const atlas = sampleAtlas();
    const palette = buildPalette({ dark: true });
    const galaxy = buildGalaxyScene(atlas, { relationsOnly: false, filterQuery: "" }, palette);

    assert.deepEqual(
      galaxy.clusters.map((n) => n.cluster.scope),
      ["corvus", "stack:typescript", "global", "stack:rust", "other-proj"],
    );
    // Project cluster sits front-and-center at angle 0 (z = +ringRadius, x = 0).
    assert.equal(galaxy.clusters[0].angle, 0);
    assert.ok(Math.abs(galaxy.clusters[0].position[0]) < 1e-6);
    assert.ok(galaxy.clusters[0].position[2] > 0);
  });

  it("places canonical entities on inner orbits and non-graph memories on outer orbits, respecting relationsOnly", () => {
    const atlas = sampleAtlas();
    const palette = buildPalette({ dark: true });
    const corvusCluster = atlas.clusters.find((c) => c.scope === "corvus");
    assert.ok(corvusCluster);

    const full = buildClusterSystem(
      atlas,
      corvusCluster,
      { relationsOnly: false, filterQuery: "" },
      palette,
    );
    const entities = full.bodies.filter((b) => b.kind === "entity");
    const memories = full.bodies.filter((b) => b.kind === "memory");
    assert.equal(entities.length, 3);
    assert.equal(memories.length, 2);
    assert.equal(full.edges.length, 2);
    assert.equal(full.hiddenBodyCount, 0);

    // Inner entities have strictly smaller orbit radii than outer non-graph memories.
    const maxEntityR = Math.max(...entities.map((e) => e.orbitRadius));
    const minMemoryR = Math.min(...memories.map((m) => m.orbitRadius));
    assert.ok(
      maxEntityR < minMemoryR,
      `expected inner entities (${maxEntityR}) < outer memories (${minMemoryR})`,
    );

    // relationsOnly hides non-graph memories while keeping entities & relation edges.
    const relOnly = buildClusterSystem(
      atlas,
      corvusCluster,
      { relationsOnly: true, filterQuery: "" },
      palette,
    );
    assert.equal(relOnly.bodies.filter((b) => b.kind === "memory").length, 0);
    assert.equal(relOnly.bodies.filter((b) => b.kind === "entity").length, 3);
    assert.equal(relOnly.edges.length, 2);
  });

  it("caps orbiting bodies at MAX_CONSTELLATION_BODIES while keeping MAX_ORBITING_BODIES exported", () => {
    assert.equal(MAX_ORBITING_BODIES, 36);
    assert.equal(MAX_CONSTELLATION_BODIES, 96);

    const total = 115;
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
    const palette = buildPalette({ dark: true });
    const sys = buildClusterSystem(
      atlas,
      atlas.clusters[0],
      { relationsOnly: false, filterQuery: "" },
      palette,
    );
    assert.equal(sys.bodies.length, MAX_CONSTELLATION_BODIES);
    assert.equal(sys.hiddenBodyCount, total - MAX_CONSTELLATION_BODIES);
  });

  it("computes computeFocalLens on a 60-memory scope expanding focused, 1-hop neighbors, peers, and search hits within cap", () => {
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
    const atlas: MemoryAtlasResult = {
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

    const palette = buildPalette({ dark: true });
    const sys = buildClusterSystem(
      atlas,
      atlas.clusters[0],
      { relationsOnly: false, filterQuery: "" },
      palette,
    );
    assert.equal(sys.bodies.length, 63);
    assert.equal(sys.hiddenBodyCount, 0);

    // Focus on `corvus` entity -> expands corvus + 2 direct neighbors + 6 nearest peers = 9 (<= 12).
    const corvusIdx = sys.bodies.findIndex((b) => b.id === "entity:corvus");
    assert.ok(corvusIdx >= 0);
    const lens = computeFocalLens(sys, corvusIdx, "");
    assert.equal(lens.focusedId, "entity:corvus");
    assert.ok(lens.expandedIds.has("entity:corvus"));
    assert.ok(lens.neighborIds.has("entity:mem-bridge"));
    assert.ok(lens.neighborIds.has("entity:spool-log"));
    assert.ok(lens.expandedIds.has("entity:mem-bridge"));
    assert.ok(lens.expandedIds.has("entity:spool-log"));
    assert.equal(lens.expandedIds.size, 9);
    assert.ok(lens.expandedIds.size <= MAX_FOCAL_EXPANDED);

    // Explicit search hit enters expandedIds while staying within MAX_FOCAL_EXPANDED.
    const searched = buildClusterSystem(
      atlas,
      atlas.clusters[0],
      { relationsOnly: false, filterQuery: "identifier-57" },
      palette,
    );
    const searchLens = computeFocalLens(searched, 0, "identifier-57");
    assert.ok(searchLens.expandedIds.has("mem:m-crowd-57"));
    assert.ok(searchLens.expandedIds.size <= MAX_FOCAL_EXPANDED);
  });

  it("discovers availableTypeFilters without empty types and filters buildClusterSystem by typeFilter", () => {
    const atlas = sampleAtlas();
    const palette = buildPalette({ dark: true });
    const corvusCluster = atlas.clusters.find((c) => c.scope === "corvus");
    assert.ok(corvusCluster);

    const availAll = availableTypeFilters(atlas, corvusCluster, false);
    assert.deepEqual(availAll, ["all", "entity", "decision", "procedure"]);

    const availRelOnly = availableTypeFilters(atlas, corvusCluster, true);
    assert.deepEqual(availRelOnly, ["all", "entity"]);

    const decisionsOnly = buildClusterSystem(
      atlas,
      corvusCluster,
      { relationsOnly: false, filterQuery: "", typeFilter: "decision" },
      palette,
    );
    assert.equal(decisionsOnly.bodies.length, 1);
    assert.equal(decisionsOnly.bodies[0].memory?.type, "decision");
    assert.equal(decisionsOnly.edges.length, 0);

    const entitiesOnly = buildClusterSystem(
      atlas,
      corvusCluster,
      { relationsOnly: false, filterQuery: "", typeFilter: "entity" },
      palette,
    );
    assert.equal(entitiesOnly.bodies.length, 3);
    assert.ok(entitiesOnly.bodies.every((b) => b.kind === "entity"));
    assert.equal(entitiesOnly.edges.length, 2);
  });

  it("condenses on-canvas labels to <= 14 chars while preserving fullLabel for HUD and NodeCard", () => {
    assert.equal(condenseCanvasLabel("corvus"), "corvus");
    const prose = condenseCanvasLabel("Always prefer running bun run ci before committing");
    assert.ok(prose.length <= MAX_CANVAS_LABEL_LEN, `got ${prose.length}: ${prose}`);
    assert.ok(!prose.toLowerCase().startsWith("always "), `should trim leading filler: ${prose}`);

    const longSlug = condenseCanvasLabel("super-long-service-component-identifier");
    assert.ok(longSlug.length <= MAX_CANVAS_LABEL_LEN);
    assert.ok(longSlug.endsWith(".."));

    const atlas = sampleAtlas();
    const palette = buildPalette({ dark: true });
    const corvusCluster = atlas.clusters.find((c) => c.scope === "corvus");
    assert.ok(corvusCluster);
    const sys = buildClusterSystem(
      atlas,
      corvusCluster,
      { relationsOnly: false, filterQuery: "" },
      palette,
    );
    for (const body of sys.bodies) {
      assert.ok(body.label.length <= MAX_CANVAS_LABEL_LEN, `label too long: ${body.label}`);
      assert.ok(body.fullLabel.length >= body.label.replace(/\.\.$/, "").length);
    }
    const procBody = sys.bodies.find((b) => b.memory?.memory_id === "m-proc-1");
    assert.ok(procBody);
    assert.equal(procBody.fullLabel, "Run bun run ci before committing");
    assert.ok(procBody.label.length <= MAX_CANVAS_LABEL_LEN);
  });

  it("converges stepCameraSpring smoothly along shortest angular arc and preserves velocity on redirect", () => {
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
    assert.equal(spring.settled, false);
    // Shortest arc from +0.12 to -0.12 stays near 0, never swinging through PI.
    assert.ok(Math.abs(Math.sin(spring.current.yaw)) < 0.15);
    assert.ok(Math.abs(spring.velocity.yaw) > 0);

    // Mid-flight redirect retains non-zero velocity without snapping.
    const targetB = { ...targetA, yaw: -0.6 };
    const redirected = stepCameraSpring(spring, targetB, 0.033);
    assert.equal(redirected.settled, false);
    assert.ok(Math.abs(redirected.velocity.yaw) > 0);

    // Advance until settled.
    let s = redirected;
    for (let i = 0; i < 45; i += 1) {
      s = stepCameraSpring(s, targetB, 0.033);
    }
    assert.equal(s.settled, true);
    assert.ok(Math.abs(s.current.pitch - targetB.pitch) < 1e-3);
    assert.ok(Math.abs(s.current.distance - targetB.distance) < 1e-3);

    // Eclipse accent pairs remain balanced across dark and light palettes.
    const darkPal = buildPalette({ dark: true });
    const lightPal = buildPalette({ dark: false });
    const [p1, p2] = eclipseAccentPair(
      {
        scope: "global",
        kind: "global",
        detected: false,
        memory_count: 1,
        relation_count: 0,
        entity_count: 0,
      },
      darkPal,
    );
    assert.notDeepEqual(p1, p2);
    const [l1, l2] = eclipseAccentPair(undefined, lightPal);
    assert.notDeepEqual(l1, l2);
  });

  it("gives orbiting satellites and solar-system bodies strong color contrast against their central sun", () => {
    const atlas = sampleAtlas();
    const darkPal = buildPalette({ dark: true });
    const galaxy = buildGalaxyScene(atlas, { relationsOnly: false, filterQuery: "" }, darkPal);

    // Every cluster's orbiting satellites must contrast with their cluster sun (especially stack suns).
    for (const node of galaxy.clusters) {
      for (const sat of node.satellites) {
        const dist = rgbDistance(sat.rgb, node.rgb);
        assert.ok(
          dist >= 140,
          `satellite around ${node.cluster.scope} too close to sun color: dist=${dist.toFixed(1)}`,
        );
      }
    }

    // Even when base memory color matches the sun (e.g. cyan entity around cyan stack sun), contrastingOrbColor shifts it away.
    const shifted = contrastingOrbColor(darkPal.detectedStack, darkPal.detectedStack, 3, true);
    assert.ok(rgbDistance(shifted, darkPal.detectedStack) >= 145);

    // Orbiting bodies inside a project or stack cluster also contrast against coreRgb.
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
        const dist = rgbDistance(body.rgb, sys.coreRgb);
        assert.ok(
          dist >= 140,
          `body ${body.id} in ${cluster.scope} too close to core sun: dist=${dist.toFixed(1)}`,
        );
      }
    }

    // Sibling entities inside a multi-entity scope should span multiple distinct hues rather than collapsing to one.
    const corvusCluster = atlas.clusters.find((c) => c.scope === "corvus");
    assert.ok(corvusCluster);
    const corvusSys = buildClusterSystem(
      atlas,
      corvusCluster,
      { relationsOnly: false, filterQuery: "" },
      darkPal,
    );
    const entityColors = new Set(
      corvusSys.bodies.filter((b) => b.kind === "entity").map((b) => b.rgb.join(",")),
    );
    assert.ok(
      entityColors.size >= 3,
      `expected >=3 distinct entity hues, got ${entityColors.size}`,
    );
  });

  it("matches filters across scopes, entity aliases, predicates, and memory content", () => {
    const atlas = sampleAtlas();
    const palette = buildPalette({ dark: true });
    const galaxy = buildGalaxyScene(
      atlas,
      { relationsOnly: false, filterQuery: "corvus-ext" },
      palette,
    );
    assert.ok(galaxy.totalMatches >= 1);
    assert.ok(galaxy.clusters[0].matchCount >= 1);
    assert.equal(galaxy.clusters[1].matchCount, 0);
  });

  it("interpolates camera via easeOutCubic along the shortest angular arc and applies/pauses drift", () => {
    assert.equal(easeOutCubic(0), 0);
    assert.equal(easeOutCubic(1), 1);
    assert.ok(easeOutCubic(0.5) > 0.8);

    const atlas = sampleAtlas();
    const palette = buildPalette({ dark: true });
    const galaxy = buildGalaxyScene(atlas, { relationsOnly: false, filterQuery: "" }, palette);
    const camA = { ...galaxyCameraForCluster(galaxy, 0), yaw: 0.1 };
    const camB = { ...galaxyCameraForCluster(galaxy, 4), yaw: Math.PI * 2 - 0.1 };
    const mid = interpolateCamera(camA, camB, 0.5);
    // Shortest arc from +0.1 to -0.1 passes near 0, not near PI.
    assert.ok(Math.abs(Math.sin(mid.yaw)) < 0.12);

    const swayed = applyIdleSway(camA, 2.0, true);
    assert.notEqual(swayed.yaw, camA.yaw);
    const pausedCam = applyIdleSway(camA, 2.0, false);
    assert.deepEqual(pausedCam, camA);

    const sys = buildClusterSystem(
      atlas,
      atlas.clusters[0],
      { relationsOnly: false, filterQuery: "" },
      palette,
    );
    const body = sys.bodies[0];
    assert.deepEqual(bodyPositionAtTime(body, 5, false), body.basePosition);
    assert.notDeepEqual(bodyPositionAtTime(body, 5, true), body.basePosition);
  });

  it("parses raw memory_atlas payloads defensively", () => {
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
    assert.equal(parsed.project, "demo");
    assert.equal(parsed.clusters.length, 1);
    assert.equal(parsed.memories.length, 1);
    assert.equal(parsed.memories[0].type, "fact");
  });
});
