import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { grabFrame } from "../../src/bambu/camera.js";
import { listFiles, withFtps } from "../../src/bambu/ftps.js";
import { directAms, directStatus } from "../../src/bambu/report.js";
import type { Spawn } from "../../src/bambu/camera.js";
import { parseConfig } from "../../src/config/load.js";
import { fakeFtp, REPORT_PRINTING } from "../fixtures/fake-printer.js";
import { CONFIG_ENV, CONFIG_YAML } from "../fixtures/ha.js";

const { config } = parseConfig(CONFIG_YAML, CONFIG_ENV);
const p = config.printers[0]!;
const target = { host: "192.0.2.10", serial: "00M00A000000001", accessCode: "12345678" };

describe("directStatus", () => {
  const s = directStatus(p, REPORT_PRINTING, Date.parse("2026-11-28T01:00:00Z"));
  it("maps the core print fields", () => {
    expect(s).toMatchObject({
      source: "direct",
      state: "printing",
      job: {
        name: "Bracket_v2",
        progressPct: 42,
        layer: 10,
        totalLayers: 40,
        remainingMin: 75,
        type: "local",
      },
      temps: {
        nozzle: { current: 219.6, target: 220 },
        bed: { current: 55, target: 55 },
        chamber: 35,
      },
      fans: { part: 100, aux: 40, chamber: 0, heatbreak: 100 },
      speed: "standard",
      speedPct: 100,
      light: "on",
      nozzle: { diameter: 0.4, type: "hardened_steel" },
      updatedAt: "2026-11-28T01:00:00.000Z",
    });
  });
  it("decodes HMS attr/code pairs with severity and wiki link", () => {
    expect(s.hms).toEqual([
      {
        code: "0700_2000_0002_0001",
        severity: "serious",
        description: null,
        url: "https://wiki.bambulab.com/en/x1/troubleshooting/hmscode/0700_2000_0002_0001",
      },
    ]);
  });
  it("handles an empty report without crashing", () => {
    expect(directStatus(p, {}, 0)).toMatchObject({ state: "unknown", hms: [], updatedAt: null });
  });
});

describe("directAms", () => {
  const inv = directAms(p, REPORT_PRINTING);
  it("maps units and trays with global indexes", () => {
    expect(inv.units).toEqual([
      {
        unit: 1,
        model: null,
        humidityPct: 18,
        humidityIndex: 4,
        temperatureC: 26.5,
        drying: null,
        dryingRemainingMin: null,
      },
    ]);
    expect(inv.trays[0]).toMatchObject({
      unit: 1,
      slot: 1,
      trayIndex: 0,
      type: "PLA",
      name: "PLA Basic",
      color: { name: "white" },
      remainPct: 80,
    });
    expect(inv.trays[1]).toMatchObject({
      trayIndex: 1,
      active: true,
      type: "PETG",
      remainPct: null,
    });
    expect(inv.trays[2]).toMatchObject({ slot: 3, empty: true, color: null });
    expect(inv.trays.at(-1)).toMatchObject({ unit: "external", trayIndex: 254, empty: true });
  });
  it("never carries RFID ids", () => {
    expect(JSON.stringify(inv)).not.toMatch(/1111222233334444|AAAABBBB/);
  });
});

describe("FTPS", () => {
  it("uses implicit TLS on 990 and lists a directory newest first", async () => {
    const fake = fakeFtp();
    const files = await withFtps(target, (c) => listFiles(c, "/cache"), fake.factory as never);
    expect(fake.calls).toEqual(["access:990:implicit", "list:/cache/", "close"]);
    expect(files).toEqual([
      {
        path: "/cache/Bracket_v2.gcode.3mf",
        name: "Bracket_v2.gcode.3mf",
        size: 456789,
        isDir: false,
        modifiedAt: "2026-11-27T20:00:00.000Z",
      },
    ]);
  });
  it("classifies a rejected access code", async () => {
    await expect(
      withFtps(target, async () => 1, fakeFtp({ rejectAuth: true }).factory as never),
    ).rejects.toMatchObject({ kind: "auth" });
  });
});

function fakeSpawn(behaviour: {
  stdout?: Buffer;
  stderr?: string;
  code?: number;
  enoent?: boolean;
}) {
  const calls: { cmd: string; args: string[] }[] = [];
  const impl = ((cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => true,
    });
    queueMicrotask(() => {
      if (behaviour.enoent)
        return child.emit(
          "error",
          Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" }),
        );
      if (behaviour.stdout) child.stdout.emit("data", behaviour.stdout);
      if (behaviour.stderr) child.stderr.emit("data", Buffer.from(behaviour.stderr));
      child.emit("close", behaviour.code ?? 0);
    });
    return child;
  }) as unknown as Spawn;
  return { impl, calls };
}

describe("RTSPS camera", () => {
  it("asks ffmpeg for one frame over TCP from port 322", async () => {
    const s = fakeSpawn({ stdout: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
    const frame = await grabFrame(target, { spawnImpl: s.impl });
    expect(frame.length).toBe(4);
    expect(s.calls[0]!.args).toContain("rtsps://bblp:12345678@192.0.2.10:322/streaming/live/1");
    expect(s.calls[0]!.args.join(" ")).toContain("-rtsp_transport tcp");
  });
  it("never puts the URL or ffmpeg's stderr in the error", async () => {
    const s = fakeSpawn({
      stderr: "rtsps://bblp:12345678@192.0.2.10:322/streaming/live/1: Connection refused",
      code: 1,
    });
    const err = await grabFrame(target, { spawnImpl: s.impl }).catch((e: Error) => e);
    expect(String(err)).not.toContain("12345678");
    expect(err).toMatchObject({ kind: "unreachable" });
  });
  it("says when ffmpeg is missing", async () => {
    await expect(
      grabFrame(target, { spawnImpl: fakeSpawn({ enoent: true }).impl }),
    ).rejects.toThrow("ffmpeg is not installed");
  });
});
