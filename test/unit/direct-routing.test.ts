import { describe, expect, it } from "vitest";
import { DirectPool } from "../../src/bambu/pool.js";
import { parseConfig } from "../../src/config/load.js";
import { HaClient } from "../../src/ha/client.js";
import { HaSocket } from "../../src/ha/ws.js";
import { Logger } from "../../src/log.js";
import { PrinterService } from "../../src/printers/service.js";
import { PrinterRegistry } from "../../src/registry/registry.js";
import { fakeWebSocket } from "../fixtures/fake-ha.js";
import { fakeFtp, fakeMqtt } from "../fixtures/fake-printer.js";
import { CONFIG_ENV, CONFIG_YAML, SERIAL_A } from "../fixtures/ha.js";

// Printer A gets LAN details; printer B stays HA-only.
const YAML = CONFIG_YAML.replace(
  "    serial: ${SERIAL_A}",
  "    serial: ${SERIAL_A}\n    host: 192.0.2.10\n    accessCode: ${CODE_A}",
);
const ENV = { ...CONFIG_ENV, CODE_A: "12345678" };

function setup(
  opts: {
    haDown?: boolean;
    mqtt?: Parameters<typeof fakeMqtt>[0];
    ftpReject?: boolean;
    ports?: boolean;
  } = {},
) {
  const { config, redactor } = parseConfig(YAML, ENV);
  const log = new Logger(redactor, "error", () => undefined);
  const fakeHa = fakeWebSocket({ token: opts.haDown ? "wrong" : CONFIG_ENV.HA_TOKEN });
  const ha = new HaClient({
    url: "http://ha.test:8123",
    token: CONFIG_ENV.HA_TOKEN,
    printers: config.printers,
    log,
    redactor,
    socket: new HaSocket({
      url: "http://ha.test:8123",
      token: CONFIG_ENV.HA_TOKEN,
      WebSocketImpl: fakeHa.Impl,
      requestTimeoutMs: 300,
    }),
  });
  const mqtt = fakeMqtt(opts.mqtt);
  const ftp = fakeFtp({ rejectAuth: opts.ftpReject });
  const pool = new DirectPool({
    idleTimeoutSec: 60,
    persistent: false,
    mqtt: { connect: mqtt.connect, settleMs: 20 },
  });
  const registry = new PrinterRegistry(config.printers);
  const service = new PrinterService(registry, ha, redactor, false, {
    pool,
    ftpFactory: ftp.factory as never,
    tcpOpen: async () => opts.ports ?? true,
    spawnImpl: (() => {
      throw new Error("no ffmpeg in tests");
    }) as never,
  });
  return { service, registry, mqtt, ftp, pool, ha };
}

describe("HA first, direct fallback", () => {
  it("uses HA when it answers and opens no MQTT connection", async () => {
    const { service, registry, mqtt, ha, pool } = setup();
    expect((await service.status(registry.get("main"))).source).toBe("ha");
    expect(mqtt.connects).toHaveLength(0);
    ha.close();
    await pool.closeAll();
  });

  it("falls back to direct MQTT when HA is down", async () => {
    const { service, registry, mqtt, ha, pool } = setup({ haDown: true });
    const s = await service.status(registry.get("main"));
    expect(s).toMatchObject({ source: "direct", state: "printing", job: { progressPct: 42 } });
    expect(mqtt.connects).toHaveLength(1);
    const inv = await service.ams(registry.get("main"));
    expect(inv.trays.length).toBeGreaterThan(0);
    expect(mqtt.connects).toHaveLength(1); // same pooled connection
    ha.close();
    await pool.closeAll();
  });

  it("explains both failures when HA is down and the access code is wrong", async () => {
    const { service, registry, ha, pool } = setup({ haDown: true, mqtt: { rejectAuth: true } });
    const err = await service
      .status(registry.get("main"))
      .catch((e: Error & { fix?: string }) => e);
    expect(String(err)).toMatch(/Home Assistant: .*Direct: .*access code/);
    expect((err as { fix?: string }).fix).toContain("access code");
    expect(String(err)).not.toContain("12345678");
    ha.close();
    await pool.closeAll();
  });

  it("gives the HA reason when no direct path is configured", async () => {
    const { service, registry, ha, pool } = setup({ haDown: true });
    await expect(service.status(registry.get("two"))).rejects.toThrow(
      /Home Assistant is unreachable/,
    );
    ha.close();
    await pool.closeAll();
  });
});

describe("files", () => {
  it("lists root, cache and timelapse, grouped", async () => {
    const { service, registry, ftp, ha, pool } = setup();
    const groups = await service.files(registry.get("main"));
    expect(Object.keys(groups)).toEqual(["root", "cache", "timelapse"]);
    expect(groups.root!.map((f) => f.name)).toEqual(["model.gcode.3mf", "verify_job"]);
    expect(groups.cache![0]!.name).toBe("Bracket_v2.gcode.3mf");
    expect(ftp.calls.filter((c) => c === "close")).toHaveLength(1);
    ha.close();
    await pool.closeAll();
  });

  it("says what's missing for a printer without an access code", async () => {
    const { service, registry, ha, pool } = setup();
    await expect(service.files(registry.get("two"))).rejects.toMatchObject({
      fix: expect.stringContaining("Access Code"),
    });
    ha.close();
    await pool.closeAll();
  });
});

describe("capability probe", () => {
  it("reports reachable, auth, ftps and camera, and caches", async () => {
    const { service, registry, mqtt, ha, pool } = setup();
    const caps = await service.capabilities(registry.get("main"));
    expect(caps).toMatchObject({
      haStatus: { ok: true },
      lanReachable: { ok: true },
      lanAuth: { ok: true },
      ftps: { ok: true },
      camera: { ok: false, detail: "ffmpeg is not installed" },
      lanControl: { ok: false },
    });
    expect(mqtt.published).toHaveLength(0); // the probe logs in but never publishes
    await service.capabilities(registry.get("main"));
    expect(mqtt.connects).toHaveLength(1); // cached
    await service.capabilities(registry.get("main"), true);
    ha.close();
    await pool.closeAll();
  });

  it("explains a wrong access code and an unreachable printer", async () => {
    let s = setup({ mqtt: { rejectAuth: true }, ftpReject: true });
    let caps = await s.service.capabilities(s.registry.get("main"));
    expect(caps.lanAuth).toMatchObject({ ok: false, fix: expect.stringContaining("access code") });
    expect(caps.ftps.ok).toBe(false);
    s.ha.close();
    await s.pool.closeAll();

    s = setup({ ports: false });
    caps = await s.service.capabilities(s.registry.get("main"));
    expect(caps.lanReachable.ok).toBe(false);
    expect(caps.lanAuth.ok).toBeNull();
    s.ha.close();
    await s.pool.closeAll();
  });

  it("tells HA-only printers what to add", async () => {
    const { service, registry, ha, pool } = setup();
    const caps = await service.capabilities(registry.get("two"));
    expect(caps.lanAuth).toMatchObject({ ok: null, fix: expect.stringContaining("accessCode") });
    expect(SERIAL_A).toBeTruthy();
    ha.close();
    await pool.closeAll();
  });
});
