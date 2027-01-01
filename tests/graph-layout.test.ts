import { describe, it } from "bun:test";
import { strict as assert } from "node:assert";
import {
  MAX_ORBITING_BODIES,
  type MemoryAtlasResult,
  applyIdleSway,
  bodyPositionAtTime,
  buildClusterSystem,
  buildGalaxyScene,
  buildPalette,
  easeOutCubic,
  galaxyCameraForCluster,
  interpolateCamera,
  parseMemoryAtlasResult,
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

  it("caps orbiting bodies at MAX_ORBITING_BODIES and reports hiddenBodyCount", () => {
    const memories = Array.from({ length: 50 }, (_, idx) => ({
      memory_id: `m-${idx}`,
      type: idx % 2 === 0 ? "fact" : "decision",
      key: `k-${idx}`,
      content: `Memory item number ${idx}`,
      scope: "big-proj",
      confidence: 0.8,
      importance: (idx + 1) / 50,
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
          memory_count: 50,
          relation_count: 0,
          entity_count: 0,
        },
      ],
      memories,
      relations: [],
      total_memories: 50,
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
    assert.equal(sys.bodies.length, MAX_ORBITING_BODIES);
    assert.equal(sys.hiddenBodyCount, 50 - MAX_ORBITING_BODIES);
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
