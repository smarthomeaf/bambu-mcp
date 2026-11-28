import { colorName, normalizeHex } from "../ams/colors.js";
import { buildHmsError, extractHmsCode } from "../bambu/hms.js";
import type { PrinterConfig } from "../config/schema.js";
import type {
  AmsInventory,
  AmsTray,
  AmsUnit,
  HmsError,
  PrinterState,
  PrinterStatus,
} from "../model/types.js";
import type { PrinterEntityMap } from "./discovery.js";

/** One HA entity state, already decompressed. */
export type HaState = {
  state: string;
  attributes: Record<string, unknown>;
  lastUpdated: number; // epoch ms
};

export type StateLookup = (entityId: string | undefined) => HaState | undefined;

const UNAVAILABLE = new Set(["unavailable", "unknown", ""]);

const PRINT_STATUS: Record<string, PrinterState> = {
  running: "printing",
  pause: "paused",
  prepare: "preparing",
  init: "preparing",
  slicing: "preparing",
  finish: "finished",
  failed: "failed",
  idle: "idle",
  offline: "offline",
};

export function normalizeStatus(
  p: PrinterConfig,
  map: PrinterEntityMap,
  get: StateLookup,
): PrinterStatus {
  const e = map.entities;
  let newest = 0;
  const s = (key: string): HaState | undefined => {
    const st = get(e[key]);
    if (st && st.lastUpdated > newest) newest = st.lastUpdated;
    return st;
  };
  const str = (key: string) => {
    const v = s(key)?.state;
    return v === undefined || UNAVAILABLE.has(v) ? null : v;
  };
  const num = (key: string) => toNum(str(key));
  const bool = (key: string) => {
    const v = str(key);
    return v === "on" ? true : v === "off" ? false : null;
  };

  const online =
    bool("online") ?? (str("print_status") !== null && str("print_status") !== "offline");
  const rawStatus = str("print_status");
  const state: PrinterState = !online ? "offline" : (PRINT_STATUS[rawStatus ?? ""] ?? "unknown");
  const remainingH = num("remaining_time");
  const speed = s("speed_profile");
  const light = str("chamber_light");

  return {
    id: p.id,
    name: p.name,
    model: p.model,
    source: "ha",
    online,
    state,
    stage: str("stage"),
    printError: bool("print_error") ?? false,
    job: {
      name: str("subtask_name") ?? str("gcode_file"),
      progressPct: num("print_progress"),
      layer: num("current_layer"),
      totalLayers: num("total_layers"),
      remainingMin: remainingH === null ? null : Math.round(remainingH * 60),
      startTime: str("start_time"),
      endTime: str("end_time"),
      type: str("print_type"),
      weightG: num("print_weight"),
      lengthM: num("print_length"),
      objects: num("printable_objects"),
      skippedObjects: num("skipped_objects"),
    },
    temps: {
      nozzle: { current: num("nozzle_temp"), target: num("target_nozzle_temp") },
      bed: { current: num("bed_temp"), target: num("target_bed_temp") },
      chamber: num("chamber_temp"),
    },
    fans: {
      part: num("cooling_fan_speed"),
      aux: num("aux_fan_speed"),
      chamber: num("chamber_fan_speed"),
      heatbreak: num("heatbreak_fan_speed"),
    },
    speed: str("speed_profile"),
    speedPct: toNum(speed?.attributes.modifier),
    light: light === "on" || light === "off" ? light : null,
    door: ((d) => (d === true ? "open" : d === false ? "closed" : null))(bool("door_open")),
    nozzle: { diameter: num("nozzle_diameter"), type: str("nozzle_type") },
    bedType: str("print_bed_type"),
    activeTray: str("active_tray"),
    hms: parseHms(s("hms"), p.model),
    firmware: map.firmware,
    lan: {
      developerMode: bool("developer_lan_mode"),
      mqttMode: str("mqtt_mode"),
      hybridControlBlocked: bool("hybrid_mode_blocks_control"),
    },
    updatedAt: newest ? new Date(newest).toISOString() : null,
  };
}

/**
 * ha-bambulab exposes HMS errors as attributes on the HMS binary sensor:
 * `Count` plus numbered entries `1-Code` (`HMS_0C00_0100_0001_0004`), `1-Error`
 * (description), `1-Wiki` (URL), `1-Severity` (`fatal`...). Verified 2026-11-27.
 */
export function parseHms(st: HaState | undefined, model: string): HmsError[] {
  if (!st || st.state !== "on") return [];
  const groups = new Map<string, Record<string, string>>();
  for (const [k, v] of Object.entries(st.attributes)) {
    const m = /^(\d+)[-_ ](.+)$/.exec(k);
    if (!m?.[1] || !m[2] || typeof v !== "string") continue;
    const g = groups.get(m[1]) ?? {};
    g[m[2].toLowerCase()] = v;
    groups.set(m[1], g);
  }
  const out: HmsError[] = [];
  for (const g of groups.values()) {
    const text = g.error ?? g.description ?? g.code ?? Object.values(g)[0] ?? "";
    const code = extractHmsCode(g.code ?? text) ?? "unknown";
    const description = text.replace(/^HMS[_ ]?[0-9A-Fa-f_]{19}\s*[:-]?\s*/, "").trim() || null;
    const url = Object.entries(g).find(([k]) => /wiki|url/.test(k))?.[1] ?? null;
    const e = buildHmsError(code, description, model, url);
    // Prefer ha-bambulab's own severity when it gives one we know.
    const sev = g.severity?.toLowerCase();
    if (sev === "fatal" || sev === "serious" || sev === "common" || sev === "info")
      e.severity = sev;
    out.push(e);
  }
  // The sensor is on but attributes were empty or unrecognized: still report it.
  if (!out.length)
    out.push({
      code: "unknown",
      severity: "unknown",
      description: "HMS error reported",
      url: null,
    });
  return out;
}

export function normalizeAms(
  p: PrinterConfig,
  map: PrinterEntityMap,
  get: StateLookup,
): AmsInventory {
  const units: AmsUnit[] = [];
  const trays: AmsTray[] = [];
  for (const a of map.ams) {
    const st = (k: string) => {
      const v = get(a.entities[k])?.state;
      return v === undefined || UNAVAILABLE.has(v) ? null : v;
    };
    const heated = a.entities.drying !== undefined;
    units.push({
      unit: a.unit,
      model: a.model,
      humidityPct: toNum(st("humidity")),
      humidityIndex: toNum(st("humidity_index")),
      temperatureC: toNum(st("temperature")),
      drying: heated ? st("drying") === "on" : null,
      dryingRemainingMin: heated ? hoursToMin(toNum(st("remaining_drying_time"))) : null,
    });
    for (const [slot, entityId] of Object.entries(a.trays)) {
      const s = Number(slot);
      trays.push(trayFrom(get(entityId), a.unit, s, (a.unit - 1) * 4 + (s - 1)));
    }
  }
  if (map.externalSpool) trays.push(trayFrom(get(map.externalSpool), "external", null, 254));
  return { id: p.id, name: p.name, units, trays };
}

function trayFrom(
  st: HaState | undefined,
  unit: AmsTray["unit"],
  slot: number | null,
  trayIndex: number,
): AmsTray {
  const a = st?.attributes ?? {};
  const empty =
    a.empty === true ||
    !st ||
    UNAVAILABLE.has(st.state) ||
    st.state === "?" ||
    st.state === "Empty";
  const hex = normalizeHex(typeof a.color === "string" ? a.color : null);
  const remain = toNum(a.remain);
  const tmin = toNum(a.nozzle_temp_min);
  const tmax = toNum(a.nozzle_temp_max);
  return {
    unit,
    slot,
    trayIndex,
    empty,
    active: a.active === true,
    type: empty ? null : strOrNull(a.type),
    name: empty ? null : (strOrNull(a.name) ?? strOrNull(st?.state)),
    filamentId: empty ? null : strOrNull(a.filament_id),
    color: !empty && hex ? { hex, name: colorName(hex) } : null,
    remainPct: a.remain_enabled === true && remain !== null && remain >= 0 ? remain : null,
    nozzleTempC: !empty && tmin && tmax ? { min: tmin, max: tmax } : null,
  };
}

function strOrNull(v: unknown): string | null {
  return typeof v === "string" && v !== "" && v !== "?" && !UNAVAILABLE.has(v) ? v : null;
}

function toNum(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string" || v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function hoursToMin(h: number | null): number | null {
  return h === null ? null : Math.round(h * 60);
}
