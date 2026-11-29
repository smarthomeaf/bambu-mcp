import type { PrinterConfig } from "../config/schema.js";
import type { Logger } from "../log.js";
import { safeErrorMessage, type Redactor } from "../safety/redact.js";
import {
  discoverPrinters,
  watchedEntityIds,
  type DiscoveryResult,
  type HaDevice,
  type HaEntityEntry,
} from "./discovery.js";
import type { HaState } from "./normalize.js";
import { HaError, HaSocket } from "./ws.js";

/**
 * Home Assistant adapter.
 *
 * - Registries (devices, entities) via WebSocket, once, refreshable.
 * - States via one filtered `subscribe_entities` subscription, so reads are
 *   served from memory and we never pull all ~15k states of a big install.
 * - Camera frames via REST `camera_proxy`.
 */

const REFRESH_DISCOVERY_MS = 10 * 60 * 1000;

export type HaClientOptions = {
  url: string;
  token: string;
  printers: readonly PrinterConfig[];
  log: Logger;
  redactor: Redactor;
  fetchImpl?: typeof fetch;
  socket?: HaSocket;
};

export class HaClient {
  private socket: HaSocket;
  private discovery?: DiscoveryResult;
  private discoveredAt = 0;
  private discovering?: Promise<DiscoveryResult>;
  private states = new Map<string, HaState>();
  private unsubscribe?: () => void;
  private subscribedIds = "";
  private snapshot?: Promise<void>;
  private resolveSnapshot?: () => void;
  private listeners = new Set<() => void>();

  constructor(private opts: HaClientOptions) {
    this.socket =
      opts.socket ??
      new HaSocket({
        url: opts.url,
        token: opts.token,
        onStatus: (up, reason) =>
          up
            ? opts.log.info("connected to Home Assistant")
            : opts.log.warn("Home Assistant connection lost", { reason }),
      });
  }

  get connected(): boolean {
    return this.socket.connected;
  }

  get lastError(): string | undefined {
    return this.socket.lastError;
  }

  /** Discover devices/entities (cached) and make sure states are flowing. */
  async ready(force = false): Promise<DiscoveryResult> {
    const stale = Date.now() - this.discoveredAt > REFRESH_DISCOVERY_MS;
    if (!this.discovery || force || stale) {
      this.discovering ??= this.discover().finally(() => (this.discovering = undefined));
      this.discovery = await this.discovering;
    }
    await this.ensureSubscription(this.discovery);
    return this.discovery;
  }

  /** Called after every batch of state changes (used by the event tracker). */
  onUpdate(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  getState(entityId: string | undefined): HaState | undefined {
    return entityId ? this.states.get(entityId) : undefined;
  }

  async cameraSnapshot(entityId: string): Promise<{ data: Buffer; mimeType: string }> {
    const f = this.opts.fetchImpl ?? fetch;
    const url = new URL(`/api/camera_proxy/${encodeURIComponent(entityId)}`, this.opts.url);
    let res: Response;
    try {
      res = await f(url, {
        headers: { authorization: `Bearer ${this.opts.token}` },
        signal: AbortSignal.timeout(20000),
      });
    } catch (err) {
      throw new HaError(
        `Can't fetch the camera image from Home Assistant: ${safeErrorMessage(err, this.opts.redactor)}`,
      );
    }
    if (!res.ok) {
      throw new HaError(
        res.status === 401
          ? "Home Assistant rejected the access token"
          : `Home Assistant returned ${res.status} for the camera image (is the camera on and streaming?)`,
      );
    }
    return {
      data: Buffer.from(await res.arrayBuffer()),
      mimeType: res.headers.get("content-type")?.split(";")[0] ?? "image/jpeg",
    };
  }

  /** Call an HA service (physical: callers gate it). */
  async callService(
    domain: string,
    service: string,
    serviceData: Record<string, unknown>,
    target?: { entity_id?: string; device_id?: string },
  ): Promise<void> {
    await this.socket.command({
      type: "call_service",
      domain,
      service,
      service_data: serviceData,
      ...(target ? { target } : {}),
    });
  }

  close(): void {
    this.unsubscribe?.();
    this.socket.close();
  }

  private async discover(): Promise<DiscoveryResult> {
    const [devices, entities] = await Promise.all([
      this.socket.command<HaDevice[]>({ type: "config/device_registry/list" }),
      this.socket.command<HaEntityEntry[]>({ type: "config/entity_registry/list" }),
    ]);
    const result = discoverPrinters(this.opts.printers, devices, entities);
    this.discoveredAt = Date.now();
    this.opts.log.info("ha-bambulab discovery", {
      matched: [...result.maps.keys()],
      unmatched: result.unmatched.map((u) => u.printerId),
    });
    return result;
  }

  private async ensureSubscription(d: DiscoveryResult): Promise<void> {
    const ids = watchedEntityIds(d.maps.values());
    const key = ids.join(",");
    if (key !== this.subscribedIds || !this.unsubscribe) {
      this.unsubscribe?.();
      this.subscribedIds = key;
      this.snapshot = new Promise((r) => (this.resolveSnapshot = r));
      if (!ids.length) this.resolveSnapshot?.();
      else {
        this.unsubscribe = await this.socket.subscribe(
          { type: "subscribe_entities", entity_ids: ids },
          (ev) => this.onEntitiesEvent(ev),
        );
      }
    }
    // The first event carries the full initial state; wait for it (bounded).
    await Promise.race([this.snapshot, new Promise((r) => setTimeout(r, 10000).unref())]);
  }

  /** `subscribe_entities` compressed format: a = added (full), c = changed (diff), r = removed. */
  onEntitiesEvent(ev: unknown): void {
    const e = ev as {
      a?: Record<string, Compressed>;
      c?: Record<string, { "+"?: Partial<Compressed>; "-"?: { a?: string[] } }>;
      r?: string[];
    };
    for (const [id, c] of Object.entries(e.a ?? {})) {
      this.states.set(id, { state: c.s, attributes: c.a ?? {}, lastUpdated: tsMs(c.lu ?? c.lc) });
    }
    for (const [id, diff] of Object.entries(e.c ?? {})) {
      const cur = this.states.get(id);
      if (!cur) continue;
      const plus = diff["+"];
      const next: HaState = { ...cur, attributes: { ...cur.attributes } };
      if (plus?.s !== undefined) next.state = plus.s;
      if (plus?.a) Object.assign(next.attributes, plus.a);
      const removed = new Set(diff["-"]?.a ?? []);
      if (removed.size) {
        next.attributes = Object.fromEntries(
          Object.entries(next.attributes).filter(([k]) => !removed.has(k)),
        );
      }
      if (plus?.lu ?? plus?.lc) next.lastUpdated = tsMs(plus.lu ?? plus.lc);
      this.states.set(id, next);
    }
    for (const id of e.r ?? []) this.states.delete(id);
    this.resolveSnapshot?.();
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // a listener must never break state handling
      }
    }
  }
}

type Compressed = { s: string; a?: Record<string, unknown>; lc?: number; lu?: number };

function tsMs(v: number | undefined): number {
  return typeof v === "number" ? Math.round(v * 1000) : Date.now();
}
