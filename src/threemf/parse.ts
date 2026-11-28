/**
 * Read a Bambu Studio 3MF (zip). Verified on 2026-11-28 against an unsliced
 * project from the owner's Downloads; the sliced-only parts (slice_info <plate>,
 * plate_N.gcode) follow the documented format and are marked VERIFY.
 *
 *   Metadata/plate_<n>.gcode        sliced gcode (presence = sliced)
 *   Metadata/plate_<n>.json         objects (id, name), bed_type, nozzle_diameter
 *   Metadata/slice_info.config      XML; per sliced plate: printer_model_id, nozzle,
 *                                   prediction (s), weight (g), objects, filaments used
 *   Metadata/project_settings.config JSON; printer_model, filament_type/colour/ids
 *
 * Only metadata is decompressed; the gcode is hashed, never interpreted.
 */
import { createHash } from "node:crypto";
import { unzipSync, type Unzipped } from "fflate";
import { XMLParser } from "fast-xml-parser";

export type ThreeMfFilament = {
  id: number; // 1-based project filament index (ams_mapping position = id - 1)
  type: string | null;
  color: string | null; // #RRGGBB
  filamentId: string | null; // tray_info_idx, e.g. GFA00
  usedG: number | null;
  usedM: number | null;
};

export type ThreeMfObject = { id: number; name: string; skipped?: boolean };

export type ThreeMfPlate = {
  index: number;
  sliced: boolean;
  gcodePath: string | null; // "Metadata/plate_1.gcode" — the `param` of project_file
  gcodeMd5: string | null;
  objects: ThreeMfObject[];
  filaments: ThreeMfFilament[]; // used on this plate (sliced) or all project filaments
  predictionSec: number | null;
  weightG: number | null;
  bedType: string | null;
  nozzleDiameter: number | null;
  printerModelId: string | null;
};

export type ThreeMf = {
  printerModel: string | null; // our model key (x1c, p1s, ...) or null if unknown
  printerModelName: string | null; // as written in the file
  nozzleDiameter: number | null;
  bedType: string | null;
  plates: ThreeMfPlate[];
  projectFilaments: ThreeMfFilament[];
  sliced: boolean;
};

export class ThreeMfError extends Error {
  override name = "ThreeMfError";
}

/** Bambu printer_model_id codes (VERIFY on a sliced file) and printer_model names. */
const MODEL_IDS: Record<string, string> = {
  "BL-P001": "x1c",
  "BL-P002": "x1",
  C13: "x1e",
  C11: "p1p",
  C12: "p1s",
  N2S: "a1",
  N1: "a1mini",
  O1D: "h2d",
};
const MODEL_NAMES: [RegExp, string][] = [
  [/X1 Carbon|X1C/i, "x1c"],
  [/X1E/i, "x1e"],
  [/\bX1\b/i, "x1"],
  [/P1S/i, "p1s"],
  [/P1P/i, "p1p"],
  [/A1 mini/i, "a1mini"],
  [/\bA1\b/i, "a1"],
  [/H2D/i, "h2d"],
];

/** "Textured PEI Plate" / "textured_plate" → our bed type keys. */
export function normalizeBedType(v: string | null | undefined): string | null {
  if (!v) return null;
  const s = v.toLowerCase();
  if (s.includes("textured")) return "textured_plate";
  if (s.includes("cool")) return "cool_plate";
  if (s.includes("engineering")) return "engineering_plate";
  if (s.includes("high temp") || s.includes("hot")) return "hot_plate";
  if (s === "auto") return "auto";
  return s.replace(/\s+/g, "_");
}

export function modelFromId(id: string | null | undefined): string | null {
  return id ? (MODEL_IDS[id] ?? null) : null;
}

export function modelFromName(name: string | null | undefined): string | null {
  if (!name) return null;
  return MODEL_NAMES.find(([re]) => re.test(name))?.[1] ?? null;
}

const MAX_METADATA_BYTES = 8 * 1024 * 1024;

export function parse3mf(data: Uint8Array): ThreeMf {
  let files: Unzipped;
  try {
    // Decompress only what we read; the gcode is hashed separately.
    files = unzipSync(data, {
      filter: (f) =>
        f.originalSize <= MAX_METADATA_BYTES &&
        (/^Metadata\/(plate_\d+\.json|slice_info\.config|project_settings\.config)$/.test(f.name) ||
          /^Metadata\/plate_\d+\.gcode(\.md5)?$/.test(f.name)),
    });
  } catch {
    throw new ThreeMfError("Not a valid 3MF (zip) file");
  }
  const text = (name: string) => (files[name] ? new TextDecoder().decode(files[name]) : null);
  const names = Object.keys(files);

  // project settings (JSON)
  let settings: Record<string, unknown> = {};
  const ps = text("Metadata/project_settings.config");
  if (ps) {
    try {
      settings = JSON.parse(ps) as Record<string, unknown>;
    } catch {
      // older files store INI-ish text; leave empty
    }
  }
  const arr = (k: string) =>
    Array.isArray(settings[k]) ? (settings[k] as unknown[]).map(String) : [];
  const types = arr("filament_type");
  const colours = arr("filament_colour");
  const ids = arr("filament_ids");
  const projectFilaments: ThreeMfFilament[] = types.map((t, i) => ({
    id: i + 1,
    type: t || null,
    color: hex(colours[i]),
    filamentId: ids[i] || null,
    usedG: null,
    usedM: null,
  }));
  const printerModelName =
    typeof settings.printer_model === "string" ? settings.printer_model : null;
  const nozzle = num(arr("nozzle_diameter")[0]);

  // slice_info (XML)
  const sliceXml = text("Metadata/slice_info.config");
  const slicePlates = new Map<number, Record<string, unknown>>();
  if (sliceXml) {
    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: "",
      isArray: (n) => ["plate", "metadata", "object", "filament"].includes(n),
    });
    const doc = parser.parse(sliceXml) as { config?: { plate?: Record<string, unknown>[] } };
    for (const pl of doc.config?.plate ?? []) {
      const meta = Object.fromEntries(
        ((pl.metadata as { key: string; value: string }[] | undefined) ?? []).map((m) => [
          m.key,
          m.value,
        ]),
      );
      const idx = num(meta.index);
      if (idx !== null) slicePlates.set(idx, { ...pl, meta });
    }
  }

  // plates
  const plateNums = new Set<number>();
  for (const n of names) {
    const m = /^Metadata\/plate_(\d+)\.(json|gcode)$/.exec(n);
    if (m?.[1]) plateNums.add(Number(m[1]));
  }
  for (const k of slicePlates.keys()) plateNums.add(k);

  const plates: ThreeMfPlate[] = [...plateNums]
    .sort((a, b) => a - b)
    .map((index) => {
      let pj: Record<string, unknown> = {};
      const pjText = text(`Metadata/plate_${index}.json`);
      if (pjText) {
        try {
          pj = JSON.parse(pjText) as Record<string, unknown>;
        } catch {
          // ignore a malformed plate json
        }
      }
      const sp = slicePlates.get(index) as
        | {
            meta: Record<string, string>;
            object?: Record<string, string>[];
            filament?: Record<string, string>[];
          }
        | undefined;
      const gcodePath = `Metadata/plate_${index}.gcode`;
      const gcode = files[gcodePath];
      const md5File = text(`${gcodePath}.md5`)?.trim();

      const jsonObjects = Array.isArray(pj.bbox_objects)
        ? (pj.bbox_objects as { id?: number; name?: string }[])
            .filter((o) => typeof o.id === "number" && o.name !== "wipe_tower")
            .map((o) => ({ id: o.id as number, name: o.name ?? `object ${o.id}` }))
        : [];
      const sliceObjects = (sp?.object ?? [])
        .map((o) => ({
          id: Number(o.identify_id),
          name: o.name ?? "",
          skipped: o.skipped === "true",
        }))
        .filter((o) => Number.isFinite(o.id));

      const usedFilaments = (sp?.filament ?? []).map((f) => ({
        id: Number(f.id),
        type: f.type || null,
        color: hex(f.color),
        filamentId: f.tray_info_idx || null,
        usedG: num(f.used_g),
        usedM: num(f.used_m),
      }));

      return {
        index,
        sliced: !!gcode,
        gcodePath: gcode ? gcodePath : null,
        gcodeMd5: gcode ? createHash("md5").update(gcode).digest("hex") : md5File || null,
        objects: sliceObjects.length ? sliceObjects : jsonObjects,
        filaments: usedFilaments.length ? usedFilaments : projectFilaments,
        predictionSec: num(sp?.meta.prediction),
        weightG: num(sp?.meta.weight),
        bedType:
          normalizeBedType(typeof pj.bed_type === "string" ? pj.bed_type : null) ??
          normalizeBedType(settings.curr_bed_type as string | undefined),
        nozzleDiameter: round2(num(sp?.meta.nozzle_diameters) ?? num(pj.nozzle_diameter) ?? nozzle),
        printerModelId: sp?.meta.printer_model_id ?? null,
      };
    });

  const modelId = plates.find((p) => p.printerModelId)?.printerModelId;
  return {
    printerModel: modelFromId(modelId) ?? modelFromName(printerModelName),
    printerModelName,
    nozzleDiameter: round2(nozzle),
    bedType: normalizeBedType(settings.curr_bed_type as string | undefined),
    plates,
    projectFilaments,
    sliced: plates.some((p) => p.sliced),
  };
}

function hex(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = /^#?([0-9a-fA-F]{6})/.exec(v.trim());
  return m?.[1] ? `#${m[1].toUpperCase()}` : null;
}

function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string" || v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(n: number | null): number | null {
  return n === null ? null : Math.round(n * 100) / 100;
}
