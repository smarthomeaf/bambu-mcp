import { describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/load.js";
import { discoverPrinters } from "../../src/ha/discovery.js";
import { normalizeAms, normalizeStatus, parseHms } from "../../src/ha/normalize.js";
import { briefAms, briefStatus, listRow } from "../../src/printers/views.js";
import { CONFIG_ENV, CONFIG_YAML, DEVICES, ENTITIES, STATES } from "../fixtures/ha.js";

const { config } = parseConfig(CONFIG_YAML, CONFIG_ENV);
const d = discoverPrinters(config.printers, DEVICES, ENTITIES);
const get = (id: string | undefined) => (id ? STATES[id] : undefined);
const [A, B] = config.printers as [(typeof config.printers)[0], (typeof config.printers)[0]];
const statusA = normalizeStatus(A, d.maps.get(A.id)!, get);
const statusB = normalizeStatus(B, d.maps.get(B.id)!, get);

describe("normalizeStatus", () => {
  it("maps an idle, finished printer", () => {
    expect(statusA).toMatchObject({
      state: "finished",
      online: true,
      job: { name: "Cassette_Tape_NFC", progressPct: 100, remainingMin: 0 },
      temps: { nozzle: { current: 31, target: 0 }, bed: { current: 28.4, target: 0 }, chamber: 27 },
      speed: "standard",
      speedPct: 100,
      light: "on",
      door: "closed",
      nozzle: { diameter: 0.4, type: "hardened_steel" },
      bedType: "textured_plate",
      hms: [],
      lan: { developerMode: false, mqttMode: "bambu_cloud", hybridControlBlocked: false },
      firmware: "01.12.00.00",
      source: "ha",
      updatedAt: "2026-11-28T02:50:00.000Z",
    });
  });

  it("maps a printing printer with an HMS error", () => {
    expect(statusB).toMatchObject({
      state: "printing",
      stage: "printing",
      job: { progressPct: 63, remainingMin: 10, layer: 3, totalLayers: 7 },
    });
    expect(statusB.hms).toEqual([
      {
        code: "0700_2000_0002_0001",
        severity: "common", // ha-bambulab's own label wins over the decoded one
        description: "AMS1 Slot1 filament has run out.",
        url: "https://wiki.bambulab.com/en/x1/troubleshooting/hmscode/0700_2000_0002_0001",
      },
    ]);
  });

  it("treats an offline printer as offline whatever print_status says", () => {
    const offline = normalizeStatus(A, d.maps.get(A.id)!, (id) =>
      id === "binary_sensor.printer_a_online"
        ? { state: "off", attributes: {}, lastUpdated: 0 }
        : get(id),
    );
    expect(offline.state).toBe("offline");
  });

  it("returns nulls, not crashes, for unavailable entities", () => {
    const s = normalizeStatus(A, d.maps.get(A.id)!, () => ({
      state: "unavailable",
      attributes: {},
      lastUpdated: 0,
    }));
    expect(s.temps.nozzle.current).toBeNull();
    expect(s.state).toBe("offline");
  });
});

describe("parseHms", () => {
  it("parses the real ha-bambulab shape (captured 2026-11-27)", () => {
    const [e] = parseHms(
      {
        state: "on",
        attributes: {
          Count: 1,
          "1-Code": "HMS_0C00_0100_0001_0004",
          "1-Error": "Micro Lidar lens seems to be dirty. Please clean the lens.",
          "1-Wiki": "https://wiki.bambulab.com/en/x1/troubleshooting/hmscode/0C00_0100_0001_0004",
          "1-Severity": "fatal",
        },
        lastUpdated: 0,
      },
      "x1c",
    );
    expect(e).toEqual({
      code: "0C00_0100_0001_0004",
      severity: "fatal",
      description: "Micro Lidar lens seems to be dirty. Please clean the lens.",
      url: "https://wiki.bambulab.com/en/x1/troubleshooting/hmscode/0C00_0100_0001_0004",
    });
  });
  it("decodes severity from the code when HA gives none", () => {
    const [e] = parseHms(
      { state: "on", attributes: { "1-Code": "HMS_0700_2000_0002_0001" }, lastUpdated: 0 },
      "x1c",
    );
    expect(e?.severity).toBe("serious");
  });
  it("reports a bare 'on' sensor with no recognizable attributes", () => {
    expect(parseHms({ state: "on", attributes: { Count: 1 }, lastUpdated: 0 }, "x1c")).toHaveLength(
      1,
    );
  });
  it("is empty when off", () => {
    expect(parseHms({ state: "off", attributes: {}, lastUpdated: 0 }, "x1c")).toEqual([]);
  });
});

describe("normalizeAms", () => {
  const amsA = normalizeAms(A, d.maps.get(A.id)!, get);
  const amsB = normalizeAms(B, d.maps.get(B.id)!, get);

  it("lists heated AMS units with drying state", () => {
    expect(amsA.units).toEqual([
      {
        unit: 1,
        model: "AMS 2 Pro",
        humidityPct: 14,
        humidityIndex: 1,
        temperatureC: 30.9,
        drying: false,
        dryingRemainingMin: 0,
      },
    ]);
    expect(amsB.units[0]?.drying).toBeNull();
  });

  it("normalizes trays with global ams_mapping indexes and color names", () => {
    expect(amsA.trays[2]).toMatchObject({
      unit: 1,
      slot: 3,
      trayIndex: 2,
      type: "PLA",
      filamentId: "GFA00",
      color: { hex: "#FFFFFF", name: "white" },
      remainPct: 61,
    });
    expect(amsA.trays[3]).toMatchObject({ slot: 4, empty: true, type: null, color: null });
    const petg = amsB.trays.find((t) => t.unit === 2 && t.slot === 1)!;
    expect(petg).toMatchObject({
      trayIndex: 4,
      type: "PETG",
      color: { name: "blue" },
      remainPct: null,
    });
  });

  it("includes the external spool as tray 254", () => {
    expect(amsA.trays.at(-1)).toMatchObject({
      unit: "external",
      trayIndex: 254,
      type: "TPU",
      active: true,
    });
  });
});

describe("views", () => {
  it("keeps list rows small and job-free when idle", () => {
    expect(listRow(statusA)).toEqual({
      id: "x1c-main",
      name: "Main X1C",
      model: "x1c",
      state: "finished",
    });
    expect(listRow(statusB)).toMatchObject({
      state: "printing",
      progressPct: 63,
      remainingMin: 10,
      hms: 1,
    });
  });

  it("brief status drops nulls and formats temps", () => {
    const b = briefStatus(statusB);
    expect(b).toMatchObject({
      nozzle: "220/220°C",
      bed: "55/55°C",
      job: { layer: "3/7", eta: "2026-11-28T03:19:00+00:00" },
    });
    expect(JSON.stringify(b)).not.toContain("null");
  });

  it("brief AMS never includes RFID tag ids", () => {
    expect(JSON.stringify(briefAms(normalizeAms(A, d.maps.get(A.id)!, get)))).not.toMatch(
      /1111222233334444|AAAABBBB/,
    );
  });
});
