/**
 * Pure TypeScript 3D character-cell framebuffer for Corvus's 3D Memory Graph.
 *
 * Modeled on omp's booldeck CardCanvas:
 * - Right-handed perspective projection (`ASPECT = 2`, `FOCAL = 2.2`)
 * - 4x4 Bayer ordered dithering over an ASCII ink ramp (`" .,:;-~=+*#%@"`)
 * - Directional key lighting + ambient fill + depth fog
 * - Z-buffered orbs, orbital rings, 3D Bezier relation arcs, booldeck tilted 3D cards,
 *   and collision-checked screen-space labels
 * - Truecolor SGR with 256-color / 16-color / plain ASCII fallback via `theme?.depth`
 */

import type { OmpTheme } from "./omp.ts";

export type Vec3 = readonly [number, number, number];
export type Rgb = readonly [number, number, number];

export const ASPECT = 2;
export const FOCAL = 2.2;
export const AMBIENT = 0.3;
export const INK_RAMP = " .,:;-~=+*#%@";

const BAYER_4X4: readonly (readonly number[])[] = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

const KEY_LIGHT: Vec3 = normalize3([0.52, 0.7, 0.65]);

export type ColorDepth = "truecolor" | "256" | "16" | "plain";

export interface Camera3D {
  yaw: number;
  pitch: number;
  zoom: number;
  distance: number;
  target: Vec3;
}

export interface ProjectedPoint {
  sx: number;
  sy: number;
  depth: number;
  scale: number;
  vx: number;
  vy: number;
  vz: number;
}

export interface RingOptions {
  tiltX?: number;
  tiltZ?: number;
  segments?: number;
  dashed?: boolean;
  highlight?: boolean;
}

export interface ArcOptions {
  segments?: number;
  highlight?: boolean;
  label?: string;
  labelRgb?: Rgb;
  labelPriority?: number;
}

export interface CardFace {
  title: string;
  subtitle?: string;
  badge?: string;
  lines: string[];
  footer?: string;
  accentRgb?: Rgb;
}

export interface CardPose {
  center: Vec3;
  width: number;
  height: number;
  yaw?: number;
  pitch?: number;
  roll?: number;
}

export interface CardSurface {
  baseRgb: Rgb;
  borderRgb: Rgb;
  textRgb: Rgb;
  mutedRgb?: Rgb;
  cornerRadius?: number;
}

export interface StaticCardRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface LabelEntry {
  sx: number;
  sy: number;
  depth: number;
  text: string;
  rgb: Rgb;
  priority: number;
  bold: boolean;
}

export function clamp(value: number, min: number, max: number): number {
  if (value < min) {
    return min;
  }
  if (value > max) {
    return max;
  }
  return value;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function normalize3(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-9) {
    return [0, 0, 1];
  }
  return [v[0] / len, v[1] / len, v[2] / len];
}

export function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const k = clamp(t, 0, 1);
  return [
    Math.round(lerp(a[0], b[0], k)),
    Math.round(lerp(a[1], b[1], k)),
    Math.round(lerp(a[2], b[2], k)),
  ];
}

export function scaleRgb(rgb: Rgb, factor: number): Rgb {
  return [
    clamp(Math.round(rgb[0] * factor), 0, 255),
    clamp(Math.round(rgb[1] * factor), 0, 255),
    clamp(Math.round(rgb[2] * factor), 0, 255),
  ];
}

export function parseHexRgb(hex: string | undefined, fallback: Rgb): Rgb {
  if (!hex || typeof hex !== "string") {
    return fallback;
  }
  const cleaned = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    return fallback;
  }
  return [
    Number.parseInt(cleaned.slice(0, 2), 16),
    Number.parseInt(cleaned.slice(2, 4), 16),
    Number.parseInt(cleaned.slice(4, 6), 16),
  ];
}

export function resolveColorDepth(theme: OmpTheme | undefined): ColorDepth {
  const raw = typeof theme?.depth === "string" ? theme.depth.trim().toLowerCase() : "";
  if (!raw) {
    return "truecolor";
  }
  if (raw === "none" || raw === "plain" || raw === "mono" || raw === "1" || raw === "1bit") {
    return "plain";
  }
  if (raw === "16" || raw === "4bit" || raw === "basic" || raw === "ansi") {
    return "16";
  }
  if (raw === "256" || raw === "8bit" || raw === "ansi256") {
    return "256";
  }
  return "truecolor";
}

export function rgbToAnsi256(r: number, g: number, b: number): number {
  const cr = clamp(Math.round(r), 0, 255);
  const cg = clamp(Math.round(g), 0, 255);
  const cb = clamp(Math.round(b), 0, 255);
  if (Math.abs(cr - cg) < 8 && Math.abs(cg - cb) < 8) {
    if (cr < 8) {
      return 16;
    }
    if (cr > 248) {
      return 231;
    }
    return Math.round(((cr - 8) / 247) * 24) + 232;
  }
  const ri = Math.round((cr / 255) * 5);
  const gi = Math.round((cg / 255) * 5);
  const bi = Math.round((cb / 255) * 5);
  return 16 + 36 * ri + 6 * gi + bi;
}

function rgbToAnsi16(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b);
  const bright = max > 165;
  const threshold = Math.max(64, max * 0.55);
  const bitR = r >= threshold ? 1 : 0;
  const bitG = g >= threshold ? 2 : 0;
  const bitB = b >= threshold ? 4 : 0;
  const idx = bitR | bitG | bitB;
  return (bright ? 90 : 30) + idx;
}

export function formatFgSgr(rgb: Rgb, depth: ColorDepth, bold = false): string {
  if (depth === "plain") {
    return "";
  }
  const boldPrefix = bold ? "1;" : "";
  if (depth === "truecolor") {
    return `\x1b[${boldPrefix}38;2;${clamp(Math.round(rgb[0]), 0, 255)};${clamp(Math.round(rgb[1]), 0, 255)};${clamp(Math.round(rgb[2]), 0, 255)}m`;
  }
  if (depth === "256") {
    return `\x1b[${boldPrefix}38;5;${rgbToAnsi256(rgb[0], rgb[1], rgb[2])}m`;
  }
  return `\x1b[${boldPrefix}${rgbToAnsi16(rgb[0], rgb[1], rgb[2])}m`;
}

export function stripAnsi(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b && text[i + 1] === "[") {
      i += 2;
      while (i < text.length && text.charCodeAt(i) !== 0x6d) {
        i += 1;
      }
      if (i < text.length) {
        i += 1;
      }
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

export function visibleWidth(text: string): number {
  return stripAnsi(text).length;
}

/**
 * Sanitize text for single-cell ASCII-safe terminal rendering so no control chars,
 * newlines, or zero/double-width surrogates break row width invariants.
 */
export function sanitizeCellText(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      out += text[i];
    } else if (code === 0x2014 || code === 0x2013) {
      out += "-";
    } else if (code === 0x00b7 || code === 0x2022) {
      out += "·";
    } else if (code >= 0x2190 && code <= 0x2193) {
      // Arrows (← ↑ → ↓) are single-cell in monospace terminals.
      out += text[i];
    } else if (
      code === 0x203a ||
      code === 0x2039 ||
      code === 0x25b8 ||
      code === 0x25be ||
      code === 0x2605
    ) {
      // Single-cell UI pointers and star markers (› ‹ ▸ ▾ ★).
      out += text[i];
    } else if (code === 0x2026) {
      out += "...";
    } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
    } else if (code >= 0x2500 && code <= 0x257f) {
      // Box-drawing chars are single-cell in monospace terminals.
      out += text[i];
    } else if (
      code === 0x25cf ||
      code === 0x25cb ||
      code === 0x25c6 ||
      code === 0x25c7 ||
      code === 0x25e6
    ) {
      out += text[i];
    } else if (code > 0x7e && code < 0x2e80) {
      // Keep simple single-cell Latin/symbol glyphs, replace anything exotic.
      out += code >= 0xa0 && code <= 0x024f ? text[i] : "?";
    } else if (code >= 0xd800 && code <= 0xdfff) {
      // Skip surrogate pairs cleanly as single placeholder.
      if (code <= 0xdbff && i + 1 < text.length) {
        i += 1;
      }
      out += "*";
    }
  }
  return out;
}

export function bayerThreshold(x: number, y: number): number {
  const bx = ((Math.floor(x) % 4) + 4) % 4;
  const by = ((Math.floor(y) % 4) + 4) % 4;
  return (BAYER_4X4[by][bx] + 0.5) / 16;
}

export function ditherInk(intensity: number, x: number, y: number): string {
  const clamped = clamp(intensity, 0, 1);
  const maxIdx = INK_RAMP.length - 1;
  const scaled = clamped * maxIdx;
  const baseIdx = Math.floor(scaled);
  const frac = scaled - baseIdx;
  const idx = frac > bayerThreshold(x, y) ? Math.min(maxIdx, baseIdx + 1) : baseIdx;
  return INK_RAMP[idx];
}

export interface FramebufferOptions {
  width: number;
  height: number;
  camera: Camera3D;
  theme?: OmpTheme;
  bgRgb?: Rgb;
  fogNear?: number;
  fogFar?: number;
}

export class GraphFramebuffer {
  readonly width: number;
  readonly height: number;
  readonly camera: Camera3D;
  readonly colorDepth: ColorDepth;
  readonly dark: boolean;
  readonly bgRgb: Rgb;
  readonly fogNear: number;
  readonly fogFar: number;

  private readonly chars: string[];
  private readonly zbuf: Float32Array;
  private readonly r: Uint8Array;
  private readonly g: Uint8Array;
  private readonly b: Uint8Array;
  private readonly boldBuf: Uint8Array;
  private readonly styled: Uint8Array;
  private readonly labels: LabelEntry[] = [];
  private readonly occluders: Array<{
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    depth: number;
  }> = [];

  private readonly cosYaw: number;
  private readonly sinYaw: number;
  private readonly cosPitch: number;
  private readonly sinPitch: number;
  private readonly projScale: number;
  private readonly camDist: number;

  constructor(options: FramebufferOptions) {
    this.width = Math.max(16, Math.floor(options.width));
    this.height = Math.max(6, Math.floor(options.height));
    this.camera = options.camera;
    this.colorDepth = resolveColorDepth(options.theme);
    this.dark = options.theme?.dark !== false;
    this.bgRgb = options.bgRgb ?? (this.dark ? [10, 14, 24] : [244, 244, 248]);
    this.fogNear = options.fogNear ?? 3.5;
    this.fogFar = options.fogFar ?? 24.0;

    const total = this.width * this.height;
    this.chars = new Array<string>(total).fill(" ");
    this.zbuf = new Float32Array(total).fill(Number.POSITIVE_INFINITY);
    this.r = new Uint8Array(total);
    this.g = new Uint8Array(total);
    this.b = new Uint8Array(total);
    this.boldBuf = new Uint8Array(total);
    this.styled = new Uint8Array(total);

    this.cosYaw = Math.cos(this.camera.yaw);
    this.sinYaw = Math.sin(this.camera.yaw);
    this.cosPitch = Math.cos(this.camera.pitch);
    this.sinPitch = Math.sin(this.camera.pitch);
    this.camDist = Math.max(1.2, this.camera.distance / Math.max(0.25, this.camera.zoom));
    this.projScale = Math.min(this.width / ASPECT, this.height) * 0.48 * FOCAL;
  }

  project(pos: Vec3): ProjectedPoint | null {
    const rx = pos[0] - this.camera.target[0];
    const ry = pos[1] - this.camera.target[1];
    const rz = pos[2] - this.camera.target[2];

    // Rotate world around camera target into right-handed view space.
    const x1 = rx * this.cosYaw - rz * this.sinYaw;
    const z1 = rx * this.sinYaw + rz * this.cosYaw;
    const y2 = ry * this.cosPitch - z1 * this.sinPitch;
    const z2 = ry * this.sinPitch + z1 * this.cosPitch;

    const depth = this.camDist - z2;
    if (depth <= 0.25) {
      return null;
    }

    const scale = this.projScale / depth;
    const sx = this.width * 0.5 + x1 * scale * ASPECT;
    const sy = this.height * 0.5 - y2 * scale;
    return { sx, sy, depth, scale, vx: x1, vy: y2, vz: z2 };
  }

  fogColor(rgb: Rgb, depth: number): Rgb {
    const t = clamp((depth - this.fogNear) / Math.max(0.1, this.fogFar - this.fogNear), 0, 0.82);
    return mixRgb(rgb, this.bgRgb, t);
  }

  putCell(x: number, y: number, depth: number, ch: string, rgb: Rgb, bold = false): void {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    if (ix < 0 || ix >= this.width || iy < 0 || iy >= this.height) {
      return;
    }
    const idx = iy * this.width + ix;
    if (depth >= this.zbuf[idx]) {
      return;
    }
    this.zbuf[idx] = depth;
    this.chars[idx] = ch.length > 0 ? ch[0] : " ";
    this.r[idx] = clamp(Math.round(rgb[0]), 0, 255);
    this.g[idx] = clamp(Math.round(rgb[1]), 0, 255);
    this.b[idx] = clamp(Math.round(rgb[2]), 0, 255);
    this.boldBuf[idx] = bold ? 1 : 0;
    this.styled[idx] = 1;
  }

  /**
   * Subtle parallax starfield placed far behind the scene (`depth = 900`).
   */
  drawStarfield(timeSec: number, count = 48): void {
    const starRgb: Rgb = this.dark ? [74, 88, 120] : [165, 170, 188];
    const dimRgb: Rgb = this.dark ? [46, 56, 82] : [195, 200, 214];
    for (let i = 0; i < count; i += 1) {
      // Deterministic golden-ratio hash on unit sphere.
      const h1 = Math.sin(i * 127.1 + 311.7) * 43758.5453;
      const h2 = Math.sin(i * 269.5 + 183.3) * 43758.5453;
      const u = h1 - Math.floor(h1);
      const v = h2 - Math.floor(h2);
      const parallaxX =
        (((u * this.width - this.camera.yaw * 14) % this.width) + this.width) % this.width;
      const parallaxY =
        (((v * this.height + this.camera.pitch * 8) % this.height) + this.height) % this.height;
      const twinkle = 0.5 + 0.5 * Math.sin(timeSec * 1.4 + i * 2.1);
      const ch = twinkle > 0.82 ? "+" : twinkle > 0.45 ? "·" : ".";
      this.putCell(parallaxX, parallaxY, 900, ch, twinkle > 0.7 ? starRgb : dimRgb, false);
    }
  }

  /**
   * Deep-space cosmic backdrop at far depth (`depth = 900..915`):
   * - Stratified randomly-offset parallax starfield (`+`, `·`, `.`) with Bayer-dithered twinkle
   * - Subtle peripheral distant spiral and edge-on galaxies without a distracting foreground arc
   */
  drawCosmicBackdrop(timeSec: number, primaryRgb: Rgb, secondaryRgb: Rgb): void {
    const hash = (a: number, b: number): number => {
      const h = Math.sin(a * 127.1 + b * 311.7 + 74.7) * 43758.5453;
      return h - Math.floor(h);
    };

    const starPalette: readonly Rgb[] = this.dark
      ? [
          [166, 202, 255], // cool ice-blue star
          [214, 224, 242], // crisp silver-white star
          [250, 218, 162], // warm pale gold star
          [236, 186, 224], // soft rose-lilac star
          primaryRgb,
          secondaryRgb,
        ]
      : [[78, 108, 158], [104, 112, 134], [156, 118, 56], [138, 86, 134], primaryRgb, secondaryRgb];

    // 1. Stratified randomly-jittered starfield so `+`, `·`, and `.` stars never align on a grid.
    const cellW = 10;
    const cellH = 5;
    const cols = Math.max(3, Math.ceil(this.width / cellW));
    const rows = Math.max(3, Math.ceil(this.height / cellH));

    for (let gy = 0; gy < rows; gy += 1) {
      for (let gx = 0; gx < cols; gx += 1) {
        const seed = gy * 97 + gx * 31 + 13;
        // Skip ~22% of strata organically for natural sky clustering & negative space.
        if (hash(seed, 1.3) < 0.22) {
          continue;
        }
        const jx = hash(seed, 2.7);
        const jy = hash(seed, 4.1);
        const tierRoll = hash(seed, 6.9);
        const parallaxXMul = tierRoll > 0.78 ? 13 : tierRoll > 0.42 ? 9 : 5;
        const parallaxYMul = tierRoll > 0.78 ? 7 : tierRoll > 0.42 ? 5 : 3;

        const baseX = (gx + 0.08 + jx * 0.84) * cellW;
        const baseY = (gy + 0.08 + jy * 0.84) * cellH;
        const px =
          (((baseX - this.camera.yaw * parallaxXMul) % this.width) + this.width) % this.width;
        const py =
          (((baseY + this.camera.pitch * parallaxYMul) % this.height) + this.height) % this.height;
        const ix = Math.floor(px);
        const iy = Math.floor(py);

        const phase = hash(seed, 8.3) * Math.PI * 2;
        const speed = 0.65 + hash(seed, 9.7) * 1.1;
        const twinkle = 0.5 + 0.5 * Math.sin(timeSec * speed + phase);
        const bayer = bayerThreshold(ix, iy);

        let ch: string;
        let blend: number;
        if (tierRoll > 0.76) {
          // Randomly offset `+` glint stars with subtle Bayer-dithered twinkle.
          ch = twinkle * 0.75 + 0.25 > bayer * 0.65 ? "+" : "·";
          blend = this.dark ? 0.26 + twinkle * 0.28 : 0.24 + twinkle * 0.22;
        } else if (tierRoll > 0.4) {
          ch = twinkle > 0.86 && bayer < 0.5 ? "+" : twinkle > 0.35 ? "·" : ".";
          blend = this.dark ? 0.18 + twinkle * 0.2 : 0.18 + twinkle * 0.18;
        } else {
          // Far faint dust stars.
          if (twinkle < bayer * 0.45) {
            continue;
          }
          ch = twinkle > 0.62 ? "·" : ".";
          blend = this.dark ? 0.13 + twinkle * 0.13 : 0.14 + twinkle * 0.12;
        }

        const tint = starPalette[Math.floor(hash(seed, 11.1) * starPalette.length)];
        const col = mixRgb(this.bgRgb, tint, clamp(blend, 0.1, 0.58));
        this.putCell(ix, iy, 912, ch, col, false);
      }
    }

    // 2. Subtle distant galaxies tucked in deep space (`depth = 905`, very slow parallax).
    const drawDistantGalaxy = (
      uCenter: number,
      vCenter: number,
      rx: number,
      ry: number,
      tiltRad: number,
      spiralArms: number,
      coreTint: Rgb,
      armTint: Rgb,
      seedOffset: number,
    ): void => {
      const cx =
        (((uCenter * this.width - this.camera.yaw * 3.8) % this.width) + this.width) % this.width;
      const cy =
        (((vCenter * this.height + this.camera.pitch * 2.4) % this.height) + this.height) %
        this.height;
      const cosT = Math.cos(tiltRad);
      const sinT = Math.sin(tiltRad);
      const padX = Math.ceil(rx + 2);
      const padY = Math.ceil(Math.max(rx * 0.55, ry) + 2);
      const galaxyRamp = " ·.,:+*";
      const maxRamp = galaxyRamp.length - 1;

      const minX = Math.max(0, Math.floor(cx - padX));
      const maxX = Math.min(this.width - 1, Math.ceil(cx + padX));
      const minY = Math.max(0, Math.floor(cy - padY));
      const maxY = Math.min(this.height - 1, Math.ceil(cy + padY));

      for (let y = minY; y <= maxY; y += 1) {
        for (let x = minX; x <= maxX; x += 1) {
          const dx = x - cx;
          const dy = (y - cy) * ASPECT;
          const lx = (dx * cosT - dy * sinT) / Math.max(1, rx);
          const ly = (dx * sinT + dy * cosT) / Math.max(1, ry * ASPECT);
          const r = Math.hypot(lx, ly);
          if (r > 1.18) {
            continue;
          }

          const radial = Math.exp(-r * r * 2.4);
          let structure = radial;
          if (spiralArms > 0 && r > 0.14) {
            const ang = Math.atan2(ly, lx);
            const armWave = 0.5 + 0.5 * Math.cos(spiralArms * ang - r * 3.8 + timeSec * 0.08);
            structure = radial * (0.45 + 0.55 * armWave);
          }
          const h = hash(x + seedOffset, y + seedOffset * 3);
          const thresh = bayerThreshold(x, y) * 0.65 + h * 0.35;
          if (structure <= thresh * 0.52) {
            continue;
          }

          const eff = clamp((structure - thresh * 0.38) * 1.45, 0, 1);
          const ch =
            r < 0.18 ? "+" : galaxyRamp[clamp(Math.round(eff * (maxRamp - 1)), 1, maxRamp - 1)];
          const hue = mixRgb(coreTint, armTint, clamp(r * 1.15, 0, 1));
          const blend = this.dark
            ? clamp(0.14 + structure * 0.34, 0.12, 0.46)
            : clamp(0.14 + structure * 0.24, 0.12, 0.36);
          this.putCell(x, y, 905, ch, mixRgb(this.bgRgb, hue, blend), false);
        }
      }
    };

    const violetCore: Rgb = this.dark ? [232, 206, 255] : [118, 76, 174];
    const indigoArm: Rgb = this.dark ? [126, 146, 246] : [86, 102, 186];
    const warmCore: Rgb = this.dark ? [248, 214, 170] : [172, 118, 52];
    const roseArm: Rgb = this.dark ? [222, 142, 196] : [164, 72, 134];

    // Upper-left distant tilted spiral galaxy.
    drawDistantGalaxy(0.17, 0.23, 7.2, 2.5, -0.34, 2, violetCore, indigoArm, 17);
    // Lower-right distant edge-on lenticular galaxy.
    drawDistantGalaxy(0.84, 0.78, 6.4, 1.35, 0.38, 0, warmCore, roseArm, 53);
    // Faint upper-right distant dwarf galaxy on wider terminals.
    if (this.width >= 84) {
      drawDistantGalaxy(
        0.85,
        0.2,
        4.6,
        1.7,
        -0.2,
        2,
        mixRgb(primaryRgb, [220, 232, 255], 0.5),
        secondaryRgb,
        89,
      );
    }
  }

  /**
   * Backwards-compatible alias for `drawCosmicBackdrop`.
   */
  drawEclipseBackdrop(timeSec: number, primaryRgb: Rgb, secondaryRgb: Rgb): void {
    this.drawCosmicBackdrop(timeSec, primaryRgb, secondaryRgb);
  }

  /**
   * Lightweight orbital stipple point (`·` / `◦`) for non-focal bodies in the halo.
   */
  drawStipplePoint(pos: Vec3, rgb: Rgb, dimmed = false): void {
    const proj = this.project(pos);
    if (!proj) {
      return;
    }
    const base = scaleRgb(rgb, dimmed ? 0.34 : 0.78);
    const col = this.fogColor(base, proj.depth);
    const ch = !dimmed && proj.depth < this.camDist + 0.55 ? "◦" : "·";
    this.putCell(proj.sx, proj.sy, proj.depth, ch, col, false);
  }

  /**
   * Supersampled (2x3) shaded 3D sphere with Bayer halftone falloff and specular rim.
   */
  drawOrb(pos: Vec3, radius: number, baseRgb: Rgb, glow = 0): void {
    const proj = this.project(pos);
    if (!proj) {
      return;
    }

    const ry = radius * proj.scale;
    const rx = ry * ASPECT;
    const foggedBase = this.fogColor(baseRgb, proj.depth);

    if (rx < 0.55 || ry < 0.35) {
      const ch = glow > 0.5 ? "*" : rx > 0.25 ? "o" : "·";
      const lit = mixRgb(foggedBase, [255, 255, 255], clamp(glow * 0.4, 0, 0.5));
      this.putCell(proj.sx, proj.sy, proj.depth, ch, lit, glow > 0.5);
      return;
    }

    const haloMul = glow > 0 ? 1 + clamp(glow, 0, 1.5) * 0.55 : 1.05;
    const minX = Math.max(0, Math.floor(proj.sx - rx * haloMul - 1));
    const maxX = Math.min(this.width - 1, Math.ceil(proj.sx + rx * haloMul + 1));
    const minY = Math.max(0, Math.floor(proj.sy - ry * haloMul - 1));
    const maxY = Math.min(this.height - 1, Math.ceil(proj.sy + ry * haloMul + 1));

    const highlightRgb: Rgb = [255, 255, 255];

    for (let cy = minY; cy <= maxY; cy += 1) {
      for (let cx = minX; cx <= maxX; cx += 1) {
        let hits = 0;
        let lumSum = 0;
        let specSum = 0;
        let rimSum = 0;
        let zOffsetSum = 0;

        // 2x3 supersampling per character cell.
        for (let sy = 0; sy < 3; sy += 1) {
          const py = cy + (sy + 0.5) / 3;
          const ny = (proj.sy - py) / Math.max(0.1, ry);
          for (let sx = 0; sx < 2; sx += 1) {
            const px = cx + (sx + 0.5) / 2;
            const nx = (px - proj.sx) / Math.max(0.1, rx);
            const r2 = nx * nx + ny * ny;
            if (r2 <= 1) {
              hits += 1;
              const nz = Math.sqrt(Math.max(0, 1 - r2));
              const ndotl = Math.max(0, nx * KEY_LIGHT[0] + ny * KEY_LIGHT[1] + nz * KEY_LIGHT[2]);
              const rim = (1 - nz) ** 2.1;
              const spec = Math.max(0, nz * 0.58 + ndotl * 0.52) ** 9;
              const sampleLum =
                AMBIENT + (1 - AMBIENT) * ndotl + rim * (0.25 + glow * 0.45) + spec * 0.55;
              lumSum += sampleLum;
              specSum += spec;
              rimSum += rim;
              zOffsetSum += nz * radius;
            }
          }
        }

        if (hits > 0) {
          const coverage = hits / 6;
          const avgLum = clamp((lumSum / hits) * (0.55 + 0.45 * coverage), 0, 1);
          const avgSpec = specSum / hits;
          const avgRim = rimSum / hits;
          const ch = ditherInk(avgLum, cx, cy);
          if (ch !== " ") {
            const shadeFactor = clamp(0.45 + avgLum * 0.78, 0.3, 1.35);
            let col = scaleRgb(foggedBase, shadeFactor);
            const specBoost = clamp(avgSpec * 0.75 + avgRim * glow * 0.35, 0, 0.8);
            if (specBoost > 0.02) {
              col = mixRgb(col, highlightRgb, specBoost);
            }
            const cellDepth = proj.depth - zOffsetSum / hits;
            this.putCell(cx, cy, cellDepth, ch, col, avgLum > 0.78 || glow > 0.7);
          }
        } else if (glow > 0.08) {
          const nx = (cx + 0.5 - proj.sx) / Math.max(0.1, rx);
          const ny = (proj.sy - (cy + 0.5)) / Math.max(0.1, ry);
          const dist = Math.hypot(nx, ny);
          if (dist > 1 && dist <= haloMul) {
            const haloIntensity = clamp(glow * Math.exp(-(dist - 1) * 3.4) * 0.46, 0, 0.65);
            const ch = ditherInk(haloIntensity, cx, cy);
            if (ch !== " ") {
              const haloRgb = mixRgb(foggedBase, this.bgRgb, 0.35);
              this.putCell(cx, cy, proj.depth + radius * 0.35, ch, haloRgb, false);
            }
          }
        }
      }
    }
  }

  /**
   * 3D dashed/dotted orbital ellipse with depth-cued dimming behind its center.
   */
  drawRing(center: Vec3, radius: number, tilt: number | RingOptions, rgb: Rgb): void {
    const opts: RingOptions = typeof tilt === "number" ? { tiltX: tilt } : tilt;
    const tiltX = opts.tiltX ?? 0;
    const tiltZ = opts.tiltZ ?? 0;
    const dashed = opts.dashed !== false;
    const highlight = opts.highlight === true;
    const centerProj = this.project(center);
    const centerDepth = centerProj?.depth ?? this.camDist;
    const segments =
      opts.segments ??
      clamp(Math.round((centerProj ? radius * centerProj.scale * ASPECT : 18) * 3.4), 36, 180);

    const cosTX = Math.cos(tiltX);
    const sinTX = Math.sin(tiltX);
    const cosTZ = Math.cos(tiltZ);
    const sinTZ = Math.sin(tiltZ);

    for (let i = 0; i < segments; i += 1) {
      if (dashed && i % 3 === 2) {
        continue;
      }
      const theta = (i / segments) * Math.PI * 2;
      const lx = Math.cos(theta) * radius;
      const lz = Math.sin(theta) * radius;
      // Tilt around X then Z.
      const y1 = -lz * sinTX;
      const z1 = lz * cosTX;
      const x2 = lx * cosTZ - y1 * sinTZ;
      const y2 = lx * sinTZ + y1 * cosTZ;

      const world: Vec3 = [center[0] + x2, center[1] + y2, center[2] + z1];
      const p = this.project(world);
      if (!p) {
        continue;
      }

      const behind = p.depth > centerDepth + 0.1;
      const depthShade = behind ? 0.42 : highlight ? 1.15 : 0.88;
      const col = this.fogColor(scaleRgb(rgb, depthShade), p.depth);
      const ch = behind ? "." : highlight ? "·" : i % 2 === 0 ? "·" : ".";
      this.putCell(p.sx, p.sy, p.depth, ch, col, highlight && !behind);
    }
  }

  /**
   * 3D quadratic Bezier filament connecting two endpoints, with optional apex label.
   */
  drawArc(a: Vec3, b: Vec3, lift: number, rgb: Rgb, options: ArcOptions | string = {}): void {
    const opts: ArcOptions = typeof options === "string" ? { label: options } : options;
    const mid: Vec3 = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5 + lift, (a[2] + b[2]) * 0.5];
    const pa = this.project(a);
    const pb = this.project(b);
    const distCells = pa && pb ? Math.hypot(pb.sx - pa.sx, (pb.sy - pa.sy) * ASPECT) : 24;
    const segments = opts.segments ?? clamp(Math.ceil(distCells * 1.6), 14, 72);
    const highlight = opts.highlight === true;

    let prevSx = Number.NaN;
    let prevSy = Number.NaN;

    for (let i = 1; i < segments; i += 1) {
      const t = i / segments;
      const u = 1 - t;
      const wx = u * u * a[0] + 2 * u * t * mid[0] + t * t * b[0];
      const wy = u * u * a[1] + 2 * u * t * mid[1] + t * t * b[1];
      const wz = u * u * a[2] + 2 * u * t * mid[2] + t * t * b[2];
      const p = this.project([wx, wy, wz]);
      if (!p) {
        prevSx = Number.NaN;
        continue;
      }

      let ch = highlight ? "~" : "·";
      if (Number.isFinite(prevSx) && Number.isFinite(prevSy)) {
        const dx = p.sx - prevSx;
        const dy = p.sy - prevSy;
        if (Math.hypot(dx, dy) > 0.05) {
          const slope = dy / (Math.abs(dx) < 0.01 ? 0.01 : dx);
          if (Math.abs(dx) < Math.abs(dy) * 0.4) {
            ch = highlight ? "|" : ":";
          } else if (Math.abs(dy) < Math.abs(dx) * 0.35) {
            ch = highlight ? "-" : "·";
          } else if (slope < 0) {
            ch = highlight ? "/" : "·";
          } else {
            ch = highlight ? "\\" : "·";
          }
        }
      }

      const col = this.fogColor(scaleRgb(rgb, highlight ? 1.15 : 0.72), p.depth);
      this.putCell(p.sx, p.sy, p.depth + 0.05, ch, col, highlight);
      prevSx = p.sx;
      prevSy = p.sy;
    }

    if (opts.label) {
      const apex: Vec3 = [
        0.25 * a[0] + 0.5 * mid[0] + 0.25 * b[0],
        0.25 * a[1] + 0.5 * mid[1] + 0.25 * b[1],
        0.25 * a[2] + 0.5 * mid[2] + 0.25 * b[2],
      ];
      this.drawLabel(
        apex,
        opts.label,
        opts.labelRgb ?? rgb,
        opts.labelPriority ?? (highlight ? 55 : 15),
        highlight,
      );
    }
  }

  /**
   * Booldeck-style tilted rounded 3D card with Bayer-shaded surface, bevel border,
   * and crisp projected text lines.
   */
  drawCard(face: CardFace, pose: CardPose, surface: CardSurface): void {
    const yaw = pose.yaw ?? 0;
    const pitch = pose.pitch ?? 0;
    const roll = pose.roll ?? 0;

    // Orthonormal local card axes (right U, up V, normal N).
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    const cr = Math.cos(roll);
    const sr = Math.sin(roll);

    // Roll -> Pitch -> Yaw rotation matrix columns.
    const u: Vec3 = [cy * cr + sy * sp * sr, cp * sr, -sy * cr + cy * sp * sr];
    const v: Vec3 = [-cy * sr + sy * sp * cr, cp * cr, sy * sr + cy * sp * cr];
    const n: Vec3 = normalize3([sy * cp, -sp, cy * cp]);

    const hw = pose.width * 0.5;
    const hh = pose.height * 0.5;
    const cornerR = clamp(surface.cornerRadius ?? 0.14, 0, Math.min(hw, hh) * 0.45);

    // Project 4 corners to find screen-space bounds.
    const corners: Vec3[] = [
      [
        pose.center[0] - u[0] * hw - v[0] * hh,
        pose.center[1] - u[1] * hw - v[1] * hh,
        pose.center[2] - u[2] * hw - v[2] * hh,
      ],
      [
        pose.center[0] + u[0] * hw - v[0] * hh,
        pose.center[1] + u[1] * hw - v[1] * hh,
        pose.center[2] + u[2] * hw - v[2] * hh,
      ],
      [
        pose.center[0] + u[0] * hw + v[0] * hh,
        pose.center[1] + u[1] * hw + v[1] * hh,
        pose.center[2] + u[2] * hw + v[2] * hh,
      ],
      [
        pose.center[0] - u[0] * hw + v[0] * hh,
        pose.center[1] - u[1] * hw + v[1] * hh,
        pose.center[2] - u[2] * hw + v[2] * hh,
      ],
    ];

    const projCorners = corners.map((c) => this.project(c));
    if (projCorners.some((p) => p === null)) {
      return;
    }
    const pts = projCorners as ProjectedPoint[];
    const minX = Math.max(0, Math.floor(Math.min(...pts.map((p) => p.sx)) - 1));
    const maxX = Math.min(this.width - 1, Math.ceil(Math.max(...pts.map((p) => p.sx)) + 1));
    const minY = Math.max(0, Math.floor(Math.min(...pts.map((p) => p.sy)) - 1));
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(...pts.map((p) => p.sy)) + 1));
    const cardCenterProj = this.project(pose.center);
    if (!cardCenterProj) {
      return;
    }

    const ndotl = Math.abs(n[0] * KEY_LIGHT[0] + n[1] * KEY_LIGHT[1] + n[2] * KEY_LIGHT[2]);
    const faceLight = AMBIENT + (1 - AMBIENT) * ndotl;

    // Sample card surface in local UV space using inverse-projected plane intersection per cell.
    // Because camera is at (0, 0, camDist) in view space, transform center/u/v/n to view space once.
    const toView = (p: Vec3, translate: boolean): Vec3 => {
      const rx = translate ? p[0] - this.camera.target[0] : p[0];
      const ry = translate ? p[1] - this.camera.target[1] : p[1];
      const rz = translate ? p[2] - this.camera.target[2] : p[2];
      const x1 = rx * this.cosYaw - rz * this.sinYaw;
      const z1 = rx * this.sinYaw + rz * this.cosYaw;
      const y2 = ry * this.cosPitch - z1 * this.sinPitch;
      const z2 = ry * this.sinPitch + z1 * this.cosPitch;
      return [x1, y2, z2];
    };

    const cV = toView(pose.center, true);
    const uV = toView(u, false);
    const vV = toView(v, false);
    const nV = normalize3(toView(n, false));
    const eyeV: Vec3 = [0, 0, this.camDist];
    const diffEC: Vec3 = [cV[0] - eyeV[0], cV[1] - eyeV[1], cV[2] - eyeV[2]];
    const numer = diffEC[0] * nV[0] + diffEC[1] * nV[1] + diffEC[2] * nV[2];

    const accentRgb = face.accentRgb ?? surface.borderRgb;
    const mutedRgb = surface.mutedRgb ?? mixRgb(surface.textRgb, surface.baseRgb, 0.45);

    // First pass: intersect rays with the 3D card plane to discover exact per-row cell spans.
    const rowBounds = new Map<number, { left: number; right: number; minDepth: number }>();
    let drawnMinX = this.width;
    let drawnMaxX = -1;
    let drawnMinY = this.height;
    let drawnMaxY = -1;
    let minHitDepth = Number.POSITIVE_INFINITY;

    for (let cy = minY; cy <= maxY; cy += 1) {
      for (let cx = minX; cx <= maxX; cx += 1) {
        const rayX = (cx + 0.5 - this.width * 0.5) / (this.projScale * ASPECT);
        const rayY = -(cy + 0.5 - this.height * 0.5) / this.projScale;
        const rayZ = -1;
        const denom = rayX * nV[0] + rayY * nV[1] + rayZ * nV[2];
        if (Math.abs(denom) < 1e-6) {
          continue;
        }
        const t = numer / denom;
        if (t <= 0.25) {
          continue;
        }
        const hx = eyeV[0] + rayX * t - cV[0];
        const hy = eyeV[1] + rayY * t - cV[1];
        const hz = eyeV[2] + rayZ * t - cV[2];

        const lu = hx * uV[0] + hy * uV[1] + hz * uV[2];
        const lv = hx * vV[0] + hy * vV[1] + hz * vV[2];

        const qx = Math.abs(lu) - (hw - cornerR);
        const qy = Math.abs(lv) - (hh - cornerR);
        const sdf =
          Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - cornerR;
        if (sdf > 0) {
          continue;
        }

        const depth = Math.max(0.26, t - 0.35);
        minHitDepth = Math.min(minHitDepth, depth);
        drawnMinX = Math.min(drawnMinX, cx);
        drawnMaxX = Math.max(drawnMaxX, cx);
        drawnMinY = Math.min(drawnMinY, cy);
        drawnMaxY = Math.max(drawnMaxY, cy);
        const existing = rowBounds.get(cy);
        if (!existing) {
          rowBounds.set(cy, { left: cx, right: cx, minDepth: depth });
        } else {
          existing.left = Math.min(existing.left, cx);
          existing.right = Math.max(existing.right, cx);
          existing.minDepth = Math.min(existing.minDepth, depth);
        }
      }
    }

    if (rowBounds.size < 3 || drawnMaxX - drawnMinX < 6) {
      return;
    }

    // Second pass: draw crisp 1-cell rounded bevel borders & opaque shaded interior.
    const cardDepth = Math.max(0.26, minHitDepth);
    const borderRgbLit = scaleRgb(surface.borderRgb, clamp(faceLight + 0.2, 0.5, 1.3));
    const accentRgbLit = scaleRgb(accentRgb, clamp(faceLight + 0.25, 0.6, 1.35));
    const fillRgb = scaleRgb(surface.baseRgb, clamp(0.75 + faceLight * 0.35, 0.4, 1.15));

    for (let cy = drawnMinY; cy <= drawnMaxY; cy += 1) {
      const span = rowBounds.get(cy);
      if (!span) {
        continue;
      }
      const isTop = cy === drawnMinY;
      const isBottom = cy === drawnMaxY;
      const vNorm = (cy - drawnMinY) / Math.max(1, drawnMaxY - drawnMinY);
      for (let cx = span.left; cx <= span.right; cx += 1) {
        const isLeft = cx === span.left;
        const isRight = cx === span.right;
        if (isTop || isBottom || isLeft || isRight) {
          let ch = "─";
          if (isTop && isLeft) {
            ch = "╭";
          } else if (isTop && isRight) {
            ch = "╮";
          } else if (isBottom && isLeft) {
            ch = "╰";
          } else if (isBottom && isRight) {
            ch = "╯";
          } else if (isLeft || isRight) {
            ch = "│";
          }
          this.putCell(cx, cy, cardDepth, ch, isTop ? accentRgbLit : borderRgbLit, isTop);
        } else {
          const uNorm = (cx - span.left) / Math.max(1, span.right - span.left);
          const grad = 0.05 + 0.09 * (1 - vNorm) + 0.04 * (1 - Math.abs(uNorm - 0.5) * 2);
          const shade = clamp(grad * faceLight, 0, 0.18);
          const ch = shade > 0.14 && bayerThreshold(cx, cy) < shade ? "·" : " ";
          this.putCell(cx, cy, cardDepth, ch, fillRgb, false);
        }
      }
    }

    // Register exact drawn card bounds as a label occluder so background 3D labels never bleed.
    this.occluders.push({
      minX: drawnMinX,
      maxX: drawnMaxX,
      minY: drawnMinY,
      maxY: drawnMaxY,
      depth: cardDepth,
    });

    // Write crisp text strictly inside each row's interior span so borders remain untouched.
    const innerTop = drawnMinY + 1;
    const innerBottom = drawnMaxY - 1;
    const innerH = innerBottom - innerTop + 1;
    const sampleSpan = rowBounds.get(Math.floor((innerTop + innerBottom) * 0.5));
    const innerW = sampleSpan ? sampleSpan.right - sampleSpan.left - 3 : 0;
    if (innerW < 8 || innerH < 2) {
      return;
    }

    const textDepth = Math.max(0.24, cardDepth - 0.04);
    const writeCardRow = (rowIdx: number, text: string, rgb: Rgb, bold = false) => {
      const y = innerTop + rowIdx;
      if (y > innerBottom || y < 0 || y >= this.height) {
        return;
      }
      const span = rowBounds.get(y);
      if (!span) {
        return;
      }
      const rowLeft = span.left + 2;
      const rowRight = span.right - 2;
      const rowW = rowRight - rowLeft + 1;
      if (rowW < 4) {
        return;
      }
      const clean = sanitizeCellText(text);
      const clipped = clean.length > rowW ? `${clean.slice(0, Math.max(1, rowW - 3))}...` : clean;
      for (let i = 0; i < rowW; i += 1) {
        const ch = i < clipped.length ? clipped[i] : " ";
        this.putCell(rowLeft + i, y, textDepth, ch, rgb, bold && i < clipped.length);
      }
    };

    let row = 0;
    const titleStr = face.badge ? `${face.title}  [${face.badge}]` : face.title;
    writeCardRow(row++, titleStr, accentRgb, true);
    if (face.subtitle && row <= innerBottom - innerTop) {
      writeCardRow(row++, face.subtitle, mutedRgb, false);
    }
    if (row <= innerBottom - innerTop) {
      writeCardRow(row++, "─".repeat(Math.min(innerW, 60)), surface.borderRgb, false);
    }

    const footerReserve = face.footer ? 2 : 0;
    const maxBodyRow = Math.max(row, innerH - footerReserve);
    for (const line of face.lines) {
      if (row >= maxBodyRow) {
        break;
      }
      writeCardRow(row++, line, surface.textRgb, false);
    }

    if (face.footer && innerH >= 3) {
      writeCardRow(innerH - 1, face.footer, mutedRgb, false);
    }
  }

  /**
   * Stationary integer-locked inspection card with an animated perimeter specular
   * rim shimmer, 1-cell Bayer-dithered drop shadow, opaque interior, and occluder isolation.
   *
   * Light travels smoothly along the border while every border glyph and text cell
   * remains 100% stationary across frames.
   */
  drawStaticCard(
    face: CardFace,
    rect: StaticCardRect,
    surface: CardSurface,
    shimmerPhase = 0,
  ): void {
    const left = clamp(Math.floor(rect.left), 0, Math.max(0, this.width - 1));
    const top = clamp(Math.floor(rect.top), 0, Math.max(0, this.height - 1));
    const right = clamp(left + Math.floor(rect.width) - 1, left, this.width - 1);
    const bottom = clamp(top + Math.floor(rect.height) - 1, top, this.height - 1);
    const cardW = right - left + 1;
    const cardH = bottom - top + 1;
    if (cardW < 8 || cardH < 5) {
      return;
    }

    const cardDepth = 0.22;
    const shadowDepth = 0.24;
    const textDepth = 0.2;
    const accentRgb = face.accentRgb ?? surface.borderRgb;
    const mutedRgb = surface.mutedRgb ?? mixRgb(surface.textRgb, surface.baseRgb, 0.45);
    const shadowRgb = this.dark
      ? scaleRgb(surface.borderRgb, 0.3)
      : mixRgb(this.bgRgb, surface.borderRgb, 0.36);

    // 1-cell Bayer-dithered drop shadow along right + 1 and bottom + 1.
    const shadowRight = right + 1;
    if (shadowRight < this.width) {
      const syEnd = Math.min(this.height - 1, bottom + 1);
      for (let cy = top + 1; cy <= syEnd; cy += 1) {
        const ch = bayerThreshold(shadowRight, cy) < 0.5 ? "·" : " ";
        this.putCell(shadowRight, cy, shadowDepth, ch, shadowRgb, false);
      }
    }
    const shadowBottom = bottom + 1;
    if (shadowBottom < this.height) {
      const sxEnd = Math.min(this.width - 1, right + 1);
      for (let cx = left + 1; cx <= sxEnd; cx += 1) {
        const ch = bayerThreshold(cx, shadowBottom) < 0.5 ? "·" : " ";
        this.putCell(cx, shadowBottom, shadowDepth, ch, shadowRgb, false);
      }
    }

    // Perimeter rim shimmer and opaque interior fill.
    const perimeter = Math.max(1, 2 * (cardW - 1) + 2 * (cardH - 1));
    const waveAngle = shimmerPhase * 1.35;
    const specTarget: Rgb = this.dark ? [255, 255, 255] : scaleRgb(accentRgb, 0.55);

    for (let cy = top; cy <= bottom; cy += 1) {
      const isTop = cy === top;
      const isBottom = cy === bottom;
      for (let cx = left; cx <= right; cx += 1) {
        const isLeft = cx === left;
        const isRight = cx === right;
        if (isTop || isBottom || isLeft || isRight) {
          let ch = "─";
          let dist = 0;
          if (isTop && isLeft) {
            ch = "╭";
            dist = 0;
          } else if (isTop && isRight) {
            ch = "╮";
            dist = cardW - 1;
          } else if (isBottom && isLeft) {
            ch = "╰";
            dist = 2 * (cardW - 1) + (cardH - 1);
          } else if (isBottom && isRight) {
            ch = "╯";
            dist = cardW - 1 + (cardH - 1);
          } else if (isTop) {
            ch = "─";
            dist = cx - left;
          } else if (isRight) {
            ch = "│";
            dist = cardW - 1 + (cy - top);
          } else if (isBottom) {
            ch = "─";
            dist = cardW - 1 + (cardH - 1) + (right - cx);
          } else {
            ch = "│";
            dist = 2 * (cardW - 1) + (cardH - 1) + (bottom - cy);
          }

          const theta = (dist / perimeter) * Math.PI * 2;
          const primaryWave = Math.max(0, Math.cos(theta - waveAngle)) ** 6;
          const counterWave = Math.max(0, Math.cos(theta - waveAngle + Math.PI)) ** 4 * 0.35;
          const isCorner = (isTop || isBottom) && (isLeft || isRight);
          const sheen = clamp(
            primaryWave * 0.85 + counterWave + (isTop ? 0.22 : 0) + (isCorner ? 0.16 : 0),
            0,
            1,
          );

          const baseRim = mixRgb(
            surface.borderRgb,
            accentRgb,
            isTop ? 0.68 : isCorner ? 0.38 : 0.2,
          );
          const litRim = scaleRgb(baseRim, 0.78 + sheen * 0.5);
          const specMix = clamp(primaryWave * 0.75 + (isTop && isCorner ? 0.18 : 0), 0, 0.82);
          const finalRim = specMix > 0.02 ? mixRgb(litRim, specTarget, specMix) : litRim;
          // Keep box-drawing border strokes unbolded so rounded glyphs stay uniform across all terminal fonts.
          this.putCell(cx, cy, cardDepth, ch, finalRim, false);
        } else {
          this.putCell(cx, cy, cardDepth, " ", surface.baseRgb, false);
        }
      }
    }

    // Register exact card + shadow footprint as an occluder so zero 3D labels bleed through.
    this.occluders.push({
      minX: left,
      maxX: Math.min(this.width - 1, right + 1),
      minY: top,
      maxY: Math.min(this.height - 1, bottom + 1),
      depth: cardDepth,
    });

    // Write stationary text strictly inside the interior rectangle.
    const innerTop = top + 1;
    const innerBottom = bottom - 1;
    const innerH = innerBottom - innerTop + 1;
    const rowLeft = left + 2;
    const rowRight = right - 2;
    const rowW = rowRight - rowLeft + 1;
    if (rowW < 4 || innerH < 2) {
      return;
    }

    const writeCardRow = (rowIdx: number, text: string, rgb: Rgb, bold = false) => {
      const y = innerTop + rowIdx;
      if (y > innerBottom || y < 0 || y >= this.height) {
        return;
      }
      const clean = sanitizeCellText(text);
      const clipped = clean.length > rowW ? `${clean.slice(0, Math.max(1, rowW - 3))}...` : clean;
      for (let i = 0; i < rowW; i += 1) {
        const ch = i < clipped.length ? clipped[i] : " ";
        this.putCell(rowLeft + i, y, textDepth, ch, rgb, bold && i < clipped.length);
      }
    };

    let row = 0;
    const cleanTitle = sanitizeCellText(face.title);
    if (face.badge) {
      const badgeStr = `[${sanitizeCellText(face.badge)}]`;
      if (rowW >= badgeStr.length + 6) {
        const maxTitleW = rowW - badgeStr.length - 2;
        const clippedTitle =
          cleanTitle.length > maxTitleW
            ? `${cleanTitle.slice(0, Math.max(1, maxTitleW - 3))}...`
            : cleanTitle;
        const gap = Math.max(2, rowW - clippedTitle.length - badgeStr.length);
        writeCardRow(row++, `${clippedTitle}${" ".repeat(gap)}${badgeStr}`, accentRgb, true);
      } else {
        writeCardRow(row++, `${cleanTitle}  ${badgeStr}`, accentRgb, true);
      }
    } else {
      writeCardRow(row++, cleanTitle, accentRgb, true);
    }

    if (face.subtitle && row < innerH) {
      writeCardRow(row++, face.subtitle, mutedRgb, false);
    }
    if (row < innerH) {
      writeCardRow(row++, "─".repeat(rowW), surface.borderRgb, false);
    }

    const footerReserve = face.footer ? 2 : 0;
    const maxBodyRow = Math.max(row, innerH - footerReserve);
    for (const line of face.lines) {
      if (row >= maxBodyRow) {
        break;
      }
      writeCardRow(row++, line, surface.textRgb, false);
    }

    if (face.footer && innerH >= 3) {
      writeCardRow(innerH - 1, face.footer, mutedRgb, false);
    }
  }

  /**
   * Queue a screen-space label anchored at a 3D world point; resolved with collision checks.
   */
  drawLabel(pos: Vec3, text: string, rgb: Rgb, priority = 10, bold = false): void {
    const clean = sanitizeCellText(text).trim();
    if (!clean) {
      return;
    }
    const proj = this.project(pos);
    if (!proj) {
      return;
    }
    const sx = Math.round(proj.sx - clean.length * 0.5);
    const sy = Math.round(proj.sy);
    if (sy < 0 || sy >= this.height) {
      return;
    }
    this.labels.push({
      sx,
      sy,
      depth: proj.depth,
      text: clean,
      rgb: this.fogColor(rgb, proj.depth * 0.7),
      priority,
      bold,
    });
  }

  /**
   * Queue a screen-space label directly at screen coordinates `(sx, sy)`.
   */
  drawScreenLabel(
    sx: number,
    sy: number,
    depth: number,
    text: string,
    rgb: Rgb,
    priority = 10,
    bold = false,
  ): void {
    const clean = sanitizeCellText(text).trim();
    if (!clean) {
      return;
    }
    const row = Math.round(sy);
    if (row < 0 || row >= this.height) {
      return;
    }
    this.labels.push({
      sx: Math.round(sx - clean.length * 0.5),
      sy: row,
      depth,
      text: clean,
      rgb,
      priority,
      bold,
    });
  }

  private flushLabels(): void {
    if (this.labels.length === 0) {
      return;
    }
    const sorted = [...this.labels].sort((a, b) => {
      if (b.priority !== a.priority) {
        return b.priority - a.priority;
      }
      return a.depth - b.depth;
    });

    const occupied = new Map<number, Array<[number, number]>>();
    for (const label of sorted) {
      const maxLen = Math.max(4, Math.min(label.text.length, this.width - 2));
      const text = label.text.length > maxLen ? `${label.text.slice(0, maxLen - 2)}..` : label.text;
      const startX = clamp(label.sx, 1, Math.max(1, this.width - text.length - 1));
      const endX = startX + text.length - 1;
      const row = label.sy;
      if (row < 0 || row >= this.height) {
        continue;
      }

      let occluded = false;
      for (const occ of this.occluders) {
        if (
          label.depth > occ.depth &&
          row >= occ.minY &&
          row <= occ.maxY &&
          endX >= occ.minX &&
          startX <= occ.maxX
        ) {
          occluded = true;
          break;
        }
      }
      if (occluded) {
        continue;
      }

      const spans = occupied.get(row) ?? [];
      let collides = false;
      for (const [ox0, ox1] of spans) {
        if (startX <= ox1 + 1 && endX >= ox0 - 1) {
          collides = true;
          break;
        }
      }
      if (collides) {
        continue;
      }
      spans.push([startX, endX]);
      occupied.set(row, spans);

      for (let i = 0; i < text.length; i += 1) {
        const x = startX + i;
        if (x >= 0 && x < this.width) {
          const idx = row * this.width + x;
          this.zbuf[idx] = -1;
          this.chars[idx] = text[i];
          this.r[idx] = label.rgb[0];
          this.g[idx] = label.rgb[1];
          this.b[idx] = label.rgb[2];
          this.boldBuf[idx] = label.bold ? 1 : 0;
          this.styled[idx] = 1;
        }
      }
    }
    this.labels.length = 0;
  }

  /**
   * Emit `height` lines, each strictly `width` visible cells with clean SGR resets.
   */
  toLines(): string[] {
    this.flushLabels();
    const lines: string[] = new Array(this.height);
    const plain = this.colorDepth === "plain";

    for (let y = 0; y < this.height; y += 1) {
      const rowOffset = y * this.width;
      if (plain) {
        let row = "";
        for (let x = 0; x < this.width; x += 1) {
          row += this.chars[rowOffset + x];
        }
        lines[y] = row;
        continue;
      }

      let row = "";
      let activeKey = "";
      let activeBold = false;
      let hasAnyStyle = false;

      for (let x = 0; x < this.width; x += 1) {
        const idx = rowOffset + x;
        const ch = this.chars[idx];
        const isStyled = this.styled[idx] === 1 && ch !== " ";
        if (!isStyled) {
          if (activeKey !== "") {
            row += "\x1b[0m";
            activeKey = "";
            activeBold = false;
          }
          row += " ";
          continue;
        }
        const cr = this.r[idx];
        const cg = this.g[idx];
        const cb = this.b[idx];
        const bold = this.boldBuf[idx] === 1;
        const key = `${cr},${cg},${cb},${bold ? 1 : 0}`;
        if (key !== activeKey) {
          if (activeBold && !bold) {
            // Reset only when leaving bold so adjacent non-bold colors emit fg SGR alone.
            row += "\x1b[0m";
            row += formatFgSgr([cr, cg, cb], this.colorDepth, false);
          } else if (activeBold && bold) {
            row += formatFgSgr([cr, cg, cb], this.colorDepth, false);
          } else {
            row += formatFgSgr([cr, cg, cb], this.colorDepth, bold);
          }
          activeKey = key;
          activeBold = bold;
          hasAnyStyle = true;
        }
        row += ch;
      }

      if (activeKey !== "" || (hasAnyStyle && !row.endsWith("\x1b[0m"))) {
        row += "\x1b[0m";
      }
      lines[y] = row;
    }

    return lines;
  }
}
