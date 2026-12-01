/**
 * One Chrome speaks CDP over one pipe; two parties use it: the host itself and
 * the agent-browser daemon (through a loopback WebSocket the host serves). The
 * router multiplexes them: it rewrites command ids, remembers which party owns
 * each flattened session, and delivers a session's events only to its owner.
 * Browser-level events go to every party.
 */
import { CdpCommandError } from "./errors.ts";

export interface CdpError {
  code: number;
  message: string;
}

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: CdpError;
  sessionId?: string;
}

/** Commands a guest (agent-browser) may never send: they would end the person's browser. */
const GUEST_REFUSED_METHODS = new Set(["Browser.close", "Browser.crash", "Browser.crashGpuProcess"]);

interface PendingCommand {
  endpoint: CdpEndpoint | null;
  originalId: number;
  method: string;
}

export class CdpEndpoint {
  closed = false;

  constructor(
    readonly router: CdpRouter,
    readonly guest: boolean,
    readonly deliver: (message: CdpMessage) => void,
  ) {}

  send(message: CdpMessage): void {
    this.router.forward(this, message);
  }

  close(): void {
    this.router.disconnect(this);
  }
}

export class CdpRouter {
  private nextId = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly sessionOwner = new Map<string, CdpEndpoint>();
  /** Root `Target.attachToTarget` calls waiting for their `attachedToTarget`, FIFO per target. */
  private readonly pendingAttach = new Map<string, CdpEndpoint[]>();
  private autoAttachOwner: CdpEndpoint | null = null;
  private readonly endpoints = new Set<CdpEndpoint>();

  constructor(private readonly write: (raw: string) => void) {}

  connect(deliver: (message: CdpMessage) => void, options: { guest: boolean }): CdpEndpoint {
    const endpoint = new CdpEndpoint(this, options.guest, deliver);
    this.endpoints.add(endpoint);
    return endpoint;
  }

  forward(endpoint: CdpEndpoint, message: CdpMessage): void {
    if (endpoint.closed || typeof message.id !== "number" || typeof message.method !== "string") return;
    if (endpoint.guest && GUEST_REFUSED_METHODS.has(message.method)) {
      endpoint.deliver({
        id: message.id,
        sessionId: message.sessionId,
        error: { code: -32000, message: "Not allowed" },
      });
      return;
    }
    if (message.sessionId && this.sessionOwner.get(message.sessionId) !== endpoint) {
      endpoint.deliver({
        id: message.id,
        sessionId: message.sessionId,
        error: { code: -32001, message: "Session not found" },
      });
      return;
    }
    const id = this.nextId++;
    this.pending.set(id, { endpoint, originalId: message.id, method: message.method });
    if (!message.sessionId && message.method === "Target.attachToTarget") {
      const targetId = message.params?.targetId;
      if (typeof targetId === "string") {
        const queue = this.pendingAttach.get(targetId) ?? [];
        queue.push(endpoint);
        this.pendingAttach.set(targetId, queue);
      }
    }
    if (!message.sessionId && message.method === "Target.setAutoAttach" && message.params?.autoAttach === true) {
      this.autoAttachOwner = endpoint;
    }
    this.write(JSON.stringify({ ...message, id }));
  }

  disconnect(endpoint: CdpEndpoint): void {
    if (endpoint.closed) return;
    endpoint.closed = true;
    this.endpoints.delete(endpoint);
    if (this.autoAttachOwner === endpoint) this.autoAttachOwner = null;
    for (const [sessionId, owner] of this.sessionOwner) {
      if (owner !== endpoint) continue;
      this.sessionOwner.delete(sessionId);
      this.internal("Target.detachFromTarget", { sessionId });
    }
    for (const [targetId, queue] of this.pendingAttach) {
      const kept = queue.filter((candidate) => candidate !== endpoint);
      if (kept.length) this.pendingAttach.set(targetId, kept);
      else this.pendingAttach.delete(targetId);
    }
  }

  /** Ends every endpoint (Chrome is gone). */
  closeAll(): void {
    for (const endpoint of [...this.endpoints]) this.disconnect(endpoint);
    this.pending.clear();
  }

  receive(raw: string): void {
    let message: CdpMessage;
    try {
      message = JSON.parse(raw) as CdpMessage;
    } catch {
      // Chrome only writes JSON on this pipe; a torn message has no owner to tell.
      return;
    }
    if (typeof message.id === "number") {
      this.receiveResponse(message.id, message);
      return;
    }
    if (typeof message.method !== "string") return;
    if (message.method === "Target.attachedToTarget") {
      this.receiveAttached(message);
      return;
    }
    if (message.method === "Target.detachedFromTarget") {
      const sessionId = message.params?.sessionId;
      const owner = typeof sessionId === "string" ? this.sessionOwner.get(sessionId) : undefined;
      if (typeof sessionId === "string") this.sessionOwner.delete(sessionId);
      if (owner) owner.deliver(message);
      return;
    }
    if (message.sessionId) {
      this.sessionOwner.get(message.sessionId)?.deliver(message);
      return;
    }
    for (const endpoint of this.endpoints) endpoint.deliver(message);
  }

  private receiveResponse(id: number, message: CdpMessage): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    const endpoint = pending.endpoint;
    if (!endpoint || endpoint.closed) {
      // The asker is gone; a session it just won must not outlive it.
      const sessionId = message.result?.sessionId;
      if (pending.method === "Target.attachToTarget" && typeof sessionId === "string" && endpoint) {
        this.sessionOwner.delete(sessionId);
        this.internal("Target.detachFromTarget", { sessionId });
      }
      return;
    }
    const sessionId = message.result?.sessionId;
    if (pending.method === "Target.attachToTarget" && typeof sessionId === "string") {
      this.sessionOwner.set(sessionId, endpoint);
    }
    endpoint.deliver({ ...message, id: pending.originalId });
  }

  private receiveAttached(message: CdpMessage): void {
    const params = message.params ?? {};
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : null;
    const targetInfo = (params.targetInfo ?? {}) as { targetId?: unknown };
    const targetId = typeof targetInfo.targetId === "string" ? targetInfo.targetId : null;
    let owner: CdpEndpoint | null | undefined;
    if (message.sessionId) {
      owner = this.sessionOwner.get(message.sessionId);
    } else {
      const queue = targetId ? this.pendingAttach.get(targetId) : undefined;
      owner = queue?.shift();
      if (targetId && queue && queue.length === 0) this.pendingAttach.delete(targetId);
      owner ??= this.autoAttachOwner;
    }
    if (!sessionId) return;
    if (!owner || owner.closed) {
      this.internal("Target.detachFromTarget", { sessionId });
      return;
    }
    this.sessionOwner.set(sessionId, owner);
    owner.deliver(message);
  }

  private internal(method: string, params: Record<string, unknown>): void {
    const id = this.nextId++;
    this.pending.set(id, { endpoint: null, originalId: id, method });
    this.write(JSON.stringify({ id, method, params }));
  }
}

type EventHandler = (params: Record<string, unknown>, sessionId: string | undefined) => void;

/** The host's own promise-based client on a router endpoint. */
export class CdpClient {
  private nextId = 1;
  private readonly waiting = new Map<
    number,
    { method: string; resolve: (result: Record<string, unknown>) => void; reject: (error: Error) => void; timer: Timer }
  >();
  private readonly handlers = new Map<string, Set<EventHandler>>();
  private readonly endpoint: CdpEndpoint;
  private closedError: Error | null = null;

  constructor(router: CdpRouter) {
    this.endpoint = router.connect((message) => this.onMessage(message), { guest: false });
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 30_000,
  ): Promise<Record<string, unknown>> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new CdpCommandError(method, -1, "timed out"));
      }, timeoutMs);
      this.waiting.set(id, { method, resolve, reject, timer });
      this.endpoint.send(sessionId ? { id, method, params, sessionId } : { id, method, params });
    });
  }

  /** Subscribes to an event; `sessionId` undefined means any session (or browser level). */
  on(method: string, handler: EventHandler): () => void {
    const set = this.handlers.get(method) ?? new Set<EventHandler>();
    set.add(handler);
    this.handlers.set(method, set);
    return () => set.delete(handler);
  }

  close(reason: Error): void {
    this.closedError = reason;
    for (const [id, waiter] of this.waiting) {
      clearTimeout(waiter.timer);
      waiter.reject(reason);
      this.waiting.delete(id);
    }
    this.endpoint.close();
  }

  private onMessage(message: CdpMessage): void {
    if (typeof message.id === "number") {
      const waiter = this.waiting.get(message.id);
      if (!waiter) return;
      this.waiting.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new CdpCommandError(waiter.method, message.error.code, message.error.message));
      else waiter.resolve(message.result ?? {});
      return;
    }
    if (typeof message.method !== "string") return;
    const handlers = this.handlers.get(message.method);
    if (!handlers) return;
    for (const handler of handlers) handler(message.params ?? {}, message.sessionId);
  }
}

/** Splits Chrome's NUL-delimited pipe stream into messages. */
export class NulFramer {
  private buffer = "";
  private readonly decoder = new TextDecoder();

  push(chunk: Uint8Array, onMessage: (raw: string) => void): void {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    let index = this.buffer.indexOf("\0");
    while (index !== -1) {
      const raw = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (raw) onMessage(raw);
      index = this.buffer.indexOf("\0");
    }
  }
}
