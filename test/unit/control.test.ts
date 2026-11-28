import { describe, expect, it } from "vitest";
import { DirectPool } from "../../src/bambu/pool.js";
import { parseConfig } from "../../src/config/load.js";
import { execute, plan, type ControlRequest } from "../../src/control/control.js";
import { RateLimiter } from "../../src/control/rate.js";
import { HaClient } from "../../src/ha/client.js";
import { HaSocket } from "../../src/ha/ws.js";
import { Logger } from "../../src/log.js";
import { PrinterService } from "../../src/printers/service.js";
import { PrinterRegistry } from "../../src/registry/registry.js";
import { fakeWebSocket, type FakeHaOptions } from "../fixtures/fake-ha.js";
import { fakeMqtt, type FakeMqttOptions } from "../fixtures/fake-printer.js";
import { CONFIG_ENV, CONFIG_YAML } from "../fixtures/ha.js";

// Both printers get LAN details so direct routes are possible.
const YAML = CONFIG_YAML.replace(
  "    serial: ${SERIAL_A}",
  "    serial: ${SERIAL_A}\n    host: 192.0.2.10\n    accessCode: ${CODE_A}",
).replace(
  "    serial: ${SERIAL_B}",
  "    serial: ${SERIAL_B}\n    host: 192.0.2.11\n    accessCode: ${CODE_B}",
);
const ENV = { ...CONFIG_ENV, CODE_A: "12345678", CODE_B: "87654321" };
const DEV_ON = {
  "binary_sensor.printer_a_developer_lan_mode": { state: "on" },
  "binary_sensor.printer_b_developer_lan_mode": { state: "on" },
};

function setup(o: { ha?: Partial<FakeHaOptions>; mqtt?: FakeMqttOptions; yaml?: string } = {}) {
  const { config, redactor } = parseConfig(o.yaml ?? YAML, ENV);
  const logs: string[] = [];
  const log = new Logger(redactor, "info", (l) => logs.push(l));
  const fakeHa = fakeWebSocket({ token: CONFIG_ENV.HA_TOKEN, ...o.ha });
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
  const mqtt = fakeMqtt(o.mqtt);
  const pool = new DirectPool({
    idleTimeoutSec: 60,
    persistent: false,
    mqtt: { connect: mqtt.connect, settleMs: 20 },
  });
  const registry = new PrinterRegistry(config.printers);
  const service = new PrinterService(registry, ha, redactor, false, { pool });
  const deps = { config, service, limiter: new RateLimiter(0), log, redactor };
  const run = async (printer: string, req: ControlRequest) => {
    const p = registry.get(printer);
    const pl = await plan(deps, p, req);
    return { pl, exec: () => execute(deps, p, pl) };
  };
  const cleanup = async () => {
    ha.close();
    await pool.closeAll();
  };
  return { run, fakeHa, mqtt, logs, cleanup };
}

describe("plan: safety and state checks", () => {
  it("every action needs confirm by default", async () => {
    const s = setup();
    const { pl } = await s.run("main", { action: "light", mode: "off" });
    expect(pl).toMatchObject({
      needsConfirm: true,
      route: "ha",
      effect: "Turn Main X1C's chamber light off",
    });
    await s.cleanup();
  });

  it("pause is refused when the printer isn't printing", async () => {
    const s = setup();
    const { pl } = await s.run("main", { action: "pause" }); // printer A is 'finished'
    expect(pl.blocked?.reason).toMatch(/finished; pause needs it to be printing or preparing/);
    await s.cleanup();
  });

  it("stop warns that it can't be resumed", async () => {
    const s = setup({ ha: { states: DEV_ON } });
    const { pl } = await s.run("two", { action: "stop" });
    expect(pl.warnings.join(" ")).toMatch(/not resumable/);
    expect(pl.route).toBe("direct");
    await s.cleanup();
  });

  it("clamps temperatures to the safety limits and refuses mid-print changes", async () => {
    const s = setup();
    expect(
      (await s.run("main", { action: "temperature", heater: "nozzle", value: 320 })).pl.blocked
        ?.reason,
    ).toMatch(/above the nozzle limit of 300°C/);
    expect(
      (await s.run("main", { action: "temperature", heater: "bed", value: 111 })).pl.blocked
        ?.reason,
    ).toMatch(/limit of 110°C/);
    expect(
      (await s.run("main", { action: "temperature", heater: "bed", value: -1 })).pl.blocked,
    ).toBeTruthy();
    expect(
      (await s.run("two", { action: "temperature", heater: "nozzle", value: 230 })).pl.blocked
        ?.reason,
    ).toMatch(/printing; changing temperatures mid-print/);
    const forced = (
      await s.run("two", { action: "temperature", heater: "nozzle", value: 230, force: true })
    ).pl;
    expect(forced.blocked).toBeUndefined();
    await s.cleanup();
  });

  it("config safety limits can lower the model's limits", async () => {
    const s = setup({ yaml: `${YAML}\nsafety:\n  maxNozzleC: 250\n` });
    expect(
      (await s.run("main", { action: "temperature", heater: "nozzle", value: 260 })).pl.blocked
        ?.reason,
    ).toMatch(/limit of 250°C/);
    await s.cleanup();
  });

  it("checks skip_objects ids against the current print", async () => {
    const s = setup();
    expect(
      (await s.run("two", { action: "skip_objects", objects: [999] })).pl.blocked?.reason,
    ).toMatch(/not in the current print/);
    expect(
      (await s.run("two", { action: "skip_objects", objects: [409, 512, 877] })).pl.blocked?.reason,
    ).toMatch(/skips every object/);
    const ok = (await s.run("two", { action: "skip_objects", objects: [877] })).pl;
    expect(ok.effect).toMatch(/877 \(Clip\)/);
    expect(ok.route).toBe("ha");
    await s.cleanup();
  });

  it("refuses a read-only printer", async () => {
    const s = setup({
      yaml: YAML.replace("    aliases: [main]", "    aliases: [main]\n    control: readonly"),
    });
    expect((await s.run("main", { action: "light", mode: "on" })).pl.blocked?.reason).toMatch(
      /read-only/,
    );
    await s.cleanup();
  });
});

describe("plan: routing", () => {
  it("blocks direct-only actions when Developer Mode is off, with the fix", async () => {
    const s = setup(); // fixture: developer_lan_mode off
    const { pl } = await s.run("two", { action: "pause" });
    expect(pl.blocked?.reason).toMatch(/Developer LAN mode is off/);
    expect(pl.blocked?.fix).toMatch(/Developer Mode/);
    await s.cleanup();
  });

  it("doesn't flag the verified HA light route as unverified", async () => {
    const s = setup(); // Developer Mode off
    const { pl } = await s.run("main", { action: "light", mode: "on" });
    expect(pl.route).toBe("ha");
    expect(pl.warnings.join(" ")).not.toMatch(/unverified|untested/);
    await s.cleanup();
  });

  it("uses HA for the chamber light, direct for flashing", async () => {
    const s = setup({ ha: { states: DEV_ON } });
    expect((await s.run("main", { action: "light", mode: "on" })).pl.routeDetail).toBe(
      "Home Assistant light.turn_on",
    );
    expect((await s.run("main", { action: "light", mode: "flashing" })).pl.route).toBe("direct");
    await s.cleanup();
  });

  it("flags unverified HA routes when Developer Mode is off", async () => {
    const s = setup();
    const { pl } = await s.run("main", { action: "fan", fan: "aux", value: 50 });
    expect(pl).toMatchObject({ route: "ha", routeDetail: "Home Assistant bambu_lab.send_command" });
    expect(pl.warnings.join(" ")).toMatch(/unverified/);
    await s.cleanup();
  });

  it("goes direct when HA is down and Developer Mode can't be read", async () => {
    const s = setup({ ha: { token: "wrong" } });
    const { pl } = await s.run("main", { action: "light", mode: "on" });
    expect(pl.route).toBe("direct");
    expect(pl.warnings.join(" ")).toMatch(/Developer Mode state is unknown/);
    await s.cleanup();
  });
});

describe("execute", () => {
  it("calls the HA light service and audits it", async () => {
    const s = setup();
    const { exec } = await s.run("main", { action: "light", mode: "off" });
    const r = await exec();
    expect(r, JSON.stringify(r)).toMatchObject({ done: true, route: "ha" });
    expect(s.fakeHa.services).toEqual([
      {
        domain: "light",
        service: "turn_off",
        service_data: {},
        target: { entity_id: "light.printer_a_chamber_light" },
      },
    ]);
    expect(s.logs.join("\n")).toMatch(/"msg":"control".*"outcome":"sent"/);
    await s.cleanup();
  });

  it("sends gcode through ha-bambulab with the device id", async () => {
    const s = setup();
    await (await s.run("main", { action: "temperature", heater: "bed", value: 60 })).exec();
    expect(s.fakeHa.services[0]).toEqual({
      domain: "bambu_lab",
      service: "send_command",
      service_data: { device_id: "devA", command: "M140 S60\n" },
      target: undefined,
    });
    await s.cleanup();
  });

  it("publishes direct commands and reports the printer's ack", async () => {
    const s = setup({ ha: { states: DEV_ON } });
    const res = await (await s.run("two", { action: "pause" })).exec();
    expect(res).toMatchObject({
      done: true,
      route: "direct",
      ack: { acked: true, result: "success" },
    });
    const cmd = s.mqtt.published.find(
      (m) => (m.payload as { print?: { command?: string } }).print?.command === "pause",
    );
    expect(cmd?.topic).toBe("device/00M00A000000002/request");
    await s.cleanup();
  });

  it("reports a printer that rejects the command", async () => {
    const s = setup({ ha: { states: DEV_ON }, mqtt: { rejectCommands: true } });
    const res = await (await s.run("two", { action: "speed", mode: "sport" })).exec();
    expect(res).toMatchObject({
      done: false,
      detail: expect.stringMatching(/rejected the command: not allowed/),
    });
    await s.cleanup();
  });

  it("says when the printer never acknowledged", async () => {
    const s = setup({ ha: { states: DEV_ON }, mqtt: { ignoreCommands: true } });
    const p = await s.run("two", { action: "resume", force: true });
    const res = await p.exec();
    expect(res).toMatchObject({
      done: true,
      ack: { acked: false },
      detail: expect.stringMatching(/didn't acknowledge/),
    });
    await s.cleanup();
  }, 10000);

  it("returns a clear failure when HA rejects the service", async () => {
    const s = setup({ ha: { failServices: true } });
    const res = await (await s.run("main", { action: "fan", fan: "part", value: 20 })).exec();
    expect(res).toMatchObject({
      done: false,
      route: "ha",
      detail: expect.stringMatching(/Printer not in developer mode/),
    });
    await s.cleanup();
  });

  it("never executes a blocked plan", async () => {
    const s = setup();
    const { pl, exec } = await s.run("main", {
      action: "temperature",
      heater: "nozzle",
      value: 999,
    });
    expect(pl.blocked).toBeTruthy();
    expect(await exec()).toMatchObject({ done: false });
    expect(s.fakeHa.services).toHaveLength(0);
    expect(s.mqtt.published).toHaveLength(0);
    await s.cleanup();
  });
});
