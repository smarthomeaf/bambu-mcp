/**
 * Preflight checklist before any print (SPEC §7). Pure: takes what the caller
 * gathered and returns pass / warn / fail per check. A single `fail` blocks
 * `print_job start`.
 */
import type { MatchResult } from "../ams/match.js";
import type { Config, PrinterConfig } from "../config/schema.js";
import type { PrinterStatus } from "../model/types.js";
import type { ThreeMf, ThreeMfPlate } from "../threemf/parse.js";

export type CheckStatus = "pass" | "warn" | "fail";
export type Check = { id: string; status: CheckStatus; message: string; fix?: string };

export type PreflightInput = {
  printer: PrinterConfig;
  status: PrinterStatus | null;
  statusError?: string;
  file: ThreeMf;
  plate: ThreeMfPlate | undefined;
  plateIndex: number;
  ams: MatchResult | null;
  useAms: boolean;
  fileSizeBytes: number;
  remoteName: string;
  config: Config;
  ignoreHms?: boolean;
};

const IDLE = new Set(["idle", "finished", "failed"]);
const SPOOL_GRAMS = 1000; // RFID remain % is of a 1 kg spool; rough by nature

export function preflight(i: PreflightInput): Check[] {
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);
  const p = i.printer;

  // 1. printer idle, online, no errors
  if (!i.status) {
    add({
      id: "printer_state",
      status: "fail",
      message: `Can't read ${p.name}'s state: ${i.statusError ?? "unknown"}`,
    });
  } else if (!i.status.online) {
    add({ id: "printer_state", status: "fail", message: `${p.name} is offline` });
  } else if (!IDLE.has(i.status.state)) {
    add({
      id: "printer_state",
      status: "fail",
      message: `${p.name} is ${i.status.state}`,
      fix: "Wait for the current job to finish",
    });
  } else if (i.status.printError) {
    add({
      id: "printer_state",
      status: "fail",
      message: `${p.name} reports a print error`,
      fix: "Clear it on the printer (or control clear_errors)",
    });
  } else {
    add({ id: "printer_state", status: "pass", message: `${p.name} is ${i.status.state}` });
  }
  if (i.status?.hms.length) {
    const serious = i.status.hms.filter((h) => h.severity === "fatal" || h.severity === "serious");
    const text = i.status.hms.map((h) => h.description ?? h.code).join("; ");
    add(
      serious.length && !i.ignoreHms
        ? {
            id: "hms",
            status: "fail",
            message: `Active HMS errors: ${text}`,
            fix: "Fix them on the printer, or pass ignoreHms: true if you've checked they don't affect this print",
          }
        : {
            id: "hms",
            status: "warn",
            message: `HMS ${serious.length ? "errors acknowledged" : "notices"}: ${text}`,
          },
    );
  }

  // 2. sliced, and for this printer model
  if (!i.plate) {
    add({
      id: "plate",
      status: "fail",
      message: `The file has no plate ${i.plateIndex}`,
      fix: `Plates in the file: ${i.file.plates.map((x) => x.index).join(", ") || "none"}`,
    });
  } else if (!i.plate.sliced) {
    add({
      id: "sliced",
      status: "fail",
      message: `Plate ${i.plateIndex} isn't sliced (no gcode in the file)`,
      fix: "Slice it in Bambu Studio and export with File > Export > Export plate sliced file (.gcode.3mf)",
    });
  } else {
    add({ id: "sliced", status: "pass", message: `Plate ${i.plateIndex} is sliced` });
  }
  if (!i.file.printerModel) {
    add({
      id: "model",
      status: "fail",
      message: `Can't tell which printer the file was sliced for (${i.file.printerModelName ?? "no model in file"})`,
      fix: "Re-slice for this printer in Bambu Studio",
    });
  } else if (i.file.printerModel !== p.model) {
    add({
      id: "model",
      status: "fail",
      message: `Sliced for ${i.file.printerModelName ?? i.file.printerModel}, but ${p.name} is ${p.model}. Wrong-model gcode can crash the nozzle into the bed.`,
      fix: `Re-slice for ${p.model}`,
    });
  } else {
    add({
      id: "model",
      status: "pass",
      message: `Sliced for ${i.file.printerModelName ?? p.model}`,
    });
  }

  // 3. nozzle
  const fileNozzle = i.plate?.nozzleDiameter ?? i.file.nozzleDiameter;
  const printerNozzle = i.status?.nozzle.diameter ?? p.defaults.nozzleDiameter ?? null;
  if (fileNozzle === null || printerNozzle === null) {
    add({
      id: "nozzle",
      status: "warn",
      message: `Couldn't compare nozzle sizes (file ${fileNozzle ?? "?"} mm, printer ${printerNozzle ?? "?"} mm)`,
    });
  } else if (Math.abs(fileNozzle - printerNozzle) > 0.01) {
    add({
      id: "nozzle",
      status: "fail",
      message: `File is for a ${fileNozzle} mm nozzle; ${p.name} has ${printerNozzle} mm`,
      fix: "Re-slice for the installed nozzle",
    });
  } else {
    add({ id: "nozzle", status: "pass", message: `${printerNozzle} mm nozzle matches` });
  }

  // 4. bed type
  const fileBed = i.plate?.bedType ?? i.file.bedType;
  const printerBed = p.defaults.bedType ?? null;
  if (!fileBed || !printerBed || fileBed === "auto") {
    add({
      id: "bed",
      status: "warn",
      message: `Check the plate: file expects ${fileBed ?? "unknown"}${printerBed ? `, ${p.name} is set up with ${printerBed}` : ""}`,
    });
  } else if (fileBed !== printerBed) {
    add({
      id: "bed",
      status: "warn",
      message: `File expects ${fileBed}; ${p.name} is configured with ${printerBed}`,
      fix: "Swap the plate, or update defaults.bedType",
    });
  } else {
    add({ id: "bed", status: "pass", message: `${fileBed} matches` });
  }

  // 5 + 6. AMS mapping and remaining filament
  if (!i.useAms) {
    add({
      id: "ams",
      status: "warn",
      message: "Printing without the AMS: load the right filament on the external spool",
    });
  } else if (!i.ams) {
    add({ id: "ams", status: "fail", message: "Couldn't read the AMS inventory" });
  } else if (!i.ams.ok) {
    add({
      id: "ams",
      status: "fail",
      message: i.ams.missing
        .map((m) => `filament ${m.filament} (${m.wanted}): ${m.detail}`)
        .join("; "),
      fix: "Load the missing filament, or pass ams: [trayIndex, ...] to choose trays yourself",
    });
  } else {
    const similar = i.ams.assignments.filter((a) => a.match === "type_and_similar_color");
    add({
      id: "ams",
      status: similar.length ? "warn" : "pass",
      message:
        i.ams.assignments.map((a) => `filament ${a.filament} → ${a.tray}`).join("; ") +
        (similar.length
          ? `. Close but not exact color for filament ${similar.map((a) => a.filament).join(", ")}; check it's what you want`
          : ""),
    });
    const low: string[] = [];
    for (const a of i.ams.assignments) {
      const need = i.plate?.filaments.find((f) => f.id === a.filament)?.usedG ?? null;
      if (a.remainPct === null) continue;
      const have = (a.remainPct / 100) * SPOOL_GRAMS;
      if (need !== null && have < need * 1.1)
        low.push(`${a.tray} has ~${Math.round(have)} g, needs ~${Math.round(need)} g`);
      else if (need === null && a.remainPct < 10) low.push(`${a.tray} is at ${a.remainPct}%`);
    }
    add(
      low.length
        ? {
            id: "filament_remaining",
            status: "warn",
            message: `Might run out: ${low.join("; ")} (RFID estimates are rough)`,
          }
        : {
            id: "filament_remaining",
            status: "pass",
            message: "Enough filament by the AMS's estimate (where known)",
          },
    );
  }

  // 7. file size and name
  const maxBytes = i.config.workspace.maxFileMB * 1024 * 1024;
  add(
    i.fileSizeBytes > maxBytes
      ? {
          id: "file",
          status: "fail",
          message: `File is ${(i.fileSizeBytes / 1048576).toFixed(1)} MB, over the ${i.config.workspace.maxFileMB} MB limit`,
        }
      : {
          id: "file",
          status: "pass",
          message: `Will upload as ${i.remoteName} (${(i.fileSizeBytes / 1048576).toFixed(1)} MB)`,
        },
  );

  // 8. the human checks the bed
  add({
    id: "bed_clear",
    status: "warn",
    message:
      "The server can't see whether the bed is clear. Check the printer or a camera snapshot before confirming.",
  });
  return checks;
}

export const preflightPassed = (checks: Check[]) => !checks.some((c) => c.status === "fail");

/** Plain ASCII, safe characters, ends in .gcode.3mf, ≤ 64 chars. */
export function sanitizeRemoteName(localName: string): string {
  const base = localName.split(/[\\/]/).pop() ?? "print";
  let stem = base.replace(/\.gcode\.3mf$/i, "").replace(/\.3mf$/i, "");
  stem = stem
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._]+|[._]+$/g, "");
  if (!stem) stem = "print";
  return `${stem.slice(0, 64 - ".gcode.3mf".length)}.gcode.3mf`;
}
