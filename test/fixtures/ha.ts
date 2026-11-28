/**
 * Shapes captured from a real ha-bambulab install (2 × X1C, firmware 01.12),
 * with serials, tokens, tag ids and IPs replaced by fakes.
 *
 * Printer A: one AMS 2 Pro (heated), Bambu cloud MQTT mode, idle after a finished job.
 * Printer B: two standard AMS, local MQTT mode, printing. Its entity ids differ
 * from A's for the same sensors (`_door` vs `_enclosure_door`), which is why
 * discovery keys on unique_id.
 */
import type { HaDevice, HaEntityEntry } from "../../src/ha/discovery.js";
import type { HaState } from "../../src/ha/normalize.js";

export const SERIAL_A = "00M00A000000001";
export const SERIAL_B = "00M00A000000002";
const AMS_A = "19C00A000000001";
const AMS_B1 = "006000000000001";
const AMS_B2 = "006000000000002";

export const DEVICES: HaDevice[] = [
  {
    id: "devA",
    identifiers: [["bambu_lab", SERIAL_A]],
    manufacturer: "Bambu Lab",
    model: "X1C",
    name: `X1C_${SERIAL_A}`,
    name_by_user: "Main 3D Printer",
    sw_version: "01.12.00.00",
    via_device_id: null,
  },
  {
    id: "devA-spool",
    identifiers: [["bambu_lab", `${SERIAL_A}_ExternalSpool`]],
    model: "External Spool",
    name: `X1C_${SERIAL_A}_ExternalSpool`,
    via_device_id: "devA",
  },
  {
    id: "devA-ams1",
    identifiers: [["bambu_lab", AMS_A]],
    model: "AMS 2 Pro",
    name: `X1C_${SERIAL_A}_AMS_1`,
    via_device_id: "devA",
  },
  {
    id: "devB",
    identifiers: [["bambu_lab", SERIAL_B]],
    manufacturer: "Bambu Lab",
    model: "X1C",
    name: `X1C_${SERIAL_B}`,
    sw_version: "01.12.00.00",
    via_device_id: null,
  },
  {
    id: "devB-spool",
    identifiers: [["bambu_lab", `${SERIAL_B}_ExternalSpool`]],
    model: "External Spool",
    name: `X1C_${SERIAL_B}_ExternalSpool`,
    via_device_id: "devB",
  },
  {
    id: "devB-ams1",
    identifiers: [["bambu_lab", AMS_B1]],
    model: "AMS",
    name: `X1C_${SERIAL_B}_AMS_1`,
    via_device_id: "devB",
  },
  {
    id: "devB-ams2",
    identifiers: [["bambu_lab", AMS_B2]],
    model: "AMS",
    name: `X1C_${SERIAL_B}_AMS_2`,
    via_device_id: "devB",
  },
  // Noise: another integration's device.
  { id: "hue1", identifiers: [["hue", "abc"]], model: "Bulb", name: "Lamp", via_device_id: null },
];

const printerKeys: [string, string][] = [
  ["binary_sensor", "online"],
  ["binary_sensor", "hms"],
  ["binary_sensor", "print_error"],
  ["binary_sensor", "door_open"],
  ["binary_sensor", "developer_lan_mode"],
  ["binary_sensor", "hybrid_mode_blocks_control"],
  ["camera", "camera"],
  ["switch", "camera"],
  ["light", "chamber_light"],
  ["sensor", "mqtt_mode"],
  ["sensor", "bed_temp"],
  ["sensor", "target_bed_temp"],
  ["sensor", "chamber_temp"],
  ["sensor", "nozzle_temp"],
  ["sensor", "target_nozzle_temp"],
  ["sensor", "aux_fan_speed"],
  ["sensor", "chamber_fan_speed"],
  ["sensor", "cooling_fan_speed"],
  ["sensor", "heatbreak_fan_speed"],
  ["sensor", "speed_profile"],
  ["sensor", "stage"],
  ["sensor", "print_progress"],
  ["sensor", "print_status"],
  ["sensor", "printable_objects"],
  ["sensor", "skipped_objects"],
  ["sensor", "start_time"],
  ["sensor", "remaining_time"],
  ["sensor", "end_time"],
  ["sensor", "current_layer"],
  ["sensor", "total_layers"],
  ["sensor", "gcode_file"],
  ["sensor", "subtask_name"],
  ["sensor", "print_type"],
  ["sensor", "print_length"],
  ["sensor", "print_bed_type"],
  ["sensor", "print_weight"],
  ["sensor", "nozzle_diameter"],
  ["sensor", "nozzle_type"],
  ["sensor", "active_tray"],
  ["sensor", "serial"],
];

// Printer B's entity ids use different slugs for a few keys (as on the real install).
const B_RENAMES: Record<string, string> = { door_open: "door", hms: "hms_errors_b" };

function printerEntities(
  serial: string,
  device: string,
  slug: string,
  renames: Record<string, string> = {},
): HaEntityEntry[] {
  return printerKeys.map(([domain, key]) => ({
    entity_id: `${domain}.${slug}_${renames[key] ?? key}`,
    unique_id: `${serial}_${key}`,
    platform: "bambu_lab",
    device_id: device,
    translation_key: key,
  }));
}

function amsEntities(
  serial: string,
  ams: string,
  device: string,
  slug: string,
  heated: boolean,
): HaEntityEntry[] {
  const keys = [
    "humidity",
    "humidity_index",
    "temperature",
    "tray_1",
    "tray_2",
    "tray_3",
    "tray_4",
    ...(heated ? ["drying", "remaining_drying_time"] : []),
  ];
  return keys.map((k) => ({
    entity_id: `${k === "drying" ? "binary_sensor" : "sensor"}.${slug}_${k}`,
    unique_id: `X1C_${serial}_AMS_${ams}_${k}`,
    platform: "bambu_lab",
    device_id: device,
    translation_key: k.startsWith("tray") ? "tray" : k,
  }));
}

export const ENTITIES: HaEntityEntry[] = [
  ...printerEntities(SERIAL_A, "devA", "printer_a"),
  ...amsEntities(SERIAL_A, AMS_A, "devA-ams1", "printer_a_ams_1", true),
  {
    entity_id: "sensor.printer_a_spool_external_spool",
    unique_id: `${SERIAL_A}_ExternalSpool_external_spool`,
    platform: "bambu_lab",
    device_id: "devA-spool",
  },
  ...printerEntities(SERIAL_B, "devB", "printer_b", B_RENAMES),
  ...amsEntities(SERIAL_B, AMS_B1, "devB-ams1", "printer_b_ams_1", false),
  ...amsEntities(SERIAL_B, AMS_B2, "devB-ams2", "printer_b_ams_2", false),
  {
    entity_id: "sensor.printer_b_spool_external_spool",
    unique_id: `${SERIAL_B}_ExternalSpool_external_spool`,
    platform: "bambu_lab",
    device_id: "devB-spool",
  },
  // Disabled entity: ignored.
  {
    entity_id: "sensor.printer_a_wifi",
    unique_id: `${SERIAL_A}_wifi_signal`,
    platform: "bambu_lab",
    device_id: "devA",
    disabled_by: "user",
  },
];

const T = Date.parse("2026-11-28T02:50:00Z");
const st = (state: string, attributes: Record<string, unknown> = {}): HaState => ({
  state,
  attributes,
  lastUpdated: T,
});

const tray = (name: string, color: string, remain: number, filamentId = "GFA00", type = "PLA") =>
  st(name, {
    slot: 1,
    active: false,
    color,
    filament_id: filamentId,
    name,
    type,
    remain,
    remain_enabled: true,
    empty: false,
    nozzle_temp_min: "190",
    nozzle_temp_max: "230",
    tag_uid: "1111222233334444",
    tray_uuid: "AAAABBBBCCCCDDDD",
  });

export const STATES: Record<string, HaState> = {
  // Printer A: idle after finishing, cloud mode, Developer mode off.
  "binary_sensor.printer_a_online": st("on"),
  "binary_sensor.printer_a_hms": st("off", { Count: 0 }),
  "binary_sensor.printer_a_print_error": st("off"),
  "binary_sensor.printer_a_door_open": st("off"),
  "binary_sensor.printer_a_developer_lan_mode": st("off"),
  "binary_sensor.printer_a_hybrid_mode_blocks_control": st("off"),
  "camera.printer_a_camera": st("streaming", {
    access_token: "fake-camera-token-0123456789",
    entity_picture: "/api/camera_proxy/camera.printer_a_camera?token=fake-camera-token-0123456789",
  }),
  "switch.printer_a_camera": st("on"),
  "light.printer_a_chamber_light": st("on"),
  "sensor.printer_a_mqtt_mode": st("bambu_cloud"),
  "sensor.printer_a_print_status": st("finish"),
  "sensor.printer_a_stage": st("idle"),
  "sensor.printer_a_print_progress": st("100"),
  "sensor.printer_a_remaining_time": st("0.0"),
  "sensor.printer_a_end_time": st("2026-11-28T02:48:00+00:00"),
  "sensor.printer_a_subtask_name": st("Cassette_Tape_NFC"),
  "sensor.printer_a_current_layer": st("23"),
  "sensor.printer_a_total_layers": st("23"),
  "sensor.printer_a_nozzle_temp": st("31"),
  "sensor.printer_a_target_nozzle_temp": st("0"),
  "sensor.printer_a_bed_temp": st("28.4"),
  "sensor.printer_a_target_bed_temp": st("0"),
  "sensor.printer_a_chamber_temp": st("27"),
  "sensor.printer_a_speed_profile": st("standard", { modifier: 100 }),
  "sensor.printer_a_nozzle_diameter": st("0.4"),
  "sensor.printer_a_nozzle_type": st("hardened_steel"),
  "sensor.printer_a_print_bed_type": st("textured_plate"),
  "sensor.printer_a_active_tray": st("Generic TPU"),
  "sensor.printer_a_serial": st(SERIAL_A),
  "sensor.printer_a_ams_1_humidity": st("14"),
  "sensor.printer_a_ams_1_humidity_index": st("1"),
  "sensor.printer_a_ams_1_temperature": st("30.9"),
  "binary_sensor.printer_a_ams_1_drying": st("off"),
  "sensor.printer_a_ams_1_remaining_drying_time": st("0.0"),
  "sensor.printer_a_ams_1_tray_1": tray("Bambu PLA Basic", "#000000FF", 92),
  "sensor.printer_a_ams_1_tray_2": tray("Bambu PLA Basic", "#8E9089FF", 23),
  "sensor.printer_a_ams_1_tray_3": tray("Bambu PLA Basic", "#FFFFFFFF", 61),
  "sensor.printer_a_ams_1_tray_4": st("Empty", { empty: true, remain: -1, remain_enabled: false }),
  "sensor.printer_a_spool_external_spool": st("Generic TPU", {
    active: true,
    color: "#161616FF",
    filament_id: "GFU99",
    name: "Generic TPU",
    type: "TPU",
    remain: -1,
    remain_enabled: false,
    empty: false,
    nozzle_temp_min: "200",
    nozzle_temp_max: "250",
  }),

  // Printer B: printing a calibration, local mode, one HMS error.
  "binary_sensor.printer_b_online": st("on"),
  "binary_sensor.printer_b_hms_errors_b": st("on", {
    Count: 1,
    "1-Code": "HMS_0700_2000_0002_0001",
    "1-Error": "AMS1 Slot1 filament has run out.",
    "1-Severity": "common",
    "1-Wiki": "https://wiki.bambulab.com/en/x1/troubleshooting/hmscode/0700_2000_0002_0001",
  }),
  "binary_sensor.printer_b_print_error": st("off"),
  "binary_sensor.printer_b_door": st("off"),
  "binary_sensor.printer_b_developer_lan_mode": st("off"),
  "camera.printer_b_camera": st("unavailable"),
  "switch.printer_b_camera": st("on"),
  "light.printer_b_chamber_light": st("on"),
  "sensor.printer_b_mqtt_mode": st("local"),
  "sensor.printer_b_print_status": st("running"),
  "sensor.printer_b_stage": st("printing"),
  "sensor.printer_b_print_progress": st("63"),
  "sensor.printer_b_remaining_time": st("0.166666666666667"),
  "sensor.printer_b_end_time": st("2026-11-28T03:19:00+00:00"),
  "sensor.printer_b_subtask_name": st("flow_rate_coarse_calib_mode"),
  "sensor.printer_b_current_layer": st("3"),
  "sensor.printer_b_total_layers": st("7"),
  "sensor.printer_b_nozzle_temp": st("220"),
  "sensor.printer_b_target_nozzle_temp": st("220"),
  "sensor.printer_b_bed_temp": st("55"),
  "sensor.printer_b_target_bed_temp": st("55"),
  "sensor.printer_b_chamber_temp": st("37"),
  "sensor.printer_b_cooling_fan_speed": st("100"),
  "sensor.printer_b_print_type": st("cloud"),
  "sensor.printer_b_print_weight": st("61.75"),
  "sensor.printer_b_active_tray": st("Bambu PLA Basic"),
  "sensor.printer_b_printable_objects": st("3", {
    objects: { "409": "Bracket", "512": "Bracket", "877": "Clip" },
  }),
  "sensor.printer_b_ams_1_humidity": st("22"),
  "sensor.printer_b_ams_1_tray_1": tray("Bambu PLA Basic", "#FFFFFFFF", 40),
  "sensor.printer_b_ams_2_tray_1": tray("Bambu PETG HF", "#1E50C8FF", -1, "GFG02", "PETG"),
};

export const CONFIG_YAML = `
homeAssistant:
  url: http://ha.test:8123
  token: \${HA_TOKEN}
printers:
  - id: x1c-main
    name: Main X1C
    aliases: [main]
    model: x1c
    serial: \${SERIAL_A}
  - id: x1c-two
    name: Second X1C
    aliases: [two]
    model: x1c
    serial: \${SERIAL_B}
  - id: x1c-ghost
    name: Ghost
    model: x1c
    serial: 00M00A999999999
`;

export const CONFIG_ENV = { HA_TOKEN: "ha-test-token-abcdef", SERIAL_A, SERIAL_B };
