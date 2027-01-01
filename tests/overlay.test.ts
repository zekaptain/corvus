import { describe, expect } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createRuntime } from "../src/extension/index.ts";
import type {
  OmpContext,
  OmpCustomOverlayOptions,
  OmpCustomOverlayTui,
  OmpCustomView,
  OmpCustomViewFactory,
  OmpTheme,
} from "../src/extension/omp.ts";
import {
  CORVUS_INSPECT_SHORTCUT,
  CORVUS_INSPECT_SHORTCUT_LABEL,
  CORVUS_STATUS_KEY,
  formatCorvusStatusBadge,
  formatOverlayDocumentText,
  openInjectionOverlay,
  resolveInspectionDocument,
  wrapTextLine,
} from "../src/extension/overlay.ts";
import { CORVUS_MEMORY_CUSTOM_TYPE, SessionStartInjector } from "../src/extension/session-start.ts";
import { FakePi, FakeSessionManager } from "./helpers/fake-omp.ts";
import { type CleanupRegistry, mustDefine, test } from "./helpers/fixtures.ts";
import { InMemoryBridge } from "./helpers/in-memory-bridge.ts";

interface OverlayHarness {
  options?: OmpCustomOverlayOptions;
  view: OmpCustomView;
  renderCount: () => number;
  isClosed: () => boolean;
  press: (data: string) => void;
  render: (width?: number) => string[];
  closePromise: Promise<boolean>;
}

function createFakeTheme(): OmpTheme {
  return {
    fg: (_color, text) => text,
    bold: (text) => text,
  };
}

function mountOverlay(
  cleanup: CleanupRegistry,
  ctxBase: Omit<OmpContext, "ui" | "hasUI">,
  injector: SessionStartInjector | null,
  opts: { rows?: number; disabledReason?: string } = {},
): OverlayHarness {
  let capturedView: OmpCustomView | undefined;
  let capturedOptions: OmpCustomOverlayOptions | undefined;
  let renderRequests = 0;
  let closed = false;

  const tui: OmpCustomOverlayTui = {
    requestRender: () => {
      renderRequests += 1;
    },
    size: () => ({ columns: 90, rows: opts.rows ?? 24 }),
  };

  const ctx: OmpContext = {
    ...ctxBase,
    hasUI: true,
    ui: {
      custom: <T>(factory: OmpCustomViewFactory<T>, options?: OmpCustomOverlayOptions) => {
        capturedOptions = options;
        return new Promise<T>((resolve) => {
          const done = (value: T) => {
            if (!closed) {
              closed = true;
              capturedView?.dispose?.();
              resolve(value);
            }
          };
          const view = factory(tui, createFakeTheme(), undefined, done);
          capturedView = view as OmpCustomView;
        });
      },
    },
  };

  const closePromise = openInjectionOverlay(ctx, injector, {
    disabledReason: opts.disabledReason,
  });
  const view = mustDefine(capturedView, "ctx.ui.custom view");

  const harness: OverlayHarness = {
    get options() {
      return capturedOptions;
    },
    view,
    renderCount: () => renderRequests,
    isClosed: () => closed,
    press: (data: string) => {
      view.handleInput?.(data);
    },
    render: (width = 76) => view.render(width),
    closePromise,
  };

  cleanup.add(async () => {
    if (!harness.isClosed()) {
      harness.press("\x1b");
      await harness.closePromise;
    }
  });
  return harness;
}

describe("injection inspection overlay", () => {
  describe("line wrapping", () => {
    test("wraps bulleted lines with continuation indent", () => {
      const line =
        "- [mem:12345678] (corvus/fact) Always run bun run ci before pushing any pull request to GitHub";
      const wrapped = wrapTextLine(line, 34);
      expect(wrapped.length).toBeGreaterThanOrEqual(3);
      for (const row of wrapped) {
        expect(row.length).toBeLessThanOrEqual(34);
      }
      expect(wrapped[1].startsWith("  ")).toBe(true);
    });

    test("hard-splits unbroken words to maxWidth", () => {
      const unbroken = wrapTextLine("a".repeat(80), 20);
      expect(unbroken).toHaveLength(4);
      for (const row of unbroken) {
        expect(row.length).toBeLessThanOrEqual(20);
      }
    });
  });

  describe("cache and branch reconstruction", () => {
    function makeCachingInjector() {
      const bridge = new InMemoryBridge({
        handlers: {
          session_context: () => ({
            ok: true,
            result: {
              degraded: false,
              retrieval_id: "ret-1",
              text: "# Active memories\n- [mem:aaaa1111] (corvus/fact) Keep display false",
              items: [{ memory_id: "aaaa1111-1111-4111-8111-111111111111" }],
              shown_count: 1,
              not_shown_count: 3,
              scopes: ["corvus", "stack:bun", "global"],
              detected_stacks: ["stack:bun"],
            },
          }),
          prompt_context: () => ({
            ok: true,
            result: {
              degraded: false,
              retrieval_id: "ret-2",
              text: "# Relevant memories\n- [mem:bbbb2222] (corvus/fact) Alt+Shift+M opens overlay",
              items: [{ memory_id: "bbbb2222-2222-4222-8222-222222222222", injected: true }],
              shown_count: 1,
              not_shown_count: 0,
            },
          }),
        },
      });
      return new SessionStartInjector(
        bridge,
        { enabled: true, maxChars: 2400, maxItems: 12, timeoutMs: 500 },
        () => undefined,
        {
          perTurnRecall: {
            enabled: true,
            maxChars: 900,
            maxItems: 4,
            timeoutMs: 500,
            minScore: 0.45,
          },
          clock: () => "2026-04-17T12:00:00.000Z",
        },
      );
    }

    test("caches Turn-1 and per-turn injections and resets on compaction", async () => {
      const injector = makeCachingInjector();
      const sm = new FakeSessionManager("sid-ov-cache");
      const ctx: OmpContext = { cwd: "/tmp/repos/corvus", sessionManager: sm };

      expect(injector.getLastInjection(ctx)).toBeNull();
      expect(formatCorvusStatusBadge(injector, ctx)).toBe(
        `corvus: ready · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
      );

      const t1 = await injector.handleBeforeAgentStart(ctx, { prompt: "hello" });
      expect(t1?.message.display).toBe(false);
      const snap1 = mustDefine(injector.getLastInjection(ctx), "Turn-1 snapshot");
      expect(snap1.source).toBe("live");
      expect(snap1.shownCount).toBe(1);
      expect(snap1.notShownCount).toBe(3);
      expect(snap1.retrievalId).toBe("ret-1");
      expect(snap1.scopes).toEqual(["corvus", "stack:bun", "global"]);
      expect(snap1.detectedStacks).toEqual(["stack:bun"]);
      expect(snap1.perTurnInjections).toHaveLength(0);
      expect(formatCorvusStatusBadge(injector, ctx)).toBe(
        `corvus: 1 mem · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
      );

      const t2 = await injector.handleBeforeAgentStart(ctx, {
        prompt: "how does the shortcut overlay work in corvus?",
      });
      expect(t2?.message.display).toBe(false);
      const snap2 = mustDefine(injector.getLastInjection(ctx), "Turn-2 snapshot");
      expect(snap2.perTurnInjections).toHaveLength(1);
      expect(snap2.perTurnInjections[0].shownCount).toBe(1);
      expect(snap2.perTurnInjections[0].retrievalId).toBe("ret-2");
      expect(snap2.perTurnInjections[0].content).toMatch(/Alt\+Shift\+M/);
      expect(formatCorvusStatusBadge(injector, ctx)).toBe(
        `corvus: 1+1 mems · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
      );

      sm.push({ type: "compaction", id: "cmp-1" });
      expect(injector.getLastInjection(ctx)).toBeNull();
      expect(formatCorvusStatusBadge(injector, ctx)).toBe(
        `corvus: ready · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
      );
    });

    test("reconstructs hidden entries after latest compaction on resume", () => {
      const injector = makeCachingInjector();
      const resumedSm = new FakeSessionManager("sid-resumed", {
        entries: [
          {
            type: "custom_message",
            id: "old-inj",
            customType: CORVUS_MEMORY_CUSTOM_TYPE,
            content: "STALE pre-compaction block",
          },
          { type: "compaction", id: "cmp-r1" },
          {
            type: "custom_message",
            id: "cur-inj",
            customType: CORVUS_MEMORY_CUSTOM_TYPE,
            content: "# Active memories\n- [mem:cccc3333] Resumed memory fact",
            timestamp: "2026-04-17T10:00:00.000Z",
          },
          {
            type: "custom_message",
            id: "cur-rec",
            customType: CORVUS_MEMORY_CUSTOM_TYPE,
            message: {
              role: "custom",
              content: "# Relevant memories\n- [mem:dddd4444] Resumed recall fact",
            },
            timestamp: "2026-04-17T10:05:00.000Z",
          },
        ],
      });
      const resumedCtx: OmpContext = { cwd: "/tmp/repos/corvus", sessionManager: resumedSm };
      const resumed = mustDefine(injector.getLastInjection(resumedCtx), "resumed snapshot");
      expect(resumed.source).toBe("branch");
      expect(resumed.shownCount).toBe(1);
      expect(resumed.content ?? "").toMatch(/Resumed memory fact/);
      expect(resumed.content?.includes("STALE")).toBe(false);
      expect(resumed.perTurnInjections).toHaveLength(1);
      expect(resumed.perTurnInjections[0].content).toMatch(/Resumed recall fact/);
      expect(formatCorvusStatusBadge(injector, resumedCtx)).toBe(
        `corvus: 1+1 mems · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
      );
    });
  });

  describe("interactive overlay view", () => {
    test("loads async preview, refreshes, and ignores late resolve after close", async ({
      cleanup,
    }) => {
      let previewCalls = 0;
      let releaseSecondPreview: (() => void) | undefined;
      let secondSettled = false;
      const bridge = new InMemoryBridge({
        handlers: {
          session_context: async () => {
            previewCalls += 1;
            if (previewCalls === 2) {
              await new Promise<void>((resolve) => {
                releaseSecondPreview = resolve;
              });
              secondSettled = true;
            }
            return {
              ok: true,
              result: {
                degraded: false,
                retrieval_id: `ret-preview-${previewCalls}`,
                text: `# Active memories\n- [mem:11112222] Preview snapshot #${previewCalls}`,
                items: [{ memory_id: "11112222-1111-4111-8111-111111111111" }],
                shown_count: 1,
                not_shown_count: 0,
              },
            };
          },
        },
      });
      const injector = new SessionStartInjector(
        bridge,
        { enabled: true, maxChars: 2400, maxItems: 12, timeoutMs: 500 },
        () => undefined,
      );
      const sm = new FakeSessionManager("sid-ov-pre");

      const harness = mountOverlay(
        cleanup,
        { cwd: "/tmp/repos/corvus", sessionManager: sm },
        injector,
      );
      expect(harness.options).toEqual({ overlay: true });
      expect(harness.render(76).join("\n")).toMatch(/Loading preview/);

      await expect
        .poll(() => harness.render(76).join("\n"), { interval: 5 })
        .toMatch(/Preview snapshot #1/);
      expect(harness.render(76).join("\n")).toMatch(/Preview · will inject on Turn 1/);
      expect(harness.renderCount()).toBeGreaterThanOrEqual(2);

      harness.press("r");
      const rendersBeforeClose = harness.renderCount();
      harness.press("\x1b");
      expect(harness.isClosed()).toBe(true);
      expect(await harness.closePromise).toBe(true);

      releaseSecondPreview?.();
      await expect.poll(() => secondSettled, { interval: 5 }).toBe(true);
      await Bun.sleep(5);
      expect(harness.renderCount()).toBe(rendersBeforeClose);
    });

    test("supports scrolling, preview toggle, and re-entrancy guard after Turn 1", async ({
      cleanup,
    }) => {
      const longMemories = Array.from(
        { length: 24 },
        (_, idx) =>
          `- [mem:${String(idx + 1).padStart(8, "0")}] (corvus/fact) Memory entry number ${idx + 1}`,
      ).join("\n");

      let sessionContextCalls = 0;
      const bridge = new InMemoryBridge({
        handlers: {
          session_context: () => {
            sessionContextCalls += 1;
            return {
              ok: true,
              result: {
                degraded: false,
                retrieval_id: `ret-${sessionContextCalls}`,
                text:
                  sessionContextCalls === 1
                    ? `# Active memories\n${longMemories}`
                    : "# Active memories\n- [mem:99999999] Live refreshed preview",
                items: [{ memory_id: "00000001-0000-4000-8000-000000000001" }],
                shown_count: sessionContextCalls === 1 ? 24 : 1,
                not_shown_count: 0,
              },
            };
          },
        },
      });

      const injector = new SessionStartInjector(
        bridge,
        { enabled: true, maxChars: 4000, maxItems: 30, timeoutMs: 500 },
        () => undefined,
      );
      const sm = new FakeSessionManager("sid-ov-post");
      const ctxBase = { cwd: "/tmp/repos/corvus", sessionManager: sm };

      await injector.handleBeforeAgentStart(ctxBase, { prompt: "start" });
      expect(sessionContextCalls).toBe(1);

      const harness = mountOverlay(cleanup, ctxBase, injector, { rows: 16 });
      expect(sessionContextCalls).toBe(1);

      const topView = harness.render(76).join("\n");
      expect(topView).toMatch(/Turn 1 \(hidden\)/);
      expect(topView).toMatch(/Memory entry number 1\b/);
      expect(topView).toMatch(/t toggle preview/);

      harness.press("j");
      harness.press("\x1b[6~");
      expect(harness.render(76).join("\n")).toMatch(/Memory entry number 8/);

      harness.press("G");
      expect(harness.render(76).join("\n")).toMatch(/stack-agnostic preferences/);

      harness.press("g");
      expect(harness.render(76).join("\n")).toMatch(/Memory entry number 1\b/);

      harness.press("t");
      await expect
        .poll(() => harness.render(76).join("\n"), { interval: 5 })
        .toMatch(/Live refreshed preview/);
      expect(sessionContextCalls).toBe(2);

      harness.press("t");
      const restoredView = harness.render(76).join("\n");
      expect(restoredView).toMatch(/Turn 1 \(hidden\)/);
      expect(restoredView).toMatch(/Memory entry number 1\b/);

      let secondMountCalls = 0;
      const secondOpened = await openInjectionOverlay(
        {
          ...ctxBase,
          hasUI: true,
          ui: {
            custom: () => {
              secondMountCalls += 1;
              return Promise.resolve(undefined);
            },
          },
        },
        injector,
      );
      expect(secondOpened).toBe(true);
      expect(secondMountCalls).toBe(0);

      harness.press("q");
      expect(await harness.closePromise).toBe(true);
    });
  });

  describe("headless fallback and runtime wiring", () => {
    test("skips headless and subagent overlays and resolves fallback doc", async () => {
      const bridge = new InMemoryBridge({
        handlers: {
          session_context: () => ({
            ok: true,
            result: {
              degraded: false,
              retrieval_id: "ret-headless",
              text: "# Active memories\n- [mem:deadbeef] Headless memory",
              items: [{ memory_id: "deadbeef-0000-4000-8000-000000000001" }],
              shown_count: 1,
              not_shown_count: 0,
            },
          }),
        },
      });
      const injector = new SessionStartInjector(
        bridge,
        { enabled: true, maxChars: 2400, maxItems: 12, timeoutMs: 500 },
        () => undefined,
      );
      const sm = new FakeSessionManager("sid-headless");

      expect(
        await openInjectionOverlay({ cwd: "/tmp/p", hasUI: false, sessionManager: sm }, injector),
      ).toBe(false);
      expect(
        await openInjectionOverlay(
          {
            cwd: "/tmp/p",
            hasUI: true,
            agent: { kind: "sub", depth: 1 },
            sessionManager: sm,
            ui: { custom: () => Promise.resolve(undefined) },
          },
          injector,
        ),
      ).toBe(false);

      const doc = await resolveInspectionDocument({ cwd: "/tmp/p", sessionManager: sm }, injector);
      const formatted = formatOverlayDocumentText(doc);
      expect(formatted).toMatch(/Preview · will inject on Turn 1/);
      expect(formatted).toMatch(/Headless memory/);
    });

    test("wires status pill, shortcut, and /corvus inject on/off", async ({ tmpDir, cleanup }) => {
      const bridge = new InMemoryBridge({
        handlers: {
          session_context: () => ({
            ok: true,
            result: {
              degraded: false,
              retrieval_id: "ret-rt-1",
              text: "# Active memories\n- [mem:12345678] Runtime memory",
              items: [{ memory_id: "12345678-1234-4123-8123-1234567890ab" }],
              shown_count: 1,
              not_shown_count: 0,
            },
          }),
          prompt_context: () => ({
            ok: true,
            result: {
              degraded: false,
              retrieval_id: "ret-rt-2",
              text: "# Relevant memories\n- [mem:87654321] Turn-2 recall",
              items: [{ memory_id: "87654321-1234-4123-8123-1234567890ab", injected: true }],
              shown_count: 1,
              not_shown_count: 0,
            },
          }),
        },
      });

      const fakeMem = join(tmpDir, "fake-mem");
      writeFileSync(fakeMem, "#!/bin/sh\nexec cat > /dev/null\n");
      chmodSync(fakeMem, 0o755);

      const runtime = cleanup.track(
        createRuntime({
          config: { mem: fakeMem, sessionStartInjection: true, perTurnRecall: true },
          bridge,
          report: () => undefined,
        }),
        (rt) => rt.closeNow(),
      );
      const pi = new FakePi();
      runtime.attach(pi);

      const shortcut = mustDefine(
        pi.shortcuts.get(CORVUS_INSPECT_SHORTCUT),
        `shortcut ${CORVUS_INSPECT_SHORTCUT}`,
      );

      const statuses: Array<{ key: string; text: string | undefined }> = [];
      let overlayRenderedLines: string[] = [];
      const sm = new FakeSessionManager("sid-rt-overlay");
      const ctx: OmpContext = {
        cwd: "/tmp/repos/corvus",
        hasUI: true,
        sessionManager: sm,
        ui: {
          setStatus: (key, text) => statuses.push({ key, text }),
          custom: (factory) =>
            new Promise((resolve) => {
              const view = factory(
                { requestRender: () => undefined, size: () => ({ columns: 80, rows: 24 }) },
                createFakeTheme(),
                undefined,
                resolve,
              ) as OmpCustomView;
              overlayRenderedLines = view.render(76);
              view.handleInput?.("\x1b");
            }),
        },
      };

      pi.emitSync("session_start", {}, ctx);
      expect(statuses.at(-1)).toEqual({
        key: CORVUS_STATUS_KEY,
        text: `corvus: ready · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
      });

      await pi.emitAsync("before_agent_start", { prompt: "first prompt" }, ctx);
      expect(statuses.at(-1)).toEqual({
        key: CORVUS_STATUS_KEY,
        text: `corvus: 1 mem · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
      });

      await pi.emitAsync(
        "before_agent_start",
        { prompt: "tell me more about the turn-2 recall details" },
        ctx,
      );
      expect(statuses.at(-1)).toEqual({
        key: CORVUS_STATUS_KEY,
        text: `corvus: 1+1 mems · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
      });

      await shortcut.handler(ctx);
      expect(pi.sentMessages).toHaveLength(0);
      const rendered = overlayRenderedLines.join("\n");
      expect(rendered).toMatch(/Runtime memory/);
      expect(rendered).toMatch(/Turn-2 recall/);

      const statusCountBeforeSubagent = statuses.length;
      pi.emitSync(
        "session_start",
        {},
        {
          ...ctx,
          agent: { kind: "sub", depth: 1 },
          sessionManager: new FakeSessionManager("sid-sub"),
        },
      );
      expect(statuses).toHaveLength(statusCountBeforeSubagent);

      sm.push({ type: "compaction", id: "cmp-rt-1" });
      pi.emitSync("session_compact", {}, ctx);
      expect(statuses.at(-1)).toEqual({
        key: CORVUS_STATUS_KEY,
        text: `corvus: ready · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
      });

      const cmd = mustDefine(pi.commands.get("corvus"), "corvus command");
      await cmd.handler("inject off", ctx);
      expect(statuses.at(-1)).toEqual({
        key: CORVUS_STATUS_KEY,
        text: undefined,
      });

      await cmd.handler("inject on", ctx);
      expect(statuses.at(-1)).toEqual({
        key: CORVUS_STATUS_KEY,
        text: `corvus: ready · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
      });

      pi.emitSync("session_shutdown", {}, ctx);
      expect(statuses.at(-1)).toEqual({ key: CORVUS_STATUS_KEY, text: undefined });
    });
  });
});
