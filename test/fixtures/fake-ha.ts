/**
 * In-process fake of Home Assistant's WebSocket API, enough for HaSocket/HaClient:
 * auth, config/*_registry/list, subscribe_entities (initial + change events).
 */
import { DEVICES, ENTITIES, STATES } from "./ha.js";

export type FakeHaOptions = {
  token: string;
  rejectAuth?: boolean;
  registries?: boolean;
  /** Per-entity state overrides on top of the shared fixture. */
  states?: Record<string, { state: string; attributes?: Record<string, unknown> }>;
  failServices?: boolean;
};

export function fakeWebSocket(opts: FakeHaOptions) {
  const sockets: FakeWs[] = [];
  const sent: Record<string, unknown>[] = [];
  const services: { domain: string; service: string; service_data: unknown; target?: unknown }[] =
    [];

  class FakeWs {
    readyState = 0;
    onmessage?: (ev: { data: string }) => void;
    onerror?: () => void;
    onclose?: () => void;
    subs = new Map<number, string[]>();
    constructor(readonly url: string) {
      sockets.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.emit({ type: "auth_required" });
      });
    }
    emit(msg: unknown) {
      this.onmessage?.({ data: JSON.stringify(msg) });
    }
    send(raw: string) {
      const msg = JSON.parse(raw) as {
        type: string;
        id?: number;
        access_token?: string;
        entity_ids?: string[];
      };
      sent.push(msg);
      queueMicrotask(() => this.handle(msg));
    }
    handle(msg: { type: string; id?: number; access_token?: string; entity_ids?: string[] }) {
      switch (msg.type) {
        case "auth":
          return this.emit(
            msg.access_token === opts.token && !opts.rejectAuth
              ? { type: "auth_ok" }
              : { type: "auth_invalid" },
          );
        case "config/device_registry/list":
          return this.emit({ id: msg.id, type: "result", success: true, result: DEVICES });
        case "config/entity_registry/list":
          return this.emit({ id: msg.id, type: "result", success: true, result: ENTITIES });
        case "subscribe_entities": {
          this.subs.set(msg.id!, msg.entity_ids ?? []);
          this.emit({ id: msg.id, type: "result", success: true, result: null });
          const a: Record<string, unknown> = {};
          for (const id of msg.entity_ids ?? []) {
            const o = opts.states?.[id];
            const st = o
              ? {
                  state: o.state,
                  attributes: o.attributes ?? {},
                  lastUpdated: STATES[id]?.lastUpdated ?? 0,
                }
              : STATES[id];
            if (st) a[id] = { s: st.state, a: st.attributes, lu: st.lastUpdated / 1000 };
          }
          return this.emit({ id: msg.id, type: "event", event: { a } });
        }
        case "call_service": {
          const m = msg as unknown as {
            domain: string;
            service: string;
            service_data: unknown;
            target?: unknown;
          };
          services.push({
            domain: m.domain,
            service: m.service,
            service_data: m.service_data,
            target: m.target,
          });
          return this.emit(
            opts.failServices
              ? {
                  id: msg.id,
                  type: "result",
                  success: false,
                  error: { code: "home_assistant_error", message: "Printer not in developer mode" },
                }
              : { id: msg.id, type: "result", success: true, result: { context: {} } },
          );
        }
        default:
          return this.emit({
            id: msg.id,
            type: "result",
            success: false,
            error: { code: "unknown_command" },
          });
      }
    }
    /** Push a state change to every subscription that watches `entityId`. */
    change(entityId: string, plus: Record<string, unknown>) {
      for (const [id, ids] of this.subs) {
        if (ids.includes(entityId))
          this.emit({ id, type: "event", event: { c: { [entityId]: { "+": plus } } } });
      }
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  return { Impl: FakeWs as unknown as typeof WebSocket, sockets, sent, services };
}
