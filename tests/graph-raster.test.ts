import { describe, it } from "bun:test";
import { strict as assert } from "node:assert";
import {
  type Camera3D,
  GraphFramebuffer,
  INK_RAMP,
  bayerThreshold,
  ditherInk,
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

describe("graph-raster 3D Bayer framebuffer", () => {
  it("computes 4x4 Bayer thresholds in (0, 1) and dithers across INK_RAMP", () => {
    const seen = new Set<number>();
    for (let y = 0; y < 4; y += 1) {
      for (let x = 0; x < 4; x += 1) {
        const t = bayerThreshold(x, y);
        assert.ok(t > 0 && t < 1, `threshold out of range: ${t}`);
        seen.add(t);
      }
    }
    assert.equal(seen.size, 16);
    assert.equal(ditherInk(0, 0, 0), INK_RAMP[0]);
    assert.equal(ditherInk(1, 0, 0), INK_RAMP[INK_RAMP.length - 1]);

    // Mid-tone dithers across multiple adjacent glyphs over a 4x4 tile.
    const midGlyphs = new Set<string>();
    for (let y = 0; y < 4; y += 1) {
      for (let x = 0; x < 4; x += 1) {
        midGlyphs.add(ditherInk(0.52, x, y));
      }
    }
    assert.ok(midGlyphs.size >= 2);
  });

  it("projects orbs, rings, arcs, cards, and collision-checked labels with strict width and ANSI resets", () => {
    for (const [width, height] of [
      [32, 12],
      [80, 24],
      [132, 38],
    ] as const) {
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
      // Two overlapping labels at the same coordinate: higher priority must win.
      fb.drawScreenLabel(width * 0.5, 1, 1.0, "LOW_PRIORITY_LABEL", [180, 180, 180], 5, false);
      fb.drawScreenLabel(width * 0.5, 1, 1.0, "HIGH_PRIORITY", [255, 255, 255], 95, true);

      const lines = fb.toLines();
      assert.equal(lines.length, height);
      for (const line of lines) {
        assert.equal(
          visibleWidth(line),
          width,
          `row width mismatch for ${width}x${height}: got ${visibleWidth(line)}`,
        );
        if (line.includes("\x1b[")) {
          assert.ok(line.endsWith("\x1b[0m"), "styled row must end with SGR reset");
        }
      }

      const plainAll = lines.map(stripAnsi).join("\n");
      assert.ok(plainAll.includes("HIGH_PRIORITY"));
      assert.ok(!plainAll.includes("LOW_PRIORITY_LABEL"));
      assert.ok(plainAll.includes("corvus"));
    }
  });

  it("supports truecolor, 256-color, 16-color, and plain ASCII fallback based on theme.depth", () => {
    assert.equal(resolveColorDepth(undefined), "truecolor");
    assert.equal(resolveColorDepth({ depth: "256" }), "256");
    assert.equal(resolveColorDepth({ depth: "16" }), "16");
    assert.equal(resolveColorDepth({ depth: "plain" }), "plain");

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
    assert.ok(tc.includes("\x1b[38;2;") || tc.includes("\x1b[1;38;2;"));

    const c256 = renderWith("256");
    assert.ok(c256.includes("\x1b[38;5;") || c256.includes("\x1b[1;38;5;"));
    assert.ok(!c256.includes("38;2;"));

    const plain = renderWith("plain");
    assert.ok(!plain.includes("\x1b["), "plain mode must emit zero ANSI escapes");
    assert.ok(/[.,:;\-~=+*#%@]/.test(plain), "plain mode still renders Bayer ASCII shading");
  });

  it("respects Z-buffer occlusion so nearer orbs overwrite farther ones", () => {
    const fb = new GraphFramebuffer({
      width: 40,
      height: 14,
      camera: makeCamera({ pitch: 0, distance: 6 }),
      theme: { depth: "truecolor", dark: true },
    });
    // Far orb at z = -1 (red), near orb directly in front at z = +2 (green).
    fb.drawOrb([0, 0, -1], 0.55, [250, 40, 40], 0.4);
    fb.drawOrb([0, 0, 2], 0.55, [40, 250, 80], 0.4);
    const centerLine = fb.toLines()[7];
    // Near green orb should dominate the center row instead of being overwritten by red.
    assert.ok(centerLine.includes("\x1b["));
    assert.ok(!centerLine.includes(";250;40;40m"));
  });
});
