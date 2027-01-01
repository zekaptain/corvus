import { describe, expect, test } from "bun:test";
import {
  type Camera3D,
  GraphFramebuffer,
  INK_RAMP,
  bayerThreshold,
  ditherInk,
  formatFgSgr,
  resolveColorDepth,
  stripAnsi,
  visibleWidth,
} from "../src/extension/graph-raster.ts";

function makeCamera(overrides: Partial<Camera3D> = {}): Camera3D {
  return {
    yaw: 0,
    pitch: 0.25,
    zoom: 1,
    distance: 7,
    target: [0, 0, 0],
    ...overrides,
  };
}

const ESC = "\x1b";
const TRUECOLOR_SGR_RE = new RegExp(`${ESC}\\[(?:1;)?38;2;(\\d+);(\\d+);(\\d+)m`, "g");
const ANSI_256_SGR_RE = new RegExp(`${ESC}\\[(?:1;)?38;5;`);
const ANSI_16_SGR_RE = new RegExp(`${ESC}\\[(?:1;)?(?:3[0-7]|9[0-7])m`);

function extractRgbTriplets(line: string): Array<[number, number, number]> {
  return [...line.matchAll(TRUECOLOR_SGR_RE)].map((m) => [
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
  ]);
}

describe("graph-raster", () => {
  describe("Bayer dithering", () => {
    test("computes 16 distinct 4x4 thresholds in (0, 1) and dithers across INK_RAMP", () => {
      const seen = new Set<number>();
      for (let y = 0; y < 4; y += 1) {
        for (let x = 0; x < 4; x += 1) {
          const t = bayerThreshold(x, y);
          expect(t).toBeGreaterThan(0);
          expect(t).toBeLessThan(1);
          seen.add(t);
        }
      }
      expect(seen.size).toBe(16);
      expect(ditherInk(0, 0, 0)).toBe(INK_RAMP[0]);
      expect(ditherInk(1, 0, 0)).toBe(INK_RAMP[INK_RAMP.length - 1]);

      const midGlyphs = new Set<string>();
      for (let y = 0; y < 4; y += 1) {
        for (let x = 0; x < 4; x += 1) {
          midGlyphs.add(ditherInk(0.52, x, y));
        }
      }
      expect(midGlyphs.size).toBeGreaterThanOrEqual(2);
    });
  });

  describe("projection and compositing", () => {
    test("clamps row width and ANSI resets across viewport sizes", () => {
      for (const { width, height } of [
        { width: 32, height: 12 },
        { width: 80, height: 24 },
        { width: 132, height: 38 },
      ]) {
        const label = `${width}x${height}`;
        const fb = new GraphFramebuffer({
          width,
          height,
          camera: makeCamera(),
          theme: { depth: "truecolor", dark: true },
        });

        fb.drawStarfield(1.2, 24);
        fb.drawRing([0, 0, 0], 2.2, { tiltX: 0.15, dashed: true }, [90, 130, 160]);
        fb.drawOrb([0, 0, 0], 0.55, [84, 244, 142], 1.0);
        fb.drawOrb([1.8, 0.2, 0.6], 0.3, [120, 210, 250], 0.6);
        fb.drawArc([0, 0, 0], [1.8, 0.2, 0.6], 0.65, [110, 250, 172], {
          highlight: true,
          label: "queries",
        });
        fb.drawCard(
          {
            title: "corvus",
            subtitle: "SERVICE · 3 rels",
            badge: "ENTITY",
            lines: ["• (corvus) --[queries]--> (mem-bridge)", "  imp=0.85 conf=0.90"],
            footer: "Esc close",
            accentRgb: [84, 244, 142],
          },
          {
            center: [0, 0, 1.5],
            width: 2.8,
            height: 1.8,
            yaw: 0.08,
            pitch: -0.04,
            roll: 0.02,
          },
          {
            baseRgb: [20, 28, 44],
            borderRgb: [96, 146, 186],
            textRgb: [234, 242, 252],
          },
        );
        fb.drawScreenLabel(width * 0.5, 1, 1.0, "LOW_PRIORITY_LABEL", [180, 180, 180], 5, false);
        fb.drawScreenLabel(width * 0.5, 1, 1.0, "HIGH_PRIORITY", [255, 255, 255], 95, true);

        const lines = fb.toLines();
        expect(lines, label).toHaveLength(height);
        for (const line of lines) {
          expect(visibleWidth(line), label).toBe(width);
          if (line.includes("\x1b[")) {
            expect(line.endsWith("\x1b[0m"), label).toBe(true);
          }
        }

        const plainAll = lines.map(stripAnsi).join("\n");
        expect(plainAll, label).toContain("HIGH_PRIORITY");
        expect(plainAll, label).not.toContain("LOW_PRIORITY_LABEL");
        expect(plainAll, label).toContain("corvus");
      }
    });

    test("keeps nearer orb visible when a farther orb is drawn later", () => {
      const redOnly = new GraphFramebuffer({
        width: 40,
        height: 14,
        camera: makeCamera({ pitch: 0, distance: 6 }),
        theme: { depth: "truecolor", dark: true },
      });
      redOnly.drawOrb([0, 0, -1], 0.55, [250, 40, 40], 0.4);
      const redPixels = extractRgbTriplets(redOnly.toLines()[7]);
      expect(redPixels.length).toBeGreaterThan(0);
      expect(redPixels.some(([r, g]) => r > g * 1.5)).toBe(true);

      const occluded = new GraphFramebuffer({
        width: 40,
        height: 14,
        camera: makeCamera({ pitch: 0, distance: 6 }),
        theme: { depth: "truecolor", dark: true },
      });
      // Draw near green orb first, then far red orb second to prove Z-buffer rejects red.
      occluded.drawOrb([0, 0, 2], 0.55, [40, 250, 80], 0.4);
      occluded.drawOrb([0, 0, -1], 0.55, [250, 40, 40], 0.4);
      const occludedPixels = extractRgbTriplets(occluded.toLines()[7]);
      expect(occludedPixels.length).toBeGreaterThan(0);
      expect(occludedPixels.some(([r, g]) => g > r * 1.5)).toBe(true);
      expect(occludedPixels.some(([r, g]) => r > g * 1.5)).toBe(false);
    });

    test("keeps drawStaticCard stationary across shimmer phases and occludes background labels", () => {
      const phases = [0, 0.75, 1.9, 3.4];
      const plainFrames: string[] = [];
      const rawFrames: string[] = [];

      for (const phase of phases) {
        const fb = new GraphFramebuffer({
          width: 72,
          height: 20,
          camera: makeCamera(),
          theme: { depth: "truecolor", dark: true },
        });
        fb.drawOrb([0, 0, 0], 0.5, [84, 244, 142], 0.8);
        fb.drawScreenLabel(36, 10, 2.5, "SHOULD_BE_OCCLUDED", [255, 100, 100], 99, true);
        fb.drawScreenLabel(36, 1, 2.5, "OUTSIDE_VISIBLE", [200, 220, 240], 90, false);

        fb.drawStaticCard(
          {
            title: "corvus-long-entity-title",
            subtitle: "SERVICE · 4 rels",
            badge: "ENTITY",
            lines: [
              "Scope: corvus  |  Mentions: 4",
              "• (corvus) --[queries]--> (mem-bridge)",
              "  imp=0.90 conf=0.95",
            ],
            footer: "↑/↓ scroll · Esc close",
            accentRgb: [84, 244, 142],
          },
          { left: 10, top: 4, width: 52, height: 13 },
          {
            baseRgb: [20, 28, 44],
            borderRgb: [96, 146, 186],
            textRgb: [234, 242, 252],
            mutedRgb: [146, 166, 194],
          },
          phase,
        );

        const lines = fb.toLines();
        expect(lines).toHaveLength(20);
        for (const line of lines) {
          expect(visibleWidth(line)).toBe(72);
          if (line.includes("\x1b[")) {
            expect(line.endsWith("\x1b[0m")).toBe(true);
          }
        }
        const plain = lines.map(stripAnsi).join("\n");
        expect(plain).toContain("╭");
        expect(plain).toContain("╯");
        expect(plain).toContain("corvus-long-entity-title");
        expect(plain).toContain("[ENTITY]");
        expect(plain).toContain("OUTSIDE_VISIBLE");
        expect(plain).not.toContain("SHOULD_BE_OCCLUDED");

        plainFrames.push(plain);
        rawFrames.push(lines.join("\n"));
      }

      for (let i = 1; i < plainFrames.length; i += 1) {
        expect(plainFrames[i]).toBe(plainFrames[0]);
      }
      expect(rawFrames[0]).not.toBe(rawFrames[2]);
    });

    test("renders cosmic backdrop with jittered stars across themes and sizes", () => {
      for (const { dark, width, height } of [
        { dark: true, width: 68, height: 20 },
        { dark: true, width: 116, height: 32 },
        { dark: false, width: 68, height: 20 },
        { dark: false, width: 116, height: 32 },
      ]) {
        const label = `dark=${dark} ${width}x${height}`;
        const fb = new GraphFramebuffer({
          width,
          height,
          camera: makeCamera({ yaw: 0.4, pitch: 0.25 }),
          theme: { depth: "truecolor", dark },
        });
        fb.drawCosmicBackdrop(1.5, [84, 244, 142], [64, 212, 238]);
        fb.drawStipplePoint([1.5, 0.1, 1.2], [112, 194, 252], false);
        fb.drawStipplePoint([-1.8, -0.1, -1.4], [248, 194, 84], true);

        const lines = fb.toLines();
        expect(lines, label).toHaveLength(height);
        for (const line of lines) {
          expect(visibleWidth(line), label).toBe(width);
          if (line.includes("\x1b[")) {
            expect(line.endsWith("\x1b[0m"), label).toBe(true);
          }
        }
        const plainRows = lines.map(stripAnsi);
        const plain = plainRows.join("\n");
        expect(plain, label).toContain("+");
        expect(plain, label).toMatch(/[·.,:+*]/);
        expect(plain, label).toMatch(/[·◦]/);

        const modX = new Set<number>();
        const modY = new Set<number>();
        plainRows.forEach((row, y) => {
          for (let x = 0; x < row.length; x += 1) {
            if (row[x] === "+") {
              modX.add(x % 14);
              modY.add(y % 7);
            }
          }
        });
        expect(modX.size, label).toBeGreaterThanOrEqual(3);
        expect(modY.size, label).toBeGreaterThanOrEqual(3);
      }
    });
  });

  describe("color depth and SGR output", () => {
    test("resolves theme color depths accurately", () => {
      for (const { label, theme, expected } of [
        { label: "default", theme: undefined, expected: "truecolor" as const },
        { label: "256", theme: { depth: "256" }, expected: "256" as const },
        { label: "16", theme: { depth: "16" }, expected: "16" as const },
        { label: "plain", theme: { depth: "plain" }, expected: "plain" as const },
      ]) {
        expect(resolveColorDepth(theme), label).toBe(expected);
      }
    });

    test("renders truecolor, 256-color, 16-color, and plain ASCII fallback", () => {
      const renderWith = (depth: string): string => {
        const fb = new GraphFramebuffer({
          width: 40,
          height: 12,
          camera: makeCamera(),
          theme: { depth, dark: true },
        });
        fb.drawOrb([0, 0, 0], 0.6, [84, 244, 142], 0.9);
        return fb.toLines().join("\n");
      };

      const tc = renderWith("truecolor");
      expect(extractRgbTriplets(tc).length).toBeGreaterThan(0);

      const c256 = renderWith("256");
      expect(c256).toMatch(ANSI_256_SGR_RE);
      expect(c256).not.toContain("38;2;");

      const c16 = renderWith("16");
      expect(c16).toMatch(ANSI_16_SGR_RE);
      expect(c16).not.toContain("38;2;");
      expect(c16).not.toContain("38;5;");

      const plain = renderWith("plain");
      expect(plain).not.toContain("\x1b[");
      expect(plain).toMatch(/[.,:;\-~=+*#%@]/);
    });

    test("maps bright and dim RGB into ANSI-16 codes via formatFgSgr", () => {
      expect(formatFgSgr([220, 40, 40], "16", false)).toBe("\x1b[91m");
      expect(formatFgSgr([120, 30, 30], "16", false)).toBe("\x1b[31m");
      expect(formatFgSgr([40, 220, 40], "16", true)).toBe("\x1b[1;92m");
      expect(formatFgSgr([120, 120, 120], "plain", true)).toBe("");
    });

    test("diffs adjacent non-bold SGR and resets when leaving bold", () => {
      const fb = new GraphFramebuffer({
        width: 20,
        height: 6,
        camera: makeCamera(),
        theme: { depth: "truecolor", dark: true },
      });
      fb.putCell(2, 2, 1, "a", [200, 40, 40], false);
      fb.putCell(3, 2, 1, "b", [40, 200, 40], false);
      fb.putCell(4, 2, 1, "c", [40, 40, 200], false);

      fb.putCell(2, 3, 1, "X", [255, 255, 255], true);
      fb.putCell(3, 3, 1, "y", [120, 180, 240], false);

      const lines = fb.toLines();
      const row2 = lines[2];
      const row3 = lines[3];

      expect(visibleWidth(row2)).toBe(20);
      expect(row2.endsWith("\x1b[0m")).toBe(true);
      expect(row2).toContain("a\x1b[38;2;40;200;40mb\x1b[38;2;40;40;200mc");

      expect(visibleWidth(row3)).toBe(20);
      expect(row3.endsWith("\x1b[0m")).toBe(true);
      expect(row3).toContain("\x1b[1;38;2;255;255;255mX\x1b[0m\x1b[38;2;120;180;240my");
    });
  });
});
