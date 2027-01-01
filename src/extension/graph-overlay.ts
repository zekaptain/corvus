/**
 * Fullscreen interactive 3D Memory Graph overlay (`/corvus graph` / `Alt+Shift+G`)
 * and headless text fallback.
 *
 * Mounts via omp's structural `ctx.ui.custom(..., { overlay: true, fullscreen: true })`
 * with zero runtime imports of oh-my-pi packages and strictly read-only `memory_atlas`
 * bridge calls (never exposes `approve`, preserving terminal-only `mem review`).
 */

import type { BridgePort } from "./bridge.ts";
import {
  type AtlasCluster,
  type CameraTransition,
  type ClusterSystemScene,
  type GalaxyScene,
  type GraphPalette,
  type MemoryAtlasResult,
  type OrbitBody,
  TRANSITION_CLUSTER_MS,
  TRANSITION_DIVE_MS,
  TRANSITION_FOCUS_MS,
  applyIdleSway,
  bodyPositionAtTime,
  buildClusterSystem,
  buildGalaxyScene,
  buildPalette,
  clusterSystemCamera,
  focusBodyCamera,
  galaxyCameraForCluster,
  interpolateCamera,
  parseMemoryAtlasResult,
} from "./graph-layout.ts";
import {
  type Camera3D,
  GraphFramebuffer,
  type Rgb,
  type Vec3,
  clamp,
  formatFgSgr,
  resolveColorDepth,
  sanitizeCellText,
  scaleRgb,
} from "./graph-raster.ts";
import {
  type OmpContext,
  type OmpCustomView,
  type OmpTheme,
  isSubagentContext,
  readSessionRef,
} from "./omp.ts";

export const CORVUS_GRAPH_SHORTCUT = "alt+shift+g";
export const CORVUS_GRAPH_SHORTCUT_LABEL = "Alt+Shift+G";

const DEFAULT_TERMINAL_ROWS = 30;
const FRAME_INTERVAL_MS = 60;
const DEFAULT_ATLAS_TIMEOUT_MS = 4_000;
const DEFAULT_ATLAS_LIMIT = 250;

export type GraphViewMode = "galaxy" | "cluster" | "card";

export interface GraphOverlayOptions {
  disabledReason?: string;
  initialTarget?: string;
  allScopes?: boolean;
  timeoutMs?: number;
  limit?: number;
  now?: () => number;
}

export interface GraphTextDocument {
  title: string;
  subtitle: string;
  tone: "info" | "warning";
  lines: string[];
  atlas?: MemoryAtlasResult;
}

export interface FetchAtlasOutcome {
  kind: "ok" | "disabled" | "no_session" | "error" | "degraded";
  atlas?: MemoryAtlasResult;
  code?: string;
  message: string;
}

export async function fetchMemoryAtlas(
  ctx: OmpContext | undefined,
  bridge: BridgePort | null,
  options: {
    allScopes?: boolean;
    disabledReason?: string;
    timeoutMs?: number;
    limit?: number;
  } = {},
): Promise<FetchAtlasOutcome> {
  if (!bridge) {
    return {
      kind: "disabled",
      message: `Memory graph unavailable (${options.disabledReason ?? "bridge disabled"}).`,
    };
  }
  const session = readSessionRef(ctx);
  if (!session.harnessSessionId) {
    return {
      kind: "no_session",
      message: "Memory graph unavailable (missing active session id from sessionManager).",
    };
  }
  const args: Record<string, unknown> = {
    limit: options.limit ?? DEFAULT_ATLAS_LIMIT,
  };
  if (options.allScopes) {
    args.scopes = ["*"];
  }
  const res = await bridge.call<Record<string, unknown>>(
    "memory_atlas",
    {
      harnessSessionId: session.harnessSessionId,
      cwd: session.cwd,
      project: session.project,
    },
    args,
    { timeoutMs: options.timeoutMs ?? DEFAULT_ATLAS_TIMEOUT_MS },
  );
  if (!res.ok) {
    return {
      kind: "error",
      code: res.error.code,
      message: `Memory graph query failed (${res.error.code}: ${res.error.message}).`,
    };
  }
  const atlas = parseMemoryAtlasResult(res.result);
  if (atlas.degraded) {
    return {
      kind: "degraded",
      atlas,
      message: `Memory ledger unreachable (${atlas.reason ?? "unknown reason"}).`,
    };
  }
  return {
    kind: "ok",
    atlas,
    message: "ok",
  };
}

/**
 * Headless / RPC fallback resolver for `/corvus graph [scope|entity]`.
 */
export async function resolveGraphDocument(
  ctx: OmpContext | undefined,
  bridge: BridgePort | null,
  options: GraphOverlayOptions = {},
): Promise<GraphTextDocument> {
  const target = options.initialTarget?.trim();
  const isAll = options.allScopes === true || target?.toLowerCase() === "all";
  const effectiveTarget = target && target.toLowerCase() !== "all" ? target : undefined;

  const fetched = await fetchMemoryAtlas(ctx, bridge, {
    allScopes: isAll,
    disabledReason: options.disabledReason,
    timeoutMs: options.timeoutMs,
    limit: options.limit,
  });

  if (fetched.kind !== "ok" || !fetched.atlas) {
    return {
      title: "Corvus Memory Graph",
      subtitle:
        fetched.kind === "degraded"
          ? "Ledger unreachable"
          : fetched.kind === "disabled"
            ? "Disabled"
            : fetched.kind === "no_session"
              ? "No active session"
              : `Error (${fetched.code ?? "bridge"})`,
      tone: "warning",
      lines: [fetched.message],
      atlas: fetched.atlas,
    };
  }

  const atlas = fetched.atlas;
  const palette = buildPalette(undefined);
  const filter = { relationsOnly: false, filterQuery: effectiveTarget ?? "" };
  const galaxy = buildGalaxyScene(atlas, filter, palette);

  const lines: string[] = [];
  const scopesSummary = atlas.scopes.length > 0 ? atlas.scopes.join(", ") : "default";
  const stacksSummary =
    atlas.detected_stacks.length > 0 ? atlas.detected_stacks.join(", ") : "none";
  lines.push(
    `scopes=${scopesSummary} detected_stacks=${stacksSummary} clusters=${galaxy.clusters.length} memories=${atlas.total_memories} relations=${atlas.total_relations}`,
  );
  if (effectiveTarget) {
    lines.push(`filter=${JSON.stringify(effectiveTarget)} matches=${galaxy.totalMatches}`);
  }

  if (galaxy.clusters.length === 0) {
    lines.push("No active memories found in the selected scopes.");
    return {
      title: "Corvus Memory Graph",
      subtitle: isAll ? "All scopes (*)" : "Default scopes",
      tone: "info",
      lines,
      atlas,
    };
  }

  lines.push("");
  lines.push("Clusters:");
  for (const node of galaxy.clusters) {
    const c = node.cluster;
    const tag = c.kind === "project" ? "project" : c.detected ? "stack:detected" : c.kind;
    const matchSuffix = effectiveTarget ? ` matches=${node.matchCount}` : "";
    lines.push(
      `  - ${c.scope} [${tag}] memories=${c.memory_count} relations=${c.relation_count} entities=${c.entity_count}${matchSuffix}`,
    );
  }

  // Show focused cluster details (matching target or index 0).
  const targetLower = effectiveTarget?.toLowerCase() ?? "";
  const focusNode =
    (targetLower
      ? galaxy.clusters.find(
          (n) => n.cluster.scope.toLowerCase() === targetLower || n.matchCount > 0,
        )
      : undefined) ?? galaxy.clusters[0];

  if (focusNode) {
    const sys = buildClusterSystem(atlas, focusNode.cluster, filter, palette);
    lines.push("");
    lines.push(
      `Focus cluster: ${sys.cluster.scope} (${sys.totalEntities} entities, ${sys.totalRelations} relations, ${sys.totalMemories} memories)`,
    );
    const entities = sys.bodies.filter((b) => b.kind === "entity").slice(0, 10);
    if (entities.length > 0) {
      lines.push("  Entities:");
      for (const ent of entities) {
        const aliasPart =
          ent.aliases && ent.aliases.length > 0 ? ` aliases=[${ent.aliases.join(", ")}]` : "";
        lines.push(`    * ${ent.label} (${ent.subtitle})${aliasPart}`);
      }
    }
    const rels = sys.edges.slice(0, 10);
    if (rels.length > 0) {
      lines.push("  Relations:");
      for (const edge of rels) {
        lines.push(`    - ${edge.relation.triple}`);
      }
    }
    const mems = sys.bodies.filter((b) => b.kind === "memory").slice(0, 8);
    if (mems.length > 0) {
      lines.push("  Top memories:");
      for (const body of mems) {
        const mem = body.memory;
        if (!mem) {
          continue;
        }
        const single = mem.content.replace(/\s+/g, " ").trim();
        const clipped = single.length > 96 ? `${single.slice(0, 93)}...` : single;
        lines.push(`    - (${mem.type}, imp=${mem.importance.toFixed(2)}) ${clipped}`);
      }
    }
    if (sys.hiddenBodyCount > 0) {
      lines.push(`  (+${sys.hiddenBodyCount} more orbiting items not listed)`);
    }
  }

  return {
    title: "Corvus Memory Graph",
    subtitle: `${galaxy.clusters.length} clusters · ${atlas.total_memories} mems · ${atlas.total_relations} rels`,
    tone: "info",
    lines,
    atlas,
  };
}

export function formatGraphDocumentText(doc: GraphTextDocument): string {
  return [`${doc.title} (${doc.subtitle})`, "---", ...doc.lines].join("\n");
}

function wrapText(text: string, width: number): string[] {
  const maxW = Math.max(8, Math.floor(width));
  const paragraphs = sanitizeCellText(text).split(/\r?\n/);
  const out: string[] = [];
  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      out.push("");
      continue;
    }
    let rem = trimmed;
    while (rem.length > maxW) {
      let cut = rem.lastIndexOf(" ", maxW);
      if (cut < Math.floor(maxW / 3)) {
        cut = maxW;
      }
      out.push(rem.slice(0, cut).trimEnd());
      rem = rem.slice(cut).trimStart();
    }
    if (rem.length > 0) {
      out.push(rem);
    }
  }
  return out.length > 0 ? out : [""];
}

function formatChromeLine(
  left: string,
  right: string,
  width: number,
  rgb: Rgb,
  theme: OmpTheme | undefined,
  bold = false,
): string {
  const w = Math.max(16, Math.floor(width));
  const cleanL = sanitizeCellText(left);
  const cleanR = sanitizeCellText(right);
  let line: string;
  if (!cleanR) {
    line = cleanL.length > w ? `${cleanL.slice(0, Math.max(1, w - 3))}...` : cleanL.padEnd(w, " ");
  } else if (cleanL.length + cleanR.length + 2 <= w) {
    const gap = w - cleanL.length - cleanR.length;
    line = `${cleanL}${" ".repeat(gap)}${cleanR}`;
  } else {
    const maxL = Math.max(4, w - cleanR.length - 2);
    const clippedL = cleanL.length > maxL ? `${cleanL.slice(0, Math.max(1, maxL - 2))}..` : cleanL;
    const joined = `${clippedL}  ${cleanR}`;
    line = joined.length > w ? joined.slice(0, w) : joined.padEnd(w, " ");
  }
  const depth = resolveColorDepth(theme);
  if (depth === "plain") {
    return line;
  }
  return `${formatFgSgr(rgb, depth, bold)}${line}\x1b[0m`;
}

// Keyboard protocol helpers (supporting VT/xterm and Kitty CSI-u).
function isLeftKey(data: string): boolean {
  return data === "\x1b[D" || data === "\x1bOD" || data === "h" || data === "H";
}
function isRightKey(data: string): boolean {
  return data === "\x1b[C" || data === "\x1bOC" || data === "l" || data === "L";
}
function isUpKey(data: string): boolean {
  return data === "\x1b[A" || data === "\x1bOA" || data === "k" || data === "K";
}
function isDownKey(data: string): boolean {
  return data === "\x1b[B" || data === "\x1bOB" || data === "j" || data === "J";
}
function isEnterKey(data: string): boolean {
  return data === "\r" || data === "\n" || data === "\x1b[13u" || data === "\x1b[13;1u";
}
function isBackspaceKey(data: string): boolean {
  return data === "\x7f" || data === "\b" || data === "\x1b[127u" || data === "\x1b[127;1u";
}
function isEscapeKey(data: string): boolean {
  return data === "\x1b" || data === "\x1b[27u" || data === "\x1b[27;1u";
}
function isQuitKey(data: string): boolean {
  return (
    data === "q" ||
    data === "Q" ||
    data === "\x1b[113u" ||
    data === "\x1b[113;1u" ||
    data === "\x03" ||
    data === "\x1b[99;5u"
  );
}
function isTabKey(data: string): boolean {
  return data === "\t" || data === "\x1b[9u" || data === "\x1b[9;1u";
}
function isSpaceOrMotionKey(data: string): boolean {
  return (
    data === " " || data === "\x1b[32u" || data === "\x1b[32;1u" || data === "m" || data === "M"
  );
}

function isPrintableChar(data: string): boolean {
  if (data.length !== 1) {
    return false;
  }
  const code = data.charCodeAt(0);
  return code >= 0x20 && code <= 0x7e;
}

export interface GraphViewController {
  view: OmpCustomView;
  getState: () => {
    mode: GraphViewMode;
    selectedClusterIndex: number;
    selectedBodyIndex: number;
    relationsOnly: boolean;
    allScopes: boolean;
    filterEditing: boolean;
    filterQuery: string;
    paused: boolean;
    loading: boolean;
    errorMessage: string | null;
    cardScroll: number;
    timerActive: boolean;
  };
}

/**
 * Pure factory that creates the interactive 3D graph view, exported so unit tests
 * can drive keyboard transitions, rendering, and timer cleanup directly.
 */
export function createGraphView(
  ctx: OmpContext | undefined,
  bridge: BridgePort | null,
  tui: { requestRender: () => void; size?: () => { rows: number; columns: number } },
  theme: OmpTheme | undefined,
  done: () => void,
  options: GraphOverlayOptions = {},
): GraphViewController {
  const now = options.now ?? (() => Date.now());
  const palette: GraphPalette = buildPalette(theme);
  const startMs = now();

  const initialTargetRaw = options.initialTarget?.trim() ?? "";
  let allScopes = options.allScopes === true || initialTargetRaw.toLowerCase() === "all";
  let pendingInitialTarget =
    initialTargetRaw && initialTargetRaw.toLowerCase() !== "all" ? initialTargetRaw : "";

  let disposed = false;
  let loadSeq = 0;
  let loading = true;
  let errorMessage: string | null = null;
  let atlas: MemoryAtlasResult | null = null;

  let mode: GraphViewMode = "galaxy";
  let relationsOnly = false;
  let filterEditing = false;
  let filterQuery = "";
  let paused = false;
  let pausedAtSec = 0;
  let motionElapsedSec = 0;
  let lastTickMs = startMs;

  let selectedClusterIndex = 0;
  let selectedBodyIndex = 0;
  let cardScroll = 0;
  let userPitch = 0.3;

  let galaxyScene: GalaxyScene | null = null;
  let clusterSystem: ClusterSystemScene | null = null;

  let camera: Camera3D = {
    yaw: 0,
    pitch: userPitch,
    zoom: 1,
    distance: 9.0,
    target: [0, 0, 0],
  };
  let transition: CameraTransition | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const currentMotionTimeSec = (): number => {
    const tNow = now();
    if (!paused) {
      motionElapsedSec += Math.max(0, (tNow - lastTickMs) / 1000);
    }
    lastTickMs = tNow;
    return paused ? pausedAtSec : motionElapsedSec;
  };

  const isTransitionActive = (): boolean => {
    if (!transition) {
      return false;
    }
    return now() - transition.startMs < transition.durationMs;
  };

  const activeCamera = (): Camera3D => {
    let base = camera;
    if (transition) {
      const elapsed = now() - transition.startMs;
      const t = clamp(elapsed / Math.max(1, transition.durationMs), 0, 1);
      base = interpolateCamera(transition.from, transition.to, t);
      if (t >= 1) {
        camera = transition.to;
        transition = null;
        base = camera;
        syncTimer();
      }
    }
    return applyIdleSway(base, currentMotionTimeSec(), !paused && mode !== "card");
  };

  const startTransition = (to: Camera3D, durationMs: number): void => {
    const current = activeCamera();
    transition = {
      from: current,
      to,
      startMs: now(),
      durationMs,
    };
    syncTimer();
  };

  const stopTimer = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const syncTimer = (): void => {
    if (disposed) {
      stopTimer();
      return;
    }
    const needTimer = !paused || isTransitionActive();
    if (needTimer && timer === null) {
      lastTickMs = now();
      timer = setInterval(() => {
        if (disposed) {
          stopTimer();
          return;
        }
        if (paused && !isTransitionActive()) {
          stopTimer();
          return;
        }
        tui.requestRender();
      }, FRAME_INTERVAL_MS);
    } else if (!needTimer && timer !== null) {
      stopTimer();
    }
  };

  const rebuildScenes = (preserveSelection = true): void => {
    if (!atlas) {
      galaxyScene = null;
      clusterSystem = null;
      return;
    }
    const prevScope = preserveSelection
      ? galaxyScene?.clusters[selectedClusterIndex]?.cluster.scope
      : undefined;
    const prevBodyId = preserveSelection ? clusterSystem?.bodies[selectedBodyIndex]?.id : undefined;

    galaxyScene = buildGalaxyScene(atlas, { relationsOnly, filterQuery }, palette);
    if (galaxyScene.clusters.length === 0) {
      selectedClusterIndex = 0;
      clusterSystem = null;
      selectedBodyIndex = 0;
      mode = "galaxy";
      return;
    }

    if (prevScope) {
      const idx = galaxyScene.clusters.findIndex((c) => c.cluster.scope === prevScope);
      selectedClusterIndex =
        idx >= 0 ? idx : clamp(selectedClusterIndex, 0, galaxyScene.clusters.length - 1);
    } else {
      selectedClusterIndex = clamp(selectedClusterIndex, 0, galaxyScene.clusters.length - 1);
    }

    const activeCluster = galaxyScene.clusters[selectedClusterIndex]?.cluster;
    if (activeCluster) {
      clusterSystem = buildClusterSystem(
        atlas,
        activeCluster,
        { relationsOnly, filterQuery },
        palette,
      );
      if (clusterSystem.bodies.length === 0) {
        selectedBodyIndex = 0;
        if (mode === "card") {
          mode = "cluster";
        }
      } else if (prevBodyId) {
        const bIdx = clusterSystem.bodies.findIndex((b) => b.id === prevBodyId);
        selectedBodyIndex =
          bIdx >= 0 ? bIdx : clamp(selectedBodyIndex, 0, clusterSystem.bodies.length - 1);
      } else {
        selectedBodyIndex = clamp(selectedBodyIndex, 0, clusterSystem.bodies.length - 1);
      }
    }
  };

  const jumpToFilterMatch = (needleRaw: string): boolean => {
    if (!galaxyScene || galaxyScene.clusters.length === 0) {
      return false;
    }
    const needle = needleRaw.trim().toLowerCase();
    if (!needle) {
      return false;
    }
    // Prefer exact scope match, then scope substring, then highest matchCount cluster.
    let targetClusterIdx = galaxyScene.clusters.findIndex(
      (c) => c.cluster.scope.toLowerCase() === needle,
    );
    if (targetClusterIdx < 0) {
      targetClusterIdx = galaxyScene.clusters.findIndex((c) =>
        c.cluster.scope.toLowerCase().includes(needle),
      );
    }
    if (targetClusterIdx < 0) {
      let bestMatches = 0;
      galaxyScene.clusters.forEach((c, idx) => {
        if (c.matchCount > bestMatches) {
          bestMatches = c.matchCount;
          targetClusterIdx = idx;
        }
      });
    }
    if (targetClusterIdx < 0) {
      return false;
    }

    selectedClusterIndex = targetClusterIdx;
    rebuildScenes(false);
    selectedClusterIndex = targetClusterIdx;
    if (atlas && galaxyScene.clusters[targetClusterIdx]) {
      clusterSystem = buildClusterSystem(
        atlas,
        galaxyScene.clusters[targetClusterIdx].cluster,
        { relationsOnly, filterQuery },
        palette,
      );
      const matchedBodyIdx = clusterSystem.bodies.findIndex(
        (b) =>
          b.label.toLowerCase().includes(needle) ||
          (b.entityNorm ?? "").includes(needle) ||
          b.matched,
      );
      selectedBodyIndex = matchedBodyIdx >= 0 ? matchedBodyIdx : 0;
      mode = "cluster";
      cardScroll = 0;
      const body = clusterSystem.bodies[selectedBodyIndex];
      if (body) {
        const pos = bodyPositionAtTime(body, currentMotionTimeSec(), !paused);
        startTransition(focusBodyCamera(body, pos, userPitch), TRANSITION_DIVE_MS);
      } else {
        startTransition(clusterSystemCamera(clusterSystem, userPitch), TRANSITION_DIVE_MS);
      }
      return true;
    }
    return false;
  };

  const triggerLoad = (): void => {
    const seq = ++loadSeq;
    loading = true;
    errorMessage = null;
    tui.requestRender();

    void fetchMemoryAtlas(ctx, bridge, {
      allScopes,
      disabledReason: options.disabledReason,
      timeoutMs: options.timeoutMs,
      limit: options.limit,
    })
      .then((outcome) => {
        if (disposed || seq !== loadSeq) {
          return;
        }
        loading = false;
        if (outcome.kind !== "ok" || !outcome.atlas) {
          errorMessage = outcome.message;
          atlas = null;
          galaxyScene = null;
          clusterSystem = null;
          tui.requestRender();
          return;
        }
        atlas = outcome.atlas;
        errorMessage = null;
        rebuildScenes(true);

        if (pendingInitialTarget) {
          const target = pendingInitialTarget;
          pendingInitialTarget = "";
          filterQuery = target;
          rebuildScenes(false);
          if (!jumpToFilterMatch(target) && galaxyScene) {
            startTransition(
              galaxyCameraForCluster(galaxyScene, selectedClusterIndex, userPitch),
              TRANSITION_CLUSTER_MS,
            );
          }
        } else if (galaxyScene) {
          if (mode === "galaxy") {
            camera = galaxyCameraForCluster(galaxyScene, selectedClusterIndex, userPitch);
            transition = null;
          } else if (clusterSystem) {
            camera = clusterSystemCamera(clusterSystem, userPitch);
            transition = null;
          }
        }
        syncTimer();
        tui.requestRender();
      })
      .catch((err) => {
        if (disposed || seq !== loadSeq) {
          return;
        }
        loading = false;
        errorMessage = `Memory graph load failed (${err instanceof Error ? err.message : String(err)}).`;
        tui.requestRender();
      });
  };

  const closeOverlay = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    stopTimer();
    done();
  };

  const stepCluster = (delta: number): void => {
    if (!galaxyScene || galaxyScene.clusters.length === 0) {
      return;
    }
    const len = galaxyScene.clusters.length;
    selectedClusterIndex = (((selectedClusterIndex + delta) % len) + len) % len;
    if (atlas) {
      clusterSystem = buildClusterSystem(
        atlas,
        galaxyScene.clusters[selectedClusterIndex].cluster,
        { relationsOnly, filterQuery },
        palette,
      );
      selectedBodyIndex = 0;
    }
    startTransition(
      galaxyCameraForCluster(galaxyScene, selectedClusterIndex, userPitch),
      TRANSITION_CLUSTER_MS,
    );
  };

  const stepBody = (delta: number): void => {
    if (!clusterSystem || clusterSystem.bodies.length === 0) {
      return;
    }
    const len = clusterSystem.bodies.length;
    selectedBodyIndex = (((selectedBodyIndex + delta) % len) + len) % len;
    cardScroll = 0;
    const body = clusterSystem.bodies[selectedBodyIndex];
    const pos = bodyPositionAtTime(body, currentMotionTimeSec(), !paused);
    startTransition(focusBodyCamera(body, pos, userPitch), TRANSITION_FOCUS_MS);
  };

  const jumpConnectedEdge = (): void => {
    if (!clusterSystem || clusterSystem.bodies.length === 0) {
      return;
    }
    const current = clusterSystem.bodies[selectedBodyIndex];
    if (current?.kind === "entity" && current.relations && current.relations.length > 0) {
      const neighborNorms = new Set<string>();
      for (const rel of current.relations) {
        if (rel.subject_norm !== current.entityNorm) {
          neighborNorms.add(rel.subject_norm);
        }
        if (rel.object_norm !== current.entityNorm) {
          neighborNorms.add(rel.object_norm);
        }
      }
      const neighborIndices = clusterSystem.bodies
        .map((b, idx) => ({ b, idx }))
        .filter(({ b }) => b.kind === "entity" && b.entityNorm && neighborNorms.has(b.entityNorm))
        .map(({ idx }) => idx);
      if (neighborIndices.length > 0) {
        const nextIdx =
          neighborIndices.find((idx) => idx > selectedBodyIndex) ?? neighborIndices[0];
        selectedBodyIndex = nextIdx;
        cardScroll = 0;
        const body = clusterSystem.bodies[selectedBodyIndex];
        const pos = bodyPositionAtTime(body, currentMotionTimeSec(), !paused);
        startTransition(focusBodyCamera(body, pos, userPitch), TRANSITION_FOCUS_MS);
        return;
      }
    }
    stepBody(1);
  };

  const diveIntoCluster = (): void => {
    if (!galaxyScene || !atlas || galaxyScene.clusters.length === 0) {
      return;
    }
    const targetCluster = galaxyScene.clusters[selectedClusterIndex]?.cluster;
    if (!targetCluster) {
      return;
    }
    clusterSystem = buildClusterSystem(
      atlas,
      targetCluster,
      { relationsOnly, filterQuery },
      palette,
    );
    selectedBodyIndex = 0;
    cardScroll = 0;
    mode = "cluster";
    startTransition(clusterSystemCamera(clusterSystem, userPitch), TRANSITION_DIVE_MS);
  };

  const swoopOutToGalaxy = (): void => {
    mode = "galaxy";
    cardScroll = 0;
    if (galaxyScene) {
      startTransition(
        galaxyCameraForCluster(galaxyScene, selectedClusterIndex, userPitch),
        TRANSITION_DIVE_MS,
      );
    }
  };

  const openNodeCard = (): void => {
    if (!clusterSystem || clusterSystem.bodies.length === 0) {
      return;
    }
    mode = "card";
    cardScroll = 0;
    const body = clusterSystem.bodies[selectedBodyIndex];
    const pos = bodyPositionAtTime(body, currentMotionTimeSec(), !paused);
    startTransition(focusBodyCamera(body, pos, 0.14), TRANSITION_FOCUS_MS);
  };

  const closeNodeCard = (): void => {
    mode = "cluster";
    cardScroll = 0;
    if (clusterSystem) {
      startTransition(clusterSystemCamera(clusterSystem, userPitch), TRANSITION_FOCUS_MS);
    }
  };

  const buildNodeCardLines = (body: OrbitBody, wrapWidth: number): string[] => {
    const lines: string[] = [];
    if (body.kind === "entity") {
      lines.push(`Scope: ${body.scope}  |  Mentions: ${body.mentionCount}`);
      if (body.entityType) {
        lines.push(`Type: ${body.entityType}`);
      }
      if (body.aliases && body.aliases.length > 0) {
        lines.push(...wrapText(`Aliases: ${body.aliases.join(", ")}`, wrapWidth));
      }
      lines.push("");
      const rels = body.relations ?? [];
      lines.push(`Connected Relations (${rels.length}):`);
      for (const rel of rels) {
        const shortId = rel.memory_id.slice(-8);
        lines.push(...wrapText(`• ${rel.triple}`, wrapWidth));
        lines.push(
          `  imp=${rel.importance.toFixed(2)} conf=${rel.confidence.toFixed(2)} [mem:${shortId}]`,
        );
        if (rel.content && rel.content.trim() !== `${rel.subject} ${rel.predicate} ${rel.object}`) {
          lines.push(...wrapText(`  ${rel.content}`, wrapWidth));
        }
      }
      return lines;
    }

    const mem = body.memory;
    if (!mem) {
      return ["No memory details available."];
    }
    const shortId = mem.memory_id.slice(-8);
    lines.push(`Scope: ${mem.scope}  |  Type: ${mem.type}  |  [mem:${shortId}]`);
    lines.push(
      `Importance: ${mem.importance.toFixed(2)}  |  Confidence: ${mem.confidence.toFixed(2)}  |  Trust: ${mem.trust_level}`,
    );
    if (mem.key) {
      lines.push(`Key: ${mem.key}`);
    }
    if (mem.created_at) {
      lines.push(`Created: ${mem.created_at}`);
    }
    lines.push("");
    lines.push(...wrapText(mem.content, wrapWidth));
    return lines;
  };

  const renderGalaxyFrame = (fb: GraphFramebuffer, timeSec: number): void => {
    if (!galaxyScene || galaxyScene.clusters.length === 0) {
      fb.drawScreenLabel(
        fb.width * 0.5,
        fb.height * 0.5,
        1,
        "No active memories in current scopes (press 'a' for all scopes)",
        palette.cardMuted,
        100,
        false,
      );
      return;
    }

    fb.drawStarfield(timeSec, 44);
    if (galaxyScene.ringRadius > 0.1) {
      fb.drawRing([0, 0, 0], galaxyScene.ringRadius, { tiltX: 0.06, dashed: true }, palette.ring);
    }

    for (const node of galaxyScene.clusters) {
      const selected = node.index === selectedClusterIndex;
      const dimmed = Boolean(filterQuery.trim()) && node.matchCount === 0;
      const rgb = dimmed ? scaleRgb(node.rgb, 0.35) : node.rgb;
      const glow = selected ? Math.max(1.0, node.glow * 1.25) : dimmed ? 0.05 : node.glow;

      if (selected) {
        fb.drawRing(
          node.position,
          node.radius + 0.42,
          { tiltX: 0.45, tiltZ: 0.18, dashed: false, highlight: true, segments: 44 },
          node.rgb,
        );
      }

      fb.drawOrb(node.position, selected ? node.radius * 1.12 : node.radius, rgb, glow);

      // Orbiting miniature satellites give each cluster solar-system depth.
      for (const sat of node.satellites) {
        const ang = sat.phase + (paused ? pausedAtSec : timeSec) * sat.speed;
        const sx = node.position[0] + Math.cos(ang) * sat.orbitRadius;
        const sy = node.position[1] + Math.sin(ang) * sat.orbitRadius * Math.sin(sat.tilt);
        const sz = node.position[2] + Math.sin(ang) * sat.orbitRadius * Math.cos(sat.tilt);
        fb.drawOrb(
          [sx, sy, sz],
          0.075,
          dimmed ? scaleRgb(sat.rgb, 0.35) : sat.rgb,
          selected ? 0.5 : 0.2,
        );
      }

      const labelPos: Vec3 = [
        node.position[0],
        node.position[1] - node.radius - 0.36,
        node.position[2],
      ];
      const countTag = relationsOnly
        ? `${node.cluster.relation_count}r`
        : `${node.cluster.memory_count}m/${node.cluster.relation_count}r`;
      const marker = selected
        ? `▸ ${node.cluster.scope} (${countTag})`
        : `${node.cluster.scope} (${countTag})`;
      fb.drawLabel(
        labelPos,
        marker,
        selected ? palette.cardText : rgb,
        selected ? 95 : 40,
        selected,
      );
    }
  };

  const renderClusterFrame = (
    fb: GraphFramebuffer,
    sys: ClusterSystemScene,
    timeSec: number,
  ): void => {
    fb.drawStarfield(timeSec, 48);

    // Concentric orbital rings.
    for (const r of sys.ringRadii) {
      fb.drawRing([0, 0, 0], r, { tiltX: 0.04, dashed: true }, palette.ring);
    }

    // Central scope star.
    fb.drawOrb([0, 0, 0], sys.coreRadius, sys.coreRgb, sys.coreGlow);
    fb.drawLabel([0, -sys.coreRadius - 0.28, 0], `★ ${sys.cluster.scope}`, sys.coreRgb, 80, true);

    const focusedBody = sys.bodies[selectedBodyIndex];
    const bodyPositions = new Map<string, Vec3>();
    for (const body of sys.bodies) {
      bodyPositions.set(body.id, bodyPositionAtTime(body, timeSec, !paused));
    }

    // Draw 3D Bezier relation arcs first so orbs cleanly anchor endpoints.
    for (const edge of sys.edges) {
      const pa = bodyPositions.get(edge.sourceId);
      const pb = bodyPositions.get(edge.targetId);
      if (!pa || !pb) {
        continue;
      }
      const touchesFocused =
        focusedBody !== undefined &&
        (edge.sourceId === focusedBody.id || edge.targetId === focusedBody.id);
      const arcRgb = touchesFocused ? palette.edgeHighlight : edge.rgb;
      fb.drawArc(pa, pb, edge.lift, arcRgb, {
        highlight: touchesFocused,
        label: touchesFocused ? edge.relation.predicate : undefined,
        labelRgb: palette.edgeHighlight,
        labelPriority: 65,
      });
    }

    // Draw orbiting entities and non-graph memories.
    sys.bodies.forEach((body, idx) => {
      const pos = bodyPositions.get(body.id) ?? body.basePosition;
      const isSelected = idx === selectedBodyIndex;
      const dimmed = Boolean(filterQuery.trim()) && !body.matched;
      const rgb = dimmed ? scaleRgb(body.rgb, 0.35) : body.rgb;
      const glow = isSelected ? 1.15 : dimmed ? 0.05 : body.glow;

      if (isSelected) {
        fb.drawRing(
          pos,
          body.radius + 0.24,
          { tiltX: 0.5, dashed: false, highlight: true, segments: 32 },
          body.rgb,
        );
      }

      fb.drawOrb(pos, isSelected ? body.radius * 1.18 : body.radius, rgb, glow);

      const labelPos: Vec3 = [pos[0], pos[1] - body.radius - 0.24, pos[2]];
      const labelText = isSelected ? `▸ ${body.label}` : body.label;
      const priority = isSelected ? 98 : body.kind === "entity" ? 50 + body.mentionCount : 25;
      fb.drawLabel(labelPos, labelText, isSelected ? palette.cardText : rgb, priority, isSelected);
    });

    // If in NodeCard mode, float a crisp booldeck 3D card centered directly toward the camera.
    if (mode === "card" && focusedBody) {
      const cam = fb.camera;
      // Inverse of GraphFramebuffer.project(): view-space (0, 0, z2) maps to world:
      // rx = z2*cosPitch*sinYaw, ry = z2*sinPitch, rz = z2*cosPitch*cosYaw.
      const camDist = Math.max(1.2, cam.distance / Math.max(0.25, cam.zoom));
      const cardZ2 = camDist - 2.3;
      const cosY = Math.cos(cam.yaw);
      const sinY = Math.sin(cam.yaw);
      const cosP = Math.cos(cam.pitch);
      const sinP = Math.sin(cam.pitch);
      const cardCenter: Vec3 = [
        cam.target[0] + cardZ2 * cosP * sinY,
        cam.target[1] + cardZ2 * sinP,
        cam.target[2] + cardZ2 * cosP * cosY,
      ];

      // Size card cleanly to ~74% width and ~76% height of the viewport at depth 2.3.
      const projScale = Math.min(fb.width / 2, fb.height) * 0.48 * 2.2;
      const scaleAtCard = projScale / 2.3;
      const desiredCols = clamp(Math.floor(fb.width * 0.76), 34, 86);
      const desiredRows = clamp(Math.floor(fb.height * 0.78), 10, 22);
      const cardW = desiredCols / Math.max(1, scaleAtCard * 2);
      const cardH = desiredRows / Math.max(1, scaleAtCard);

      const innerCols = Math.max(20, desiredCols - 6);
      const innerBodyRows = Math.max(3, desiredRows - 8);
      const allLines = buildNodeCardLines(focusedBody, innerCols);
      const maxScroll = Math.max(0, allLines.length - innerBodyRows);
      cardScroll = clamp(cardScroll, 0, maxScroll);
      const visibleLines = allLines.slice(cardScroll);

      const swayYaw = paused ? 0.03 : Math.sin(timeSec * 0.85) * 0.035;
      const swayRoll = paused ? 0 : Math.sin(timeSec * 0.65) * 0.012;
      fb.drawCard(
        {
          title: focusedBody.label,
          subtitle: focusedBody.subtitle,
          badge:
            focusedBody.kind === "entity"
              ? "ENTITY"
              : (focusedBody.memory?.type ?? "MEM").toUpperCase(),
          lines: visibleLines,
          footer: `↑/↓ scroll (${cardScroll + 1}/${Math.max(1, allLines.length)}) · ←/→ step · Tab hop · Esc close`,
          accentRgb: focusedBody.rgb,
        },
        {
          center: cardCenter,
          width: cardW,
          height: cardH,
          yaw: cam.yaw + swayYaw,
          pitch: -cam.pitch,
          roll: swayRoll,
        },
        {
          baseRgb: palette.cardBase,
          borderRgb: palette.cardBorder,
          textRgb: palette.cardText,
          mutedRgb: palette.cardMuted,
          cornerRadius: 0.08,
        },
      );
    }
  };

  // Start initial async load & animation timer.
  triggerLoad();
  syncTimer();

  const view: OmpCustomView = {
    render(rawWidth: number): string[] {
      const width = Math.max(24, Math.floor(rawWidth));
      const termRows = Math.max(12, tui.size?.().rows ?? DEFAULT_TERMINAL_ROWS);
      const canvasHeight = Math.max(8, termRows - 3);

      const scopeTag = allScopes ? "scopes:*" : "scopes:default";
      const modeTag = relationsOnly ? "relations-only" : "all-memories";
      const motionTag = paused ? "paused" : "orbit";
      const activeCluster: AtlasCluster | undefined =
        galaxyScene?.clusters[selectedClusterIndex]?.cluster;
      const breadcrumb =
        mode === "galaxy"
          ? "CORVUS 3D MEMORY GRAPH  ·  Galaxy"
          : mode === "cluster"
            ? `CORVUS 3D MEMORY GRAPH  ·  ${activeCluster?.scope ?? "Cluster"}`
            : `CORVUS 3D MEMORY GRAPH  ·  ${activeCluster?.scope ?? "Cluster"}  ›  Card`;
      const headerRight = `${scopeTag} · ${modeTag} · ${motionTag}`;
      const headerLine = formatChromeLine(
        breadcrumb,
        headerRight,
        width,
        palette.project,
        theme,
        true,
      );

      let canvasLines: string[];
      if (loading) {
        const fb = new GraphFramebuffer({
          width,
          height: canvasHeight,
          camera,
          theme,
          bgRgb: palette.bg,
        });
        fb.drawStarfield(currentMotionTimeSec(), 36);
        fb.drawOrb([0, 0, 0], 0.52, palette.project, 1.0);
        fb.drawRing(
          [0, 0, 0],
          1.4,
          { tiltX: 0.35, dashed: true, highlight: true },
          palette.detectedStack,
        );
        fb.drawScreenLabel(
          width * 0.5,
          canvasHeight * 0.5 + 3,
          0.5,
          "Loading active memory atlas from agent-memory...",
          palette.cardText,
          100,
          true,
        );
        canvasLines = fb.toLines();
      } else if (errorMessage) {
        const fb = new GraphFramebuffer({
          width,
          height: canvasHeight,
          camera,
          theme,
          bgRgb: palette.bg,
        });
        fb.drawScreenLabel(
          width * 0.5,
          Math.floor(canvasHeight * 0.45),
          0.5,
          "Memory Graph Unavailable",
          palette.global,
          100,
          true,
        );
        fb.drawScreenLabel(
          width * 0.5,
          Math.floor(canvasHeight * 0.45) + 2,
          0.5,
          errorMessage,
          palette.cardText,
          90,
          false,
        );
        fb.drawScreenLabel(
          width * 0.5,
          Math.floor(canvasHeight * 0.45) + 4,
          0.5,
          "Press 'r' to retry or 'Esc'/'q' to exit",
          palette.cardMuted,
          80,
          false,
        );
        canvasLines = fb.toLines();
      } else {
        const cam = activeCamera();
        const timeSec = currentMotionTimeSec();
        const fb = new GraphFramebuffer({
          width,
          height: canvasHeight,
          camera: cam,
          theme,
          bgRgb: palette.bg,
        });
        if (mode === "galaxy" || !clusterSystem) {
          renderGalaxyFrame(fb, timeSec);
        } else {
          renderClusterFrame(fb, clusterSystem, timeSec);
        }
        canvasLines = fb.toLines();
      }

      // Build 2-line HUD footer: status / filter + keybindings.
      let hudLeft = "";
      let hudRight = "";
      if (filterEditing) {
        hudLeft = `Filter: ${filterQuery}_`;
        hudRight = "Enter jump · Esc clear";
      } else if (mode === "galaxy" && galaxyScene) {
        const node = galaxyScene.clusters[selectedClusterIndex];
        if (node) {
          const kindLabel = node.cluster.detected ? "detected stack" : node.cluster.kind;
          hudLeft = `[${selectedClusterIndex + 1}/${galaxyScene.clusters.length}] ${node.cluster.scope} (${kindLabel}) · ${node.cluster.memory_count} mems, ${node.cluster.relation_count} rels, ${node.cluster.entity_count} entities`;
        } else {
          hudLeft = "0 clusters";
        }
        hudRight = filterQuery ? `filter:/${filterQuery}` : `${atlas?.total_memories ?? 0} total`;
      } else if (clusterSystem) {
        const body = clusterSystem.bodies[selectedBodyIndex];
        if (body) {
          hudLeft = `[${selectedBodyIndex + 1}/${clusterSystem.bodies.length}] ${body.label} (${body.subtitle})`;
        } else {
          hudLeft = `${clusterSystem.cluster.scope}: 0 visible items`;
        }
        const hiddenBadge =
          clusterSystem.hiddenBodyCount > 0 ? `+${clusterSystem.hiddenBodyCount} more` : "";
        const filterBadge = filterQuery ? `/${filterQuery}` : "";
        hudRight = [hiddenBadge, filterBadge].filter(Boolean).join(" · ");
      }

      const hudLine = formatChromeLine(
        hudLeft,
        hudRight,
        width,
        filterEditing ? palette.global : palette.cardText,
        theme,
        filterEditing,
      );

      const controlsText =
        mode === "galaxy"
          ? "←/→ circle · ↑/↓ tilt · Enter dive · / filter · g graph · a scopes · Space motion · r reload · Esc/q exit"
          : mode === "cluster"
            ? "←/→ step · ↑/↓ tilt · Tab hop · Enter card · Backspace galaxy · / filter · g graph · a scopes · Space motion · q exit"
            : "↑/↓ scroll · ←/→ step · Tab hop · Backspace/Esc back · g graph · a scopes · r reload · q exit";
      const controlsLine = formatChromeLine(
        controlsText,
        CORVUS_GRAPH_SHORTCUT_LABEL,
        width,
        palette.cardMuted,
        theme,
        false,
      );

      return [headerLine, ...canvasLines, hudLine, controlsLine];
    },

    handleInput(data: string): void {
      if (disposed) {
        return;
      }

      // Filter typing mode intercepts printable chars, Backspace, Enter, and Esc.
      if (filterEditing) {
        if (isEscapeKey(data)) {
          filterEditing = false;
          if (filterQuery) {
            filterQuery = "";
            rebuildScenes(true);
            if (mode !== "galaxy") {
              swoopOutToGalaxy();
            }
          }
          tui.requestRender();
          return;
        }
        if (isEnterKey(data)) {
          filterEditing = false;
          rebuildScenes(true);
          if (filterQuery.trim()) {
            jumpToFilterMatch(filterQuery);
          }
          tui.requestRender();
          return;
        }
        if (isBackspaceKey(data)) {
          filterQuery = filterQuery.slice(0, -1);
          rebuildScenes(true);
          tui.requestRender();
          return;
        }
        if (data === "\x03" || data === "\x1b[99;5u") {
          closeOverlay();
          return;
        }
        if (isPrintableChar(data)) {
          filterQuery += data;
          rebuildScenes(true);
          tui.requestRender();
          return;
        }
        return;
      }

      // Global quit (`q` / `Ctrl+C`).
      if (isQuitKey(data)) {
        closeOverlay();
        return;
      }

      // `Esc`: close card if open, otherwise exit overlay.
      if (isEscapeKey(data)) {
        if (mode === "card") {
          closeNodeCard();
          tui.requestRender();
        } else {
          closeOverlay();
        }
        return;
      }

      // `Backspace`: Card -> Cluster -> Galaxy.
      if (isBackspaceKey(data)) {
        if (mode === "card") {
          closeNodeCard();
          tui.requestRender();
        } else if (mode === "cluster") {
          swoopOutToGalaxy();
          tui.requestRender();
        }
        return;
      }

      // `/` enters inline filter mode.
      if (data === "/") {
        if (mode === "card") {
          mode = "cluster";
        }
        filterEditing = true;
        tui.requestRender();
        return;
      }

      // `g`: toggle relations-only vs all memories + relations.
      if (data === "g" || data === "G") {
        relationsOnly = !relationsOnly;
        rebuildScenes(true);
        tui.requestRender();
        return;
      }

      // `a`: toggle default scopes vs all scopes (`*`).
      if (data === "a" || data === "A") {
        allScopes = !allScopes;
        triggerLoad();
        return;
      }

      // `r`: reload snapshot from `mem bridge`.
      if (data === "r" || data === "R") {
        triggerLoad();
        return;
      }

      // `Space` / `m`: pause or resume orbital motion.
      if (isSpaceOrMotionKey(data)) {
        if (!paused) {
          pausedAtSec = currentMotionTimeSec();
          paused = true;
        } else {
          paused = false;
          lastTickMs = now();
        }
        syncTimer();
        tui.requestRender();
        return;
      }

      // Navigation by view mode.
      if (isLeftKey(data)) {
        if (mode === "galaxy") {
          stepCluster(-1);
        } else {
          stepBody(-1);
        }
        tui.requestRender();
        return;
      }
      if (isRightKey(data)) {
        if (mode === "galaxy") {
          stepCluster(1);
        } else {
          stepBody(1);
        }
        tui.requestRender();
        return;
      }
      if (isUpKey(data)) {
        if (mode === "card") {
          cardScroll = Math.max(0, cardScroll - 1);
        } else {
          userPitch = clamp(userPitch + 0.08, -0.75, 0.85);
          camera = { ...activeCamera(), pitch: userPitch };
          transition = null;
        }
        tui.requestRender();
        return;
      }
      if (isDownKey(data)) {
        if (mode === "card") {
          cardScroll += 1;
        } else {
          userPitch = clamp(userPitch - 0.08, -0.75, 0.85);
          camera = { ...activeCamera(), pitch: userPitch };
          transition = null;
        }
        tui.requestRender();
        return;
      }
      if (isTabKey(data)) {
        if (mode === "galaxy") {
          stepCluster(1);
        } else {
          jumpConnectedEdge();
        }
        tui.requestRender();
        return;
      }
      if (isEnterKey(data)) {
        if (mode === "galaxy") {
          diveIntoCluster();
        } else if (mode === "cluster") {
          openNodeCard();
        }
        tui.requestRender();
      }
    },

    dispose(): void {
      disposed = true;
      stopTimer();
    },
  };

  return {
    view,
    getState: () => ({
      mode,
      selectedClusterIndex,
      selectedBodyIndex,
      relationsOnly,
      allScopes,
      filterEditing,
      filterQuery,
      paused,
      loading,
      errorMessage,
      cardScroll,
      timerActive: timer !== null,
    }),
  };
}

let graphOverlayInFlight = false;

/**
 * Open the fullscreen 3D Memory Graph overlay via `ctx.ui.custom(..., { overlay: true, fullscreen: true })`.
 *
 * Returns `true` when interactive UI handled the overlay (or an overlay is already active),
 * or `false` when the host lacks interactive UI support (triggering the headless text fallback).
 */
export async function openGraphOverlay(
  ctx: OmpContext | undefined,
  bridge: BridgePort | null,
  options: GraphOverlayOptions = {},
): Promise<boolean> {
  if (!ctx?.hasUI || isSubagentContext(ctx) || typeof ctx.ui?.custom !== "function") {
    return false;
  }
  if (graphOverlayInFlight) {
    return true;
  }

  graphOverlayInFlight = true;
  try {
    await ctx.ui.custom<void>(
      (tui, theme, _keybindings, done): OmpCustomView =>
        createGraphView(ctx, bridge, tui, theme, () => done(undefined), options).view,
      { overlay: true, fullscreen: true },
    );
    return true;
  } finally {
    graphOverlayInFlight = false;
  }
}
