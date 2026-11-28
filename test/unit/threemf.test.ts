import { describe, expect, it } from "vitest";
import { colorDistance, manualMapping, matchFilaments } from "../../src/ams/match.js";
import { assertRemotePath } from "../../src/bambu/ftps.js";
import { projectFile } from "../../src/bambu/commands.js";
import type { AmsTray } from "../../src/model/types.js";
import { sanitizeRemoteName } from "../../src/safety/preflight.js";
import { modelFromId, modelFromName, normalizeBedType, parse3mf } from "../../src/threemf/parse.js";
import { make3mf } from "../fixtures/threemf.js";

describe("parse3mf", () => {
  it("reads a sliced file: model, nozzle, objects, filaments, time, weight, md5", () => {
    const f = parse3mf(make3mf());
    expect(f).toMatchObject({
      printerModel: "x1c",
      nozzleDiameter: 0.4,
      bedType: "textured_plate",
      sliced: true,
    });
    const p = f.plates[0]!;
    expect(p).toMatchObject({
      index: 1,
      sliced: true,
      gcodePath: "Metadata/plate_1.gcode",
      predictionSec: 3720,
      weightG: 15.6,
      printerModelId: "BL-P001",
      objects: [
        { id: 407, name: "Montagem", skipped: false },
        { id: 1290, name: "Montagem", skipped: false },
      ],
    });
    expect(p.gcodeMd5).toMatch(/^[0-9a-f]{32}$/);
    expect(p.filaments[0]).toEqual({
      id: 1,
      type: "PLA",
      color: "#000000",
      filamentId: "GFA00",
      usedG: 12.5,
      usedM: 1,
    });
  });

  it("reads an unsliced project: objects from plate json (no wipe tower), filaments from settings", () => {
    const f = parse3mf(make3mf({ sliced: false }));
    expect(f.sliced).toBe(false);
    expect(f.plates[0]).toMatchObject({
      sliced: false,
      gcodePath: null,
      gcodeMd5: null,
      predictionSec: null,
    });
    expect(f.plates[0]!.objects.map((o) => o.name)).not.toContain("wipe_tower");
    expect(f.plates[0]!.filaments).toHaveLength(2);
  });

  it("handles several plates", () => {
    expect(parse3mf(make3mf({ plates: 3 })).plates.map((p) => p.index)).toEqual([1, 2, 3]);
  });

  it("rejects non-zip data", () => {
    expect(() => parse3mf(new Uint8Array([1, 2, 3]))).toThrow(/Not a valid 3MF/);
  });

  it("maps models and bed names", () => {
    expect(modelFromId("C12")).toBe("p1s");
    expect(modelFromName("Bambu Lab X1 Carbon")).toBe("x1c");
    expect(modelFromName("Bambu Lab A1 mini")).toBe("a1mini");
    expect(normalizeBedType("Textured PEI Plate")).toBe("textured_plate");
    expect(normalizeBedType("Cool Plate")).toBe("cool_plate");
  });
});

const tray = (
  trayIndex: number,
  type: string,
  hex: string,
  filamentId: string | null,
  remainPct: number | null = 50,
): AmsTray => ({
  unit: trayIndex === 254 ? "external" : Math.floor(trayIndex / 4) + 1,
  slot: trayIndex === 254 ? null : (trayIndex % 4) + 1,
  trayIndex,
  empty: false,
  active: false,
  type,
  name: `Bambu ${type}`,
  filamentId,
  color: { hex, name: "x" },
  remainPct,
  nozzleTempC: null,
});
const empty = (trayIndex: number): AmsTray => ({
  ...tray(trayIndex, "PLA", "#000000", null),
  empty: true,
  type: null,
  color: null,
});

describe("matchFilaments", () => {
  const trays = [
    tray(0, "PLA", "#000000", "GFA00"),
    tray(1, "PLA", "#8E9089", "GFA00"),
    tray(2, "PETG", "#FFFFFF", "GFG02"),
    empty(3),
    tray(254, "TPU", "#161616", "GFU99"),
  ];

  it("matches by SKU + color and builds ams_mapping by filament position", () => {
    const r = matchFilaments(
      [
        { id: 1, type: "PLA", color: "#8E9089", filamentId: "GFA00", usedG: 1, usedM: 1 },
        { id: 2, type: "TPU", color: "#161616", filamentId: "GFU99", usedG: 1, usedM: 1 },
      ],
      trays,
    );
    expect(r.ok).toBe(true);
    expect(r.mapping).toEqual([1, 254, -1, -1, -1]);
    expect(r.assignments[0]).toMatchObject({
      match: "sku_and_color",
      tray: "AMS 1 slot 2: Bambu PLA, x",
    });
  });

  it("falls back to type + color and tolerates near-identical colors", () => {
    const r = matchFilaments(
      [{ id: 1, type: "PETG", color: "#FEFEFE", filamentId: "GFG99", usedG: 1, usedM: 1 }],
      trays,
    );
    expect(r.assignments[0]).toMatchObject({ trayIndex: 2, match: "type_and_color" });
  });

  it("never claims a tray twice", () => {
    const r = matchFilaments(
      [
        { id: 1, type: "PLA", color: "#000000", filamentId: "GFA00", usedG: 1, usedM: 1 },
        { id: 2, type: "PLA", color: "#000000", filamentId: "GFA00", usedG: 1, usedM: 1 },
      ],
      trays,
    );
    expect(r.ok).toBe(false);
    expect(r.missing[0]).toMatchObject({
      filament: 2,
      reason: "no_loaded_match",
      detail: expect.stringMatching(/already used/),
    });
  });

  it("explains color mismatches, exhausted spools and unknown filaments", () => {
    const r = matchFilaments(
      [
        { id: 1, type: "PLA", color: "#FF0000", filamentId: "GFA00", usedG: 1, usedM: 1 },
        { id: 2, type: "ABS", color: "#000000", filamentId: "GFB00", usedG: 1, usedM: 1 },
        { id: 3, type: null, color: null, filamentId: null, usedG: 1, usedM: 1 },
      ],
      trays,
    );
    expect(r.missing.map((m) => m.reason)).toEqual(["color_mismatch", "no_loaded_match", "no_sku"]);
    const ex = matchFilaments(
      [{ id: 1, type: "PLA", color: "#000000", filamentId: "GFA00", usedG: 1, usedM: 1 }],
      [tray(0, "PLA", "#000000", "GFA00", 0)],
    );
    expect(ex.missing[0]?.reason).toBe("exhausted");
  });

  it("accepts the same material in a same-named color, flagged", () => {
    const r = matchFilaments(
      [{ id: 1, type: "TPU", color: "#161616", filamentId: "GFU99", usedG: 1, usedM: 1 }],
      [tray(2, "TPU-AMS", "#000000", "GFU02")],
    );
    expect(r.ok).toBe(true);
    expect(r.assignments[0]).toMatchObject({ trayIndex: 2, match: "type_and_similar_color" });
  });

  it("validates a manual mapping", () => {
    const req = [{ id: 1, type: "PLA", color: "#000000", filamentId: "GFA00", usedG: 1, usedM: 1 }];
    expect(manualMapping(req, [0], trays)).toMatchObject({
      ok: true,
      mapping: [0, -1, -1, -1, -1],
    });
    expect(manualMapping(req, [3], trays).ok).toBe(false);
    expect(manualMapping(req, [0, 1], trays).ok).toBe(false);
  });

  it("color distance separates white from silver", () => {
    expect(colorDistance("#FFFFFF", "#FEFEFE")).toBeLessThan(40);
    expect(colorDistance("#FFFFFF", "#C0C0C0")).toBeGreaterThan(40);
  });
});

describe("remote names and paths", () => {
  it("sanitizes to plain ASCII ending .gcode.3mf", () => {
    expect(sanitizeRemoteName("Fita_Cassete_versão final(3).3mf")).toBe(
      "Fita_Cassete_versao_final_3.gcode.3mf",
    );
    expect(sanitizeRemoteName("/a/b/part.gcode.3mf")).toBe("part.gcode.3mf");
    expect(sanitizeRemoteName("...3mf")).toBe("print.gcode.3mf");
    expect(sanitizeRemoteName(`${"x".repeat(100)}.3mf`).length).toBeLessThanOrEqual(64);
  });

  it("only allows plain files in allowed dirs", () => {
    expect(assertRemotePath("/cache/a.gcode.3mf")).toEqual({ dir: "cache", name: "a.gcode.3mf" });
    for (const bad of [
      "/cache/../x",
      "/etc/passwd",
      "/cache/sub/x",
      "cache",
      "/logs/x.log",
      "/cache/..",
    ]) {
      expect(() => assertRemotePath(bad), bad).toThrow();
    }
    expect(assertRemotePath("/logs/x.log", ["logs"]).dir).toBe("logs");
  });
});

describe("project_file payload (snapshot)", () => {
  it("matches the X1 shape", () => {
    expect(
      projectFile(9, {
        plate: 2,
        remotePath: "/cache/part.gcode.3mf",
        md5: "abc",
        amsMapping: [1, 254, -1, -1, -1],
        useAms: true,
        bedType: "textured_plate",
        timelapse: false,
        bedLeveling: true,
        flowCali: true,
        vibrationCali: false,
        layerInspect: true,
      }),
    ).toMatchInlineSnapshot(`
      {
        "print": {
          "ams_mapping": [
            1,
            254,
            -1,
            -1,
            -1,
          ],
          "bed_leveling": true,
          "bed_levelling": true,
          "bed_type": "textured_plate",
          "command": "project_file",
          "file": "part.gcode.3mf",
          "flow_cali": true,
          "layer_inspect": true,
          "md5": "abc",
          "param": "Metadata/plate_2.gcode",
          "profile_id": "0",
          "project_id": "0",
          "sequence_id": "9",
          "subtask_id": "0",
          "subtask_name": "part.gcode.3mf",
          "task_id": "0",
          "timelapse": false,
          "url": "ftp:///cache/part.gcode.3mf",
          "use_ams": true,
          "vibration_cali": false,
        },
      }
    `);
  });
});
