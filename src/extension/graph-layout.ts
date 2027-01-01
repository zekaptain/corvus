/**
 * Galaxy & Solar-System 3D layout, color palette, filtering, and cubic ease-out camera rig
 * for Corvus's 3D Memory Graph.
 */

import {
  type Camera3D,
  type Rgb,
  type Vec3,
  clamp,
  lerp,
  mixRgb,
  parseHexRgb,
} from "./graph-raster.ts";
import type { OmpTheme } from "./omp.ts";

export type ClusterKind = "project" | "stack" | "global" | "other";

export interface AtlasCluster {
  scope: string;
  kind: ClusterKind;
  detected: boolean;
  memory_count: number;
  relation_count: number;
  entity_count: number;
}

export interface AtlasMemory {
  memory_id: string;
  type: string;
  key: string | null;
  content: string;
  scope: string;
  confidence: number;
  importance: number;
  trust_level: string;
  created_at: string | null;
  is_relation: boolean;
}

export interface AtlasRelation {
  memory_id: string;
  subject: string;
  subject_norm: string;
  subject_type: string | null;
  predicate: string;
  object: string;
  object_norm: string;
  object_type: string | null;
  aliases: string[];
  triple: string;
  content: string;
  scope: string;
  confidence: number;
  importance: number;
  created_at: string | null;
}

export interface MemoryAtlasResult {
  degraded: boolean;
  reason?: string;
  retrieval_id: string | null;
  request_event_id: string | null;
  strategy: string;
  project: string | null;
  scopes: string[];
  detected_stacks: string[];
  clusters: AtlasCluster[];
  memories: AtlasMemory[];
  relations: AtlasRelation[];
  total_memories: number;
  total_relations: number;
  limit: number;
}

export interface GraphPalette {
  bg: Rgb;
  project: Rgb;
  detectedStack: Rgb;
  global: Rgb;
  inactiveStack: Rgb;
  other: Rgb;
  entity: Rgb;
  edge: Rgb;
  edgeHighlight: Rgb;
  ring: Rgb;
  cardBase: Rgb;
  cardBorder: Rgb;
  cardText: Rgb;
  cardMuted: Rgb;
  memoryTypes: Record<string, Rgb>;
}

export interface GalaxyClusterNode {
  index: number;
  cluster: AtlasCluster;
  angle: number;
  position: Vec3;
  radius: number;
  rgb: Rgb;
  glow: number;
  matchCount: number;
  visibleCount: number;
  satellites: Array<{ orbitRadius: number; phase: number; speed: number; tilt: number; rgb: Rgb }>;
}

export interface GalaxyScene {
  ringRadius: number;
  clusters: GalaxyClusterNode[];
  totalMatches: number;
}

export type OrbitBodyKind = "entity" | "memory";

export type MemoryTypeFilter =
  | "all"
  | "entity"
  | "decision"
  | "procedure"
  | "fact"
  | "preference"
  | "observation";

export const MEMORY_TYPE_FILTERS: readonly MemoryTypeFilter[] = [
  "all",
  "entity",
  "decision",
  "procedure",
  "fact",
  "preference",
  "observation",
];

export interface FocalLens {
  expandedIds: ReadonlySet<string>;
  neighborIds: ReadonlySet<string>;
  focusedId: string | null;
}

export interface OrbitBody {
  id: string;
  kind: OrbitBodyKind;
  label: string;
  fullLabel: string;
  subtitle: string;
  scope: string;
  orbitRing: number;
  orbitRadius: number;
  orbitSpeed: number;
  basePosition: Vec3;
  radius: number;
  rgb: Rgb;
  glow: number;
  importance: number;
  mentionCount: number;
  matched: boolean;
  entityNorm?: string;
  entityType?: string | null;
  aliases?: string[];
  relations?: AtlasRelation[];
  memory?: AtlasMemory;
}

export interface ClusterEdge {
  relation: AtlasRelation;
  sourceId: string;
  targetId: string;
  rgb: Rgb;
  lift: number;
}

export interface ClusterSystemScene {
  cluster: AtlasCluster;
  coreRadius: number;
  coreRgb: Rgb;
  coreGlow: number;
  ringRadii: number[];
  bodies: OrbitBody[];
  edges: ClusterEdge[];
  hiddenBodyCount: number;
  totalEntities: number;
  totalMemories: number;
  totalRelations: number;
}

export interface GraphFilterOptions {
  relationsOnly: boolean;
  filterQuery: string;
  typeFilter?: MemoryTypeFilter;
}

export interface CameraTransition {
  from: Camera3D;
  to: Camera3D;
  startMs: number;
  durationMs: number;
}

export interface CameraSpringState {
  current: Camera3D;
  velocity: {
    yaw: number;
    pitch: number;
    zoom: number;
    distance: number;
    target: [number, number, number];
  };
  settled: boolean;
}

export const MAX_ORBITING_BODIES = 36;
export const MAX_CONSTELLATION_BODIES = 96;
export const MAX_FOCAL_EXPANDED = 12;
export const MAX_CANVAS_LABEL_LEN = 14;
export const TRANSITION_CLUSTER_MS = 320;
export const TRANSITION_DIVE_MS = 480;
export const TRANSITION_FOCUS_MS = 260;

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

export function easeOutCubic(t: number): number {
  const u = 1 - clamp(t, 0, 1);
  return 1 - u * u * u;
}

export function shortestAngleDelta(from: number, to: number): number {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

export function interpolateCamera(from: Camera3D, to: Camera3D, t: number): Camera3D {
  const k = easeOutCubic(t);
  return {
    yaw: from.yaw + shortestAngleDelta(from.yaw, to.yaw) * k,
    pitch: lerp(from.pitch, to.pitch, k),
    zoom: lerp(from.zoom, to.zoom, k),
    distance: lerp(from.distance, to.distance, k),
    target: [
      lerp(from.target[0], to.target[0], k),
      lerp(from.target[1], to.target[1], k),
      lerp(from.target[2], to.target[2], k),
    ],
  };
}

function stepDampedChannel(
  displacement: number,
  velocity: number,
  omega: number,
  dt: number,
): readonly [number, number] {
  const exp = Math.exp(-omega * dt);
  const temp = (velocity + omega * displacement) * dt;
  const nextVel = (velocity - omega * temp) * exp;
  const nextDisp = (displacement + temp) * exp;
  return [nextDisp, nextVel];
}

export function createCameraSpring(initial: Camera3D): CameraSpringState {
  return {
    current: {
      yaw: initial.yaw,
      pitch: initial.pitch,
      zoom: initial.zoom,
      distance: initial.distance,
      target: [initial.target[0], initial.target[1], initial.target[2]],
    },
    velocity: {
      yaw: 0,
      pitch: 0,
      zoom: 0,
      distance: 0,
      target: [0, 0, 0],
    },
    settled: true,
  };
}

/**
 * Exact critically-damped spring integration along the shortest angular arc for yaw.
 * Preserves momentum across rapid target changes without overshoot or velocity snaps.
 */
export function stepCameraSpring(
  state: CameraSpringState,
  target: Camera3D,
  dtSec: number,
  omega = 13.5,
): CameraSpringState {
  const dt = clamp(dtSec, 0, 5);
  const dxYaw = -shortestAngleDelta(state.current.yaw, target.yaw);
  const dxPitch = state.current.pitch - target.pitch;
  const dxZoom = state.current.zoom - target.zoom;
  const dxDist = state.current.distance - target.distance;
  const dxTx = state.current.target[0] - target.target[0];
  const dxTy = state.current.target[1] - target.target[1];
  const dxTz = state.current.target[2] - target.target[2];

  const [nyd, nyv] = stepDampedChannel(dxYaw, state.velocity.yaw, omega, dt);
  const [npd, npv] = stepDampedChannel(dxPitch, state.velocity.pitch, omega, dt);
  const [nzd, nzv] = stepDampedChannel(dxZoom, state.velocity.zoom, omega, dt);
  const [ndd, ndv] = stepDampedChannel(dxDist, state.velocity.distance, omega, dt);
  const [ntxd, ntxv] = stepDampedChannel(dxTx, state.velocity.target[0], omega, dt);
  const [ntyd, ntyv] = stepDampedChannel(dxTy, state.velocity.target[1], omega, dt);
  const [ntzd, ntzv] = stepDampedChannel(dxTz, state.velocity.target[2], omega, dt);

  const posErr = Math.max(
    Math.abs(nyd),
    Math.abs(npd),
    Math.abs(nzd),
    Math.abs(ndd),
    Math.abs(ntxd),
    Math.abs(ntyd),
    Math.abs(ntzd),
  );
  const velErr = Math.max(
    Math.abs(nyv),
    Math.abs(npv),
    Math.abs(nzv),
    Math.abs(ndv),
    Math.abs(ntxv),
    Math.abs(ntyv),
    Math.abs(ntzv),
  );

  if (posErr < 1e-3 && velErr < 2e-3) {
    return createCameraSpring(target);
  }

  const rawYaw = target.yaw + nyd;
  return {
    current: {
      yaw: Math.atan2(Math.sin(rawYaw), Math.cos(rawYaw)),
      pitch: clamp(target.pitch + npd, -0.85, 0.85),
      zoom: Math.max(0.25, target.zoom + nzd),
      distance: Math.max(1.2, target.distance + ndd),
      target: [target.target[0] + ntxd, target.target[1] + ntyd, target.target[2] + ntzd],
    },
    velocity: {
      yaw: nyv,
      pitch: npv,
      zoom: nzv,
      distance: ndv,
      target: [ntxv, ntyv, ntzv],
    },
    settled: false,
  };
}

export function applyIdleSway(camera: Camera3D, timeSec: number, enabled: boolean): Camera3D {
  if (!enabled) {
    return camera;
  }
  // Non-harmonic sinusoidal idle sway modeled on booldeck's ambient motion.
  const swayYaw = Math.sin(timeSec * 0.67) * 0.052 + Math.sin(timeSec * 0.31 + 0.7) * 0.028;
  const swayPitch = Math.sin(timeSec * 0.53 + 1.1) * 0.028 + Math.sin(timeSec * 0.23) * 0.014;
  return {
    ...camera,
    yaw: camera.yaw + swayYaw,
    pitch: clamp(camera.pitch + swayPitch, -0.85, 0.85),
  };
}

export function buildPalette(theme: OmpTheme | undefined): GraphPalette {
  const dark = theme?.dark !== false;
  const tryHex = (name: string, fallback: Rgb): Rgb => {
    if (typeof theme?.hex === "function") {
      try {
        return parseHexRgb(theme.hex(name), fallback);
      } catch {
        return fallback;
      }
    }
    return fallback;
  };

  if (!dark) {
    return {
      bg: [244, 245, 250],
      project: tryHex("success", [18, 138, 72]),
      detectedStack: tryHex("accent", [14, 130, 146]),
      global: tryHex("warning", [176, 122, 16]),
      inactiveStack: [108, 118, 142],
      other: [118, 76, 178],
      entity: [18, 128, 164],
      edge: [120, 138, 164],
      edgeHighlight: [14, 140, 86],
      ring: [164, 172, 190],
      cardBase: [232, 236, 244],
      cardBorder: [84, 102, 128],
      cardText: [24, 30, 44],
      cardMuted: [92, 104, 124],
      memoryTypes: {
        decision: [192, 118, 14],
        procedure: [194, 72, 46],
        preference: [184, 44, 118],
        fact: [26, 104, 198],
        observation: [124, 68, 196],
        profile: [18, 132, 148],
      },
    };
  }

  return {
    bg: [10, 14, 24],
    project: tryHex("success", [84, 244, 142]),
    detectedStack: tryHex("accent", [76, 224, 214]),
    global: tryHex("warning", [248, 200, 84]),
    inactiveStack: [116, 136, 178],
    other: [176, 136, 246],
    entity: [138, 246, 232],
    edge: [96, 138, 168],
    edgeHighlight: [110, 250, 172],
    ring: [74, 96, 126],
    cardBase: [20, 28, 44],
    cardBorder: [96, 146, 186],
    cardText: [234, 242, 252],
    cardMuted: [146, 166, 194],
    memoryTypes: {
      decision: [252, 198, 78],
      procedure: [255, 132, 112],
      preference: [246, 112, 184],
      fact: [98, 186, 255],
      observation: [194, 144, 255],
      profile: [108, 236, 244],
    },
  };
}

export function clusterColor(cluster: AtlasCluster, palette: GraphPalette): Rgb {
  if (cluster.kind === "project") {
    return palette.project;
  }
  if (cluster.kind === "stack") {
    return cluster.detected ? palette.detectedStack : palette.inactiveStack;
  }
  if (cluster.kind === "global") {
    return palette.global;
  }
  return palette.other;
}

export function memoryTypeColor(type: string, palette: GraphPalette): Rgb {
  return palette.memoryTypes[type.toLowerCase()] ?? palette.memoryTypes.fact;
}

const DARK_CONTRAST_WHEEL: readonly Rgb[] = [
  [255, 118, 152], // coral rose
  [252, 202, 82], // warm gold
  [194, 140, 255], // electric violet
  [64, 152, 255], // sapphire cobalt
  [255, 154, 92], // warm tangerine
  [244, 116, 224], // magenta orchid
  [92, 242, 168], // bright mint
  [86, 232, 244], // ice cyan
];

const LIGHT_CONTRAST_WHEEL: readonly Rgb[] = [
  [196, 48, 96], // crimson rose
  [188, 114, 14], // deep amber
  [126, 66, 196], // royal violet
  [24, 102, 196], // cobalt blue
  [198, 86, 36], // burnt coral
  [168, 44, 152], // deep orchid
  [18, 138, 78], // forest emerald
  [14, 128, 154], // deep teal
];

/**
 * Euclidean RGB color distance (`0..441`).
 */
export function rgbDistance(a: Rgb, b: Rgb): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/**
 * Ensure an orbiting planet, entity, or satellite contrasts visibly against its
 * system's central sun while adding subtle deterministic per-body hue variety.
 */
export function contrastingOrbColor(baseRgb: Rgb, sunRgb: Rgb, seed: number, dark: boolean): Rgb {
  const wheel = dark ? DARK_CONTRAST_WHEEL : LIGHT_CONTRAST_WHEEL;
  const minDist = dark ? 145 : 105;
  // Keep only wheel hues that clearly contrast with the central sun; fall back to the 3 farthest.
  const farEnough = wheel.filter((c) => rgbDistance(c, sunRgb) >= minDist);
  const pool =
    farEnough.length >= 3
      ? farEnough
      : [...wheel].sort((a, b) => rgbDistance(b, sunRgb) - rgbDistance(a, sunRgb)).slice(0, 3);
  const idx = ((Math.floor(seed) % pool.length) + pool.length) % pool.length;

  let chosen = baseRgb;
  if (rgbDistance(baseRgb, sunRgb) < minDist) {
    chosen = pool[idx];
  } else {
    // Subtle deterministic jewel-tone variation so sibling planets don't look flat/monochrome.
    const partner = pool[(idx + 1) % pool.length];
    const blended = mixRgb(chosen, partner, 0.22);
    if (rgbDistance(blended, sunRgb) >= minDist) {
      chosen = blended;
    }
  }
  return chosen;
}

/**
 * Companion chromatic gradient pair for the eclipse backdrop anchored to the active scope kind:
 * emerald -> cyan (project), cyan -> indigo (stack), amber -> magenta (global), violet -> cyan (other).
 */
export function eclipseAccentPair(
  cluster: AtlasCluster | undefined,
  palette: GraphPalette,
): readonly [Rgb, Rgb] {
  const dark = palette.bg[0] < 128;
  if (!cluster || cluster.kind === "project") {
    return [palette.project, dark ? [64, 212, 238] : [20, 146, 176]];
  }
  if (cluster.kind === "stack") {
    const primary = cluster.detected ? palette.detectedStack : palette.inactiveStack;
    return [primary, dark ? [118, 122, 246] : [86, 82, 186]];
  }
  if (cluster.kind === "global") {
    return [palette.global, dark ? [226, 98, 196] : [172, 54, 142]];
  }
  return [palette.other, dark ? [76, 214, 224] : [30, 138, 162]];
}

/**
 * Return non-empty type filters available in `cluster` so `t` cycling never lands on empty types.
 */
export function availableTypeFilters(
  atlas: MemoryAtlasResult,
  cluster: AtlasCluster,
  relationsOnly: boolean,
): MemoryTypeFilter[] {
  const available: MemoryTypeFilter[] = ["all"];
  const hasEntities = atlas.relations.some((r) => r.scope === cluster.scope);
  if (hasEntities) {
    available.push("entity");
  }
  if (!relationsOnly) {
    const present = new Set<string>();
    for (const mem of atlas.memories) {
      if (mem.scope === cluster.scope && !mem.is_relation) {
        present.add(mem.type.toLowerCase());
      }
    }
    for (const candidate of MEMORY_TYPE_FILTERS) {
      if (candidate !== "all" && candidate !== "entity" && present.has(candidate)) {
        available.push(candidate);
      }
    }
  }
  return available;
}

export function sortClustersCanonically(
  clusters: AtlasCluster[],
  project: string | null,
  detectedStacks: readonly string[],
): AtlasCluster[] {
  const detectedSet = new Set(detectedStacks);
  const tier = (c: AtlasCluster): number => {
    if (c.kind === "project" || (project !== null && c.scope === project)) {
      return 0;
    }
    if (c.detected || detectedSet.has(c.scope)) {
      return 1;
    }
    if (c.kind === "global" || c.scope === "global") {
      return 2;
    }
    if (c.kind === "stack" || c.scope.startsWith("stack:")) {
      return 3;
    }
    return 4;
  };
  return [...clusters].sort((a, b) => {
    const ta = tier(a);
    const tb = tier(b);
    if (ta !== tb) {
      return ta - tb;
    }
    return a.scope.localeCompare(b.scope);
  });
}

function normalizeNeedle(query: string): string {
  return query.trim().toLowerCase();
}

export function relationMatchesQuery(rel: AtlasRelation, needle: string): boolean {
  if (!needle) {
    return true;
  }
  return (
    rel.scope.toLowerCase().includes(needle) ||
    rel.subject.toLowerCase().includes(needle) ||
    rel.subject_norm.toLowerCase().includes(needle) ||
    rel.object.toLowerCase().includes(needle) ||
    rel.object_norm.toLowerCase().includes(needle) ||
    rel.predicate.toLowerCase().includes(needle) ||
    rel.content.toLowerCase().includes(needle) ||
    rel.aliases.some((alias) => alias.toLowerCase().includes(needle))
  );
}

export function memoryMatchesQuery(mem: AtlasMemory, needle: string): boolean {
  if (!needle) {
    return true;
  }
  return (
    mem.scope.toLowerCase().includes(needle) ||
    mem.type.toLowerCase().includes(needle) ||
    (mem.key ?? "").toLowerCase().includes(needle) ||
    mem.content.toLowerCase().includes(needle)
  );
}

export function buildGalaxyScene(
  atlas: MemoryAtlasResult,
  filter: GraphFilterOptions,
  palette: GraphPalette,
): GalaxyScene {
  const needle = normalizeNeedle(filter.filterQuery);
  const sorted = sortClustersCanonically(atlas.clusters, atlas.project, atlas.detected_stacks);

  const relsByScope = new Map<string, AtlasRelation[]>();
  for (const rel of atlas.relations) {
    const arr = relsByScope.get(rel.scope) ?? [];
    arr.push(rel);
    relsByScope.set(rel.scope, arr);
  }
  const memsByScope = new Map<string, AtlasMemory[]>();
  for (const mem of atlas.memories) {
    const arr = memsByScope.get(mem.scope) ?? [];
    arr.push(mem);
    memsByScope.set(mem.scope, arr);
  }

  const count = sorted.length;
  const ringRadius = count <= 1 ? 0 : clamp(2.15 + count * 0.36, 2.35, 5.2);
  let totalMatches = 0;

  const nodes: GalaxyClusterNode[] = sorted.map((cluster, index) => {
    const angle = count <= 1 ? 0 : (index / count) * Math.PI * 2;
    const x = Math.sin(angle) * ringRadius;
    const y = count <= 1 ? 0 : Math.sin(angle * 2) * 0.12;
    const z = Math.cos(angle) * ringRadius;

    const scopeRels = relsByScope.get(cluster.scope) ?? [];
    const scopeMems = (memsByScope.get(cluster.scope) ?? []).filter(
      (m) => !filter.relationsOnly || m.is_relation,
    );

    let matchCount = 0;
    if (needle) {
      const scopeHit = cluster.scope.toLowerCase().includes(needle);
      if (scopeHit) {
        matchCount = Math.max(1, scopeMems.length + scopeRels.length);
      } else {
        for (const rel of scopeRels) {
          if (relationMatchesQuery(rel, needle)) {
            matchCount += 1;
          }
        }
        if (!filter.relationsOnly) {
          for (const mem of scopeMems) {
            if (!mem.is_relation && memoryMatchesQuery(mem, needle)) {
              matchCount += 1;
            }
          }
        }
      }
      totalMatches += matchCount;
    }

    const visibleCount = filter.relationsOnly ? scopeRels.length : scopeMems.length;
    const mass = Math.log2(2 + visibleCount + cluster.entity_count);
    const radius = clamp(0.28 + mass * 0.08, 0.28, 0.62);
    const baseRgb = clusterColor(cluster, palette);
    const glowBase =
      cluster.kind === "project"
        ? 1.05
        : cluster.detected
          ? 0.85
          : cluster.kind === "global"
            ? 0.72
            : 0.35;
    const glow = needle && matchCount === 0 ? glowBase * 0.22 : glowBase;

    const dark = palette.bg[0] < 128;
    const satCount = clamp(
      Math.min(6, Math.max(visibleCount > 0 ? 2 : 0, Math.ceil(visibleCount / 2))),
      0,
      6,
    );
    const satellites: GalaxyClusterNode["satellites"] = [];
    for (let s = 0; s < satCount; s += 1) {
      const isRelSat = s < Math.min(3, scopeRels.length);
      const sampleMem = scopeMems.length > 0 ? scopeMems[s % scopeMems.length] : undefined;
      const rawSatRgb = isRelSat
        ? palette.entity
        : sampleMem
          ? memoryTypeColor(sampleMem.type, palette)
          : baseRgb;
      const satRgb = contrastingOrbColor(rawSatRgb, baseRgb, index * 2 + s, dark);
      satellites.push({
        orbitRadius: radius + 0.28 + (s % 3) * 0.16,
        phase: s * GOLDEN_ANGLE + index * 0.7,
        speed: (s % 2 === 0 ? 1 : -1) * (0.45 + (s % 3) * 0.18),
        tilt: ((s % 3) - 1) * 0.32,
        rgb: satRgb,
      });
    }

    return {
      index,
      cluster,
      angle,
      position: [x, y, z],
      radius,
      rgb: baseRgb,
      glow,
      matchCount,
      visibleCount,
      satellites,
    };
  });

  return {
    ringRadius,
    clusters: nodes,
    totalMatches,
  };
}

interface EntityAccumulator {
  norm: string;
  label: string;
  entityType: string | null;
  aliases: Set<string>;
  relations: AtlasRelation[];
  neighbors: Set<string>;
  mentionCount: number;
  maxImportance: number;
}

export function buildClusterSystem(
  atlas: MemoryAtlasResult,
  cluster: AtlasCluster,
  filter: GraphFilterOptions,
  palette: GraphPalette,
): ClusterSystemScene {
  const needle = normalizeNeedle(filter.filterQuery);
  const typeFilter: MemoryTypeFilter = filter.typeFilter ?? "all";
  const includeEntities = typeFilter === "all" || typeFilter === "entity";
  const includeMemories = !filter.relationsOnly && typeFilter !== "entity";

  const scopeRels = includeEntities ? atlas.relations.filter((r) => r.scope === cluster.scope) : [];
  const scopeNonRelMems = includeMemories
    ? atlas.memories.filter(
        (m) =>
          m.scope === cluster.scope &&
          !m.is_relation &&
          (typeFilter === "all" || m.type.toLowerCase() === typeFilter),
      )
    : [];

  // Deduplicate canonical graph entities by normalized name.
  const entityMap = new Map<string, EntityAccumulator>();
  const touchEntity = (
    norm: string,
    display: string,
    type: string | null,
    rel: AtlasRelation,
    otherNorm: string,
  ) => {
    let acc = entityMap.get(norm);
    if (!acc) {
      acc = {
        norm,
        label: display,
        entityType: type,
        aliases: new Set<string>(),
        relations: [],
        neighbors: new Set<string>(),
        mentionCount: 0,
        maxImportance: rel.importance,
      };
      entityMap.set(norm, acc);
    }
    acc.mentionCount += 1;
    acc.maxImportance = Math.max(acc.maxImportance, rel.importance);
    if (!acc.entityType && type) {
      acc.entityType = type;
    }
    if (display.length > acc.label.length) {
      acc.label = display;
    }
    for (const a of rel.aliases) {
      acc.aliases.add(a);
    }
    acc.relations.push(rel);
    acc.neighbors.add(otherNorm);
  };

  for (const rel of scopeRels) {
    touchEntity(rel.subject_norm, rel.subject, rel.subject_type, rel, rel.object_norm);
    touchEntity(rel.object_norm, rel.object, rel.object_type, rel, rel.subject_norm);
  }

  // Score and rank entities & non-graph memories to enforce MAX_ORBITING_BODIES legibility cap.
  const allEntities = [...entityMap.values()].map((ent) => {
    const matched =
      !needle ||
      ent.label.toLowerCase().includes(needle) ||
      ent.norm.toLowerCase().includes(needle) ||
      [...ent.aliases].some((a) => a.toLowerCase().includes(needle)) ||
      ent.relations.some((r) => relationMatchesQuery(r, needle));
    return { ent, matched };
  });

  allEntities.sort((a, b) => {
    if (needle && a.matched !== b.matched) {
      return a.matched ? -1 : 1;
    }
    if (b.ent.mentionCount !== a.ent.mentionCount) {
      return b.ent.mentionCount - a.ent.mentionCount;
    }
    if (b.ent.maxImportance !== a.ent.maxImportance) {
      return b.ent.maxImportance - a.ent.maxImportance;
    }
    return a.ent.norm.localeCompare(b.ent.norm);
  });

  const rankedMemories = scopeNonRelMems.map((mem) => ({
    mem,
    matched: !needle || memoryMatchesQuery(mem, needle),
  }));
  rankedMemories.sort((a, b) => {
    if (needle && a.matched !== b.matched) {
      return a.matched ? -1 : 1;
    }
    if (b.mem.importance !== a.mem.importance) {
      return b.mem.importance - a.mem.importance;
    }
    return (b.mem.created_at ?? "").localeCompare(a.mem.created_at ?? "");
  });

  // Allocate constellation cap across entities (inner orbits) and memories (outer orbits).
  const totalCandidates = allEntities.length + rankedMemories.length;
  let entityCap = allEntities.length;
  let memoryCap = rankedMemories.length;
  if (totalCandidates > MAX_CONSTELLATION_BODIES) {
    entityCap = Math.min(
      allEntities.length,
      Math.max(24, MAX_CONSTELLATION_BODIES - rankedMemories.length),
    );
    memoryCap = Math.min(rankedMemories.length, MAX_CONSTELLATION_BODIES - entityCap);
  }

  const keptEntities = allEntities.slice(0, entityCap);
  const keptMemories = rankedMemories.slice(0, memoryCap);
  const hiddenBodyCount = Math.max(
    0,
    totalCandidates - (keptEntities.length + keptMemories.length),
  );

  // Deterministic golden-angle initialization + bounded 20-step force relaxation for entities.
  const entityPos = new Map<string, [number, number, number]>();
  const innerMinR = 1.45;
  const innerMaxR = 2.55;
  keptEntities.forEach(({ ent }, idx) => {
    const theta = idx * GOLDEN_ANGLE;
    const radialT = keptEntities.length <= 1 ? 0.35 : (idx / (keptEntities.length - 1)) * 0.85;
    const r = lerp(innerMinR, innerMaxR, radialT);
    const y = Math.sin(idx * 1.9) * 0.28;
    entityPos.set(ent.norm, [Math.sin(theta) * r, y, Math.cos(theta) * r]);
  });

  const keptNorms = keptEntities.map((e) => e.ent.norm);
  const keptNormSet = new Set(keptNorms);

  if (keptNorms.length > 1) {
    const disp = new Map<string, [number, number, number]>();
    for (let step = 0; step < 20; step += 1) {
      const cooling = 0.16 * (1 - step / 24);
      for (const norm of keptNorms) {
        disp.set(norm, [0, 0, 0]);
      }

      // Pairwise repulsion.
      for (let i = 0; i < keptNorms.length; i += 1) {
        const na = keptNorms[i];
        const pa = entityPos.get(na) as [number, number, number];
        const da = disp.get(na) as [number, number, number];
        for (let j = i + 1; j < keptNorms.length; j += 1) {
          const nb = keptNorms[j];
          const pb = entityPos.get(nb) as [number, number, number];
          const db = disp.get(nb) as [number, number, number];
          const dx = pa[0] - pb[0];
          const dy = pa[1] - pb[1];
          const dz = pa[2] - pb[2];
          const dist = Math.hypot(dx, dy, dz) + 0.05;
          if (dist < 1.35) {
            const push = (1.35 - dist) * 0.32;
            const ux = dx / dist;
            const uy = dy / dist;
            const uz = dz / dist;
            da[0] += ux * push;
            da[1] += uy * push * 0.4;
            da[2] += uz * push;
            db[0] -= ux * push;
            db[1] -= uy * push * 0.4;
            db[2] -= uz * push;
          }
        }
      }

      // Edge attraction so linked entities cluster nearby.
      for (const rel of scopeRels) {
        if (!keptNormSet.has(rel.subject_norm) || !keptNormSet.has(rel.object_norm)) {
          continue;
        }
        const pa = entityPos.get(rel.subject_norm) as [number, number, number];
        const pb = entityPos.get(rel.object_norm) as [number, number, number];
        const da = disp.get(rel.subject_norm) as [number, number, number];
        const db = disp.get(rel.object_norm) as [number, number, number];
        const dx = pb[0] - pa[0];
        const dy = pb[1] - pa[1];
        const dz = pb[2] - pa[2];
        const dist = Math.hypot(dx, dy, dz) + 0.05;
        const desired = 1.05;
        if (dist > desired) {
          const pull = (dist - desired) * 0.16;
          const ux = dx / dist;
          const uy = dy / dist;
          const uz = dz / dist;
          da[0] += ux * pull;
          da[1] += uy * pull * 0.4;
          da[2] += uz * pull;
          db[0] -= ux * pull;
          db[1] -= uy * pull * 0.4;
          db[2] -= uz * pull;
        }
      }

      // Integrate and clamp smoothly onto the inner orbital band.
      for (const norm of keptNorms) {
        const p = entityPos.get(norm) as [number, number, number];
        const d = disp.get(norm) as [number, number, number];
        let nx = p[0] + clamp(d[0], -1, 1) * cooling;
        const ny = clamp(p[1] + clamp(d[1], -1, 1) * cooling, -0.45, 0.45);
        let nz = p[2] + clamp(d[2], -1, 1) * cooling;
        const r = Math.hypot(nx, nz);
        if (r < innerMinR || r > innerMaxR) {
          const targetR = clamp(r, innerMinR, innerMaxR);
          const scale = targetR / Math.max(0.05, r);
          nx *= scale;
          nz *= scale;
        }
        p[0] = nx;
        p[1] = ny;
        p[2] = nz;
      }
    }
  }

  const dark = palette.bg[0] < 128;
  const coreRgb = clusterColor(cluster, palette);
  const bodies: OrbitBody[] = [];

  keptEntities.forEach(({ ent, matched }, entIdx) => {
    const pos = entityPos.get(ent.norm) as [number, number, number];
    const r = Math.hypot(pos[0], pos[2]);
    const size = clamp(0.18 + Math.log2(1 + ent.mentionCount) * 0.08, 0.18, 0.36);
    const entityRgb = contrastingOrbColor(palette.entity, coreRgb, entIdx, dark);
    bodies.push({
      id: `entity:${ent.norm}`,
      kind: "entity",
      label: condenseCanvasLabel(ent.label, "entity"),
      fullLabel: ent.label,
      subtitle: ent.entityType
        ? `${ent.entityType} · ${ent.mentionCount} rels`
        : `entity · ${ent.mentionCount} rels`,
      scope: cluster.scope,
      orbitRing: 0,
      orbitRadius: r,
      orbitSpeed: 0.065,
      basePosition: [pos[0], pos[1], pos[2]],
      radius: size,
      rgb: entityRgb,
      glow: needle && !matched ? 0.12 : 0.72,
      importance: ent.maxImportance,
      mentionCount: ent.mentionCount,
      matched,
      entityNorm: ent.norm,
      entityType: ent.entityType,
      aliases: [...ent.aliases].sort(),
      relations: ent.relations,
    });
  });

  // Outer concentric rings for non-graph memories, proportionally balanced across up to 4 rings.
  const outerRingRadii = [3.1, 3.8, 4.5, 5.2];
  const usedRings = new Set<number>();
  if (keptEntities.length > 0) {
    usedRings.add(2.0);
  }

  const numOuterRings =
    keptMemories.length <= 12
      ? 1
      : keptMemories.length <= 28
        ? 2
        : keptMemories.length <= 54
          ? 3
          : 4;
  const ringWeights = [1.0, 1.24, 1.48, 1.72].slice(0, numOuterRings);
  const weightSum = ringWeights.reduce((acc, w) => acc + w, 0);
  const ringCounts: number[] = [];
  let assigned = 0;
  for (let r = 0; r < numOuterRings; r += 1) {
    const count =
      r === numOuterRings - 1
        ? keptMemories.length - assigned
        : Math.max(1, Math.round((keptMemories.length * ringWeights[r]) / weightSum));
    ringCounts.push(Math.max(0, Math.min(count, keptMemories.length - assigned)));
    assigned += ringCounts[r];
  }

  let memIdx = 0;
  for (let ringIdx = 0; ringIdx < ringCounts.length; ringIdx += 1) {
    const ringCount = ringCounts[ringIdx];
    if (ringCount <= 0) {
      continue;
    }
    const orbitR = outerRingRadii[ringIdx];
    usedRings.add(orbitR);

    for (let posInRing = 0; posInRing < ringCount; posInRing += 1) {
      const { mem, matched } = keptMemories[memIdx];
      memIdx += 1;

      const theta = (posInRing / Math.max(1, ringCount)) * Math.PI * 2 + ringIdx * 0.55;
      const y = Math.sin(theta * 2 + ringIdx) * 0.18;
      const size = clamp(0.14 + mem.importance * 0.14, 0.14, 0.29);
      const fullTitle = condenseFullMemoryLabel(mem);
      const shortTitle = condenseCanvasLabel(mem.key?.trim() || mem.content, mem.type);

      bodies.push({
        id: `mem:${mem.memory_id}`,
        kind: "memory",
        label: shortTitle,
        fullLabel: fullTitle,
        subtitle: `${mem.type} · imp ${mem.importance.toFixed(2)}`,
        scope: cluster.scope,
        orbitRing: ringIdx + 1,
        orbitRadius: orbitR,
        orbitSpeed: (ringIdx % 2 === 0 ? 1 : -1) * Math.max(0.016, 0.042 - ringIdx * 0.007),
        basePosition: [Math.sin(theta) * orbitR, y, Math.cos(theta) * orbitR],
        radius: size,
        rgb: contrastingOrbColor(
          memoryTypeColor(mem.type, palette),
          coreRgb,
          memIdx + ringIdx * 2,
          dark,
        ),
        glow: needle && !matched ? 0.08 : 0.45 + mem.importance * 0.35,
        importance: mem.importance,
        mentionCount: 0,
        matched,
        memory: mem,
      });
    }
  }

  // Sort bodies around the sun by azimuth so Left/Right stepping feels spatially clockwise.
  bodies.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === "entity" ? -1 : 1;
    }
    const angA = Math.atan2(a.basePosition[0], a.basePosition[2]);
    const angB = Math.atan2(b.basePosition[0], b.basePosition[2]);
    return angA - angB;
  });

  const edges: ClusterEdge[] = [];
  for (const rel of scopeRels) {
    if (!keptNormSet.has(rel.subject_norm) || !keptNormSet.has(rel.object_norm)) {
      continue;
    }
    edges.push({
      relation: rel,
      sourceId: `entity:${rel.subject_norm}`,
      targetId: `entity:${rel.object_norm}`,
      rgb: palette.edge,
      lift: 0.35 + rel.importance * 0.35,
    });
  }

  const coreRadius = clamp(0.42 + Math.log2(2 + cluster.memory_count) * 0.05, 0.42, 0.64);

  return {
    cluster,
    coreRadius,
    coreRgb,
    coreGlow: cluster.kind === "project" || cluster.detected ? 1.15 : 0.85,
    ringRadii: [...usedRings].sort((a, b) => a - b),
    bodies,
    edges,
    hiddenBodyCount,
    totalEntities: entityMap.size,
    totalMemories: scopeNonRelMems.length,
    totalRelations: scopeRels.length,
  };
}

export function bodyPositionAtTime(body: OrbitBody, timeSec: number, driftEnabled: boolean): Vec3 {
  if (!driftEnabled || Math.abs(body.orbitSpeed) < 1e-6) {
    return body.basePosition;
  }
  const delta = timeSec * body.orbitSpeed;
  const cos = Math.cos(delta);
  const sin = Math.sin(delta);
  const [x, y, z] = body.basePosition;
  return [x * cos - z * sin, y, x * sin + z * cos];
}

const LEADING_PROSE_STOP =
  /^(?:the|a|an|always|never|prefer|use|using|run|running|keep|avoid|ensure|make|do not|don't|should|must|we|i)\s+/i;

/**
 * Compact on-canvas label (`<= 14` chars) with smart prose/slug trimming.
 */
export function condenseCanvasLabel(
  raw: string,
  fallback = "item",
  maxLen = MAX_CANVAS_LABEL_LEN,
): string {
  const cap = Math.max(4, Math.floor(maxLen));
  let s = raw.replace(/\s+/g, " ").trim();
  if (!s) {
    return fallback.slice(0, cap);
  }
  if (s.length <= cap) {
    return s;
  }

  // Strip up to two leading articles/verbs when condensing raw prose without a slug key.
  if (s.includes(" ")) {
    for (let pass = 0; pass < 2; pass += 1) {
      const stripped = s.replace(LEADING_PROSE_STOP, "").trim();
      if (stripped.length >= 4 && stripped.length < s.length) {
        s = stripped;
        if (s.length <= cap) {
          return s;
        }
      } else {
        break;
      }
    }
  }

  const cutBudget = cap - 2;
  if (s.includes(" ")) {
    const wordEnd = s.lastIndexOf(" ", cutBudget);
    if (wordEnd >= Math.floor(cap * 0.5)) {
      return `${s.slice(0, wordEnd).trimEnd()}..`;
    }
  }
  return `${s.slice(0, cutBudget).trimEnd()}..`;
}

function condenseFullMemoryLabel(mem: AtlasMemory): string {
  if (mem.key?.trim()) {
    return mem.key.trim();
  }
  const flat = mem.content.replace(/\s+/g, " ").trim();
  if (!flat) {
    return mem.type;
  }
  return flat.length > 76 ? `${flat.slice(0, 73)}...` : flat;
}

/**
 * Focal neighborhood lens for decluttering large scopes:
 * expands the focused body, direct 1-hop relation neighbors, explicit `/` search hits,
 * and up to 6 nearest orbital peers (capped at `MAX_FOCAL_EXPANDED` = 12 full orbs).
 * All other bodies collapse into lightweight orbital stipple points.
 */
export function computeFocalLens(
  system: ClusterSystemScene,
  selectedIndex: number,
  filterQuery = "",
): FocalLens {
  const count = system.bodies.length;
  if (count === 0) {
    return {
      expandedIds: new Set<string>(),
      neighborIds: new Set<string>(),
      focusedId: null,
    };
  }

  const idx = clamp(selectedIndex, 0, count - 1);
  const focused = system.bodies[idx];
  const focusedId = focused.id;
  const expanded = new Set<string>([focusedId]);
  const neighbors = new Set<string>();

  for (const edge of system.edges) {
    if (edge.sourceId === focusedId && edge.targetId !== focusedId) {
      neighbors.add(edge.targetId);
    } else if (edge.targetId === focusedId && edge.sourceId !== focusedId) {
      neighbors.add(edge.sourceId);
    }
  }

  // Prioritize higher-mention / higher-importance 1-hop neighbors if there are many.
  const neighborBodies = system.bodies
    .filter((b) => neighbors.has(b.id))
    .sort((a, b) => {
      if (b.mentionCount !== a.mentionCount) {
        return b.mentionCount - a.mentionCount;
      }
      return b.importance - a.importance;
    });
  for (const nb of neighborBodies) {
    if (expanded.size >= MAX_FOCAL_EXPANDED) {
      break;
    }
    expanded.add(nb.id);
  }

  // Include explicit `/` search hits as expanded orbs.
  if (filterQuery.trim().length > 0) {
    for (const body of system.bodies) {
      if (expanded.size >= MAX_FOCAL_EXPANDED) {
        break;
      }
      if (body.matched) {
        expanded.add(body.id);
      }
    }
  }

  // Add up to 6 nearest orbital peers by circular index proximity around the ring.
  let peersAdded = 0;
  for (
    let offset = 1;
    offset < count && peersAdded < 6 && expanded.size < MAX_FOCAL_EXPANDED;
    offset += 1
  ) {
    const rightIdx = (idx + offset) % count;
    const rightId = system.bodies[rightIdx].id;
    if (!expanded.has(rightId)) {
      expanded.add(rightId);
      peersAdded += 1;
    }
    if (peersAdded >= 6 || expanded.size >= MAX_FOCAL_EXPANDED) {
      break;
    }
    const leftIdx = (idx - offset + count) % count;
    const leftId = system.bodies[leftIdx].id;
    if (!expanded.has(leftId)) {
      expanded.add(leftId);
      peersAdded += 1;
    }
  }

  return {
    expandedIds: expanded,
    neighborIds: neighbors,
    focusedId,
  };
}

export function galaxyCameraForCluster(
  scene: GalaxyScene,
  clusterIndex: number,
  pitch = 0.28,
): Camera3D {
  const clampedIdx = clamp(clusterIndex, 0, Math.max(0, scene.clusters.length - 1));
  const node = scene.clusters[clampedIdx];
  const yaw = node ? node.angle : 0;
  const distance =
    scene.clusters.length <= 1 ? 4.4 : clamp(scene.ringRadius * 1.55 + 2.1, 5.6, 10.6);
  return {
    yaw,
    pitch,
    zoom: 1,
    distance,
    target: [0, 0, 0],
  };
}

export function clusterSystemCamera(system: ClusterSystemScene, pitch = 0.36, yaw = 0.2): Camera3D {
  const maxRing = system.ringRadii.length > 0 ? system.ringRadii[system.ringRadii.length - 1] : 2.2;
  return {
    yaw,
    pitch,
    zoom: 1,
    distance: clamp(maxRing * 1.48 + 1.85, 5.0, 10.6),
    target: [0, 0, 0],
  };
}

export function focusBodyCamera(body: OrbitBody, pos: Vec3, pitch = 0.22): Camera3D {
  const yaw = Math.atan2(pos[0], pos[2]);
  return {
    yaw,
    pitch,
    zoom: 1.25,
    distance: body.kind === "entity" ? 5.6 : 6.0,
    target: [pos[0] * 0.65, pos[1] * 0.5, pos[2] * 0.65],
  };
}

export function parseMemoryAtlasResult(raw: Record<string, unknown>): MemoryAtlasResult {
  const degraded = raw.degraded === true;
  const reason = typeof raw.reason === "string" ? raw.reason : undefined;
  const retrieval_id = typeof raw.retrieval_id === "string" ? raw.retrieval_id : null;
  const request_event_id = typeof raw.request_event_id === "string" ? raw.request_event_id : null;
  const strategy = typeof raw.strategy === "string" ? raw.strategy : "memory_atlas_v1";
  const project = typeof raw.project === "string" ? raw.project : null;
  const scopes = Array.isArray(raw.scopes)
    ? raw.scopes.filter((s): s is string => typeof s === "string")
    : [];
  const detected_stacks = Array.isArray(raw.detected_stacks)
    ? raw.detected_stacks.filter((s): s is string => typeof s === "string")
    : [];
  const limit = typeof raw.limit === "number" && Number.isFinite(raw.limit) ? raw.limit : 250;

  const clusters: AtlasCluster[] = [];
  if (Array.isArray(raw.clusters)) {
    for (const item of raw.clusters) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        continue;
      }
      const obj = item as Record<string, unknown>;
      if (typeof obj.scope !== "string") {
        continue;
      }
      const rawKind = obj.kind;
      const kind: ClusterKind =
        rawKind === "project" || rawKind === "stack" || rawKind === "global" || rawKind === "other"
          ? rawKind
          : "other";
      clusters.push({
        scope: obj.scope,
        kind,
        detected: obj.detected === true,
        memory_count: typeof obj.memory_count === "number" ? obj.memory_count : 0,
        relation_count: typeof obj.relation_count === "number" ? obj.relation_count : 0,
        entity_count: typeof obj.entity_count === "number" ? obj.entity_count : 0,
      });
    }
  }

  const memories: AtlasMemory[] = [];
  if (Array.isArray(raw.memories)) {
    for (const item of raw.memories) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        continue;
      }
      const obj = item as Record<string, unknown>;
      if (typeof obj.memory_id !== "string" || typeof obj.scope !== "string") {
        continue;
      }
      memories.push({
        memory_id: obj.memory_id,
        type: typeof obj.type === "string" ? obj.type : "fact",
        key: typeof obj.key === "string" ? obj.key : null,
        content: typeof obj.content === "string" ? obj.content : "",
        scope: obj.scope,
        confidence: typeof obj.confidence === "number" ? obj.confidence : 0.5,
        importance: typeof obj.importance === "number" ? obj.importance : 0.5,
        trust_level: typeof obj.trust_level === "string" ? obj.trust_level : "agent",
        created_at: typeof obj.created_at === "string" ? obj.created_at : null,
        is_relation: obj.is_relation === true,
      });
    }
  }

  const relations: AtlasRelation[] = [];
  if (Array.isArray(raw.relations)) {
    for (const item of raw.relations) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        continue;
      }
      const obj = item as Record<string, unknown>;
      if (
        typeof obj.memory_id !== "string" ||
        typeof obj.subject !== "string" ||
        typeof obj.subject_norm !== "string" ||
        typeof obj.predicate !== "string" ||
        typeof obj.object !== "string" ||
        typeof obj.object_norm !== "string" ||
        typeof obj.scope !== "string"
      ) {
        continue;
      }
      relations.push({
        memory_id: obj.memory_id,
        subject: obj.subject,
        subject_norm: obj.subject_norm,
        subject_type: typeof obj.subject_type === "string" ? obj.subject_type : null,
        predicate: obj.predicate,
        object: obj.object,
        object_norm: obj.object_norm,
        object_type: typeof obj.object_type === "string" ? obj.object_type : null,
        aliases: Array.isArray(obj.aliases)
          ? obj.aliases.filter((a): a is string => typeof a === "string")
          : [],
        triple:
          typeof obj.triple === "string"
            ? obj.triple
            : `(${obj.subject}) --[${obj.predicate}]--> (${obj.object})`,
        content: typeof obj.content === "string" ? obj.content : "",
        scope: obj.scope,
        confidence: typeof obj.confidence === "number" ? obj.confidence : 0.5,
        importance: typeof obj.importance === "number" ? obj.importance : 0.5,
        created_at: typeof obj.created_at === "string" ? obj.created_at : null,
      });
    }
  }

  return {
    degraded,
    reason,
    retrieval_id,
    request_event_id,
    strategy,
    project,
    scopes,
    detected_stacks,
    clusters,
    memories,
    relations,
    total_memories: typeof raw.total_memories === "number" ? raw.total_memories : memories.length,
    total_relations:
      typeof raw.total_relations === "number" ? raw.total_relations : relations.length,
    limit,
  };
}
