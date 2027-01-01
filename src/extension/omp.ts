/**
 * Structural omp host contract, defensive session-context readers, and UI/warning adapter.
 *
 * omp's embedded Bun runtime does not expose oh-my-pi packages to loaded extensions,
 * so all host types remain structural and all host-provided callbacks/sessionManager reads
 * are defensively shielded in this single self-contained module.
 */

export type FailureReporter = (message: string) => void;

export interface OmpAgentInfo {
  kind?: string;
  id?: string;
  name?: string;
  depth?: number;
  parentId?: string;
}

export interface OmpModelInfo {
  provider?: string;
  id?: string;
}

export interface OmpSessionEntry {
  type?: string;
  id?: string;
  parentId?: string | null;
  timestamp?: string | number;
  customType?: string;
  content?: string | OmpContentPart[];
  message?: OmpMessage;
}

export interface OmpSessionHeader {
  id?: string;
  timestamp?: string | number;
  cwd?: string;
  parentSession?: string;
  version?: number;
}

export interface OmpSessionManager {
  getSessionId?: () => string | undefined;
  getSessionFile?: () => string | undefined;
  getEntries?: () => OmpSessionEntry[];
  getBranch?: () => OmpSessionEntry[];
  getLeafId?: () => string | null | undefined;
  getHeader?: () => OmpSessionHeader | undefined;
}

export interface OmpCustomOverlayTui {
  requestRender: () => void;
  size?: () => { rows: number; columns: number };
}

export interface OmpTheme {
  fg?: (color: string, text: string) => string;
  bold?: (text: string) => string;
  italic?: (text: string) => string;
  hex?: (color: string) => string;
  dark?: boolean;
  depth?: string;
}

export interface OmpCustomView {
  render: (width: number) => string[];
  handleInput?: (data: string) => void;
  dispose?: () => void;
}

export interface OmpCustomOverlayOptions {
  overlay?: boolean;
  fullscreen?: boolean;
  signal?: AbortSignal;
}

export type OmpCustomViewFactory<T = void> = (
  tui: OmpCustomOverlayTui,
  theme: OmpTheme | undefined,
  keybindings: unknown,
  done: (result: T) => void,
) => OmpCustomView;

export interface OmpShortcutDefinition {
  description?: string;
  handler: (ctx: OmpContext) => unknown;
}

export interface OmpContext {
  cwd?: string;
  mode?: string;
  hasUI?: boolean;
  ui?: {
    notify?: (message: string, level?: string) => void;
    setStatus?: (key: string, text: string | undefined) => void;
    custom?: <T = void>(
      factory: OmpCustomViewFactory<T>,
      options?: OmpCustomOverlayOptions,
    ) => Promise<T | undefined>;
  };
  agent?: OmpAgentInfo;
  model?: OmpModelInfo;
  sessionManager?: OmpSessionManager;
}

export interface OmpContentPart {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
  mimeType?: string;
}

export interface OmpMessage {
  role?: string;
  content?: string | OmpContentPart[];
  timestamp?: string | number;
  completedAt?: string | number;
  attribution?: string;
  stopReason?: string;
  errorMessage?: string;
  model?: string;
  provider?: string;
  responseId?: string;
  usage?: Record<string, unknown>;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  details?: Record<string, unknown>;
  customType?: string;
}

export interface OmpCompactionEntry {
  id?: string;
  parentId?: string | null;
  timestamp?: string | number;
  summary?: string;
  shortSummary?: string;
  firstKeptEntryId?: string;
  tokensBefore?: number;
  tokensAfter?: number;
  method?: string;
  fromExtension?: boolean;
}

export interface OmpCompactionPreparation {
  messagesToSummarize?: OmpMessage[];
  turnPrefixMessages?: OmpMessage[];
  previousSummary?: string;
  [key: string]: unknown;
}

export interface OmpAssistantMessageResult {
  content?: OmpContentPart[];
}

export interface OmpAssistantTextRendererInput {
  message: OmpMessage;
  contentIndex: number;
  text: string;
  streaming: boolean;
}

export type OmpAssistantTextRenderer = (input: OmpAssistantTextRendererInput) => string | undefined;

export interface OmpHookPayload {
  type?: string;
  reason?: string;
  prompt?: string;
  systemPrompt?: string | string[];
  previousSessionFile?: string;
  targetSessionFile?: string;
  entryId?: string;
  message?: OmpMessage;
  messages?: OmpMessage[];
  branchEntries?: OmpSessionEntry[];
  preparation?: OmpCompactionPreparation;
  customInstructions?: string;
  toolName?: string;
  toolCallId?: string;
  input?: unknown;
  turnIndex?: number;
  turn_id?: number;
  session_id?: string;
  sessionId?: string;
  last_assistant_message?: OmpMessage;
  willContinue?: boolean;
  awaitingAsyncWork?: boolean;
  fromExtension?: boolean;
  compactionEntry?: OmpCompactionEntry;
  spawnKey?: string;
  agent?: string;
  invocationKind?: string;
}

export interface OmpToolUpdate {
  content: Array<{ type: "text"; text: string }>;
  details?: unknown;
}

export interface OmpToolResult {
  content: Array<{ type: "text"; text: string }>;
  details?: Record<string, unknown>;
  isError?: boolean;
}

export interface OmpToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  promptSnippet?: string;
  promptGuidelines?: string[];
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: OmpToolUpdate) => void) | undefined,
    ctx: OmpContext,
  ) => Promise<OmpToolResult>;
}

export interface OmpToolRegistrar {
  registerTool?: (definition: OmpToolDefinition) => void;
}

export interface OmpCommandCompletion {
  value: string;
  label: string;
}

export interface OmpCommandResult {
  content: string;
}

export interface OmpCommandDefinition {
  description: string;
  getArgumentCompletions?: (prefix: string) => OmpCommandCompletion[];
  handler: (args: string, ctx?: OmpContext) => Promise<OmpCommandResult>;
}

export interface OmpCommandMessage {
  customType: string;
  content: string;
  display: boolean;
}

export interface OmpCommandRegistrar {
  registerCommand?: (name: string, definition: OmpCommandDefinition) => void;
  sendMessage?: (message: OmpCommandMessage) => void;
}

export interface OmpExtensionAPI extends OmpToolRegistrar, OmpCommandRegistrar {
  on: (event: string, handler: (payload: OmpHookPayload, ctx: OmpContext) => unknown) => void;
  registerAssistantTextRenderer?: (renderer: OmpAssistantTextRenderer) => void;
  registerShortcut?: (shortcut: string, definition: OmpShortcutDefinition) => void;
  pi?: {
    VERSION?: string;
  };
}

export interface OmpSessionRef {
  harnessSessionId?: string;
  cwd?: string;
  project?: string;
}

export function isSubagentContext(ctx: OmpContext | undefined): boolean {
  const agent = ctx?.agent;
  if (!agent) {
    return false;
  }
  return agent.kind === "sub" || (typeof agent.depth === "number" && agent.depth > 0);
}

export function projectOf(cwd: string | undefined): string | undefined {
  if (!cwd) {
    return undefined;
  }
  const trimmed = cwd.replace(/[\\/]+$/, "");
  if (!trimmed) {
    return undefined;
  }
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || undefined;
}

export function readSessionId(ctx: OmpContext | undefined): string | undefined {
  try {
    const raw = ctx?.sessionManager?.getSessionId?.();
    if (typeof raw === "string" && raw.trim()) {
      return raw.trim();
    }
  } catch {
    // Ignore broken sessionManager in defensive host environments.
  }
  return undefined;
}

export function readSessionRef(ctx: OmpContext | undefined): OmpSessionRef {
  const harnessSessionId = readSessionId(ctx);
  const cwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() ? ctx.cwd : undefined;
  const project = projectOf(cwd);
  return { harnessSessionId, cwd, project };
}

export function readSessionFile(ctx: OmpContext | undefined): string | undefined {
  try {
    return ctx?.sessionManager?.getSessionFile?.() || undefined;
  } catch {
    return undefined;
  }
}

export function readLeafId(ctx: OmpContext | undefined): string | undefined {
  try {
    return ctx?.sessionManager?.getLeafId?.() || undefined;
  } catch {
    return undefined;
  }
}

export function readEntries(ctx: OmpContext | undefined): OmpSessionEntry[] {
  try {
    const list = ctx?.sessionManager?.getEntries?.();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function readBranchEntries(ctx: OmpContext | undefined): OmpSessionEntry[] {
  const sm = ctx?.sessionManager;
  if (!sm) {
    return [];
  }
  try {
    if (typeof sm.getBranch === "function") {
      const branch = sm.getBranch();
      if (Array.isArray(branch)) {
        return branch;
      }
    }
    if (typeof sm.getEntries === "function") {
      const entries = sm.getEntries();
      if (Array.isArray(entries)) {
        return entries;
      }
    }
  } catch {
    // Ignore broken sessionManager in defensive host environments.
  }
  return [];
}

export function stringListOrUndefined(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((item): item is string => typeof item === "string");
}

export function readHeaderTimestamp(ctx: OmpContext | undefined): string | number | undefined {
  try {
    return ctx?.sessionManager?.getHeader?.()?.timestamp;
  } catch {
    return undefined;
  }
}

export interface CommandOutputOptions {
  customType: string;
  content: string;
  summary: string;
  level?: "info" | "warning";
  statusKey?: string;
  uiStatus?: string;
}

/**
 * Stateful adapter shielding Corvus from omp's UI notification, status bar, and stderr fallback.
 */
export class OmpHost {
  private readonly report?: FailureReporter;
  private readonly warnedChannels = new Set<string>();
  private lastCtx: OmpContext | undefined;

  constructor(report?: FailureReporter) {
    this.report = report;
  }

  rememberContext(ctx: OmpContext | undefined): void {
    if (ctx) {
      this.lastCtx = ctx;
    }
  }

  readonly emitWarning: FailureReporter = (message: string): void => {
    if (this.report) {
      this.report(message);
      return;
    }
    try {
      if (this.lastCtx?.hasUI && typeof this.lastCtx.ui?.notify === "function") {
        this.lastCtx.ui.notify(message, "warning");
        return;
      }
    } catch {
      // Fall back to stderr if UI notification throws.
    }
    try {
      process.stderr.write(`${message}\n`);
    } catch {
      // Ignore closed stderr.
    }
  };

  warnOnce(channel: string, message: string): void {
    if (this.warnedChannels.has(channel)) {
      return;
    }
    this.warnedChannels.add(channel);
    this.emitWarning(message);
  }

  setStatus(ctx: OmpContext | undefined, key: string, text: string | undefined): void {
    if (!ctx?.hasUI || isSubagentContext(ctx) || typeof ctx.ui?.setStatus !== "function") {
      return;
    }
    try {
      ctx.ui.setStatus(key, text);
    } catch {
      // Ignore host UI setStatus errors.
    }
  }

  emitCommandOutput(
    pi: OmpCommandRegistrar,
    ctx: OmpContext | undefined,
    output: CommandOutputOptions,
  ): OmpCommandResult {
    this.rememberContext(ctx);
    try {
      pi.sendMessage?.({
        customType: output.customType,
        content: output.content,
        display: true,
      });
    } catch {
      // Ignore host sendMessage errors.
    }
    try {
      if (ctx?.hasUI && typeof ctx.ui?.notify === "function") {
        ctx.ui.notify(output.summary, output.level ?? "info");
      }
    } catch {
      // Ignore host UI notification errors.
    }
    if (output.statusKey !== undefined && output.uiStatus !== undefined) {
      try {
        if (ctx?.hasUI && typeof ctx.ui?.setStatus === "function") {
          ctx.ui.setStatus(output.statusKey, output.uiStatus);
        }
      } catch {
        // Ignore host UI setStatus errors.
      }
    }
    return { content: output.content };
  }
}
