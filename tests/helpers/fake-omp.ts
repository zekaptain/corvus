import type {
  OmpAssistantTextRenderer,
  OmpCommandDefinition,
  OmpCommandMessage,
  OmpContext,
  OmpExtensionAPI,
  OmpHookPayload,
  OmpSessionEntry,
  OmpSessionHeader,
  OmpShortcutDefinition,
  OmpToolDefinition,
} from "../../src/extension/omp.ts";

export interface FakeSessionManagerOptions {
  sessionFile?: string;
  entries?: OmpSessionEntry[];
  branchEntries?: OmpSessionEntry[];
  headerTs?: string;
  headerCwd?: string;
}

export class FakeSessionManager {
  sessionId: string;
  sessionFile: string;
  entries: OmpSessionEntry[];
  branchEntries?: OmpSessionEntry[];
  headerTs?: string;
  private readonly headerCwd: string;

  constructor(sessionId: string, options: FakeSessionManagerOptions = {}) {
    this.sessionId = sessionId;
    this.sessionFile = options.sessionFile ?? `/tmp/sessions/${sessionId}.jsonl`;
    this.entries = options.entries ? [...options.entries] : [];
    this.branchEntries = options.branchEntries ? [...options.branchEntries] : undefined;
    this.headerTs = options.headerTs;
    this.headerCwd = options.headerCwd ?? "/tmp/demo-project";
  }

  push(entry: OmpSessionEntry): void {
    this.entries.push(entry);
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getSessionFile(): string {
    return this.sessionFile;
  }

  getEntries(): OmpSessionEntry[] {
    return this.entries;
  }

  getBranch(): OmpSessionEntry[] {
    return this.branchEntries ?? this.entries;
  }

  getLeafId(): string | null {
    const active = this.getBranch();
    return active.length > 0 ? (active[active.length - 1].id ?? null) : null;
  }

  getHeader(): OmpSessionHeader {
    return {
      id: this.sessionId,
      timestamp: this.headerTs ?? "2026-11-25T03:00:00.000Z",
      cwd: this.headerCwd,
      version: 3,
    };
  }
}

export class FakePi implements OmpExtensionAPI {
  readonly handlers = new Map<
    string,
    Array<(payload: OmpHookPayload, ctx: OmpContext) => unknown>
  >();
  readonly tools = new Map<string, OmpToolDefinition>();
  readonly commands = new Map<string, OmpCommandDefinition>();
  readonly shortcuts = new Map<string, OmpShortcutDefinition>();
  readonly assistantTextRenderers: OmpAssistantTextRenderer[] = [];
  readonly sentMessages: OmpCommandMessage[] = [];
  readonly actionMethodCalls: string[] = [];
  readonly pi: { VERSION: string };

  constructor(version = "19.2.1") {
    this.pi = { VERSION: version };
  }

  on(event: string, handler: (payload: OmpHookPayload, ctx: OmpContext) => unknown): void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }

  registerTool(definition: OmpToolDefinition): void {
    this.tools.set(definition.name, definition);
  }

  registerCommand(name: string, definition: OmpCommandDefinition): void {
    this.commands.set(name, definition);
  }

  registerShortcut(key: string, definition: OmpShortcutDefinition): void {
    this.shortcuts.set(key, definition);
  }

  registerAssistantTextRenderer(renderer: OmpAssistantTextRenderer): void {
    this.assistantTextRenderers.push(renderer);
  }

  sendMessage(message: OmpCommandMessage): void {
    this.sentMessages.push(message);
  }

  getAllTools(): unknown[] {
    this.actionMethodCalls.push("getAllTools");
    throw new Error(
      "Extension runtime not initialized. Action methods cannot be called during extension loading",
    );
  }

  getActiveTools(): unknown[] {
    this.actionMethodCalls.push("getActiveTools");
    throw new Error(
      "Extension runtime not initialized. Action methods cannot be called during extension loading",
    );
  }

  emit(event: string, payload: OmpHookPayload, ctx: OmpContext): unknown[] {
    const list = this.handlers.get(event) ?? [];
    return list.map((fn) => fn(payload, ctx));
  }

  emitSync(event: string, payload: OmpHookPayload, ctx: OmpContext): unknown[] {
    return this.emit(event, payload, ctx);
  }

  async emitAsync(event: string, payload: OmpHookPayload, ctx: OmpContext): Promise<unknown[]> {
    const list = this.handlers.get(event) ?? [];
    const results: unknown[] = [];
    for (const fn of list) {
      results.push(await fn(payload, ctx));
    }
    return results;
  }
}
