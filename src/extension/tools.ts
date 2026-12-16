/**
 * Consolidated native omp memory tools (4-tool surface) backed by `mem bridge`.
 *
 * Registers `memory_search`, `memory_inspect`, `memory_write`, and `memory_review`
 * with strict JSON schemas (`additionalProperties: false`), feeds returned
 * `(retrieval_id, memory_ids, event_ids)` into `CitationTracker` for inline
 * `[[mem:...]]` / `[[ev:...]]` auto-citations, and enforces human-only `approve`
 * refusal before any bridge call.
 */

import type { BridgeCallResult, BridgeOp, BridgePort, BridgeSessionRef } from "./bridge.ts";
import type { CitationTracker } from "./citations.ts";
import {
  type OmpContext,
  type OmpExtensionAPI,
  type OmpHost,
  type OmpToolDefinition,
  type OmpToolResult,
  readSessionRef,
} from "./omp.ts";

export const MEMORY_TOOL_NAMES = [
  "memory_search",
  "memory_inspect",
  "memory_write",
  "memory_review",
] as const;

export type MemoryToolName = (typeof MEMORY_TOOL_NAMES)[number];

const MEMORY_TYPES = ["fact", "preference", "decision", "procedure", "observation", "profile"];
const TRUST_LEVELS = ["user", "agent", "tool"];
// Never expose "approve" to in-omp tools; approval stays human-only via `mem review`.
const AGENT_REVIEW_ACTIONS = ["retire", "quarantine", "confirm", "flag_contradiction"];

const APPROVE_REFUSAL_MESSAGE =
  "Agents cannot approve memories from omp. Ask the human to run `mem review` in a terminal.";

export interface ToolRegistryOptions {
  timeoutMs?: number;
  toolTimeoutMs?: number;
  disabledReason?: string;
  host?: OmpHost;
  citations?: CitationTracker;
}

function jsonToolResult(details: Record<string, unknown>, isError = false): OmpToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(details, null, 2) }],
    details,
    isError,
  };
}

function requireSessionRef(ctx: OmpContext | undefined): BridgeSessionRef | null {
  const ref = readSessionRef(ctx);
  if (!ref.harnessSessionId) {
    return null;
  }
  return {
    harnessSessionId: ref.harnessSessionId,
    cwd: ref.cwd,
    project: ref.project,
  };
}

function missingSessionResult(toolName: string): OmpToolResult {
  return jsonToolResult(
    {
      ok: false,
      error: "missing_session",
      message: `${toolName}: active omp session id is unavailable from sessionManager`,
    },
    true,
  );
}

function formatBridgeFailure(
  op: BridgeOp,
  result: Extract<BridgeCallResult, { ok: false }>,
  modeHint?: string,
): OmpToolResult {
  const details: Record<string, unknown> = {
    ok: false,
    error: result.error.code,
    message: result.error.message,
  };

  if (result.transportFailure) {
    if (op === "memory_search") {
      return jsonToolResult(
        {
          degraded: true,
          reason: result.error.message,
          retrieval_id: null,
          request_event_id: null,
          strategy: "omni_recall_v1",
          memories: [],
          graph: [],
          events: [],
          returned_memories: 0,
          returned_graph: 0,
          returned_events: 0,
          truncated: false,
          char_count: 0,
        },
        false,
      );
    }
    if (op === "memory_inspect") {
      if (modeHint === "status") {
        return jsonToolResult(
          {
            mode: "status",
            reachable: false,
            reason: result.error.message,
          },
          false,
        );
      }
      return jsonToolResult(
        {
          degraded: true,
          reason: result.error.message,
          retrieval_id: null,
          request_event_id: null,
          mode: modeHint ?? "inspect",
          found: false,
          items: [],
          events: [],
          truncated: false,
        },
        false,
      );
    }
    if (op === "memory_write") {
      return jsonToolResult({ ...details, queued: false }, true);
    }
  }

  return jsonToolResult(details, true);
}

function stringListOrUndefined(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((item): item is string => typeof item === "string");
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function boolOrDefault(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function clampedInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function intOrUndefined(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.trunc(value);
}

function numberOrUndefined(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return value;
}

function compactArgs(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function normalizeRelation(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  return compactArgs({
    subject: stringOrUndefined(obj.subject),
    predicate: stringOrUndefined(obj.predicate),
    object: stringOrUndefined(obj.object),
    subject_type: stringOrUndefined(obj.subject_type),
    object_type: stringOrUndefined(obj.object_type),
  });
}

function normalizeWriteItem(raw: Record<string, unknown>): Record<string, unknown> {
  return compactArgs({
    content: stringOrUndefined(raw.content),
    type: stringOrUndefined(raw.type),
    relation: normalizeRelation(raw.relation),
    scope: stringOrUndefined(raw.scope),
    key: stringOrUndefined(raw.key),
    confidence: numberOrUndefined(raw.confidence),
    importance: numberOrUndefined(raw.importance),
    trust_level: stringOrUndefined(raw.trust_level),
    supersedes: stringOrUndefined(raw.supersedes),
    source_event_ids: stringListOrUndefined(raw.source_event_ids),
    valid_from: stringOrUndefined(raw.valid_from),
    expires_at: stringOrUndefined(raw.expires_at),
    valid_to: stringOrUndefined(raw.valid_to),
  });
}

const RELATION_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["subject", "predicate", "object"],
  properties: {
    subject: { type: "string", description: "Subject entity name." },
    predicate: { type: "string", description: "Active verb phrase relating subject to object." },
    object: { type: "string", description: "Object entity name." },
    subject_type: { type: "string", description: "Optional subject entity type (e.g. SERVICE)." },
    object_type: { type: "string", description: "Optional object entity type (e.g. DATABASE)." },
  },
};

const WRITE_ITEM_PROPERTIES: Record<string, unknown> = {
  content: {
    type: "string",
    description: "Concise, self-contained memory statement (required unless relation is provided).",
  },
  type: {
    type: "string",
    enum: MEMORY_TYPES,
    default: "fact",
    description: "Memory category (defaults to fact).",
  },
  relation: {
    ...RELATION_SCHEMA,
    description: "Optional typed relation triple stored as a fact memory.",
  },
  scope: {
    type: "string",
    description:
      "Target scope: omit for current project (repo-specific), 'stack:<name>' (e.g. 'stack:python', 'stack:typescript', 'stack:marimo') for cross-repo language/framework rules, or 'global' only for stack-agnostic preferences.",
  },
  key: { type: "string", description: "Optional stable key for superseding updates." },
  confidence: { type: "number", minimum: 0, maximum: 1, default: 0.7 },
  importance: { type: "number", minimum: 0, maximum: 1, default: 0.5 },
  trust_level: {
    type: "string",
    enum: TRUST_LEVELS,
    default: "agent",
    description: "user, agent, or tool (tool-derived writes start quarantined).",
  },
  supersedes: { type: "string", description: "UUID of an older memory this replaces." },
  source_event_ids: {
    type: "array",
    items: { type: "string" },
    description: "Optional source event UUIDs supporting this memory.",
  },
  valid_from: { type: "string", description: "Optional ISO-8601 validity start timestamp." },
  expires_at: { type: "string", description: "Optional ISO-8601 expiration timestamp." },
  valid_to: { type: "string", description: "Optional ISO-8601 validity end timestamp." },
};

function inspectModeOf(params: Record<string, unknown>): string {
  if (typeof params.memory_id === "string" && params.memory_id.trim()) {
    return "memory_sources";
  }
  if (typeof params.event_id === "string" && params.event_id.trim()) {
    return "neighbors";
  }
  if (typeof params.session_id === "string" && params.session_id.trim()) {
    return "session_edges";
  }
  if (typeof params.entity === "string" && params.entity.trim()) {
    return "graph";
  }
  return "status";
}

export function createMemoryTools(
  bridge: BridgePort | null,
  options: ToolRegistryOptions = {},
): OmpToolDefinition[] {
  const timeoutMs = options.toolTimeoutMs ?? options.timeoutMs;
  const disabledReason = options.disabledReason;
  const host = options.host;
  const citations = options.citations;

  const invoke = async (
    toolName: MemoryToolName,
    op: BridgeOp,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    ctx: OmpContext | undefined,
    modeHint?: string,
  ): Promise<OmpToolResult> => {
    host?.rememberContext(ctx);
    if (!bridge) {
      return formatBridgeFailure(
        op,
        {
          ok: false,
          error: {
            code: "bridge_disabled",
            message: disabledReason ?? "corvus memory bridge is disabled",
          },
          transportFailure: true,
        },
        modeHint,
      );
    }
    const session = requireSessionRef(ctx);
    if (!session) {
      return missingSessionResult(toolName);
    }
    const res = await bridge.call(op, session, args, { signal, timeoutMs });
    if (!res.ok) {
      return formatBridgeFailure(op, res, modeHint);
    }
    if (citations && (op === "memory_search" || op === "memory_inspect")) {
      citations.recordFromToolResult(session.harnessSessionId, res.result);
    }
    return jsonToolResult(res.result, false);
  };

  return [
    {
      name: "memory_search",
      label: "Memory Search",
      description:
        "Search active memories (including structured lesson claims and aliases), 1-hop graph " +
        "relations, and past session messages in one call. Omit or leave query empty to browse " +
        "recent high-importance memories. Cite relied-upon memories inline as [[mem:<id>]] " +
        "and past events as [[ev:<id>]] (shown 8-char ID or full UUID; auto-recorded and stripped before display).",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: {
            type: "string",
            description: "Search query text (omit or pass empty string for recent top memories).",
          },
          scopes: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional scopes (defaults to current project, stack:*, and global for queries; current project, detected workspace stack:* scopes, and global when query is empty).",
          },
          types: {
            type: "array",
            items: { type: "string", enum: MEMORY_TYPES },
            description: "Optional memory type filter.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 50,
            default: 8,
            description: "Maximum memories to return (1-50).",
          },
          include_events: {
            type: "boolean",
            default: true,
            description: "Include ranked past session message matches (default true).",
          },
          include_graph: {
            type: "boolean",
            default: true,
            description:
              "Include 1-hop graph relation matches for entities in query (default true).",
          },
          include_tools: {
            type: "boolean",
            default: false,
            description: "Include tool_call/tool_result events when searching past messages.",
          },
          since: {
            type: "string",
            description: "Optional ISO-8601 lower bound for past session events.",
          },
          max_chars: {
            type: "integer",
            minimum: 200,
            maximum: 16000,
            default: 6000,
            description: "Total character budget across returned sections (200-16000).",
          },
        },
      },
      execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
        const args = compactArgs({
          query: stringOrUndefined(params.query) ?? "",
          scopes: stringListOrUndefined(params.scopes),
          types: stringListOrUndefined(params.types),
          limit: clampedInt(params.limit, 8, 1, 50),
          include_events: boolOrDefault(params.include_events, true),
          include_graph: boolOrDefault(params.include_graph, true),
          include_tools: boolOrDefault(params.include_tools, false),
          since: stringOrUndefined(params.since),
          max_chars: clampedInt(params.max_chars, 6000, 200, 16000),
        });
        return invoke("memory_search", "memory_search", args, signal, ctx);
      },
    },
    {
      name: "memory_inspect",
      label: "Memory Inspect",
      description:
        "Inspect provenance, surrounding transcript context, multi-hop entity graph, or ledger " +
        "status. Pass at most one target: memory_id (linked source events), event_id (surrounding " +
        "events), session_id (first/last session events), entity (multi-hop graph walk), or " +
        "status=true (or empty args) for ledger and session status.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          memory_id: { type: "string", description: "Memory UUID whose source events to inspect." },
          event_id: { type: "string", description: "Anchor event UUID for neighbor context." },
          session_id: { type: "string", description: "Session UUID for opening/closing events." },
          entity: { type: "string", description: "Entity name to walk in the relation graph." },
          status: {
            type: "boolean",
            description: "When true (or when no target is given), return ledger & session status.",
          },
          scopes: { type: "array", items: { type: "string" } },
          include_tools: {
            type: "boolean",
            default: false,
            description: "Include tool_call/tool_result events when reading event context/sources.",
          },
          before: { type: "integer", minimum: 0, maximum: 10, default: 2 },
          after: { type: "integer", minimum: 0, maximum: 10, default: 2 },
          first: { type: "integer", minimum: 0, maximum: 10, default: 3 },
          last: { type: "integer", minimum: 0, maximum: 10, default: 3 },
          hops: { type: "integer", minimum: 1, maximum: 3, default: 1 },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
          types: { type: "array", items: { type: "string", enum: MEMORY_TYPES } },
          max_events: { type: "integer", minimum: 1, maximum: 25, default: 8 },
          max_chars: { type: "integer", minimum: 200, maximum: 16000, default: 6000 },
        },
      },
      execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
        const modeHint = inspectModeOf(params);
        const args = compactArgs({
          memory_id: stringOrUndefined(params.memory_id),
          event_id: stringOrUndefined(params.event_id),
          session_id: stringOrUndefined(params.session_id),
          entity: stringOrUndefined(params.entity),
          status: typeof params.status === "boolean" ? params.status : undefined,
          scopes: stringListOrUndefined(params.scopes),
          include_tools: boolOrDefault(params.include_tools, false),
          before: intOrUndefined(params.before),
          after: intOrUndefined(params.after),
          first: intOrUndefined(params.first),
          last: intOrUndefined(params.last),
          hops: params.hops !== undefined ? clampedInt(params.hops, 1, 1, 3) : undefined,
          limit: params.limit !== undefined ? clampedInt(params.limit, 25, 1, 100) : undefined,
          types: stringListOrUndefined(params.types),
          max_events:
            params.max_events !== undefined ? clampedInt(params.max_events, 8, 1, 25) : undefined,
          max_chars:
            params.max_chars !== undefined
              ? clampedInt(params.max_chars, 6000, 200, 16000)
              : undefined,
        });
        return invoke("memory_inspect", "memory_inspect", args, signal, ctx, modeHint);
      },
    },
    {
      name: "memory_write",
      label: "Memory Write",
      description:
        "Store a durable memory (fact, preference, decision, procedure, observation, profile), " +
        "a typed entity relation triple, or a batch of up to 20 items in one call. Default type " +
        "is fact. Tool-derived writes start quarantined until human approval.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          ...WRITE_ITEM_PROPERTIES,
          items: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            description:
              "Batch of up to 20 memories/relations to store together (mutually exclusive with top-level content/relation).",
            items: {
              type: "object",
              additionalProperties: false,
              properties: WRITE_ITEM_PROPERTIES,
            },
          },
        },
      },
      execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
        const rawItems = Array.isArray(params.items)
          ? params.items.map((entry) =>
              entry && typeof entry === "object" && !Array.isArray(entry)
                ? normalizeWriteItem(entry as Record<string, unknown>)
                : entry,
            )
          : undefined;
        const args = compactArgs({
          ...normalizeWriteItem(params),
          items: rawItems,
        });
        return invoke("memory_write", "memory_write", args, signal, ctx);
      },
    },
    {
      name: "memory_review",
      label: "Memory Review",
      description:
        "Record a lifecycle review action on a memory: retire, quarantine, confirm, or " +
        "flag_contradiction. Agents cannot approve memories; approval is human-only via `mem review`.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["action", "memory_id", "reason"],
        properties: {
          action: {
            type: "string",
            enum: AGENT_REVIEW_ACTIONS,
            description: "Lifecycle action (approve is forbidden for agents).",
          },
          memory_id: { type: "string", description: "Target memory UUID." },
          reason: { type: "string", description: "Explanation for the lifecycle action." },
          related_memory_id: {
            type: "string",
            description: "Optional related memory UUID (e.g. for flag_contradiction).",
          },
        },
      },
      execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
        const action = stringOrUndefined(params.action) ?? "";
        if (action.trim().toLowerCase() === "approve") {
          return jsonToolResult(
            {
              ok: false,
              error: "validation_error",
              message: APPROVE_REFUSAL_MESSAGE,
            },
            true,
          );
        }
        const args = compactArgs({
          action,
          memory_id: stringOrUndefined(params.memory_id) ?? "",
          reason: stringOrUndefined(params.reason) ?? "",
          related_memory_id: stringOrUndefined(params.related_memory_id),
        });
        return invoke("memory_review", "review", args, signal, ctx);
      },
    },
  ];
}

export function registerMemoryTools(
  pi: OmpExtensionAPI,
  bridge: BridgePort | null,
  options: ToolRegistryOptions = {},
): OmpToolDefinition[] {
  const defs = createMemoryTools(bridge, options);
  if (typeof pi.registerTool !== "function") {
    return [];
  }
  for (const def of defs) {
    pi.registerTool(def);
  }
  return defs;
}
