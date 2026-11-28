/**
 * Minimal Home Assistant WebSocket client: auth, request/response by id,
 * event subscriptions, and reconnect with backoff (subscriptions are
 * re-established after a reconnect).
 *
 * Uses Node's built-in WebSocket (Node 22+). Never logs the token.
 */

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };
type Subscription = {
  message: Record<string, unknown>;
  onEvent: (event: unknown) => void;
  id?: number;
};

export class HaError extends Error {
  override name = "HaError";
}

export type HaSocketOptions = {
  url: string; // http(s)://host:8123
  token: string;
  requestTimeoutMs?: number;
  onStatus?: (connected: boolean, reason?: string) => void;
  WebSocketImpl?: typeof WebSocket;
};

export class HaSocket {
  private ws?: WebSocket;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private subs = new Set<Subscription>();
  private ready?: Promise<void>;
  private closed = false;
  private backoffMs = 1000;
  private reconnectTimer?: NodeJS.Timeout;
  lastError?: string;

  constructor(private opts: HaSocketOptions) {}

  get connected(): boolean {
    return this.ws?.readyState === 1 && this.ready !== undefined;
  }

  /** Connect (or reuse the live connection). Rejects with a readable reason. */
  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new HaError("Home Assistant client is closed"));
    if (!this.ready) {
      this.ready = this.open().catch((err: Error) => {
        this.ready = undefined;
        this.lastError = err.message;
        throw err;
      });
    }
    return this.ready;
  }

  async command<T = unknown>(message: Record<string, unknown>): Promise<T> {
    await this.connect();
    return this.send<T>(message);
  }

  /** Subscribe; the subscription survives reconnects. Returns an unsubscribe function. */
  async subscribe(
    message: Record<string, unknown>,
    onEvent: (event: unknown) => void,
  ): Promise<() => void> {
    const sub: Subscription = { message, onEvent };
    this.subs.add(sub);
    await this.connect();
    if (sub.id === undefined) await this.startSub(sub);
    return () => {
      this.subs.delete(sub);
      if (sub.id !== undefined && this.connected) {
        void this.send({ type: "unsubscribe_events", subscription: sub.id }).catch(() => undefined);
      }
    };
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    this.ws?.close();
    this.failAll(new HaError("Home Assistant connection closed"));
  }

  private wsUrl(): string {
    const u = new URL(this.opts.url);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.pathname = u.pathname.replace(/\/$/, "") + "/api/websocket";
    return u.toString();
  }

  private open(): Promise<void> {
    const Impl = this.opts.WebSocketImpl ?? WebSocket;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (msg: string) => {
        if (!settled) {
          settled = true;
          reject(new HaError(msg));
        }
      };
      let ws: WebSocket;
      try {
        ws = new Impl(this.wsUrl());
      } catch {
        return fail(`Can't open a WebSocket to Home Assistant at ${this.opts.url}`);
      }
      this.ws = ws;
      const timer = setTimeout(() => {
        fail(`Timed out connecting to Home Assistant at ${this.opts.url}`);
        ws.close();
      }, this.opts.requestTimeoutMs ?? 15000);

      ws.onmessage = (ev) => {
        let msg: { type?: string; id?: number; [k: string]: unknown };
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        switch (msg.type) {
          case "auth_required":
            ws.send(JSON.stringify({ type: "auth", access_token: this.opts.token }));
            return;
          case "auth_invalid":
            clearTimeout(timer);
            fail("Home Assistant rejected the access token (homeAssistant.token)");
            ws.close();
            return;
          case "auth_ok":
            clearTimeout(timer);
            settled = true;
            this.backoffMs = 1000;
            this.lastError = undefined;
            this.opts.onStatus?.(true);
            resolve();
            // Re-establish subscriptions after a reconnect.
            for (const sub of this.subs) {
              sub.id = undefined;
              void this.startSub(sub).catch(() => undefined);
            }
            return;
          default:
            this.dispatch(msg);
        }
      };
      ws.onerror = () => fail(`Can't reach Home Assistant at ${this.opts.url}`);
      ws.onclose = () => {
        clearTimeout(timer);
        fail(`Home Assistant closed the connection (${this.opts.url})`);
        const wasReady = this.ready !== undefined && settled;
        this.ready = undefined;
        this.failAll(new HaError("Home Assistant connection lost"));
        for (const sub of this.subs) sub.id = undefined;
        if (wasReady) this.opts.onStatus?.(false, "connection lost");
        this.scheduleReconnect();
      };
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.subs.size === 0) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      void this.connect().catch(() => this.scheduleReconnect());
    }, this.backoffMs);
    this.reconnectTimer.unref?.();
    this.backoffMs = Math.min(this.backoffMs * 2, 60000);
  }

  private dispatch(msg: { type?: string; id?: number; [k: string]: unknown }): void {
    if (msg.type === "result" && typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.success) p.resolve(msg.result);
      else {
        const e = msg.error as { message?: string; code?: string } | undefined;
        p.reject(new HaError(`Home Assistant error: ${e?.message ?? e?.code ?? "unknown"}`));
      }
      return;
    }
    if (msg.type === "event" && typeof msg.id === "number") {
      for (const sub of this.subs) if (sub.id === msg.id) sub.onEvent(msg.event);
    }
  }

  private async startSub(sub: Subscription): Promise<void> {
    const id = this.nextId; // send() takes this id
    sub.id = id;
    try {
      await this.send(sub.message);
    } catch (err) {
      sub.id = undefined;
      throw err;
    }
  }

  private send<T>(message: Record<string, unknown>): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1)
      return Promise.reject(new HaError("Not connected to Home Assistant"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HaError(`Home Assistant did not answer "${String(message.type)}" in time`));
      }, this.opts.requestTimeoutMs ?? 15000);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      ws.send(JSON.stringify({ ...message, id }));
    });
  }

  private failAll(err: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }
}
