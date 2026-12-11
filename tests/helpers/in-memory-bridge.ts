import type {
  BridgeCallOptions,
  BridgeCallResult,
  BridgeOp,
  BridgePort,
  BridgeSessionRef,
  BridgeStatusSnapshot,
} from "../../src/extension/bridge.ts";

export interface RecordedBridgeCall {
  op: BridgeOp | (string & {});
  session: BridgeSessionRef;
  args: Record<string, unknown>;
  options: BridgeCallOptions;
}

export type InMemoryBridgeResponder<T = Record<string, unknown>> = (
  call: RecordedBridgeCall,
) => Promise<BridgeCallResult<T>> | BridgeCallResult<T>;

export interface InMemoryBridgeOptions {
  responder?: InMemoryBridgeResponder;
  handlers?: Partial<Record<BridgeOp | (string & {}), InMemoryBridgeResponder>>;
}

export class InMemoryBridge implements BridgePort {
  readonly calls: RecordedBridgeCall[] = [];
  disconnectIdleCount = 0;
  closeCount = 0;

  private readonly responder?: InMemoryBridgeResponder;
  private readonly handlers: Map<string, InMemoryBridgeResponder>;

  private running = false;
  private closed = false;
  private totalCalls = 0;
  private failedCalls = 0;
  private lastError: string | null = null;

  constructor(options: InMemoryBridgeOptions = {}) {
    this.responder = options.responder;
    this.handlers = new Map(
      Object.entries(options.handlers ?? {}).filter(
        (entry): entry is [string, InMemoryBridgeResponder] => typeof entry[1] === "function",
      ),
    );
  }

  statusSnapshot(): BridgeStatusSnapshot {
    return {
      running: this.running,
      pid: this.running ? 1 : null,
      pendingRequests: 0,
      totalCalls: this.totalCalls,
      failedCalls: this.failedCalls,
      closed: this.closed,
      lastError: this.lastError,
      healthy: !this.closed && this.lastError === null,
    };
  }

  async call<T = Record<string, unknown>>(
    op: BridgeOp | (string & {}),
    session: BridgeSessionRef,
    args: Record<string, unknown> = {},
    options: BridgeCallOptions = {},
  ): Promise<BridgeCallResult<T>> {
    this.totalCalls += 1;

    const recorded: RecordedBridgeCall = {
      op,
      session: { ...session },
      args: { ...args },
      options: { ...options },
    };
    this.calls.push(recorded);

    if (this.closed) {
      this.failedCalls += 1;
      return {
        ok: false,
        error: { code: "closed", message: "mem bridge client is closed" },
        transportFailure: true,
      };
    }

    this.running = true;

    const handler = this.handlers.get(op) ?? this.responder;
    const result = handler ? await handler(recorded) : ({ ok: true, result: {} } as const);

    if (result.ok) {
      this.lastError = null;
    } else {
      this.failedCalls += 1;
      if (result.transportFailure) {
        this.running = false;
        this.lastError = result.error.message;
      }
    }
    return result as BridgeCallResult<T>;
  }

  disconnectIdle(): void {
    this.disconnectIdleCount += 1;
    this.running = false;
  }

  close(): void {
    this.closeCount += 1;
    this.closed = true;
    this.running = false;
  }
}
