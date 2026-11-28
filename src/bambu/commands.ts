/**
 * Pure payload builders for Bambu LAN commands (clean-room, see docs/PROTOCOL.md).
 * Published to `device/<serial>/request`. No I/O here; snapshot-tested.
 *
 * Every builder takes the sequence id so callers can match the printer's echo.
 */
import type { PrinterConfig } from "../config/schema.js";
import { limitsFor } from "./models.js";

export type Payload = Record<string, Record<string, unknown>>;

export type LightMode = "on" | "off" | "flashing";
export type SpeedMode = "silent" | "standard" | "sport" | "ludicrous";
export type Fan = "part" | "aux" | "chamber";
export type Heater = "nozzle" | "bed";

export const SPEED_LEVEL: Record<SpeedMode, string> = {
  silent: "1",
  standard: "2",
  sport: "3",
  ludicrous: "4",
};

// M106 fan index: P1 part cooling, P2 aux, P3 chamber.
const FAN_INDEX: Record<Fan, number> = { part: 1, aux: 2, chamber: 3 };

export const printCommand = (seq: number, command: "pause" | "resume" | "stop"): Payload => ({
  print: { sequence_id: String(seq), command, param: "" },
});

export const light = (seq: number, mode: LightMode): Payload => ({
  system: {
    sequence_id: String(seq),
    command: "ledctrl",
    led_node: "chamber_light",
    led_mode: mode,
    led_on_time: 500,
    led_off_time: 500,
    loop_times: 0,
    interval_time: 0,
  },
});

export const speed = (seq: number, mode: SpeedMode): Payload => ({
  print: { sequence_id: String(seq), command: "print_speed", param: SPEED_LEVEL[mode] },
});

export const gcodeLine = (seq: number, gcode: string): Payload => ({
  print: {
    sequence_id: String(seq),
    command: "gcode_line",
    param: gcode.endsWith("\n") ? gcode : `${gcode}\n`,
  },
});

/** M104 / M140. Callers clamp first; this only formats. */
export function temperatureGcode(heater: Heater, celsius: number): string {
  return `${heater === "nozzle" ? "M104" : "M140"} S${Math.round(celsius)}\n`;
}

/** M106 P<n> S<0-255> from a 0–100 % value. */
export function fanGcode(fan: Fan, percent: number): string {
  const s = Math.round((Math.min(Math.max(percent, 0), 100) / 100) * 255);
  return `M106 P${FAN_INDEX[fan]} S${s}\n`;
}

/** VERIFY: field names for clearing a print error on X1 firmware. */
export const clearErrors = (seq: number): Payload => ({
  print: { sequence_id: String(seq), command: "clean_print_error", subtask_id: "", print_error: 0 },
});

/** VERIFY: `obj_list` takes the ids from the plate's object list / HA `printable_objects`. */
export const skipObjects = (seq: number, ids: number[]): Payload => ({
  print: { sequence_id: String(seq), command: "skip_objects", obj_list: ids },
});

/** Reject a fan the model doesn't have (A1 has no chamber/aux fan). */
export function assertFan(p: PrinterConfig, fan: Fan): void {
  if (!limitsFor(p.model).fans.includes(fan)) {
    throw new RangeError(`${p.name} (${p.model}) has no ${fan} fan`);
  }
}

export type ProjectFileOptions = {
  plate: number;
  remotePath: string; // "/cache/name.gcode.3mf"
  md5: string | null;
  amsMapping: number[];
  useAms: boolean;
  bedType?: string;
  timelapse: boolean;
  bedLeveling: boolean;
  flowCali: boolean;
  vibrationCali: boolean;
  layerInspect: boolean;
};

/**
 * Start a sliced 3MF already on the SD card (X1/P1/A1 form). The url needs
 * three slashes (empty host). VERIFY: url pointing into /cache/ on X1 firmware.
 * H2 needs `ams_mapping2`; add it here behind the model when we support H2.
 */
export function projectFile(seq: number, o: ProjectFileOptions): Payload {
  const name = o.remotePath.split("/").pop() ?? o.remotePath;
  return {
    print: {
      sequence_id: String(seq),
      command: "project_file",
      param: `Metadata/plate_${o.plate}.gcode`,
      subtask_name: name,
      file: name,
      url: `ftp://${o.remotePath.startsWith("/") ? "" : "/"}${o.remotePath}`,
      md5: o.md5 ?? "",
      project_id: "0",
      profile_id: "0",
      task_id: "0",
      subtask_id: "0",
      timelapse: o.timelapse,
      bed_type: o.bedType ?? "auto",
      bed_leveling: o.bedLeveling,
      bed_levelling: o.bedLeveling, // firmware has used both spellings
      flow_cali: o.flowCali,
      vibration_cali: o.vibrationCali,
      layer_inspect: o.layerInspect,
      use_ams: o.useAms,
      ams_mapping: o.amsMapping,
    },
  };
}
