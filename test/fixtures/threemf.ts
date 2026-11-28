/**
 * Build synthetic .3mf zips for tests. Layout matches a real Bambu Studio
 * project (checked 2026-11-28); the sliced parts (slice_info <plate>,
 * plate_N.gcode) follow the documented format.
 */
import { strToU8, zipSync } from "fflate";

export type Fil = { id: number; type: string; color: string; idx: string; g?: number };

export function make3mf(
  o: {
    sliced?: boolean;
    modelId?: string;
    printerModel?: string;
    nozzle?: number;
    bed?: string;
    filaments?: Fil[];
    objects?: { id: number; name: string }[];
    plates?: number;
  } = {},
): Uint8Array {
  const filaments = o.filaments ?? [
    { id: 1, type: "PLA", color: "#000000", idx: "GFA00", g: 12.5 },
    { id: 2, type: "PLA", color: "#8E9089", idx: "GFA00", g: 3.1 },
  ];
  const objects = o.objects ?? [
    { id: 407, name: "Montagem" },
    { id: 1290, name: "Montagem" },
  ];
  const plates = o.plates ?? 1;
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8("<Types/>"),
    "Metadata/project_settings.config": strToU8(
      JSON.stringify({
        printer_model: o.printerModel ?? "Bambu Lab X1 Carbon",
        nozzle_diameter: [String(o.nozzle ?? 0.4)],
        curr_bed_type: "Textured PEI Plate",
        filament_type: filaments.map((f) => f.type),
        filament_colour: filaments.map((f) => f.color),
        filament_ids: filaments.map((f) => f.idx),
      }),
    ),
  };
  let slice = `<?xml version="1.0" encoding="UTF-8"?>\n<config>\n  <header><header_item key="X-BBL-Client-Type" value="slicer"/></header>\n`;
  for (let n = 1; n <= plates; n++) {
    files[`Metadata/plate_${n}.json`] = strToU8(
      JSON.stringify({
        bbox_objects: [
          ...objects.map((x) => ({ id: x.id, name: x.name })),
          { id: 1000, name: "wipe_tower" },
        ],
        bed_type: o.bed ?? "textured_plate",
        nozzle_diameter: o.nozzle ?? 0.4,
      }),
    );
    if (o.sliced !== false) {
      files[`Metadata/plate_${n}.gcode`] = strToU8(`; plate ${n}\nG28\nM104 S220\n`);
      slice += `  <plate>\n    <metadata key="index" value="${n}"/>\n    <metadata key="printer_model_id" value="${o.modelId ?? "BL-P001"}"/>\n    <metadata key="nozzle_diameters" value="${o.nozzle ?? 0.4}"/>\n    <metadata key="prediction" value="3720"/>\n    <metadata key="weight" value="15.6"/>\n`;
      for (const x of objects)
        slice += `    <object identify_id="${x.id}" name="${x.name}" skipped="false"/>\n`;
      for (const f of filaments) {
        slice += `    <filament id="${f.id}" tray_info_idx="${f.idx}" type="${f.type}" color="${f.color}" used_m="1.0" used_g="${f.g ?? 1}"/>\n`;
      }
      slice += `  </plate>\n`;
    }
  }
  slice += `</config>\n`;
  files["Metadata/slice_info.config"] = strToU8(slice);
  return zipSync(files);
}
