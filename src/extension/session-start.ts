/**
 * Session-start memory rules + active memories and gated per-turn auto-recall
 * via omp's `before_agent_start` hook.
 *
 * - Once per `(sessionId, compactionEpoch)`: injects `# Corvus Memory` usage/citation rules
 *   plus bounded active memories formatted with 8-char IDs (`[mem:<8-char>]`), feeding shown
 *   IDs into `CitationTracker` and `shownInEpoch`.
 * - On subsequent main-session turns in the same epoch (when per-turn recall is enabled):
 *   gates on `prompt.length >= 16`, non-slash, `reason !== "revive"`, and non-subagent, then
 *   calls `prompt_context` with a tight fail-open timeout (default 300 ms), deduplicating
 *   against `shownInEpoch` and feeding returned IDs into `CitationTracker`.
 * - Injects strictly via `{ message: { customType: "corvus-memory", content, display: false, attribution: "agent" } }`
 *   without ever reading or mutating `payload.systemPrompt`.
 */

import type { BridgeCallResult, BridgePort } from "./bridge.ts";
import { type CitationTracker, shortCitationId } from "./citations.ts";
import {
  DEFAULT_PER_TURN_RECALL_CONFIG,
  type PerTurnRecallConfig,
  type SessionStartConfig,
  parsePerTurnRecallEnvOverride,
  parseSessionStartEnvOverride,
} from "./config.ts";
import {
  type FailureReporter,
  type OmpContext,
  type OmpHookPayload,
  isSubagentContext,
  readBranchEntries,
  readSessionId,
  readSessionRef,
  stringListOrUndefined,
} from "./omp.ts";

export const CORVUS_MEMORY_CUSTOM_TYPE = "corvus-memory";
export const MIN_PER_TURN_PROMPT_CHARS = 16;

export const CORVUS_MEMORY_RULES = [
  "# Corvus Memory",
  "- Tools: `memory_search` (memories, graph, past sessions), `memory_inspect` (sources/events/graph/status), `memory_write` (store memories/relations or batch `items`), `memory_review` (retire/quarantine/confirm/flag_contradiction; never approve).",
  "- Cite relied-upon memories inline as `[[mem:<id>]]` and past events as `[[ev:<id>]]` using the shown 8-char ID or full UUID (auto-recorded and stripped before display).",
  "- Store durable user preferences, decisions, environment facts, and corrections with `memory_write`; set `scope` to the current project (default) for repo specifics, `stack:<name>` (e.g. `stack:python`, `stack:typescript`, `stack:marimo`) for cross-repo language/framework rules, or `global` only for stack-agnostic preferences.",
].join("\n");

const RULES_MIN_BUDGET_HEADROOM = 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BRACKET_UUID_RE =
  /\[[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}([0-9a-f]{8})\]/gi;

interface SessionContextResult {
  degraded?: boolean;
  reason?: string;
  retrieval_id?: string | null;
  request_event_id?: string | null;
  strategy?: string;
  scopes?: string[];
  detected_stacks?: string[];
  skipped_stack_count?: number;
  skipped_stacks?: string[];
  text?: string;
  items?: Array<Record<string, unknown>>;
  shown_count?: number;
  not_shown_count?: number;
  char_count?: number;
  max_chars?: number;
}

export interface SessionStartInjectionResult {
  message: {
    customType: typeof CORVUS_MEMORY_CUSTOM_TYPE;
    content: string;
    display: false;
    attribution: "agent";
  };
}

export interface SessionStartPreviewOptions {
  query?: string;
}

export type PerTurnPreviewResult =
  | { kind: "error"; query: string; code: string; message: string }
  | { kind: "degraded"; query: string; reason: string }
  | {
      kind: "ok";
      query: string;
      content: string | null;
      retrievalId: string | null;
      shownCount: number;
      notShownCount: number;
      maxChars: number;
    };

export type SessionStartPreviewResult =
  | { kind: "no_session"; status: SessionStartStatusSnapshot }
  | { kind: "error"; code: string; message: string; status: SessionStartStatusSnapshot }
  | { kind: "degraded"; reason: string; status: SessionStartStatusSnapshot }
  | {
      kind: "ok";
      content: string | null;
      retrievalId: string | null;
      shownCount: number;
      notShownCount: number;
      maxChars: number;
      scopes?: string[];
      detectedStacks?: string[];
      skippedStackCount?: number;
      skippedStacks?: string[];
      perTurn?: PerTurnPreviewResult;
      status: SessionStartStatusSnapshot;
    };

export interface PerTurnRecallStatusSnapshot {
  enabled: boolean;
  source: "override" | "env" | "config";
  maxChars: number;
  maxItems: number;
  timeoutMs: number;
  minScore: number;
  configuredEnabled: boolean;
  envOverride: boolean | null;
}

export interface SessionStartStatusSnapshot {
  enabled: boolean;
  source: "override" | "env" | "config";
  maxChars: number;
  maxItems: number;
  timeoutMs: number;
  injectedInCurrentSession: boolean;
  configuredEnabled: boolean;
  envOverride: boolean | null;
  sessionOverride: boolean | null;
  perTurnRecall: PerTurnRecallStatusSnapshot;
}

export interface PerTurnInjectionRecord {
  query: string;
  content: string;
  retrievalId: string | null;
  shownCount: number;
  notShownCount: number | null;
  maxChars: number;
  injectedAt?: string;
}

export interface SessionInjectionRecord {
  source: "live" | "branch";
  sessionId: string;
  compactionEpoch: string;
  content: string;
  retrievalId: string | null;
  shownCount: number | null;
  notShownCount: number | null;
  charCount: number;
  maxChars: number;
  scopes?: string[];
  detectedStacks?: string[];
  injectedAt?: string;
  perTurnInjections: PerTurnInjectionRecord[];
}

export interface SessionStartInjectorOptions {
  perTurnRecall?: PerTurnRecallConfig;
  citations?: CitationTracker;
  clock?: () => string;
}

function computeBridgeMaxChars(configuredMaxChars: number): number {
  const maxChars = Math.max(1, Math.floor(configuredMaxChars));
  const rulesReserve = CORVUS_MEMORY_RULES.length + 2;
  if (maxChars > rulesReserve + RULES_MIN_BUDGET_HEADROOM) {
    return maxChars - rulesReserve;
  }
  return maxChars;
}

function shortenMemoryIdsInText(text: string): string {
  return text.replace(
    BRACKET_UUID_RE,
    (_match, shortId: string) => `[mem:${shortId.toLowerCase()}]`,
  );
}

function renderActiveMemoriesText(data: SessionContextResult): string {
  if (Array.isArray(data.items) && data.items.length > 0) {
    const structuredLines: string[] = [];
    for (const item of data.items) {
      if (!item || typeof item !== "object") {
        continue;
      }
      if (item.injected === false) {
        continue;
      }
      const mid = typeof item.memory_id === "string" ? item.memory_id.trim() : "";
      const content = typeof item.content === "string" ? item.content.trim() : "";
      const scope = typeof item.scope === "string" ? item.scope.trim() : "";
      const type = typeof item.type === "string" ? item.type.trim() : "";
      if (!mid || !content || !scope || !type) {
        structuredLines.length = 0;
        break;
      }
      const shortId = UUID_RE.test(mid) ? `mem:${shortCitationId(mid)}` : mid;
      const singleLine = content.replace(/\s+/g, " ");
      structuredLines.push(`- [${shortId}] (${scope}/${type}) ${singleLine}`);
    }
    if (structuredLines.length > 0) {
      return ["# Active memories", ...structuredLines].join("\n");
    }
  }
  const raw = typeof data.text === "string" ? data.text.trimEnd() : "";
  return raw ? shortenMemoryIdsInText(raw) : "";
}

type PreviewBridgeUnwrap<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      failure:
        | { kind: "error"; code: string; message: string }
        | { kind: "degraded"; reason: string };
    };

async function unwrapPreviewBridgeCall<T extends { degraded?: boolean; reason?: string }>(
  call: () => Promise<BridgeCallResult<T>>,
): Promise<PreviewBridgeUnwrap<T>> {
  let res: BridgeCallResult<T>;
  try {
    res = await call();
  } catch (err) {
    return {
      ok: false,
      failure: {
        kind: "error",
        code: "internal_error",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      failure: {
        kind: "error",
        code: res.error.code,
        message: res.error.message,
      },
    };
  }

  const data = res.result;
  if (!data || data.degraded) {
    const reason =
      typeof data?.reason === "string" && data.reason.trim() ? data.reason : "ledger unreachable";
    return { ok: false, failure: { kind: "degraded", reason } };
  }

  return { ok: true, data };
}

function extractShownMemoryIds(data: SessionContextResult): string[] {
  if (!Array.isArray(data.items)) {
    return [];
  }
  const ids: string[] = [];
  for (const item of data.items) {
    if (!item || typeof item !== "object" || item.injected === false) {
      continue;
    }
    const mid = typeof item.memory_id === "string" ? item.memory_id.trim() : "";
    if (mid) {
      ids.push(mid);
    }
  }
  return ids;
}

function trimLinesToBudget(text: string, budget: number): string {
  if (budget <= 0) {
    return "";
  }
  if (text.length <= budget) {
    return text;
  }
  const lines = text.split("\n");
  const kept: string[] = [];
  let currentLength = 0;
  for (const line of lines) {
    const nextLength = kept.length === 0 ? line.length : currentLength + 1 + line.length;
    if (nextLength > budget) {
      break;
    }
    kept.push(line);
    currentLength = nextLength;
  }
  return kept.join("\n");
}

function trimToMaxChars(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  const lineTrimmed = trimLinesToBudget(text, maxChars);
  if (lineTrimmed && (lineTrimmed.includes("\n") || !text.startsWith("# "))) {
    return lineTrimmed;
  }
  return text.slice(0, maxChars);
}

function composeSessionStartContent(
  memoriesText: string,
  configuredMaxChars: number,
  options: { includeRulesWhenEmpty?: boolean } = {},
): string | null {
  const maxChars = Math.max(1, Math.floor(configuredMaxChars));
  const cleanMemories = memoriesText.trimEnd();

  if (!cleanMemories) {
    if (options.includeRulesWhenEmpty && CORVUS_MEMORY_RULES.length <= maxChars) {
      return CORVUS_MEMORY_RULES;
    }
    return null;
  }

  const rulesPrefix = `${CORVUS_MEMORY_RULES}\n\n`;
  if (maxChars > rulesPrefix.length + RULES_MIN_BUDGET_HEADROOM) {
    const budgetForMemories = maxChars - rulesPrefix.length;
    const trimmedMemories = trimLinesToBudget(cleanMemories, budgetForMemories);
    if (trimmedMemories && (trimmedMemories.includes("\n") || !cleanMemories.startsWith("# "))) {
      return `${rulesPrefix}${trimmedMemories}`;
    }
  }

  const withoutRules = trimToMaxChars(cleanMemories, maxChars);
  return withoutRules || null;
}

const MEMORY_BULLET_RE = /^- \[(?:mem:)?[0-9a-z-]+\]\s/i;

function extractCustomMessageText(entry: {
  content?: string | Array<{ type?: string; text?: string }>;
  message?: { content?: string | Array<{ type?: string; text?: string }> };
}): string | null {
  const raw = entry.content ?? entry.message?.content;
  if (typeof raw === "string") {
    return raw.trimEnd() || null;
  }
  if (Array.isArray(raw)) {
    const parts = raw
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text ?? "");
    const joined = parts.join("\n").trimEnd();
    return joined || null;
  }
  return null;
}

function countRenderedMemoryBullets(content: string): number {
  let count = 0;
  for (const line of content.split("\n")) {
    if (MEMORY_BULLET_RE.test(line.trimStart())) {
      count += 1;
    }
  }
  return count;
}

export class SessionStartInjector {
  private readonly bridge: BridgePort;
  private readonly config: SessionStartConfig;
  private readonly perTurnConfig: PerTurnRecallConfig;
  private readonly citations?: CitationTracker;
  private readonly clock: () => string;
  private readonly report: FailureReporter;
  private readonly attemptedEpochs = new Set<string>();
  private readonly injectedSessions = new Set<string>();
  private readonly shownInEpoch = new Map<string, Set<string>>();
  private readonly epochInjections = new Map<string, SessionInjectionRecord>();
  private enabledOverride: boolean | null = null;
  private reported = false;

  constructor(
    bridge: BridgePort,
    config: SessionStartConfig,
    report: FailureReporter,
    options: SessionStartInjectorOptions = {},
  ) {
    this.bridge = bridge;
    this.config = config;
    this.perTurnConfig = options.perTurnRecall ?? { ...DEFAULT_PER_TURN_RECALL_CONFIG };
    this.citations = options.citations;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.report = report;
  }

  getConfig(): SessionStartConfig {
    return { ...this.config };
  }

  getPerTurnConfig(): PerTurnRecallConfig {
    return { ...this.perTurnConfig };
  }

  setEnabledOverride(enabled: boolean | null): void {
    this.enabledOverride = enabled;
  }

  effectiveEnabledState(): { enabled: boolean; source: "override" | "env" | "config" } {
    if (this.enabledOverride !== null) {
      return { enabled: this.enabledOverride, source: "override" };
    }
    const env = parseSessionStartEnvOverride();
    if (env !== undefined) {
      return { enabled: env, source: "env" };
    }
    return { enabled: this.config.enabled, source: "config" };
  }

  effectivePerTurnState(): { enabled: boolean; source: "override" | "env" | "config" } {
    if (this.enabledOverride === false) {
      return { enabled: false, source: "override" };
    }
    const env = parsePerTurnRecallEnvOverride();
    if (env !== undefined) {
      return { enabled: env, source: "env" };
    }
    return { enabled: this.perTurnConfig.enabled, source: "config" };
  }

  private recordShownInEpoch(dedupeKey: string, memoryIds: string[]): void {
    if (memoryIds.length === 0) {
      return;
    }
    let set = this.shownInEpoch.get(dedupeKey);
    if (!set) {
      set = new Set<string>();
      this.shownInEpoch.set(dedupeKey, set);
    }
    for (const id of memoryIds) {
      set.add(id.toLowerCase());
    }
  }

  private getExcludedUuidsForEpoch(dedupeKey: string): string[] {
    const set = this.shownInEpoch.get(dedupeKey);
    if (!set || set.size === 0) {
      return [];
    }
    const out: string[] = [];
    for (const id of set) {
      if (UUID_RE.test(id)) {
        out.push(id);
      }
    }
    return out;
  }

  private inspectBranchState(ctx: OmpContext | undefined): {
    compactionEpoch: string;
    alreadyInjectedOnBranch: boolean;
    branchSessionStartContent: string | null;
    branchPerTurnContents: string[];
  } {
    const entries = readBranchEntries(ctx);
    let lastCompactionIdx = -1;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i]?.type === "compaction") {
        lastCompactionIdx = i;
        break;
      }
    }
    const compactionEpoch =
      lastCompactionIdx >= 0
        ? entries[lastCompactionIdx]?.id?.trim() || `compaction-${lastCompactionIdx}`
        : "root";
    const entriesAfterCompaction =
      lastCompactionIdx >= 0 ? entries.slice(lastCompactionIdx + 1) : entries;
    let alreadyInjectedOnBranch = false;
    let branchSessionStartContent: string | null = null;
    const branchPerTurnContents: string[] = [];
    for (const entry of entriesAfterCompaction) {
      if (entry?.type !== "custom_message" || entry?.customType !== CORVUS_MEMORY_CUSTOM_TYPE) {
        continue;
      }
      const text = extractCustomMessageText(entry);
      if (text?.startsWith("# Relevant memories")) {
        branchPerTurnContents.push(text);
        continue;
      }
      alreadyInjectedOnBranch = true;
      if (text && branchSessionStartContent === null) {
        branchSessionStartContent = text;
      }
    }
    return {
      compactionEpoch,
      alreadyInjectedOnBranch,
      branchSessionStartContent,
      branchPerTurnContents,
    };
  }

  getLastInjection(ctx: OmpContext | undefined): SessionInjectionRecord | null {
    const sessionId = readSessionId(ctx);
    if (!sessionId) {
      return null;
    }
    const branch = this.inspectBranchState(ctx);
    const dedupeKey = `${sessionId}:${branch.compactionEpoch}`;
    const cached = this.epochInjections.get(dedupeKey);
    if (cached) {
      return {
        ...cached,
        ...(cached.scopes ? { scopes: [...cached.scopes] } : {}),
        ...(cached.detectedStacks ? { detectedStacks: [...cached.detectedStacks] } : {}),
        perTurnInjections: cached.perTurnInjections.map((item) => ({ ...item })),
      };
    }

    if (!branch.alreadyInjectedOnBranch && branch.branchPerTurnContents.length === 0) {
      return null;
    }

    const content = branch.branchSessionStartContent ?? "";
    return {
      source: "branch",
      sessionId,
      compactionEpoch: branch.compactionEpoch,
      content,
      retrievalId: null,
      shownCount: content ? countRenderedMemoryBullets(content) : null,
      notShownCount: null,
      charCount: content.length,
      maxChars: this.config.maxChars,
      perTurnInjections: branch.branchPerTurnContents.map((ptContent) => ({
        query: "",
        content: ptContent,
        retrievalId: null,
        shownCount: countRenderedMemoryBullets(ptContent),
        notShownCount: null,
        maxChars: this.perTurnConfig.maxChars,
      })),
    };
  }

  private fetchSessionContext(
    sessionId: string,
    ctx: OmpContext | undefined,
    options: { includeDiagnostics?: boolean } = {},
  ) {
    const { cwd, project } = readSessionRef(ctx);
    const bridgeMaxChars = computeBridgeMaxChars(this.config.maxChars);
    const args: Record<string, unknown> = {
      max_chars: bridgeMaxChars,
      max_items: this.config.maxItems,
    };
    if (options.includeDiagnostics) {
      args.include_diagnostics = true;
    }
    return this.bridge.call<SessionContextResult>(
      "session_context",
      {
        harnessSessionId: sessionId,
        cwd,
        project,
      },
      args,
      {
        timeoutMs: this.config.timeoutMs,
      },
    );
  }

  private fetchPromptContext(
    sessionId: string,
    query: string,
    excludeMemoryIds: string[],
    ctx: OmpContext | undefined,
  ) {
    const { cwd, project } = readSessionRef(ctx);
    const args: Record<string, unknown> = {
      query,
      min_score: this.perTurnConfig.minScore,
      max_items: this.perTurnConfig.maxItems,
      max_chars: this.perTurnConfig.maxChars,
    };
    if (excludeMemoryIds.length > 0) {
      args.exclude_memory_ids = excludeMemoryIds;
    }
    return this.bridge.call<SessionContextResult>(
      "prompt_context",
      {
        harnessSessionId: sessionId,
        cwd,
        project,
      },
      args,
      {
        timeoutMs: this.perTurnConfig.timeoutMs,
      },
    );
  }

  statusSnapshot(sessionId?: string, ctx?: OmpContext): SessionStartStatusSnapshot {
    const env = parseSessionStartEnvOverride();
    const effective = this.effectiveEnabledState();
    const perTurnEnv = parsePerTurnRecallEnvOverride();
    const perTurnEff = this.effectivePerTurnState();
    const cleanSid =
      typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : undefined;
    let injectedInCurrentSession = cleanSid ? this.injectedSessions.has(cleanSid) : false;
    if (!injectedInCurrentSession && ctx) {
      injectedInCurrentSession = this.inspectBranchState(ctx).alreadyInjectedOnBranch;
    }
    return {
      enabled: effective.enabled,
      source: effective.source,
      maxChars: this.config.maxChars,
      maxItems: this.config.maxItems,
      timeoutMs: this.config.timeoutMs,
      injectedInCurrentSession,
      configuredEnabled: this.config.enabled,
      envOverride: env ?? null,
      sessionOverride: this.enabledOverride,
      perTurnRecall: {
        enabled: perTurnEff.enabled,
        source: perTurnEff.source,
        maxChars: this.perTurnConfig.maxChars,
        maxItems: this.perTurnConfig.maxItems,
        timeoutMs: this.perTurnConfig.timeoutMs,
        minScore: this.perTurnConfig.minScore,
        configuredEnabled: this.perTurnConfig.enabled,
        envOverride: perTurnEnv ?? null,
      },
    };
  }

  private async previewPerTurnRecall(
    sessionId: string,
    query: string,
    excludeMemoryIds: string[],
    ctx: OmpContext | undefined,
  ): Promise<PerTurnPreviewResult> {
    const unwrapped = await unwrapPreviewBridgeCall(() =>
      this.fetchPromptContext(sessionId, query, excludeMemoryIds, ctx),
    );
    if (!unwrapped.ok) {
      return { ...unwrapped.failure, query };
    }

    const ptData = unwrapped.data;
    const rawText = typeof ptData.text === "string" ? ptData.text.trimEnd() : "";
    const trimmed = rawText ? trimToMaxChars(rawText, this.perTurnConfig.maxChars) : "";
    return {
      kind: "ok",
      query,
      content: trimmed || null,
      retrievalId: ptData.retrieval_id ?? null,
      shownCount: typeof ptData.shown_count === "number" ? ptData.shown_count : 0,
      notShownCount: typeof ptData.not_shown_count === "number" ? ptData.not_shown_count : 0,
      maxChars: this.perTurnConfig.maxChars,
    };
  }

  async preview(
    ctx: OmpContext | undefined,
    options: SessionStartPreviewOptions = {},
  ): Promise<SessionStartPreviewResult> {
    const sessionId = readSessionId(ctx);
    const status = this.statusSnapshot(sessionId, ctx);
    if (!sessionId) {
      return { kind: "no_session", status };
    }

    const unwrapped = await unwrapPreviewBridgeCall(() =>
      this.fetchSessionContext(sessionId, ctx, { includeDiagnostics: true }),
    );
    if (!unwrapped.ok) {
      return { ...unwrapped.failure, status };
    }

    const data = unwrapped.data;
    const retrievalId = data.retrieval_id ?? null;
    const shownCount = typeof data.shown_count === "number" ? data.shown_count : 0;
    const notShownCount = typeof data.not_shown_count === "number" ? data.not_shown_count : 0;
    const memoriesText = renderActiveMemoriesText(data);
    const content = composeSessionStartContent(memoriesText, this.config.maxChars, {
      includeRulesWhenEmpty: false,
    });
    const scopes = stringListOrUndefined(data.scopes);
    const detectedStacks = stringListOrUndefined(data.detected_stacks);
    const skippedStackCount =
      typeof data.skipped_stack_count === "number" ? data.skipped_stack_count : undefined;
    const skippedStacks = stringListOrUndefined(data.skipped_stacks);

    const trimmedQuery = typeof options.query === "string" ? options.query.trim() : "";
    let perTurn: PerTurnPreviewResult | undefined;
    if (trimmedQuery) {
      const shownUuids = extractShownMemoryIds(data).filter((id) => UUID_RE.test(id));
      perTurn = await this.previewPerTurnRecall(sessionId, trimmedQuery, shownUuids, ctx);
    }

    return {
      kind: "ok",
      content,
      retrievalId,
      shownCount,
      notShownCount,
      maxChars: this.config.maxChars,
      ...(scopes !== undefined ? { scopes } : {}),
      ...(detectedStacks !== undefined ? { detectedStacks } : {}),
      ...(skippedStackCount !== undefined ? { skippedStackCount } : {}),
      ...(skippedStacks !== undefined ? { skippedStacks } : {}),
      ...(perTurn !== undefined ? { perTurn } : {}),
      status,
    };
  }

  private reportOnce(message: string): void {
    if (this.reported) {
      return;
    }
    this.reported = true;
    try {
      this.report(message);
    } catch {
      // Never let warning reporting crash omp.
    }
  }

  private async handlePerTurnRecall(
    sessionId: string,
    dedupeKey: string,
    ctx: OmpContext | undefined,
    payload: OmpHookPayload | undefined,
  ): Promise<SessionStartInjectionResult | undefined> {
    if (!this.effectivePerTurnState().enabled) {
      return undefined;
    }
    if (isSubagentContext(ctx)) {
      return undefined;
    }
    if (payload?.reason === "revive") {
      return undefined;
    }
    const rawPrompt = typeof payload?.prompt === "string" ? payload.prompt.trim() : "";
    if (rawPrompt.length < MIN_PER_TURN_PROMPT_CHARS || rawPrompt.startsWith("/")) {
      return undefined;
    }

    try {
      const exclude = this.getExcludedUuidsForEpoch(dedupeKey);
      const res = await this.fetchPromptContext(sessionId, rawPrompt, exclude, ctx);
      if (!res.ok) {
        return undefined;
      }
      const data = res.result;
      if (!data || data.degraded || typeof data.text !== "string") {
        return undefined;
      }
      const trimmed = trimToMaxChars(data.text.trimEnd(), this.perTurnConfig.maxChars);
      if (!trimmed) {
        return undefined;
      }

      const shownIds = extractShownMemoryIds(data);
      this.recordShownInEpoch(dedupeKey, shownIds);
      if (this.citations && typeof data.retrieval_id === "string" && data.retrieval_id.trim()) {
        this.citations.recordRetrieval(sessionId, data.retrieval_id, { memoryIds: shownIds });
      }

      const ptRecord: PerTurnInjectionRecord = {
        query: rawPrompt,
        content: trimmed,
        retrievalId: data.retrieval_id ?? null,
        shownCount:
          typeof data.shown_count === "number"
            ? data.shown_count
            : shownIds.length || countRenderedMemoryBullets(trimmed),
        notShownCount: typeof data.not_shown_count === "number" ? data.not_shown_count : null,
        maxChars: this.perTurnConfig.maxChars,
        injectedAt: this.clock(),
      };
      const existing = this.epochInjections.get(dedupeKey);
      if (existing) {
        existing.perTurnInjections.push(ptRecord);
      } else {
        const branch = this.inspectBranchState(ctx);
        const branchContent = branch.branchSessionStartContent ?? "";
        this.epochInjections.set(dedupeKey, {
          source: branchContent ? "branch" : "live",
          sessionId,
          compactionEpoch: branch.compactionEpoch,
          content: branchContent,
          retrievalId: null,
          shownCount: branchContent ? countRenderedMemoryBullets(branchContent) : null,
          notShownCount: null,
          charCount: branchContent.length,
          maxChars: this.config.maxChars,
          perTurnInjections: [ptRecord],
        });
      }

      return {
        message: {
          customType: CORVUS_MEMORY_CUSTOM_TYPE,
          content: trimmed,
          display: false,
          attribution: "agent",
        },
      };
    } catch {
      // Per-turn auto-recall always fails open.
      return undefined;
    }
  }

  async handleBeforeAgentStart(
    ctx: OmpContext | undefined,
    payload?: OmpHookPayload,
  ): Promise<SessionStartInjectionResult | undefined> {
    const sessionStartEnabled = this.effectiveEnabledState().enabled;
    const perTurnEnabled = this.effectivePerTurnState().enabled;
    if (!sessionStartEnabled && !perTurnEnabled) {
      return undefined;
    }

    const sessionId = readSessionId(ctx);
    if (!sessionId) {
      return undefined;
    }

    const { compactionEpoch, alreadyInjectedOnBranch } = this.inspectBranchState(ctx);
    const dedupeKey = `${sessionId}:${compactionEpoch}`;

    if (this.attemptedEpochs.has(dedupeKey)) {
      return this.handlePerTurnRecall(sessionId, dedupeKey, ctx, payload);
    }

    if (alreadyInjectedOnBranch) {
      this.attemptedEpochs.add(dedupeKey);
      this.injectedSessions.add(sessionId);
      return this.handlePerTurnRecall(sessionId, dedupeKey, ctx, payload);
    }

    if (!sessionStartEnabled) {
      return this.handlePerTurnRecall(sessionId, dedupeKey, ctx, payload);
    }

    try {
      const res = await this.fetchSessionContext(sessionId, ctx);

      if (!res.ok) {
        if (!res.transportFailure && res.error.code !== "aborted" && res.error.code !== "closed") {
          this.reportOnce(
            `corvus: session-start memory injection error (${res.error.code}: ${res.error.message})`,
          );
        }
        return undefined;
      }

      const data = res.result;
      if (!data || data.degraded) {
        if (data?.degraded) {
          const reason = data.reason ? ` (${data.reason})` : "";
          this.reportOnce(`corvus: session-start memory injection degraded${reason}`);
        }
        return undefined;
      }

      const memoriesText = renderActiveMemoriesText(data);
      const finalContent = composeSessionStartContent(memoriesText, this.config.maxChars, {
        includeRulesWhenEmpty: true,
      });
      if (!finalContent) {
        return undefined;
      }

      const shownIds = extractShownMemoryIds(data);
      this.recordShownInEpoch(dedupeKey, shownIds);
      if (this.citations && typeof data.retrieval_id === "string" && data.retrieval_id.trim()) {
        this.citations.recordRetrieval(sessionId, data.retrieval_id, { memoryIds: shownIds });
      }

      const scopes = stringListOrUndefined(data.scopes);
      const detectedStacks = stringListOrUndefined(data.detected_stacks);
      this.epochInjections.set(dedupeKey, {
        source: "live",
        sessionId,
        compactionEpoch,
        content: finalContent,
        retrievalId: data.retrieval_id ?? null,
        shownCount: typeof data.shown_count === "number" ? data.shown_count : shownIds.length,
        notShownCount: typeof data.not_shown_count === "number" ? data.not_shown_count : null,
        charCount: finalContent.length,
        maxChars: this.config.maxChars,
        ...(scopes !== undefined ? { scopes } : {}),
        ...(detectedStacks !== undefined ? { detectedStacks } : {}),
        injectedAt: this.clock(),
        perTurnInjections: [],
      });

      this.injectedSessions.add(sessionId);
      return {
        message: {
          customType: CORVUS_MEMORY_CUSTOM_TYPE,
          content: finalContent,
          display: false,
          attribution: "agent",
        },
      };
    } catch (err) {
      this.reportOnce(
        `corvus: session-start memory injection failed (${err instanceof Error ? err.message : err})`,
      );
      return undefined;
    } finally {
      this.attemptedEpochs.add(dedupeKey);
    }
  }
}
