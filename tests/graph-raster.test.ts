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

  it("keeps drawStaticCard border and text positions 100% invariant across shimmerPhase while occluding background labels", () => {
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
      // Background label inside card rect at depth > 0.25 must be occluded.
      fb.drawScreenLabel(36, 10, 2.5, "SHOULD_BE_OCCLUDED", [255, 100, 100], 99, true);
      // Label outside card rect remains visible.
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
      assert.equal(lines.length, 20);
      for (const line of lines) {
        assert.equal(visibleWidth(line), 72);
        if (line.includes("\x1b[")) {
          assert.ok(line.endsWith("\x1b[0m"));
        }
      }
      const plain = lines.map(stripAnsi).join("\n");
      assert.ok(plain.includes("╭"));
      assert.ok(plain.includes("╯"));
      assert.ok(plain.includes("corvus-long-entity-title"));
      assert.ok(plain.includes("[ENTITY]"));
      assert.ok(plain.includes("OUTSIDE_VISIBLE"));
      assert.ok(!plain.includes("SHOULD_BE_OCCLUDED"));

      plainFrames.push(plain);
      rawFrames.push(lines.join("\n"));
    }

    // Every character cell across the entire frame is stationary across shimmer phases.
    for (let i = 1; i < plainFrames.length; i += 1) {
      assert.equal(plainFrames[i], plainFrames[0]);
    }
    // Perimeter shimmer changes the ANSI color sequence on the border.
    assert.notEqual(rawFrames[0], rawFrames[2]);
  });

  it("renders drawCosmicBackdrop with jittered + starfield, distant galaxies, and drawStipplePoint invariants", () => {
    for (const dark of [true, false]) {
      for (const [width, height] of [
        [68, 20],
        [116, 32],
      ] as const) {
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
        assert.equal(lines.length, height);
        for (const line of lines) {
          assert.equal(visibleWidth(line), width);
          if (line.includes("\x1b[")) {
            assert.ok(line.endsWith("\x1b[0m"));
          }
        }
        const plainRows = lines.map(stripAnsi);
        const plain = plainRows.join("\n");
        assert.ok(plain.includes("+"), "cosmic backdrop should emit + stars");
        assert.ok(
          /[·.,:+*]/.test(plain),
          "cosmic backdrop should emit starfield and galaxy stipple",
        );
        assert.ok(/[·◦]/.test(plain), "stipple points should emit orbital markers");

        // Verify `+` stars are randomly jittered rather than locked to a rigid grid.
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
        assert.ok(
          modX.size >= 3,
          `expected randomly offset + stars in X, got ${modX.size} mod buckets`,
        );
        assert.ok(
          modY.size >= 3,
          `expected randomly offset + stars in Y, got ${modY.size} mod buckets`,
        );
      }
    }
  });

  it("emits diffed SGR without redundant resets between adjacent non-bold colors, resetting cleanly when leaving bold", () => {
    const fb = new GraphFramebuffer({
      width: 20,
      height: 6,
      camera: makeCamera(),
      theme: { depth: "truecolor", dark: true },
    });
    // Row 2: three adjacent non-bold colored cells (no intermediate \x1b[0m allowed).
    fb.putCell(2, 2, 1, "a", [200, 40, 40], false);
    fb.putCell(3, 2, 1, "b", [40, 200, 40], false);
    fb.putCell(4, 2, 1, "c", [40, 40, 200], false);

    // Row 3: bold cell followed immediately by non-bold cell (must emit \x1b[0m when leaving bold).
    fb.putCell(2, 3, 1, "X", [255, 255, 255], true);
    fb.putCell(3, 3, 1, "y", [120, 180, 240], false);

    const lines = fb.toLines();
    const row2 = lines[2];
    const row3 = lines[3];

    assert.equal(visibleWidth(row2), 20);
    assert.ok(row2.endsWith("\x1b[0m"));
    assert.ok(
      row2.includes("a\x1b[38;2;40;200;40mb\x1b[38;2;40;40;200mc"),
      `expected diffed SGR without intermediate reset, got: ${JSON.stringify(row2)}`,
    );

    assert.equal(visibleWidth(row3), 20);
    assert.ok(row3.endsWith("\x1b[0m"));
    assert.ok(
      row3.includes("\x1b[1;38;2;255;255;255mX\x1b[0m\x1b[38;2;120;180;240my"),
      `expected reset when leaving bold, got: ${JSON.stringify(row3)}`,
    );
  });
});
