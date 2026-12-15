/**
 * Inline auto-citation tracking, stripping, and non-blocking `cite` dispatch.
 *
 * Agents cite shown memories inline as `[[mem:<8-char-id>]]` and shown past events
 * as `[[ev:<8-char-id>]]` (full 36-char UUIDs are also accepted).
 * - `registerAssistantTextRenderer` hides tags while streaming so users never see raw IDs.
 * - `assistant_message` strips tags before persistence and buffers resolved citations.
 * - `turn_end` / `message_end` / turn-close dispatches fire-and-forget `cite` calls
 *   grouped by `retrieval_id` with `answer_source_key` (when available) and `from_hook: true`.
 */

import type { BridgePort, BridgeSessionRef } from "./bridge.ts";
import {
  type OmpAssistantMessageResult,
  type OmpAssistantTextRenderer,
  type OmpContentPart,
  type OmpContext,
  type OmpHookPayload,
  readSessionId,
} from "./omp.ts";

export type CitationKind = "mem" | "ev";

export interface ParsedCitationTag {
  kind: CitationKind;
  rawId: string;
}

export interface StripCitationResult {
  text: string;
  stripped: boolean;
  tags: ParsedCitationTag[];
}

export interface ResolvedCitation {
  kind: CitationKind;
  fullId: string;
  retrievalId: string | null;
}

interface TrackedRef {
  kind: CitationKind;
  fullId: string;
  shortId: string;
  retrievalId: string;
}

const CITATION_TAG_RE = /\[\[(mem|ev):([0-9a-f][0-9a-f-]{6,34}[0-9a-f])\]\]/gi;
const STREAMING_PARTIAL_TAG_RE =
  /\[\[(?:m(?:e(?:m(?::[0-9a-f-]{0,36})?)?)?|e(?:v(?::[0-9a-f-]{0,36})?)?)?\]?$/i;
const FULL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEFAULT_CITATION_RING_CAPACITY = 256;
const MAX_TRACKED_SESSIONS = 64;

function normalizeId(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim().toLowerCase();
  return trimmed.length >= 8 ? trimmed : null;
}

/**
 * Derive an 8-char short citation ID from a UUID.
 * agent-memory generates UUIDv7 memory IDs whose leading 12 hex chars are a millisecond
 * timestamp, so the trailing 8 hex chars carry random entropy across UUIDv7, UUIDv5, and UUIDv4.
 */
export function shortCitationId(fullId: string): string {
  return fullId.trim().toLowerCase().slice(-8);
}

/**
 * Strip inline `[[mem:...]]` and `[[ev:...]]` tags from text while tidying adjacent
 * horizontal whitespace without disturbing Markdown line breaks or indentation.
 */
export function stripCitationTags(
  input: string,
  options: { streaming?: boolean } = {},
): StripCitationResult {
  const tags: ParsedCitationTag[] = [];
  let stripped = false;

  let out = input.replace(CITATION_TAG_RE, (_match, rawKind: string, rawId: string) => {
    stripped = true;
    tags.push({
      kind: rawKind.toLowerCase() === "ev" ? "ev" : "mem",
      rawId: rawId.toLowerCase(),
    });
    return "\0";
  });

  if (options.streaming) {
    const withoutPartial = out.replace(STREAMING_PARTIAL_TAG_RE, "\0");
    if (withoutPartial !== out) {
      stripped = true;
      out = withoutPartial;
    }
  }

  if (stripped) {
    // Collapse whitespace around removed tag sentinels without altering line breaks:
    // - "word \0 \0." -> "word \0." -> "word."
    // - "word \0 next" -> "word next"
    // - "word \0\n" -> "word\n"
    out = out
      .replace(/\0(?:[ \t]*\0)+/g, "\0")
      .replace(/[ \t]+\0(?=[.,;:!?)\]}])/g, "")
      .replace(/[ \t]+\0[ \t]+/g, " ")
      .replace(/[ \t]+\0(?=\r?\n|$)/g, "")
      .replace(/(^|\r?\n)\0[ \t]+/g, "$1")
      .replace(/\0[ \t]+(?=[.,;:!?)\]}])/g, "")
      .replace(/\0/g, "");
  }

  return { text: out, stripped, tags };
}

export class CitationTracker {
  private readonly capacity: number;
  private readonly refsBySession = new Map<string, TrackedRef[]>();
  private readonly pendingBySession = new Map<string, ResolvedCitation[]>();

  constructor(capacity = DEFAULT_CITATION_RING_CAPACITY) {
    this.capacity = Math.max(16, Math.trunc(capacity));
  }

  private touchSession(sessionId: string): TrackedRef[] {
    let list = this.refsBySession.get(sessionId);
    if (list) {
      this.refsBySession.delete(sessionId);
      this.refsBySession.set(sessionId, list);
      return list;
    }
    if (this.refsBySession.size >= MAX_TRACKED_SESSIONS) {
      const oldest = this.refsBySession.keys().next().value;
      if (typeof oldest === "string") {
        this.refsBySession.delete(oldest);
        this.pendingBySession.delete(oldest);
      }
    }
    list = [];
    this.refsBySession.set(sessionId, list);
    return list;
  }

  recordRetrieval(
    sessionId: string,
    retrievalId: string,
    ids: { memoryIds?: Iterable<string>; eventIds?: Iterable<string> },
  ): void {
    const rid = retrievalId.trim();
    if (!sessionId || !rid) {
      return;
    }
    const list = this.touchSession(sessionId);
    const push = (kind: CitationKind, raw: string) => {
      const fullId = normalizeId(raw);
      if (!fullId) {
        return;
      }
      list.push({
        kind,
        fullId,
        shortId: shortCitationId(fullId),
        retrievalId: rid,
      });
    };

    if (ids.memoryIds) {
      for (const mid of ids.memoryIds) {
        push("mem", mid);
      }
    }
    if (ids.eventIds) {
      for (const eid of ids.eventIds) {
        push("ev", eid);
      }
    }

    if (list.length > this.capacity) {
      list.splice(0, list.length - this.capacity);
    }
  }

  recordFromToolResult(sessionId: string, result: Record<string, unknown>): void {
    if (!sessionId || result.degraded === true) {
      return;
    }
    const retrievalId = typeof result.retrieval_id === "string" ? result.retrieval_id.trim() : "";
    if (!retrievalId) {
      return;
    }

    const memoryIds = new Set<string>();
    const eventIds = new Set<string>();

    const collectMemory = (value: unknown) => {
      if (typeof value === "string" && value.trim()) {
        memoryIds.add(value.trim());
      }
    };
    const collectEvent = (value: unknown) => {
      if (typeof value === "string" && value.trim()) {
        eventIds.add(value.trim());
      }
    };
    const collectFromArray = (items: unknown, field: "memory_id" | "event_id") => {
      if (!Array.isArray(items)) {
        return;
      }
      for (const entry of items) {
        if (!entry || typeof entry !== "object") {
          continue;
        }
        const id = (entry as Record<string, unknown>)[field];
        if (field === "memory_id") {
          collectMemory(id);
        } else {
          collectEvent(id);
        }
      }
    };

    collectMemory(result.memory_id);
    collectFromArray(result.items, "memory_id");
    collectFromArray(result.memories, "memory_id");
    collectFromArray(result.graph, "memory_id");

    collectEvent(result.event_id);
    collectFromArray(result.events, "event_id");

    if (Array.isArray(result.sessions)) {
      for (const sess of result.sessions) {
        if (!sess || typeof sess !== "object") {
          continue;
        }
        const obj = sess as Record<string, unknown>;
        collectEvent(obj.best_event_id);
        collectFromArray(obj.events, "event_id");
      }
    }

    if (memoryIds.size > 0 || eventIds.size > 0) {
      this.recordRetrieval(sessionId, retrievalId, { memoryIds, eventIds });
    }
  }

  resolveTag(sessionId: string, kind: CitationKind, rawId: string): ResolvedCitation | null {
    const normalized = normalizeId(rawId);
    if (!normalized) {
      return null;
    }
    const list = this.refsBySession.get(sessionId);
    if (list) {
      // 1. Exact full UUID match (newest retrieval wins).
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const entry = list[i];
        if (entry.kind === kind && entry.fullId === normalized) {
          return { kind, fullId: entry.fullId, retrievalId: entry.retrievalId };
        }
      }

      // 2. Trailing short-ID / suffix match (must map to a single unambiguous full ID).
      let suffixMatch: TrackedRef | null = null;
      let suffixAmbiguous = false;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const entry = list[i];
        if (
          entry.kind === kind &&
          (entry.shortId === normalized || entry.fullId.endsWith(normalized))
        ) {
          if (!suffixMatch) {
            suffixMatch = entry;
          } else if (suffixMatch.fullId !== entry.fullId) {
            suffixAmbiguous = true;
            break;
          }
        }
      }
      if (suffixMatch && !suffixAmbiguous) {
        return { kind, fullId: suffixMatch.fullId, retrievalId: suffixMatch.retrievalId };
      }

      // 3. Unambiguous prefix fallback (supports UUIDv4/v5 prefixes without misattributing colliding UUIDv7 timestamps).
      let prefixMatch: TrackedRef | null = null;
      let prefixAmbiguous = false;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const entry = list[i];
        if (entry.kind === kind && entry.fullId.startsWith(normalized)) {
          if (!prefixMatch) {
            prefixMatch = entry;
          } else if (prefixMatch.fullId !== entry.fullId) {
            prefixAmbiguous = true;
            break;
          }
        }
      }
      if (prefixMatch && !prefixAmbiguous) {
        return { kind, fullId: prefixMatch.fullId, retrievalId: prefixMatch.retrievalId };
      }
    }

    if (FULL_UUID_RE.test(normalized)) {
      return {
        kind,
        fullId: normalized,
        retrievalId: null,
      };
    }

    return null;
  }

  private queueResolved(sessionId: string, tags: ParsedCitationTag[]): number {
    if (!sessionId || tags.length === 0) {
      return 0;
    }
    let pending = this.pendingBySession.get(sessionId);
    let added = 0;

    for (const tag of tags) {
      const resolved = this.resolveTag(sessionId, tag.kind, tag.rawId);
      if (!resolved) {
        continue;
      }
      if (!pending) {
        pending = [];
        this.pendingBySession.set(sessionId, pending);
      }
      const exists = pending.some(
        (p) =>
          p.kind === resolved.kind &&
          p.fullId === resolved.fullId &&
          p.retrievalId === resolved.retrievalId,
      );
      if (!exists) {
        pending.push(resolved);
        added += 1;
      }
    }

    return added;
  }

  /**
   * Handle omp's `assistant_message` hook: extract and buffer resolved citation tags,
   * then strip tags from existing text blocks while preserving block positions,
   * non-text blocks, and all other metadata required by omp's validator.
   */
  handleAssistantMessage(
    payload: OmpHookPayload | undefined,
    ctx: OmpContext | undefined,
  ): OmpAssistantMessageResult | undefined {
    const msg = payload?.message;
    if (!msg || !Array.isArray(msg.content)) {
      return undefined;
    }

    const sessionId = readSessionId(ctx);
    const allTags: ParsedCitationTag[] = [];
    let modified = false;

    const updatedContent: OmpContentPart[] = msg.content.map((part) => {
      if (
        !part ||
        typeof part !== "object" ||
        part.type !== "text" ||
        typeof part.text !== "string"
      ) {
        return part;
      }
      const res = stripCitationTags(part.text);
      if (res.tags.length > 0) {
        allTags.push(...res.tags);
      }
      if (!res.stripped) {
        return part;
      }
      modified = true;
      return { ...part, text: res.text };
    });

    if (sessionId && allTags.length > 0) {
      this.queueResolved(sessionId, allTags);
    }

    if (!modified) {
      return undefined;
    }
    return { content: updatedContent };
  }

  /**
   * Fallback tag observer for hosts or tests that emit `message_end` / `turn_end`
   * without first running `assistant_message`.
   */
  observeAssistantContent(
    sessionId: string | undefined,
    content: string | OmpContentPart[] | undefined,
  ): number {
    if (!sessionId || content === undefined) {
      return 0;
    }
    const tags: ParsedCitationTag[] = [];
    if (typeof content === "string") {
      tags.push(...stripCitationTags(content).tags);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part === "string") {
          tags.push(...stripCitationTags(part).tags);
        } else if (
          part &&
          typeof part === "object" &&
          part.type === "text" &&
          typeof part.text === "string"
        ) {
          tags.push(...stripCitationTags(part.text).tags);
        }
      }
    }
    return this.queueResolved(sessionId, tags);
  }

  /**
   * Synchronously consume any pending resolved citations for the session and dispatch
   * fire-and-forget `cite` bridge calls grouped by `retrieval_id`.
   */
  flushPendingCitations(
    session: BridgeSessionRef,
    bridge: BridgePort,
    answerSourceKey?: string,
  ): number {
    const pending = this.pendingBySession.get(session.harnessSessionId);
    if (!pending || pending.length === 0) {
      return 0;
    }
    this.pendingBySession.delete(session.harnessSessionId);

    const groups = new Map<
      string,
      { retrievalId: string | null; memoryIds: Set<string>; eventIds: Set<string> }
    >();
    for (const item of pending) {
      const groupKey = item.retrievalId ?? "";
      let group = groups.get(groupKey);
      if (!group) {
        group = {
          retrievalId: item.retrievalId,
          memoryIds: new Set<string>(),
          eventIds: new Set<string>(),
        };
        groups.set(groupKey, group);
      }
      if (item.kind === "mem") {
        group.memoryIds.add(item.fullId);
      } else {
        group.eventIds.add(item.fullId);
      }
    }

    let dispatched = 0;
    for (const group of groups.values()) {
      const args: Record<string, unknown> = { from_hook: true };
      if (group.retrievalId) {
        args.retrieval_id = group.retrievalId;
      }
      if (group.memoryIds.size > 0) {
        args.memory_ids = [...group.memoryIds];
      }
      if (group.eventIds.size > 0) {
        args.context_event_ids = [...group.eventIds];
      }
      if (answerSourceKey) {
        args.answer_source_key = answerSourceKey;
      }
      dispatched += 1;
      void bridge.call("cite", session, args).catch(() => undefined);
    }

    return dispatched;
  }

  pendingCount(sessionId: string): number {
    return this.pendingBySession.get(sessionId)?.length ?? 0;
  }

  clearSession(sessionId: string): void {
    this.refsBySession.delete(sessionId);
    this.pendingBySession.delete(sessionId);
  }

  createAssistantTextRenderer(): OmpAssistantTextRenderer {
    return ({ text, streaming }) => stripCitationTags(text, { streaming }).text;
  }
}
