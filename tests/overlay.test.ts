import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";

import { type CaptureRuntime, createRuntime } from "../src/extension/index.ts";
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
  ctxBase: Omit<OmpContext, "ui" | "hasUI">,
  injector: SessionStartInjector | null,
  opts: { rows?: number; disabledReason?: string } = {},
): OverlayHarness {
  let capturedView: OmpCustomView | undefined;
  let capturedOptions: OmpCustomOverlayOptions | undefined;
  let renderRequests = 0;
  let closed = false;
  let resolveCustom: (() => void) | undefined;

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
          resolveCustom = () => done(undefined as T);
          const view = factory(tui, createFakeTheme(), undefined, done);
          capturedView = view as OmpCustomView;
        });
      },
    },
  };

  const closePromise = openInjectionOverlay(ctx, injector, {
    disabledReason: opts.disabledReason,
  });
  assert.ok(capturedView, "expected ctx.ui.custom factory to mount synchronously");
  const view = capturedView;

  return {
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
    // Keep reference reachable if a test wants to check cleanup
    ...({ _resolveCustom: resolveCustom } as Record<string, unknown>),
  };
}

describe("injection inspection overlay and status badge", () => {
  let runtimes: CaptureRuntime[];
  let activeHarnesses: OverlayHarness[];

  beforeEach(() => {
    runtimes = [];
    activeHarnesses = [];
  });

  afterEach(async () => {
    for (const harness of activeHarnesses) {
      if (!harness.isClosed()) {
        harness.press("\x1b");
        await harness.closePromise;
      }
    }
    for (const rt of runtimes) {
      rt.closeNow();
    }
  });

  it("wraps long and bulleted lines within maxWidth", () => {
    const line =
      "- [mem:12345678] (corvus/fact) Always run bun run ci before pushing any pull request to GitHub";
    const wrapped = wrapTextLine(line, 34);
    assert.ok(wrapped.length >= 3);
    for (const row of wrapped) {
      assert.ok(row.length <= 34, `expected "${row}" (${row.length}) <= 34`);
    }
    assert.ok(wrapped[1].startsWith("  "), "expected bullet continuation indent");

    const unbroken = wrapTextLine("a".repeat(80), 20);
    assert.equal(unbroken.length, 4);
    for (const row of unbroken) {
      assert.ok(row.length <= 20);
    }
  });

  it("caches live Turn-1 + per-turn injections and reconstructs resumed branches", async () => {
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

    const injector = new SessionStartInjector(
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

    const sm = new FakeSessionManager("sid-ov-cache");
    const ctx: OmpContext = { cwd: "/tmp/repos/corvus", sessionManager: sm };

    // Before Turn 1
    assert.equal(injector.getLastInjection(ctx), null);
    assert.equal(
      formatCorvusStatusBadge(injector, ctx),
      `corvus: ready · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
    );

    // Turn 1: session-start injection
    const t1 = await injector.handleBeforeAgentStart(ctx, { prompt: "hello" });
    assert.equal(t1?.message.display, false);
    const snap1 = injector.getLastInjection(ctx);
    assert.ok(snap1);
    assert.equal(snap1.source, "live");
    assert.equal(snap1.shownCount, 1);
    assert.equal(snap1.notShownCount, 3);
    assert.equal(snap1.retrievalId, "ret-1");
    assert.deepEqual(snap1.scopes, ["corvus", "stack:bun", "global"]);
    assert.deepEqual(snap1.detectedStacks, ["stack:bun"]);
    assert.equal(snap1.perTurnInjections.length, 0);
    assert.equal(
      formatCorvusStatusBadge(injector, ctx),
      `corvus: 1 mem · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
    );

    // Turn 2: per-turn recall appends onto current epoch record
    const t2 = await injector.handleBeforeAgentStart(ctx, {
      prompt: "how does the shortcut overlay work in corvus?",
    });
    assert.equal(t2?.message.display, false);
    const snap2 = injector.getLastInjection(ctx);
    assert.ok(snap2);
    assert.equal(snap2.perTurnInjections.length, 1);
    assert.equal(snap2.perTurnInjections[0].shownCount, 1);
    assert.equal(snap2.perTurnInjections[0].retrievalId, "ret-2");
    assert.match(snap2.perTurnInjections[0].content, /Alt\+Shift\+M/);
    assert.equal(
      formatCorvusStatusBadge(injector, ctx),
      `corvus: 1+1 mems · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
    );

    // Compaction starts a new epoch with no injection yet
    sm.push({ type: "compaction", id: "cmp-1" });
    assert.equal(injector.getLastInjection(ctx), null);
    assert.equal(
      formatCorvusStatusBadge(injector, ctx),
      `corvus: ready · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
    );

    // Resumed branch reconstructs hidden custom_message entries after latest compaction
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
    const resumed = injector.getLastInjection(resumedCtx);
    assert.ok(resumed);
    assert.equal(resumed.source, "branch");
    assert.equal(resumed.shownCount, 1);
    assert.match(resumed.content ?? "", /Resumed memory fact/);
    assert.equal(resumed.content?.includes("STALE"), false);
    assert.equal(resumed.perTurnInjections.length, 1);
    assert.match(resumed.perTurnInjections[0].content, /Resumed recall fact/);
    assert.equal(
      formatCorvusStatusBadge(injector, resumedCtx),
      `corvus: 1+1 mems · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
    );
  });

  it("opens async preview overlay before Turn 1 and supports refresh and Esc close", async () => {
    let previewCalls = 0;
    let releaseSecondPreview: (() => void) | undefined;
    const bridge = new InMemoryBridge({
      handlers: {
        session_context: async () => {
          previewCalls += 1;
          if (previewCalls === 2) {
            await new Promise<void>((resolve) => {
              releaseSecondPreview = resolve;
            });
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

    const harness = mountOverlay({ cwd: "/tmp/repos/corvus", sessionManager: sm }, injector);
    activeHarnesses.push(harness);
    assert.deepEqual(harness.options, { overlay: true });

    // Initial render while preview promise is in flight
    const loadingText = harness.render(76).join("\n");
    assert.match(loadingText, /Loading preview/);

    // Allow first preview promise to settle
    await new Promise((r) => setTimeout(r, 15));
    const loadedText = harness.render(76).join("\n");
    assert.match(loadedText, /Preview · will inject on Turn 1/);
    assert.match(loadedText, /Preview snapshot #1/);
    assert.ok(harness.renderCount() >= 2);

    // Trigger refresh ('r') and close while in flight -> dispose cancels late render
    harness.press("r");
    const rendersBeforeClose = harness.renderCount();
    harness.press("\x1b");
    assert.equal(harness.isClosed(), true);
    assert.equal(await harness.closePromise, true);

    releaseSecondPreview?.();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(harness.renderCount(), rendersBeforeClose);
  });

  it("opens cached injected overlay after Turn 1 with zero bridge calls, scrolling, and preview toggle", async () => {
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
    assert.equal(sessionContextCalls, 1);

    const harness = mountOverlay(ctxBase, injector, { rows: 16 });
    activeHarnesses.push(harness);
    // Opening post-Turn-1 uses cached snapshot with zero extra bridge calls
    assert.equal(sessionContextCalls, 1);

    const topView = harness.render(76).join("\n");
    assert.match(topView, /Turn 1 \(hidden\)/);
    assert.match(topView, /Memory entry number 1\b/);
    assert.match(topView, /t toggle preview/);

    // Scroll down into later memories via j + PageDown
    harness.press("j");
    harness.press("\x1b[6~"); // PageDown
    const midView = harness.render(76).join("\n");
    assert.match(midView, /Memory entry number 8/);

    // Jump to bottom ('G') to inspect the appended Corvus rules block, then back to top ('g')
    harness.press("G");
    const bottomView = harness.render(76).join("\n");
    assert.match(bottomView, /stack-agnostic preferences/);

    harness.press("g");
    const backTopView = harness.render(76).join("\n");
    assert.match(backTopView, /Memory entry number 1\b/);

    // Toggle to live preview ('t'), wait for fetch, then toggle back to cached view
    harness.press("t");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(sessionContextCalls, 2);
    const previewView = harness.render(76).join("\n");
    assert.match(previewView, /Live refreshed preview/);

    harness.press("t");
    const restoredView = harness.render(76).join("\n");
    assert.match(restoredView, /Turn 1 \(hidden\)/);
    assert.match(restoredView, /Memory entry number 1\b/);

    // Re-entrancy guard: opening again while open does not mount a second overlay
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
    assert.equal(secondOpened, true);
    assert.equal(secondMountCalls, 0);

    // Close via 'q'
    harness.press("q");
    assert.equal(await harness.closePromise, true);
  });

  it("returns false for headless/subagent contexts and falls back cleanly via resolveInspectionDocument", async () => {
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

    assert.equal(
      await openInjectionOverlay({ cwd: "/tmp/p", hasUI: false, sessionManager: sm }, injector),
      false,
    );
    assert.equal(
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
      false,
    );

    const doc = await resolveInspectionDocument({ cwd: "/tmp/p", sessionManager: sm }, injector);
    const formatted = formatOverlayDocumentText(doc);
    assert.match(formatted, /Preview · will inject on Turn 1/);
    assert.match(formatted, /Headless memory/);
  });

  it("wires footer status pill, Alt+Shift+M shortcut, and /corvus inject on/off through runtime", async () => {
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

    const runtime = createRuntime({
      config: { mem: "mem", sessionStartInjection: true, perTurnRecall: true },
      bridge,
      report: () => undefined,
    });
    runtimes.push(runtime);
    const pi = new FakePi();
    runtime.attach(pi);

    const shortcut = pi.shortcuts.get(CORVUS_INSPECT_SHORTCUT);
    assert.ok(shortcut, `expected shortcut ${CORVUS_INSPECT_SHORTCUT} to be registered`);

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

    // session_start -> ready pill
    pi.emitSync("session_start", {}, ctx);
    assert.deepEqual(statuses.at(-1), {
      key: CORVUS_STATUS_KEY,
      text: `corvus: ready · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
    });

    // Turn 1 -> 1 mem pill
    await pi.emitAsync("before_agent_start", { prompt: "first prompt" }, ctx);
    assert.deepEqual(statuses.at(-1), {
      key: CORVUS_STATUS_KEY,
      text: `corvus: 1 mem · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
    });

    // Turn 2 -> 1+1 mems pill
    await pi.emitAsync(
      "before_agent_start",
      { prompt: "tell me more about the turn-2 recall details" },
      ctx,
    );
    assert.deepEqual(statuses.at(-1), {
      key: CORVUS_STATUS_KEY,
      text: `corvus: 1+1 mems · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
    });

    // Pressing Alt+Shift+M opens overlay without writing anything to chat transcript
    await shortcut.handler(ctx);
    assert.equal(pi.sentMessages.length, 0);
    const rendered = overlayRenderedLines.join("\n");
    assert.match(rendered, /Runtime memory/);
    assert.match(rendered, /Turn-2 recall/);

    // Subagent events never overwrite the footer status pill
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
    assert.equal(statuses.length, statusCountBeforeSubagent);

    // Compaction resets pill back to ready
    sm.push({ type: "compaction", id: "cmp-rt-1" });
    pi.emitSync("session_compact", {}, ctx);
    assert.deepEqual(statuses.at(-1), {
      key: CORVUS_STATUS_KEY,
      text: `corvus: ready · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
    });

    // /corvus inject off disables both session-start and per-turn recall, clearing the footer pill
    const cmd = pi.commands.get("corvus");
    assert.ok(cmd);
    await cmd.handler("inject off", ctx);
    assert.deepEqual(statuses.at(-1), {
      key: CORVUS_STATUS_KEY,
      text: undefined,
    });

    await cmd.handler("inject on", ctx);
    assert.deepEqual(statuses.at(-1), {
      key: CORVUS_STATUS_KEY,
      text: `corvus: ready · ${CORVUS_INSPECT_SHORTCUT_LABEL}`,
    });

    pi.emitSync("session_shutdown", {}, ctx);
    assert.deepEqual(statuses.at(-1), { key: CORVUS_STATUS_KEY, text: undefined });
  });
});
