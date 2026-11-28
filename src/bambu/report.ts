/**
 * Normalize a merged Bambu MQTT report into the source-neutral types.
 * Field names follow the OpenBambuAPI docs; anything marked VERIFY in
 * docs/PROTOCOL.md §"Report fields" is unconfirmed on the owner's firmware.
 */
import { colorName, normalizeHex } from "../ams/colors.js";
import type { PrinterConfig } from "../config/schema.js";
import type {
  AmsInventory,
  AmsTray,
  AmsUnit,
  PrinterState,
  PrinterStatus,
} from "../model/types.js";
import { buildHmsError, formatHmsCode } from "./hms.js";
import type { BambuReport } from "./mqtt.js";

const GCODE_STATE: Record<string, PrinterState> = {
  IDLE: "idle",
  PREPARE: "preparing",
  SLICING: "preparing",
  RUNNING: "printing",
  PAUSE: "paused",
  FINISH: "finished",
  FAILED: "failed",
};

const SPEED: Record<number, string> = { 1: "silent", 2: "standard", 3: "sport", 4: "ludicrous" };

export function directStatus(
  p: PrinterConfig,
  report: BambuReport,
  receivedAt: number,
): PrinterStatus {
  const r = report.print ?? {};
  const n = (k: string) => toNum(r[k]);
  const s = (k: string) => (typeof r[k] === "string" && r[k] !== "" ? (r[k] as string) : null);
  const state = GCODE_STATE[String(r.gcode_state ?? "").toUpperCase()] ?? "unknown";
  const light = Array.isArray(r.lights_report)
    ? (r.lights_report as { node?: string; mode?: string }[]).find(
        (l) => l.node === "chamber_light",
      )?.mode
    : undefined;
  const hms = Array.isArray(r.hms)
    ? (r.hms as { attr?: number; code?: number }[])
        .filter((h) => typeof h.attr === "number" && typeof h.code === "number")
        .map((h) => buildHmsError(formatHmsCode(h.attr as number, h.code as number), null, p.model))
    : [];
  const ams = r.ams as { tray_now?: string } | undefined;
  const trayNow = toNum(ams?.tray_now);
  const spd = n("spd_lvl");

  return {
    id: p.id,
    name: p.name,
    model: p.model,
    source: "direct",
    updatedAt: receivedAt ? new Date(receivedAt).toISOString() : null,
    online: true,
    state,
    stage: null, // stg_cur is a numeric code; HA has the names. VERIFY a mapping if needed.
    printError: (n("print_error") ?? 0) !== 0,
    job: {
      name: s("subtask_name") ?? s("gcode_file"),
      progressPct: n("mc_percent"),
      layer: n("layer_num"),
      totalLayers: n("total_layer_num"),
      remainingMin: n("mc_remaining_time"),
      startTime: null,
      endTime: null,
      type: s("print_type"),
      weightG: null,
      lengthM: null,
      objects: null,
      skippedObjects: Array.isArray(r.s_obj) ? r.s_obj.length : null,
    },
    temps: {
      nozzle: { current: n("nozzle_temper"), target: n("nozzle_target_temper") },
      bed: { current: n("bed_temper"), target: n("bed_target_temper") },
      chamber: n("chamber_temper"),
    },
    fans: {
      // Fan speeds arrive as 0–15 steps.
      part: fanPct(r.cooling_fan_speed),
      aux: fanPct(r.big_fan1_speed),
      chamber: fanPct(r.big_fan2_speed),
      heatbreak: fanPct(r.heatbreak_fan_speed),
    },
    speed: spd !== null ? (SPEED[spd] ?? null) : null,
    speedPct: n("spd_mag"),
    light: light === "on" || light === "off" ? light : null,
    door: null, // VERIFY: door state is a bit in home_flag/stat on X1; HA has it.
    nozzle: { diameter: n("nozzle_diameter"), type: s("nozzle_type") },
    bedType: null,
    activeTray: trayNow === null || trayNow === 255 ? null : `tray ${trayNow}`,
    hms,
    firmware: null,
    lan: { developerMode: null, mqttMode: "local", hybridControlBlocked: null },
  };
}

type RawTray = Record<string, unknown> & { id?: string };
type RawAms = {
  id?: string;
  humidity?: string;
  humidity_raw?: string;
  temp?: string;
  tray?: RawTray[];
};

export function directAms(p: PrinterConfig, report: BambuReport): AmsInventory {
  const r = report.print ?? {};
  const amsBlock = r.ams as { ams?: RawAms[]; tray_now?: string } | undefined;
  const trayNow = toNum(amsBlock?.tray_now);
  const units: AmsUnit[] = [];
  const trays: AmsTray[] = [];
  for (const a of amsBlock?.ams ?? []) {
    const unitIdx = toNum(a.id) ?? units.length; // 0-based on the wire
    units.push({
      unit: unitIdx + 1,
      model: null,
      humidityPct: toNum(a.humidity_raw),
      humidityIndex: toNum(a.humidity), // VERIFY scale direction vs HA's humidity_index
      temperatureC: toNum(a.temp),
      drying: null,
      dryingRemainingMin: null,
    });
    for (const t of a.tray ?? []) {
      const slot0 = toNum(t.id) ?? 0;
      const idx = unitIdx * 4 + slot0;
      trays.push(rawTray(t, unitIdx + 1, slot0 + 1, idx, trayNow === idx));
    }
  }
  const vt = r.vt_tray as RawTray | undefined;
  if (vt) trays.push(rawTray(vt, "external", null, 254, trayNow === 254));
  return { id: p.id, name: p.name, units, trays };
}

function rawTray(
  t: RawTray,
  unit: AmsTray["unit"],
  slot: number | null,
  trayIndex: number,
  active: boolean,
): AmsTray {
  const type = typeof t.tray_type === "string" && t.tray_type !== "" ? t.tray_type : null;
  const hex = normalizeHex(typeof t.tray_color === "string" ? t.tray_color : null);
  const remain = toNum(t.remain);
  const tmin = toNum(t.nozzle_temp_min);
  const tmax = toNum(t.nozzle_temp_max);
  const empty = type === null;
  const name =
    typeof t.tray_sub_brands === "string" && t.tray_sub_brands !== "" ? t.tray_sub_brands : type;
  return {
    unit,
    slot,
    trayIndex,
    empty,
    active,
    type,
    name: empty ? null : name,
    filamentId: empty
      ? null
      : typeof t.tray_info_idx === "string" && t.tray_info_idx
        ? t.tray_info_idx
        : null,
    color: !empty && hex ? { hex, name: colorName(hex) } : null,
    remainPct: remain !== null && remain >= 0 ? remain : null,
    nozzleTempC: !empty && tmin && tmax ? { min: tmin, max: tmax } : null,
  };
}

function fanPct(v: unknown): number | null {
  const n = toNum(v);
  return n === null ? null : Math.round((Math.min(Math.max(n, 0), 15) / 15) * 100);
}

function toNum(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string" || v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
