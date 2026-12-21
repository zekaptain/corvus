/**
 * Quiet footer status badge and dismissible inspection overlay for hidden Corvus
 * session-start and per-turn memory injections.
 *
 * Uses omp's structural `ctx.ui.setStatus` and `ctx.ui.custom(..., { overlay: true })`
 * with a plain `{ render(width), handleInput(data), dispose() }` view object so Corvus
 * requires zero runtime imports of oh-my-pi packages and never adds messages to the chat
 * transcript or LLM context.
 */

import {
  type OmpContext,
  type OmpCustomView,
  type OmpTheme,
  isSubagentContext,
  readSessionId,
} from "./omp.ts";
import {
  CORVUS_MEMORY_RULES,
  type SessionInjectionRecord,
  type SessionStartInjector,
  type SessionStartPreviewResult,
  type SessionStartStatusSnapshot,
} from "./session-start.ts";

export const CORVUS_STATUS_KEY = "corvus";
export const CORVUS_INSPECT_SHORTCUT = "alt+shift+m";
export const CORVUS_INSPECT_SHORTCUT_LABEL = "Alt+Shift+M";

const DEFAULT_TERMINAL_ROWS = 28;
const MIN_BODY_ROWS = 6;
const MAX_BODY_ROWS = 28;
const MIN_RENDER_WIDTH = 24;

export interface OverlayInspectionOptions {
  disabledReason?: string;
}

export interface OverlayDocument {
  title: string;
  subtitle: string;
  metaLines: string[];
  bodyLines: string[];
  tone: "info" | "warning";
}

function pluralizeMemories(count: number): string {
  return count === 1 ? "1 mem" : `${count} mems`;
}

/**
 * Compute the quiet status-bar badge for the current session/epoch.
 *
 * Returns `undefined` for subagents and for sessions where injection is disabled and
 * nothing was injected, keeping the status bar completely clean when Corvus injection
 * is inactive.
 */
export function formatCorvusStatusBadge(
  injector: SessionStartInjector | null,
  ctx: OmpContext | undefined,
): string | undefined {
  if (!injector || isSubagentContext(ctx)) {
    return undefined;
  }

  const last = injector.getLastInjection(ctx);
  if (last) {
    const extra = last.perTurnInjections.reduce((sum, item) => sum + item.shownCount, 0);
    let countLabel: string;
    if (last.shownCount === null) {
      countLabel = extra > 0 ? `+${pluralizeMemories(extra)}` : "injected";
    } else if (last.shownCount === 0) {
      countLabel = extra > 0 ? `rules+${pluralizeMemories(extra)}` : "rules only";
    } else if (extra > 0) {
      countLabel = `${last.shownCount}+${extra} mems`;
    } else {
      countLabel = pluralizeMemories(last.shownCount);
    }
    return `corvus: ${countLabel} · ${CORVUS_INSPECT_SHORTCUT_LABEL}`;
  }

  const snap = injector.statusSnapshot(readSessionId(ctx), ctx);
  if (snap.enabled) {
    return `corvus: ready · ${CORVUS_INSPECT_SHORTCUT_LABEL}`;
  }
  if (snap.perTurnRecall.enabled) {
    return `corvus: per-turn · ${CORVUS_INSPECT_SHORTCUT_LABEL}`;
  }
  return undefined;
}

function splitSessionStartRules(content: string | null): {
  primaryLines: string[];
  rulesLines: string[];
} {
  if (!content) {
    return { primaryLines: [], rulesLines: [] };
  }
  const prefix = `${CORVUS_MEMORY_RULES}\n\n`;
  if (content.startsWith(prefix)) {
    const memoriesPart = content.slice(prefix.length).trimEnd();
    if (memoriesPart) {
      return {
        primaryLines: memoriesPart.split("\n"),
        rulesLines: CORVUS_MEMORY_RULES.split("\n"),
      };
    }
  }
  return { primaryLines: content.split("\n"), rulesLines: [] };
}

function formatScopesLine(
  scopes: string[] | undefined,
  detectedStacks: string[] | undefined,
): string | null {
  if (scopes === undefined && detectedStacks === undefined) {
    return null;
  }
  const scopesStr = scopes && scopes.length > 0 ? scopes.join(", ") : "none";
  const stacksStr =
    detectedStacks && detectedStacks.length > 0 ? detectedStacks.join(", ") : "none";
  return `scopes=${scopesStr} (detected_stacks=${stacksStr})`;
}

export function buildInjectedDocument(
  record: SessionInjectionRecord,
  status: SessionStartStatusSnapshot,
): OverlayDocument {
  const sourceLabel = record.source === "live" ? "Turn 1 (hidden)" : "Resumed branch (hidden)";
  const shownText = record.shownCount !== null ? String(record.shownCount) : "unknown";
  const overflowText = record.notShownCount !== null ? ` overflow=${record.notShownCount}` : "";
  const retrievalText = record.retrievalId ? ` retrieval_id=${record.retrievalId}` : "";

  const metaLines: string[] = [
    `mode=${sourceLabel} shown=${shownText}${overflowText} chars=${record.charCount}/${record.maxChars}${retrievalText}`,
  ];
  const scopesLine = formatScopesLine(record.scopes, record.detectedStacks);
  if (scopesLine) {
    metaLines.push(scopesLine);
  }
  if (record.perTurnInjections.length > 0) {
    const ptShown = record.perTurnInjections.reduce((sum, item) => sum + item.shownCount, 0);
    metaLines.push(
      `per_turn_recalls=${record.perTurnInjections.length} (additional_memories=${ptShown})`,
    );
  }
  if (!status.enabled) {
    metaLines.push(`note: session-start injection is currently disabled (source=${status.source})`);
  }

  const splitRules = splitSessionStartRules(record.content);
  const bodyLines: string[] = [];
  if (splitRules.primaryLines.length > 0) {
    bodyLines.push(...splitRules.primaryLines);
  } else if (record.perTurnInjections.length === 0) {
    bodyLines.push("No session-start block was injected in this compaction epoch.");
  }

  if (record.perTurnInjections.length > 0) {
    for (let i = 0; i < record.perTurnInjections.length; i += 1) {
      const pt = record.perTurnInjections[i];
      const queryPart = pt.query ? ` query=${JSON.stringify(pt.query)}` : "";
      if (bodyLines.length > 0) {
        bodyLines.push("");
      }
      bodyLines.push(`--- Per-turn auto-recall #${i + 1} (shown=${pt.shownCount}${queryPart}) ---`);
      bodyLines.push(...pt.content.split("\n"));
    }
  }

  if (splitRules.rulesLines.length > 0) {
    if (bodyLines.length > 0) {
      bodyLines.push("");
    }
    bodyLines.push("--- Corvus rules block (prepended to Turn 1 injection) ---");
    bodyLines.push(...splitRules.rulesLines);
  }

  return {
    title: "Corvus Memory Injection",
    subtitle: sourceLabel,
    metaLines,
    bodyLines,
    tone: "info",
  };
}

export function buildPreviewDocument(preview: SessionStartPreviewResult): OverlayDocument {
  if (preview.kind === "no_session") {
    return {
      title: "Corvus Memory Preview",
      subtitle: "No active session",
      metaLines: [],
      bodyLines: [
        "Session-start injection preview unavailable (missing active session id from sessionManager).",
      ],
      tone: "warning",
    };
  }
  if (preview.kind === "error") {
    return {
      title: "Corvus Memory Preview",
      subtitle: `Error (${preview.code})`,
      metaLines: [],
      bodyLines: [`Session-start injection preview failed (${preview.code}: ${preview.message}).`],
      tone: "warning",
    };
  }
  if (preview.kind === "degraded") {
    return {
      title: "Corvus Memory Preview",
      subtitle: "Ledger unreachable",
      metaLines: [],
      bodyLines: [
        `Session-start injection preview unavailable: memory ledger unreachable (${preview.reason}).`,
      ],
      tone: "warning",
    };
  }

  const statusLabel = preview.status.enabled
    ? "Preview · will inject on Turn 1"
    : `Preview · injection disabled (source=${preview.status.source})`;
  const effectiveContent = preview.content ?? CORVUS_MEMORY_RULES;
  const metaLines: string[] = [
    `shown=${preview.shownCount} overflow=${preview.notShownCount} chars=${effectiveContent.length}/${preview.maxChars} retrieval_id=${preview.retrievalId ?? "none"}`,
  ];
  const scopesLine = formatScopesLine(preview.scopes, preview.detectedStacks);
  if (scopesLine) {
    metaLines.push(scopesLine);
  }
  if (preview.skippedStackCount !== undefined) {
    const skippedNames =
      preview.skippedStacks && preview.skippedStacks.length > 0
        ? ` (${preview.skippedStacks.join(", ")})`
        : "";
    metaLines.push(`skipped_stack_memories=${preview.skippedStackCount}${skippedNames}`);
  }

  const bodyLines: string[] = [];
  if (preview.content) {
    const splitRules = splitSessionStartRules(preview.content);
    bodyLines.push(...splitRules.primaryLines);
    if (splitRules.rulesLines.length > 0) {
      if (bodyLines.length > 0) {
        bodyLines.push("");
      }
      bodyLines.push("--- Corvus rules block (prepended to Turn 1 injection) ---");
      bodyLines.push(...splitRules.rulesLines);
    }
  } else {
    bodyLines.push(
      preview.status.enabled
        ? "No active memories matched for this session/project — only the Corvus rules block below will be injected on Turn 1:"
        : "No active memories matched for this session/project (only the Corvus rules block below would be injected if enabled):",
    );
    bodyLines.push("");
    bodyLines.push(...CORVUS_MEMORY_RULES.split("\n"));
  }

  return {
    title: "Corvus Memory Injection",
    subtitle: statusLabel,
    metaLines,
    bodyLines,
    tone: "info",
  };
}

export function buildDisabledDocument(reason?: string): OverlayDocument {
  return {
    title: "Corvus Memory Injection",
    subtitle: "Disabled",
    metaLines: [],
    bodyLines: [`Corvus memory injection is unavailable (${reason ?? "extension disabled"}).`],
    tone: "warning",
  };
}

export function formatOverlayDocumentText(doc: OverlayDocument): string {
  const lines = [`${doc.title} (${doc.subtitle})`];
  if (doc.metaLines.length > 0) {
    lines.push(...doc.metaLines);
  }
  lines.push("---");
  lines.push(...doc.bodyLines);
  return lines.join("\n");
}

export function wrapTextLine(line: string, width: number): string[] {
  const maxWidth = Math.max(8, Math.floor(width));
  if (line.length <= maxWidth) {
    return [line];
  }

  const bulletMatch = line.match(/^(\s*-\s+)/);
  const indentMatch = line.match(/^(\s+)/);
  const continuationIndent = bulletMatch
    ? " ".repeat(Math.min(bulletMatch[1].length, Math.floor(maxWidth / 3)))
    : indentMatch
      ? " ".repeat(Math.min(indentMatch[1].length, Math.floor(maxWidth / 3)))
      : "";

  const out: string[] = [];
  let remaining = line;
  let first = true;

  while ((first ? 0 : continuationIndent.length) + remaining.length > maxWidth) {
    const prefix = first ? "" : continuationIndent;
    const avail = Math.max(4, maxWidth - prefix.length);
    let splitAt = remaining.lastIndexOf(" ", avail);
    if (splitAt <= Math.floor(avail / 3)) {
      splitAt = avail;
    }
    const chunk = remaining.slice(0, splitAt).trimEnd();
    out.push(`${prefix}${chunk}`);
    remaining = remaining.slice(splitAt).trimStart();
    first = false;
  }

  if (remaining.length > 0 || out.length === 0) {
    out.push(`${first ? "" : continuationIndent}${remaining}`);
  }
  return out;
}

function styleFg(theme: OmpTheme | undefined, color: string, text: string): string {
  if (typeof theme?.fg === "function") {
    try {
      return theme.fg(color, text);
    } catch {
      return text;
    }
  }
  return text;
}

function styleBold(theme: OmpTheme | undefined, text: string): string {
  if (typeof theme?.bold === "function") {
    try {
      return theme.bold(text);
    } catch {
      return text;
    }
  }
  return text;
}

function isCloseKey(data: string): boolean {
  return (
    data === "\x1b" ||
    data === "\x1b[27u" ||
    data === "\x1b[27;1u" ||
    data === "\x03" ||
    data === "\x1b[99;5u" ||
    data === "\r" ||
    data === "\n" ||
    data === "\x1b[13u" ||
    data === "\x1b[13;1u" ||
    data === "q" ||
    data === "Q" ||
    data === "\x1b[113u" ||
    data === "\x1b[113;1u"
  );
}

function isScrollUpKey(data: string): boolean {
  return data === "\x1b[A" || data === "\x1bOA" || data === "k" || data === "K";
}

function isScrollDownKey(data: string): boolean {
  return data === "\x1b[B" || data === "\x1bOB" || data === "j" || data === "J";
}

function isPageUpKey(data: string): boolean {
  return data === "\x1b[5~" || data === "b" || data === "u" || data === "\x15";
}

function isPageDownKey(data: string): boolean {
  return data === "\x1b[6~" || data === " " || data === "d" || data === "\x04";
}

function isTopKey(data: string): boolean {
  return data === "\x1b[H" || data === "\x1b[1~" || data === "g";
}

function isBottomKey(data: string): boolean {
  return data === "\x1b[F" || data === "\x1b[4~" || data === "G";
}

function isRefreshKey(data: string): boolean {
  return data === "r" || data === "R";
}

function isToggleModeKey(data: string): boolean {
  return (
    data === "t" || data === "T" || data === "\t" || data === "\x1b[9u" || data === "\x1b[9;1u"
  );
}

/**
 * Inspect either the cached Turn-1 (+ per-turn) injection or a live preview as text.
 * Used when headless or when the omp host does not expose `ctx.ui.custom`.
 */
export async function resolveInspectionDocument(
  ctx: OmpContext | undefined,
  injector: SessionStartInjector | null,
  options: OverlayInspectionOptions = {},
): Promise<OverlayDocument> {
  if (!injector) {
    return buildDisabledDocument(options.disabledReason);
  }
  const last = injector.getLastInjection(ctx);
  if (last) {
    return buildInjectedDocument(last, injector.statusSnapshot(readSessionId(ctx), ctx));
  }
  const preview = await injector.preview(ctx);
  return buildPreviewDocument(preview);
}

let overlayInFlight = false;

/**
 * Open a dismissible, scrollable omp modal overlay showing either the exact hidden block
 * injected on Turn 1 (plus any per-turn recalls) or, before Turn 1, a live preview of what
 * will be injected.
 *
 * Returns `true` when an interactive overlay was displayed, or `false` when the host
 * lacks interactive `ctx.ui.custom` support (or an overlay is already open).
 */
export async function openInjectionOverlay(
  ctx: OmpContext | undefined,
  injector: SessionStartInjector | null,
  options: OverlayInspectionOptions = {},
): Promise<boolean> {
  if (!ctx?.hasUI || isSubagentContext(ctx) || typeof ctx.ui?.custom !== "function") {
    return false;
  }
  if (overlayInFlight) {
    return true;
  }

  overlayInFlight = true;
  try {
    await ctx.ui.custom<void>(
      (tui, theme, _keybindings, done): OmpCustomView => {
        let disposed = false;
        let loadSeq = 0;
        let scrollOffset = 0;
        let lastBodyRows = 12;
        let lastTotalLines = 0;

        const injectedRecord = injector ? injector.getLastInjection(ctx) : null;
        const statusSnap = injector ? injector.statusSnapshot(readSessionId(ctx), ctx) : null;
        let activeTab: "injected" | "preview" = injectedRecord ? "injected" : "preview";
        let previewDoc: OverlayDocument | null = null;
        let loadingPreview = false;

        const injectedDoc: OverlayDocument | null =
          injectedRecord && statusSnap ? buildInjectedDocument(injectedRecord, statusSnap) : null;

        const triggerPreviewLoad = () => {
          if (!injector) {
            previewDoc = buildDisabledDocument(options.disabledReason);
            loadingPreview = false;
            return;
          }
          const seq = ++loadSeq;
          loadingPreview = true;
          tui.requestRender();
          void injector
            .preview(ctx)
            .then((result) => {
              if (disposed || seq !== loadSeq) {
                return;
              }
              previewDoc = buildPreviewDocument(result);
              loadingPreview = false;
              scrollOffset = 0;
              tui.requestRender();
            })
            .catch((err) => {
              if (disposed || seq !== loadSeq) {
                return;
              }
              previewDoc = {
                title: "Corvus Memory Preview",
                subtitle: "Error",
                metaLines: [],
                bodyLines: [
                  `Session-start injection preview failed (${err instanceof Error ? err.message : String(err)}).`,
                ],
                tone: "warning",
              };
              loadingPreview = false;
              scrollOffset = 0;
              tui.requestRender();
            });
        };

        if (!injectedDoc) {
          triggerPreviewLoad();
        }

        const currentDocument = (): OverlayDocument => {
          if (activeTab === "injected" && injectedDoc) {
            return injectedDoc;
          }
          if (loadingPreview) {
            return {
              title: "Corvus Memory Injection",
              subtitle: "Loading preview...",
              metaLines: [],
              bodyLines: ["Querying agent-memory ledger for session-start memories..."],
              tone: "info",
            };
          }
          if (previewDoc) {
            return previewDoc;
          }
          return buildDisabledDocument(options.disabledReason);
        };

        const clampScroll = (total: number, viewport: number): number => {
          const maxScroll = Math.max(0, total - viewport);
          if (scrollOffset > maxScroll) {
            scrollOffset = maxScroll;
          } else if (scrollOffset < 0) {
            scrollOffset = 0;
          }
          return maxScroll;
        };

        return {
          render(rawWidth: number): string[] {
            const width = Math.max(MIN_RENDER_WIDTH, Math.floor(rawWidth));
            const innerWidth = Math.max(12, width - 2);
            const doc = currentDocument();

            const wrappedMeta = doc.metaLines.flatMap((line) => wrapTextLine(line, innerWidth));
            const wrappedBody = doc.bodyLines.flatMap((line) => wrapTextLine(line, innerWidth));
            lastTotalLines = wrappedBody.length;

            const termRows = tui.size?.().rows ?? DEFAULT_TERMINAL_ROWS;
            const chromeRows = 5 + wrappedMeta.length;
            const targetMaxRows = Math.max(
              MIN_BODY_ROWS,
              Math.min(MAX_BODY_ROWS, Math.floor(termRows * 0.72) - chromeRows),
            );
            const viewportRows = Math.max(
              1,
              Math.min(targetMaxRows, Math.max(1, wrappedBody.length)),
            );
            lastBodyRows = viewportRows;

            const maxScroll = clampScroll(wrappedBody.length, viewportRows);
            const visible = wrappedBody.slice(scrollOffset, scrollOffset + viewportRows);

            const rule = styleFg(theme, "borderMuted", "─".repeat(width));
            const titleAccent = doc.tone === "warning" ? "warning" : "accent";
            const headerLine = ` ${styleBold(theme, styleFg(theme, titleAccent, doc.title))} ${styleFg(theme, "muted", `· ${doc.subtitle}`)}`;

            const metaRendered = wrappedMeta.map((line) => ` ${styleFg(theme, "dim", line)}`);

            const bodyRendered = visible.map((line) => {
              if (line.startsWith("# ") || line.startsWith("--- ")) {
                return ` ${styleBold(theme, styleFg(theme, "mdHeading", line))}`;
              }
              return ` ${styleFg(theme, "text", line)}`;
            });

            const scrollBadge =
              maxScroll > 0
                ? `lines ${scrollOffset + 1}-${Math.min(wrappedBody.length, scrollOffset + viewportRows)}/${wrappedBody.length} · `
                : "";
            const toggleHint = injectedDoc ? "t toggle preview · " : "";
            const refreshHint = injector ? "r refresh · " : "";
            const footerText = ` ${scrollBadge}↑/↓ scroll · PgUp/PgDn page · ${toggleHint}${refreshHint}Esc close`;
            const footerLine = styleFg(theme, "muted", footerText);

            return [rule, headerLine, ...metaRendered, rule, ...bodyRendered, rule, footerLine];
          },

          handleInput(data: string): void {
            if (isCloseKey(data)) {
              done(undefined);
              return;
            }
            if (isScrollUpKey(data)) {
              scrollOffset = Math.max(0, scrollOffset - 1);
              return;
            }
            if (isScrollDownKey(data)) {
              const maxScroll = Math.max(0, lastTotalLines - lastBodyRows);
              scrollOffset = Math.min(maxScroll, scrollOffset + 1);
              return;
            }
            if (isPageUpKey(data)) {
              scrollOffset = Math.max(0, scrollOffset - Math.max(1, lastBodyRows - 1));
              return;
            }
            if (isPageDownKey(data)) {
              const maxScroll = Math.max(0, lastTotalLines - lastBodyRows);
              scrollOffset = Math.min(maxScroll, scrollOffset + Math.max(1, lastBodyRows - 1));
              return;
            }
            if (isTopKey(data)) {
              scrollOffset = 0;
              return;
            }
            if (isBottomKey(data)) {
              scrollOffset = Math.max(0, lastTotalLines - lastBodyRows);
              return;
            }
            if (isToggleModeKey(data) && injectedDoc) {
              if (activeTab === "injected") {
                activeTab = "preview";
                scrollOffset = 0;
                if (!previewDoc && !loadingPreview) {
                  triggerPreviewLoad();
                }
              } else {
                activeTab = "injected";
                scrollOffset = 0;
              }
              return;
            }
            if (isRefreshKey(data) && injector) {
              activeTab = "preview";
              scrollOffset = 0;
              triggerPreviewLoad();
            }
          },

          dispose(): void {
            disposed = true;
            loadSeq += 1;
          },
        };
      },
      { overlay: true },
    );
    return true;
  } finally {
    overlayInFlight = false;
  }
}
