/**
 * Non-blocking background memory extraction triggers for omp turns and compaction.
 *
 * Strictly synchronous & fire-and-forget:
 * - Main-session `user` `message_end` -> `extract_turn` bridge op (skipped for subagents,
 *   slash commands, and prompts shorter than 16 characters).
 * - Main-session `session_before_compact` / `session.compacting` -> `checkpoint_compact`
 *   bridge op (deduplicated per compaction cycle so overlapping hooks only enqueue once).
 * - Supports live in-session toggle via `/corvus capture on|off` without modifying `config.json`.
 */

import type { BridgePort, BridgeSessionRef } from "./bridge.ts";
import { type AutoCaptureConfig, parseAutoCaptureEnvOverride } from "./config.ts";
import { extractContentText } from "./mapper.ts";
import {
  type OmpContext,
  type OmpHookPayload,
  type OmpMessage,
  type OmpSessionEntry,
  isSubagentContext,
  readLeafId,
  readSessionRef,
} from "./omp.ts";

export const MIN_AUTO_CAPTURE_CHARS = 16;
const MAX_COMPACT_SUMMARY_CHARS = 8000;
const MAX_SEEN_KEYS = 256;

export interface AutoCaptureStatusSnapshot {
  enabled: boolean;
  source: "override" | "env" | "config";
  configuredEnabled: boolean;
  envOverride: boolean | null;
  sessionOverride: boolean | null;
  dispatchedTurns: number;
  dispatchedCompactions: number;
}

function formatMessagesForCompaction(messages: OmpMessage[]): string {
  const lines: string[] = [];
  for (const msg of messages) {
    if (!msg || (msg.role !== "user" && msg.role !== "assistant")) {
      continue;
    }
    const { text } = extractContentText(msg.content);
    const cleaned = text.trim();
    if (!cleaned) {
      continue;
    }
    lines.push(`[${msg.role}]: ${cleaned}`);
  }
  return lines.join("\n\n");
}

function messagesFromEntries(entries: OmpSessionEntry[]): OmpMessage[] {
  const out: OmpMessage[] = [];
  for (const entry of entries) {
    if (entry?.type === "message" && entry.message) {
      out.push(entry.message);
    }
  }
  return out;
}

function extractCompactSummaryText(payload: OmpHookPayload | undefined): string {
  if (!payload) {
    return "";
  }
  const sections: string[] = [];

  if (
    typeof payload.preparation?.previousSummary === "string" &&
    payload.preparation.previousSummary.trim()
  ) {
    sections.push(payload.preparation.previousSummary.trim());
  }

  const prepMessages: OmpMessage[] = [];
  if (Array.isArray(payload.preparation?.messagesToSummarize)) {
    prepMessages.push(...payload.preparation.messagesToSummarize);
  }
  if (Array.isArray(payload.preparation?.turnPrefixMessages)) {
    prepMessages.push(...payload.preparation.turnPrefixMessages);
  }
  if (prepMessages.length > 0) {
    const formatted = formatMessagesForCompaction(prepMessages);
    if (formatted) {
      sections.push(formatted);
    }
  } else if (Array.isArray(payload.messages) && payload.messages.length > 0) {
    const formatted = formatMessagesForCompaction(payload.messages);
    if (formatted) {
      sections.push(formatted);
    }
  } else if (Array.isArray(payload.branchEntries) && payload.branchEntries.length > 0) {
    const formatted = formatMessagesForCompaction(messagesFromEntries(payload.branchEntries));
    if (formatted) {
      sections.push(formatted);
    }
  } else if (payload.compactionEntry?.summary || payload.compactionEntry?.shortSummary) {
    const text = (
      payload.compactionEntry.summary ||
      payload.compactionEntry.shortSummary ||
      ""
    ).trim();
    if (text) {
      sections.push(text);
    }
  }

  const combined = sections.join("\n\n").trim();
  if (combined.length <= MAX_COMPACT_SUMMARY_CHARS) {
    return combined;
  }
  return combined.slice(0, MAX_COMPACT_SUMMARY_CHARS);
}

function rememberBounded(set: Set<string>, key: string): boolean {
  if (set.has(key)) {
    return false;
  }
  if (set.size >= MAX_SEEN_KEYS) {
    const oldest = set.keys().next().value;
    if (typeof oldest === "string") {
      set.delete(oldest);
    }
  }
  set.add(key);
  return true;
}

export class AutoCaptureController {
  private readonly bridge: BridgePort;
  private readonly config: AutoCaptureConfig;
  private enabledOverride: boolean | null = null;
  private dispatchedTurns = 0;
  private dispatchedCompactions = 0;
  private readonly seenTurnKeys = new Set<string>();
  private readonly seenCompactKeys = new Set<string>();

  constructor(bridge: BridgePort, config: AutoCaptureConfig) {
    this.bridge = bridge;
    this.config = config;
  }

  setEnabledOverride(enabled: boolean | null): void {
    this.enabledOverride = enabled;
  }

  effectiveEnabledState(): { enabled: boolean; source: "override" | "env" | "config" } {
    if (this.enabledOverride !== null) {
      return { enabled: this.enabledOverride, source: "override" };
    }
    const env = parseAutoCaptureEnvOverride();
    if (env !== undefined) {
      return { enabled: env, source: "env" };
    }
    return { enabled: this.config.enabled, source: "config" };
  }

  statusSnapshot(): AutoCaptureStatusSnapshot {
    const env = parseAutoCaptureEnvOverride();
    const effective = this.effectiveEnabledState();
    return {
      enabled: effective.enabled,
      source: effective.source,
      configuredEnabled: this.config.enabled,
      envOverride: env ?? null,
      sessionOverride: this.enabledOverride,
      dispatchedTurns: this.dispatchedTurns,
      dispatchedCompactions: this.dispatchedCompactions,
    };
  }

  /**
   * Synchronously trigger non-blocking `extract_turn` for eligible main-session user messages.
   */
  onUserMessage(
    session: BridgeSessionRef,
    userText: string | undefined,
    sourceKey: string | undefined,
    ctx: OmpContext | undefined,
  ): boolean {
    if (!this.effectiveEnabledState().enabled) {
      return false;
    }
    if (isSubagentContext(ctx)) {
      return false;
    }
    const trimmed = typeof userText === "string" ? userText.trim() : "";
    if (trimmed.length < MIN_AUTO_CAPTURE_CHARS || trimmed.startsWith("/")) {
      return false;
    }
    if (sourceKey) {
      const dedupeKey = `${session.harnessSessionId}:${sourceKey}`;
      if (!rememberBounded(this.seenTurnKeys, dedupeKey)) {
        return false;
      }
    }

    this.dispatchedTurns += 1;
    const args: Record<string, unknown> = { user_text: trimmed };
    if (sourceKey) {
      args.source_key = sourceKey;
    }
    void this.bridge.call("extract_turn", session, args).catch(() => undefined);
    return true;
  }

  /**
   * Synchronously trigger non-blocking `checkpoint_compact` on `session_before_compact`
   * or `session.compacting`, deduplicated per compaction cycle.
   */
  onCompacting(
    _eventName: "session_before_compact" | "session.compacting",
    payload: OmpHookPayload | undefined,
    ctx: OmpContext | undefined,
  ): boolean {
    if (!this.effectiveEnabledState().enabled) {
      return false;
    }
    if (isSubagentContext(ctx)) {
      return false;
    }

    const ref = readSessionRef(ctx);
    const hsid =
      ref.harnessSessionId ??
      (typeof payload?.sessionId === "string" && payload.sessionId.trim()
        ? payload.sessionId.trim()
        : undefined);
    if (!hsid) {
      return false;
    }

    const summary = extractCompactSummaryText(payload);
    if (summary.length < MIN_AUTO_CAPTURE_CHARS) {
      return false;
    }

    const leafId = readLeafId(ctx);
    const sourceKey = `compact:${leafId ?? summary.slice(0, 64)}`;
    const dedupeKey = `${hsid}:${sourceKey}`;
    if (!rememberBounded(this.seenCompactKeys, dedupeKey)) {
      return false;
    }

    this.dispatchedCompactions += 1;
    const session: BridgeSessionRef = {
      harnessSessionId: hsid,
      cwd: ref.cwd,
      project: ref.project,
    };
    void this.bridge
      .call("checkpoint_compact", session, {
        summary,
        source_key: sourceKey,
      })
      .catch(() => undefined);
    return true;
  }
}
