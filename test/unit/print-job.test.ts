import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DirectPool } from "../../src/bambu/pool.js";
import { parseConfig } from "../../src/config/load.js";
import { HaClient } from "../../src/ha/client.js";
import { HaSocket } from "../../src/ha/ws.js";
import { Logger } from "../../src/log.js";
import {
  choosePrinter,
  loadJobFile,
  planJob,
  startJob,
  type JobDeps,
} from "../../src/print/job.js";
import { PrintQueue } from "../../src/print/queue.js";
import { PrinterService } from "../../src/printers/service.js";
import { PrinterRegistry } from "../../src/registry/registry.js";
import { fakeWebSocket, type FakeHaOptions } from "../fixtures/fake-ha.js";
import { fakeFtp, fakeMqtt } from "../fixtures/fake-printer.js";
import { CONFIG_ENV, CONFIG_YAML } from "../fixtures/ha.js";
import { make3mf } from "../fixtures/threemf.js";

const YAML = CONFIG_YAML.replace(
  "    serial: ${SERIAL_A}",
  "    serial: ${SERIAL_A}\n    host: 192.0.2.10\n    accessCode: ${CODE_A}\n    defaults:\n      bedType: textured_plate",
).replace(
  "    serial: ${SERIAL_B}",
  "    serial: ${SERIAL_B}\n    host: 192.0.2.11\n    accessCode: ${CODE_B}",
);
const ENV = { ...CONFIG_ENV, CODE_A: "12345678", CODE_B: "87654321" };
const DEV_ON = { "binary_sensor.printer_a_developer_lan_mode": { state: "on" } };

async function setup(o: { ha?: Partial<FakeHaOptions>; file?: Uint8Array; yaml?: string } = {}) {
  const ws = await mkdtemp(path.join(tmpdir(), "bambu-job-"));
  const downloads = await mkdtemp(path.join(tmpdir(), "bambu-dl-"));
  const { config, redactor } = parseConfig(
    `${o.yaml ?? YAML}\nworkspace:\n  dir: ${ws}\n  readDirs: [${downloads}]\n`,
    ENV,
  );
  await writeFile(path.join(ws, "part.gcode.3mf"), o.file ?? make3mf());
  await writeFile(path.join(downloads, "Fita Cassete versão.3mf"), make3mf());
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
  const mqtt = fakeMqtt();
  const ftp = fakeFtp();
  const pool = new DirectPool({
    idleTimeoutSec: 60,
    persistent: false,
    mqtt: { connect: mqtt.connect, settleMs: 20 },
  });
  const registry = new PrinterRegistry(config.printers);
  const service = new PrinterService(registry, ha, redactor, false, {
    pool,
    ftpFactory: ftp.factory as never,
  });
  const deps: JobDeps = { config, registry, service, log, redactor };
  const cleanup = async () => {
    ha.close();
    await pool.closeAll();
  };
  return { deps, registry, config, fakeHa, mqtt, ftp, logs, downloads, cleanup };
}

describe("loadJobFile", () => {
  it("reads from the workspace and from allowed read folders only", async () => {
    const s = await setup();
    expect((await loadJobFile(s.config, "part.gcode.3mf")).parsed.sliced).toBe(true);
    expect(
      (await loadJobFile(s.config, path.join(s.downloads, "Fita Cassete versão.3mf"))).name,
    ).toBe("Fita Cassete versão.3mf");
    await expect(loadJobFile(s.config, "/etc/hosts")).rejects.toThrow(/outside the workspace/);
    await expect(loadJobFile(s.config, "../x.3mf")).rejects.toThrow();
    await s.cleanup();
  });
});

describe("planJob / preflight", () => {
  it("passes for a matching printer and maps the AMS", async () => {
    const s = await setup();
    const file = await loadJobFile(s.config, "part.gcode.3mf");
    const pl = await planJob(s.deps, s.registry.get("main"), file, { plate: 1 });
    const byId = Object.fromEntries(pl.checks.map((c) => [c.id, c.status]));
    expect(byId).toMatchObject({
      printer_state: "pass",
      sliced: "pass",
      model: "pass",
      nozzle: "pass",
      bed: "pass",
      ams: "pass",
      file: "pass",
      bed_clear: "warn",
    });
    expect(pl.ams?.mapping).toEqual([0, 1, -1, -1, -1]); // black → tray 0, gray → tray 1
    expect(pl).toMatchObject({
      passed: true,
      remoteName: "part.gcode.3mf",
      estimate: { minutes: 62, grams: 15.6 },
      route: { start: "ha" },
    });
    expect(pl.warnings.join(" ")).toMatch(/unverified/);
    await s.cleanup();
  });

  it("hard-fails a file sliced for another model", async () => {
    const s = await setup({ file: make3mf({ modelId: "C12", printerModel: "Bambu Lab P1S" }) });
    const pl = await planJob(
      s.deps,
      s.registry.get("main"),
      await loadJobFile(s.config, "part.gcode.3mf"),
      { plate: 1 },
    );
    expect(pl.passed).toBe(false);
    expect(pl.checks.find((c) => c.id === "model")).toMatchObject({
      status: "fail",
      message: expect.stringMatching(/crash the nozzle/),
    });
    await s.cleanup();
  });

  it("fails an unsliced file, a nozzle mismatch, a busy printer and missing filament", async () => {
    let s = await setup({ file: make3mf({ sliced: false }) });
    let pl = await planJob(
      s.deps,
      s.registry.get("main"),
      await loadJobFile(s.config, "part.gcode.3mf"),
      { plate: 1 },
    );
    expect(pl.checks.find((c) => c.id === "sliced")?.status).toBe("fail");
    await s.cleanup();

    s = await setup({ file: make3mf({ nozzle: 0.6 }) });
    pl = await planJob(
      s.deps,
      s.registry.get("main"),
      await loadJobFile(s.config, "part.gcode.3mf"),
      { plate: 1 },
    );
    expect(pl.checks.find((c) => c.id === "nozzle")?.status).toBe("fail");
    await s.cleanup();

    s = await setup();
    pl = await planJob(
      s.deps,
      s.registry.get("two"),
      await loadJobFile(s.config, "part.gcode.3mf"),
      { plate: 1 },
    );
    expect(pl.checks.find((c) => c.id === "printer_state")).toMatchObject({
      status: "fail",
      message: expect.stringMatching(/printing/),
    });
    await s.cleanup();

    s = await setup({
      file: make3mf({ filaments: [{ id: 1, type: "ABS", color: "#FF0000", idx: "GFB00" }] }),
    });
    pl = await planJob(
      s.deps,
      s.registry.get("main"),
      await loadJobFile(s.config, "part.gcode.3mf"),
      { plate: 1 },
    );
    expect(pl.checks.find((c) => c.id === "ams")).toMatchObject({
      status: "fail",
      message: expect.stringMatching(/No ABS loaded/),
    });
    await s.cleanup();
  });

  it("blocks serious HMS errors unless acknowledged", async () => {
    const hms = {
      "binary_sensor.printer_a_hms": {
        state: "on",
        attributes: {
          "1-Code": "HMS_0C00_0100_0001_0004",
          "1-Error": "Micro Lidar lens seems to be dirty.",
          "1-Severity": "fatal",
        },
      },
    };
    const s = await setup({ ha: { states: hms } });
    const file = await loadJobFile(s.config, "part.gcode.3mf");
    expect(
      (await planJob(s.deps, s.registry.get("main"), file, { plate: 1 })).checks.find(
        (c) => c.id === "hms",
      )?.status,
    ).toBe("fail");
    expect(
      (await planJob(s.deps, s.registry.get("main"), file, { plate: 1, ignoreHms: true })).passed,
    ).toBe(true);
    await s.cleanup();
  });
});

describe("printer: auto", () => {
  it("picks the printer that passes and explains the others", async () => {
    const s = await setup();
    const choice = await choosePrinter(s.deps, await loadJobFile(s.config, "part.gcode.3mf"), {
      plate: 1,
    });
    expect(choice.chosen?.printer).toBe("x1c-main");
    expect(choice.why).toMatch(/only printer that passes/);
    expect(choice.candidates.find((c) => c.printer === "x1c-two")).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/printing/),
    });
    await s.cleanup();
  });
});

describe("startJob", () => {
  it("uploads to /cache by basename and starts via HA when Developer Mode is off", async () => {
    const s = await setup();
    const res = await startJob(
      s.deps,
      s.registry.get("main"),
      await loadJobFile(s.config, "part.gcode.3mf"),
      { plate: 1 },
    );
    expect(res).toMatchObject({ done: true, route: "ha", uploaded: "/cache/part.gcode.3mf" });
    expect(s.ftp.calls).toEqual(
      expect.arrayContaining(["cd:/", "ensureDir:/cache", "upload:part.gcode.3mf"]),
    );
    expect(s.fakeHa.services[0]).toMatchObject({
      domain: "bambu_lab",
      service: "print_project_file",
      service_data: {
        device_id: "devA",
        filepath: "cache/part.gcode.3mf",
        plate: 1,
        use_ams: true,
        ams_mapping: "0,1,-1,-1,-1",
      },
    });
    expect(s.logs.join("\n")).toMatch(/"msg":"print start".*"route":"ha"/);
    await s.cleanup();
  });

  it("starts with project_file over MQTT when Developer Mode is on", async () => {
    const s = await setup({ ha: { states: DEV_ON } });
    const res = await startJob(
      s.deps,
      s.registry.get("main"),
      await loadJobFile(s.config, "part.gcode.3mf"),
      { plate: 1 },
    );
    expect(res).toMatchObject({ done: true, route: "direct", ack: { acked: true } });
    const cmd = s.mqtt.published.find(
      (m) => (m.payload as { print?: { command?: string } }).print?.command === "project_file",
    );
    expect((cmd?.payload as { print: Record<string, unknown> }).print).toMatchObject({
      param: "Metadata/plate_1.gcode",
      url: "ftp:///cache/part.gcode.3mf",
      ams_mapping: [0, 1, -1, -1, -1],
      md5: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    expect(s.fakeHa.services).toHaveLength(0);
    await s.cleanup();
  });

  it("re-checks before starting and uploads nothing if a check fails", async () => {
    const s = await setup();
    const res = await startJob(
      s.deps,
      s.registry.get("two"),
      await loadJobFile(s.config, "part.gcode.3mf"),
      { plate: 1 },
    );
    expect(res).toMatchObject({ done: false, detail: expect.stringMatching(/^Not started/) });
    expect(s.ftp.uploaded).toHaveLength(0);
    expect(
      s.mqtt.published.filter((m) => !(m.payload as { pushing?: unknown }).pushing),
    ).toHaveLength(0);
    await s.cleanup();
  });
});

describe("PrintQueue", () => {
  const job = { plate: 1, ams: "auto" as const, calibrate: "full" as const, timelapse: false };

  it("queues sliced files only, lists FIFO, removes by id, persists", async () => {
    const s = await setup();
    const q = new PrintQueue(s.config);
    await writeFile(path.join(s.config.workspace.dir, "raw.3mf"), make3mf({ sliced: false }));
    await expect(q.add("raw.3mf", undefined, job)).rejects.toThrow(/Only sliced/);
    await expect(q.add("part.gcode.3mf", undefined, { ...job, plate: 3 })).rejects.toThrow(
      /Plate 3/,
    );
    const a = await q.add("part.gcode.3mf", undefined, job);
    const b = await q.add("part.gcode.3mf", "x1c-two", job);
    expect((await new PrintQueue(s.config).list()).map((j) => j.id)).toEqual([a.id, b.id]);
    await q.remove(a.id);
    expect((await q.list()).map((j) => j.id)).toEqual([b.id]);
    await expect(q.remove("nope")).rejects.toThrow(/No queued job/);
    await s.cleanup();
  });

  it("next picks the first job that passes on a free printer, never starting it", async () => {
    const s = await setup();
    const q = new PrintQueue(s.config);
    const pinned = await q.add("part.gcode.3mf", "x1c-two", job); // printer two is busy
    const any = await q.add("part.gcode.3mf", undefined, job);
    const r = await q.next(s.deps);
    expect(r.job?.id).toBe(any.id);
    if (r.job) expect(r.plan.printer).toBe("x1c-main");
    const only = await q.next(s.deps, "x1c-two");
    expect(only.job).toBeNull();
    if (!only.job) expect(only.skipped.map((x) => x.id)).toContain(pinned.id);
    // Nothing uploaded or started.
    expect(s.ftp.uploaded).toHaveLength(0);
    expect(
      s.mqtt.published.filter((m) => JSON.stringify(m.payload).includes("project_file")),
    ).toHaveLength(0);
    await s.cleanup();
  });

  it("drops the matching job after a start", async () => {
    const s = await setup();
    const q = new PrintQueue(s.config);
    const pinned = await q.add("part.gcode.3mf", "x1c-two", job);
    const any = await q.add("part.gcode.3mf", undefined, job);
    const abs = (await loadJobFile(s.config, "part.gcode.3mf")).path;
    expect((await q.started(abs, "x1c-main"))?.id).toBe(any.id); // pinned one is for two
    expect((await q.list()).map((j) => j.id)).toEqual([pinned.id]);
    expect(await q.started(abs, "x1c-main")).toBeNull();
    await s.cleanup();
  });
});
