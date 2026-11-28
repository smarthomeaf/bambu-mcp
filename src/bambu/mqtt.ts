/**
 * Clean-room Bambu LAN MQTT client (see docs/PROTOCOL.md).
 *
 *   broker:    mqtts://<host>:8883, self-signed cert, user `bblp`, password = access code
 *   subscribe: device/<serial>/report
 *   publish:   device/<serial>/request
 *
 * Reports are mostly deltas, so we keep one merged state object per printer.
 * The first report from an idle printer can be sparse; `snapshot()` asks for a
 * full dump (`pushall`) and re-asks once after a settle window if key fields
 * are still missing.
 *
 * Commands go through `command()`; callers (src/control) do the confirm
 * gating, clamping and rate limiting. Nothing here decides whether to act.
 */
import { EventEmitter } from "node:events";
import mqtt, { type IClientOptions, type MqttClient } from "mqtt";

export type BambuReport = Record<string, unknown> & {
  print?: Record<string, unknown>;
};

export type MqttTarget = { host: string; serial: string; accessCode: string };

export type CommandAck = {
  sequenceId: string;
  acked: boolean;
  result?: string; // "success" | "fail" when the printer says
  reason?: string;
};

export class DirectError extends Error {
  override name = "DirectError";
  constructor(
    message: string,
    readonly kind: "unreachable" | "auth" | "timeout" | "protocol",
  ) {
    super(message);
  }
}

/** Minimal surface of mqtt.js we use; lets tests inject a fake. */
export type MqttLike = Pick<MqttClient, "subscribe" | "publish" | "end"> & EventEmitter;
export type MqttConnect = (url: string, opts: IClientOptions) => MqttLike;

const defaultConnect: MqttConnect = (url, opts) => mqtt.connect(url, opts) as unknown as MqttLike;

export type BambuMqttOptions = {
  connect?: MqttConnect;
  connectTimeoutMs?: number;
  settleMs?: number;
  snapshotTimeoutMs?: number;
};

/** Fields that tell us a report is a real status dump, not a sparse module-info push. */
const CORE_FIELDS = ["gcode_state", "nozzle_temper", "bed_temper"];

export class BambuMqtt {
  private client?: MqttLike;
  private connecting?: Promise<void>;
  private state: BambuReport = {};
  private seq = 0;
  private reportListeners = new Set<() => void>();
  private rawListeners = new Set<(msg: Record<string, unknown>) => void>();
  lastReportAt = 0;

  constructor(
    private target: MqttTarget,
    private opts: BambuMqttOptions = {},
  ) {}

  get connected(): boolean {
    return this.client !== undefined && this.connecting === undefined;
  }

  get merged(): BambuReport {
    return this.state;
  }

  async connect(): Promise<void> {
    if (this.client && !this.connecting) return;
    this.connecting ??= this.open().finally(() => (this.connecting = undefined));
    return this.connecting;
  }

  /** Full state: connect if needed, pushall, wait until core fields are present. */
  async snapshot(): Promise<BambuReport> {
    await this.connect();
    const total = this.opts.snapshotTimeoutMs ?? 8000;
    const settle = this.opts.settleMs ?? 1500;
    const deadline = Date.now() + total;
    this.pushall();
    let retried = false;
    while (!this.hasCore()) {
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new DirectError(
          "Printer connected but sent no full status report in time",
          "timeout",
        );
      }
      await this.waitForReport(Math.min(left, settle));
      if (!this.hasCore() && !retried && Date.now() + settle < deadline) {
        retried = true;
        this.pushall();
      }
    }
    return this.state;
  }

  /**
   * Publish a command built for a sequence id and wait briefly for the printer
   * to echo that id. No echo is not an error: some firmware never acks, and a
   * printer without Developer Mode silently ignores commands (we gate on that
   * before calling this).
   */
  async command(
    build: (seq: number) => Record<string, Record<string, unknown>>,
    ackTimeoutMs = 3000,
  ): Promise<CommandAck> {
    await this.connect();
    const seq = this.nextSeq();
    const payload = build(seq);
    const sid = String(seq);
    const ack = new Promise<CommandAck>((resolve) => {
      const done = (a: CommandAck) => {
        clearTimeout(timer);
        this.rawListeners.delete(onMsg);
        resolve(a);
      };
      const onMsg = (msg: Record<string, unknown>) => {
        for (const section of Object.values(msg)) {
          const s = section as Record<string, unknown> | null;
          if (s && typeof s === "object" && String(s.sequence_id) === sid) {
            const result = typeof s.result === "string" ? s.result.toLowerCase() : undefined;
            return done({
              sequenceId: sid,
              acked: true,
              result,
              reason: typeof s.reason === "string" ? s.reason : undefined,
            });
          }
        }
      };
      const timer = setTimeout(() => done({ sequenceId: sid, acked: false }), ackTimeoutMs);
      this.rawListeners.add(onMsg);
    });
    this.publish(payload);
    return ack;
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = undefined;
    if (c) await new Promise<void>((r) => c.end(true, {}, () => r()));
  }

  private hasCore(): boolean {
    const p = this.state.print;
    return !!p && CORE_FIELDS.every((f) => f in p);
  }

  private pushall(): void {
    this.publish({ pushing: { sequence_id: String(this.nextSeq()), command: "pushall" } });
  }

  private nextSeq(): number {
    this.seq = (this.seq + 1) % 1_000_000;
    return this.seq;
  }

  private publish(payload: Record<string, unknown>): void {
    this.client?.publish(`device/${this.target.serial}/request`, JSON.stringify(payload));
  }

  private waitForReport(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.reportListeners.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.reportListeners.add(done);
    });
  }

  private open(): Promise<void> {
    const { host, serial, accessCode } = this.target;
    const connect = this.opts.connect ?? defaultConnect;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const client = connect(`mqtts://${host}:8883`, {
        username: "bblp",
        password: accessCode,
        rejectUnauthorized: false, // printer uses a self-signed cert
        connectTimeout: this.opts.connectTimeoutMs ?? 6000,
        reconnectPeriod: 0, // short-lived by design; the pool reconnects on demand
        clean: true,
        clientId: `bambu-mcp-${Math.random().toString(16).slice(2, 10)}`,
      });
      const fail = (err: DirectError) => {
        if (settled) return;
        settled = true;
        client.end(true);
        reject(err);
      };
      const timer = setTimeout(
        () => fail(new DirectError(`No MQTT answer from the printer at ${host}:8883`, "timeout")),
        (this.opts.connectTimeoutMs ?? 6000) + 1000,
      );

      client.on("connect", () => {
        client.subscribe(`device/${serial}/report`, { qos: 0 }, (err) => {
          clearTimeout(timer);
          if (err)
            return fail(new DirectError("Printer refused the report subscription", "protocol"));
          settled = true;
          this.client = client;
          resolve();
        });
      });
      client.on("message", (_topic: string, payload: Buffer) => this.onMessage(payload));
      client.on("error", (err: Error & { code?: string | number }) => {
        clearTimeout(timer);
        fail(classify(err, host));
      });
      client.on("close", () => {
        if (this.client === client) this.client = undefined;
        if (!settled) {
          clearTimeout(timer);
          fail(new DirectError(`Printer at ${host}:8883 closed the connection`, "unreachable"));
        }
      });
    });
  }

  private onMessage(payload: Buffer): void {
    let msg: unknown;
    try {
      msg = JSON.parse(payload.toString("utf8"));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    this.state = deepMerge(this.state, msg as Record<string, unknown>) as BambuReport;
    this.lastReportAt = Date.now();
    for (const l of [...this.reportListeners]) l();
    for (const l of [...this.rawListeners]) l(msg as Record<string, unknown>);
  }
}

function classify(err: Error & { code?: string | number }, host: string): DirectError {
  const code = err.code;
  // MQTT CONNACK: 4 bad username/password, 5 not authorized (v3.1.1); 134/135 in v5.
  if (
    code === 4 ||
    code === 5 ||
    code === 134 ||
    code === 135 ||
    /not authori[sz]ed|bad user/i.test(err.message)
  ) {
    return new DirectError("The printer rejected the access code", "auth");
  }
  if (
    code === "ECONNREFUSED" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH" ||
    code === "ENOTFOUND"
  ) {
    return new DirectError(`Can't reach the printer at ${host}:8883 (${code})`, "unreachable");
  }
  if (code === "ETIMEDOUT") return new DirectError(`Timed out reaching ${host}:8883`, "timeout");
  return new DirectError(`MQTT error talking to ${host}: ${err.message}`, "protocol");
}

/**
 * Merge a delta report into the state. Objects merge recursively; arrays and
 * scalars replace (Bambu sends whole arrays, e.g. `hms`, `ams.ams`).
 */
export function deepMerge(
  base: Record<string, unknown>,
  delta: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(delta)) {
    const cur = out[k];
    out[k] =
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      cur &&
      typeof cur === "object" &&
      !Array.isArray(cur)
        ? deepMerge(cur as Record<string, unknown>, v as Record<string, unknown>)
        : v;
  }
  return out;
}
