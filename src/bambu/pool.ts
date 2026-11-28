import { BambuMqtt, type BambuMqttOptions, type MqttTarget } from "./mqtt.js";

/**
 * At most one direct MQTT connection per printer (SPEC §3.2).
 *
 * Bambu printers get unstable with several local clients (Home Assistant is
 * already one), so connections are opened on demand, work for a printer is
 * serialized, and the connection closes after `idleTimeoutSec` unless
 * `persistent` is set.
 */
export class DirectPool {
  private conns = new Map<string, { mqtt: BambuMqtt; key: string; idle?: NodeJS.Timeout }>();
  private queues = new Map<string, Promise<unknown>>();

  constructor(
    private opts: { idleTimeoutSec: number; persistent: boolean; mqtt?: BambuMqttOptions },
  ) {}

  /** Run `fn` with this printer's connection, one job at a time per printer. */
  run<T>(id: string, target: MqttTarget, fn: (m: BambuMqtt) => Promise<T>): Promise<T> {
    const prev = this.queues.get(id) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        const conn = this.connFor(id, target);
        clearTimeout(conn.idle);
        try {
          return await fn(conn.mqtt);
        } catch (err) {
          // A broken connection shouldn't be reused for the next job.
          await this.drop(id);
          throw err;
        } finally {
          this.armIdle(id);
        }
      });
    this.queues.set(id, next);
    return next;
  }

  isOpen(id: string): boolean {
    return this.conns.get(id)?.mqtt.connected ?? false;
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.conns.keys()].map((id) => this.drop(id)));
  }

  private connFor(id: string, target: MqttTarget) {
    // Host/serial/code can change (config reload, HA-provided host); never reuse a stale target.
    const key = `${target.host}|${target.serial}|${target.accessCode}`;
    const existing = this.conns.get(id);
    if (existing && existing.key === key) return existing;
    if (existing) void existing.mqtt.close();
    const conn: { mqtt: BambuMqtt; key: string; idle?: NodeJS.Timeout } = {
      mqtt: new BambuMqtt(target, this.opts.mqtt),
      key,
    };
    this.conns.set(id, conn);
    return conn;
  }

  private armIdle(id: string): void {
    const conn = this.conns.get(id);
    if (!conn || this.opts.persistent) return;
    clearTimeout(conn.idle);
    conn.idle = setTimeout(() => void this.drop(id), this.opts.idleTimeoutSec * 1000);
    conn.idle.unref?.();
  }

  private async drop(id: string): Promise<void> {
    const conn = this.conns.get(id);
    if (!conn) return;
    clearTimeout(conn.idle);
    this.conns.delete(id);
    await conn.mqtt.close();
  }
}
