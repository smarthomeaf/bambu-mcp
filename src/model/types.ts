/**
 * Source-neutral printer data. Home Assistant fills these today; the direct
 * MQTT path (Phase 2) fills the same shapes, so tools don't care where data came from.
 */

export type PrinterState =
  "idle" | "preparing" | "printing" | "paused" | "finished" | "failed" | "offline" | "unknown";

export type Temp = { current: number | null; target: number | null };

export type HmsError = {
  code: string; // e.g. 0700_2000_0002_0001
  severity: "fatal" | "serious" | "common" | "info" | "unknown";
  description: string | null;
  url: string | null;
};

export type PrinterStatus = {
  id: string;
  name: string;
  model: string;
  source: "ha" | "direct";
  updatedAt: string | null; // ISO; newest last_updated among the entities read
  online: boolean;
  state: PrinterState;
  stage: string | null;
  printError: boolean;
  job: {
    name: string | null;
    progressPct: number | null;
    layer: number | null;
    totalLayers: number | null;
    remainingMin: number | null;
    startTime: string | null;
    endTime: string | null;
    type: string | null; // cloud | local | ...
    weightG: number | null;
    lengthM: number | null;
    objects: number | null;
    skippedObjects: number | null;
  };
  temps: { nozzle: Temp; bed: Temp; chamber: number | null };
  fans: {
    part: number | null;
    aux: number | null;
    chamber: number | null;
    heatbreak: number | null;
  };
  speed: string | null;
  speedPct: number | null;
  light: "on" | "off" | null;
  door: "open" | "closed" | null;
  nozzle: { diameter: number | null; type: string | null };
  bedType: string | null;
  activeTray: string | null;
  hms: HmsError[];
  firmware: string | null;
  lan: {
    developerMode: boolean | null;
    mqttMode: string | null;
    hybridControlBlocked: boolean | null;
  };
};

export type AmsTray = {
  unit: number | "external"; // 1-based AMS unit, or the external spool
  slot: number | null; // 1-4
  trayIndex: number; // 0-based global index used in ams_mapping (unit-1)*4 + slot-1; 254 = external
  empty: boolean;
  active: boolean;
  type: string | null; // PLA, PETG...
  name: string | null; // "Bambu PLA Basic"
  filamentId: string | null; // tray_info_idx, e.g. GFA00
  color: { hex: string; name: string } | null;
  remainPct: number | null; // null when the AMS doesn't track it
  nozzleTempC: { min: number; max: number } | null;
};

export type AmsUnit = {
  unit: number;
  model: string | null;
  humidityPct: number | null;
  humidityIndex: number | null; // Bambu's 1 (dry) .. 5 (wet)
  temperatureC: number | null;
  drying: boolean | null; // null = not a heated AMS
  dryingRemainingMin: number | null;
};

export type AmsInventory = {
  id: string;
  name: string;
  units: AmsUnit[];
  trays: AmsTray[];
};
