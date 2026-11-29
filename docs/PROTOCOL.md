# Bambu LAN Protocol Notes

Working notes for a clean-room implementation. Primary public reference: the OpenBambuAPI project (github.com/Doridian/OpenBambuAPI). Practical details below were gathered from reading existing open-source MCP servers' documentation; treat anything marked **VERIFY** as unconfirmed on the owner's X1C firmware.

Do not copy code from GPL/AGPL projects. Use these notes and the OpenBambuAPI docs.

## Prerequisites on the printer

- **Developer Mode** is needed for third-party clients to send commands over LAN on current firmware. It appears after enabling **LAN Only Mode** (Settings > Network on the X1C touchscreen).
- Minimum firmware for Developer Mode on X1 series: `01.08.03.00`. The owner's X1Cs run `01.12.00.00` with MQTT encryption on and Developer LAN mode off (per ha-bambulab, 2026-11-27). Printer 1 connects through Bambu cloud MQTT, printer 2 locally.
- LAN Only Mode disconnects the printer from Bambu cloud. The Bambu Handy app stops working. Bambu Studio and OrcaSlicer still work over LAN.
- The **Access Code** on the same screen is the LAN password. Refreshing it kills existing connections (including HA's).
- Serial number: Settings > Device on the touchscreen, or in Bambu Studio device management. The owner's X1Cs have 15-character serials starting `00M` (verified via HA 2026-11-27; the `01X` guess was wrong). ha-bambulab also puts the serial in device names (`X1C_<serial>`) and in the `printer_name` sensor, so treat HA names as secret-bearing too.

## MQTT

- Broker on the printer, `mqtts://<ip>:8883`, TLS with a self-signed cert (`rejectUnauthorized: false`; optionally pin the cert fingerprint on first connect).
- Username `bblp`, password = access code.
- Topics:
  - Subscribe: `device/<SERIAL>/report`
  - Publish: `device/<SERIAL>/request`
- After subscribing, publish `{"pushing": {"sequence_id": "0", "command": "pushall"}}` to get a full state dump. **VERIFY** exact field names against OpenBambuAPI.
- The first report from an idle printer can be sparse (module info only). AMS data may arrive on a later push. Retry after a ~1.5 s settle window when expected fields are missing.
- Reports are often deltas. Keep a merged state object per printer.
- Increment `sequence_id` per command and match responses where the printer echoes it.
- Concurrency: reports suggest instability with multiple simultaneous local clients. Keep our connection short-lived when HA is also connected. **VERIFY** practical limit on X1C.

### Report fields we read (Phase 2)

From `print` in the merged report (OpenBambuAPI names; **VERIFY** on the owner's firmware with the live probe):

| Field | Meaning |
|---|---|
| `gcode_state` | `IDLE` `PREPARE` `SLICING` `RUNNING` `PAUSE` `FINISH` `FAILED` |
| `mc_percent`, `mc_remaining_time` | Progress %, minutes left |
| `layer_num`, `total_layer_num` | Layers |
| `subtask_name`, `gcode_file`, `print_type` | Job |
| `nozzle_temper`, `nozzle_target_temper`, `bed_temper`, `bed_target_temper`, `chamber_temper` | °C |
| `cooling_fan_speed`, `big_fan1_speed` (aux), `big_fan2_speed` (chamber), `heatbreak_fan_speed` | 0–15 steps (we report %) |
| `spd_lvl` (1–4), `spd_mag` (%) | Speed profile |
| `lights_report[]` | `{node: "chamber_light", mode}` |
| `hms[]` | `{attr, code}` ints |
| `print_error` | Non-zero = error |
| `nozzle_diameter`, `nozzle_type` | Nozzle |
| `ams.ams[]` | Units: `id` (0-based), `humidity` (index, **VERIFY** direction), `humidity_raw` (%), `temp`, `tray[]` |
| `ams.ams[].tray[]` | `id` (0–3), `tray_type`, `tray_sub_brands`, `tray_color` (RRGGBBAA), `tray_info_idx`, `remain` (-1 = unknown), `nozzle_temp_min/max`, `tag_uid`/`tray_uuid` (never output) |
| `ams.tray_now` | Active global tray index; 254 external, 255 none |
| `vt_tray` | External spool, same fields as a tray |
| `stg_cur` | Stage code (not mapped yet; HA has the names) |

Not read directly yet: door state (a bit in `home_flag`/`stat`, **VERIFY**), bed type, start/end times. HA provides these.

### Common commands (payload shape, verify field names)

- Pause / resume / stop: `{"print": {"sequence_id": "N", "command": "pause" | "resume" | "stop", "param": ""}}`
- Acks: the printer echoes the command's `sequence_id` in a report section, usually with `result: "success" | "fail"` and sometimes `reason` (**VERIFY** on these printers). We wait 3 s.
- Chamber light: `{"system": {"sequence_id": "N", "command": "ledctrl", "led_node": "chamber_light", "led_mode": "on" | "off" | "flashing", ...}}`
- Speed level: `{"print": {"sequence_id": "N", "command": "print_speed", "param": "1".."4"}}` (1 silent, 2 standard, 3 sport, 4 ludicrous)
- Raw gcode line (temps, fans): `{"print": {"sequence_id": "N", "command": "gcode_line", "param": "M104 S220\n"}}`
  - Nozzle `M104 S<t>`, bed `M140 S<t>`, fans `M106 P1|P2|P3 S<0-255>` (P1 part, P2 aux, P3 chamber; scale 0-100% to 0-255)
- Clear errors: `{"print": {"command": "clean_print_error", "subtask_id": "", "print_error": 0}}` (**VERIFY** fields).
- Skip objects: `{"print": {"command": "skip_objects", "obj_list": [ids]}}` (**VERIFY**). Ids match ha-bambulab's `printable_objects` attribute keys.
- AMS drying: `print.ams_control`-style command; only on heated AMS units (AMS 2 Pro / AMS HT). The owner has one AMS 2 Pro (printer 1) and two standard AMS (printer 2). ha-bambulab exposes `bambu_lab.start_filament_drying` (45–65 °C on AMS 2 Pro, 1–24 h).
- RFID reread: `ams_get_rfid` for a given ams/slot. Can move filament; idle only.

### Starting a 3MF print: `project_file`

Publish to `device/<SERIAL>/request`:

```json
{
  "print": {
    "sequence_id": "N",
    "command": "project_file",
    "param": "Metadata/plate_1.gcode",
    "subtask_name": "part.gcode.3mf",
    "file": "part.gcode.3mf",
    "url": "ftp:///part.gcode.3mf",
    "md5": "",
    "project_id": "0", "profile_id": "0", "task_id": "0", "subtask_id": "0",
    "timelapse": false,
    "bed_type": "auto",
    "bed_leveling": true, "bed_levelling": true,
    "flow_cali": true, "vibration_cali": true, "layer_inspect": true,
    "use_ams": true,
    "ams_mapping": [0, -1, -1, -1, -1]
  }
}
```

Notes:
- `param` is the plate path inside the 3MF, not a filesystem path.
- `url` must have **three slashes** (`ftp:///name`). The empty host is required; `ftp://name` is rejected.
- Both spellings `bed_leveling` and `bed_levelling` are sent because firmware has used both.
- `md5` may be empty; computing it from the plate gcode is better.
- Keep remote filenames plain ASCII, ending `.gcode.3mf`.

### AMS mapping formats

- **X1 / P1 / A1:** `ams_mapping` is a 5-element array. Position `i` is the project filament index; the value is the physical AMS tray feeding it (unit*4 + slot, 0-based). Unused = `-1`. Single filament from tray 0: `[0, -1, -1, -1, -1]`.
- **H2 series:** project-length `ams_mapping` plus a parallel `ams_mapping2` array of `{ams_id, slot_id}` objects (`255/255` = unused). Not needed for X1C, but put it behind the per-model builder so H2 support can be added later.
- Second AMS unit trays are 4–7, and so on.

## FTPS

- Implicit TLS on port **990**. User `bblp`, password = access code. Self-signed cert.
- The printer's FTPS server **requires TLS session reuse** between control and data channels. Some clients fail with `522 SSL connection failed: session reuse required`. Node's `basic-ftp` with `secure: "implicit"` is reported to work; curl also works (`curl -k --ftp-pasv --ssl-reqd -u bblp:<code> -T file ftps://<ip>:990/<name>`).
- Upload target: FTP root (maps to the SD card) or `cache/`. Match the `url` in `project_file` to where the file actually landed.
- Known bug in some JS libraries: changing into the target dir and then uploading with the full relative path, producing `cache/cache/file`. Upload with the basename after `ensureDir`.
- Useful dirs: `cache/`, `timelapse/`, `logs/`.

## Camera

- **X1 series:** RTSPS at `rtsps://bblp:<code>@<ip>:322/streaming/live/1`. Grab one frame with `ffmpeg -rtsp_transport tcp -i <url> -frames:v 1 out.jpg`. Never log this URL; it contains the access code.
- **A1 / P1:** proprietary TLS stream on port 6000 with an 80-byte auth packet. Not needed for X1C; keep behind the per-model camera interface.
- **VERIFY** whether RTSPS needs LAN Only Mode or works with the camera's "LAN liveview" toggle alone.
- ffmpeg gets the URL as an argument, so it's visible in the local process list for the second it runs. It is never logged, and ffmpeg's stderr (which can echo it) is never passed through.

## Discovery

- Printers announce over SSDP on the local network. **VERIFY** port (commonly reported as UDP 2021) and the fields included (serial, model, IP, name).

## 3MF structure

Checked 2026-11-28 against an unsliced Bambu Studio 2.8 project from the owner's Downloads, and against `.gcode.3mf` files sliced by the Bambu Studio 2.08.02 CLI (Phase 6). A GUI-sliced file is still unchecked; where the GUI may differ it says so.

- Zip archive. Entries we read:
  - `Metadata/plate_<n>.gcode` — plate gcode (presence = sliced), plus `plate_<n>.gcode.md5`. Verified on CLI output. We only hash it (md5 for `project_file`).
  - `Metadata/plate_<n>.json` — verified: `bbox_objects[]` (`id`, `name`; ids match ha-bambulab's `printable_objects` and are what `skip_objects` takes; a `wipe_tower` entry is not an object), `bed_type` (`textured_plate`), `nozzle_diameter`.
  - `Metadata/slice_info.config` — XML. Unsliced: header only (verified). Sliced: one `<plate>` per plate with `<metadata key=… value=…>` for `index`, `printer_model_id` (`BL-P001` = X1C), `nozzle_diameters`, `prediction` (s), `weight` (g); `<object identify_id name skipped>`; `<filament id tray_info_idx type color used_m used_g>`. Verified on CLI output, except that the CLI leaves `printer_model_id` empty; the parser then falls back to `printer_model` from project_settings. Whether the GUI fills `BL-P001` is **VERIFY**.
  - `Metadata/project_settings.config` — JSON, verified: `printer_model` ("Bambu Lab X1 Carbon"), `nozzle_diameter[]`, `curr_bed_type` ("Textured PEI Plate"), `filament_type[]`, `filament_colour[]`, `filament_ids[]` (all project filaments, 1-based position = filament id).
- Printer model: `printer_model_id` when sliced, else the `printer_model` name. Unknown model = preflight fail.
- Upload names are sanitized to ASCII `[A-Za-z0-9._-]`, ending `.gcode.3mf`, ≤ 64 chars ("Fita_Cassete_versão final(3).3mf" → "Fita_Cassete_versao_final_3.gcode.3mf").
- `project_file` url for a file in `/cache/`: `ftp:///cache/<name>` (**VERIFY**). ha-bambulab's `print_project_file` takes `filepath: "cache/<name>"` and `ams_mapping` as a comma string.

## HMS errors

- HMS codes arrive in reports as attr/code pairs. Display form is `AAAA_AAAA_CCCC_CCCC` (hex of attr, then code). Severity = high 16 bits of `code`: 1 fatal, 2 serious, 3 common, 4 info. Matches ha-bambulab's label on a live error (`0C00_0100_0001_0004` = fatal, 2026-11-27). Note "fatal" here is Bambu's class, not necessarily dangerous: that one was a dirty Lidar lens.
- Wiki link: `https://wiki.bambulab.com/en/x1/troubleshooting/hmscode/<code>` (X1 verified against ha-bambulab's link; other families **VERIFY**).
- Descriptions: ha-bambulab already ships Bambu's published text in the HMS sensor attributes, so `src/bambu/hms.ts` prefers that and only builds the code, severity and wiki link itself. We don't keep our own copy of Bambu's table (it changes with firmware, and copying it wholesale isn't clean-room). The direct-MQTT path (Phase 2) gets the code and link but no description.

## Bambu Studio CLI (optional slicing)

Checked 2026-11-28 with Bambu Studio 02.08.02.61 on macOS (`/Applications/BambuStudio.app/Contents/MacOS/BambuStudio`), slicing real STLs and an unsliced project for an X1C.

- **Inheritance is not applied in CLI mode** (upstream issues #9636, #9968, confirmed). Passing the system preset files as-is loads only the keys written in each file. Measured: machine start gcode 46 chars instead of 20 669 (no homing / levelling / purge sequence), filament density 0, weight 0 g, empty `tray_info_idx`. Flattening fixes all of it. `src/slice/profiles.ts` merges parent < `include` templates < own keys, and `assertComplete()` refuses to slice if the start gcode, layer height or filament density is missing.
- Presets: `<root>/{machine,process,filament}/*.json`, each with `name`, `inherits`, optional `include[]`, `instantiation: "true"` for user-pickable ones, `compatible_printers[]`. Per-extruder values are arrays of 2 on X1C presets (dual-extruder schema); the CLI is fine with that. Filament `filament_id` (e.g. `GFA00`) equals the AMS `tray_info_idx`, which is how an AMS tray maps to a preset.
- Where: the GUI keeps an updated copy in `~/Library/Application Support/BambuStudio/system/BBL` (02.08.00.06 here, newer than the app bundle's 02.08.00.05 in `Contents/Resources/profiles/BBL`). User presets: `…/BambuStudio/user/<account id>/{filament,process,machine}/`, tiny files that `inherits` a system preset (`from: "User"`).
- Useful flags: `--load-settings "machine.json;process.json"`, `--load-filaments "f.json"`, `--slice 0` (all plates), `--orient 1`, `--arrange 1`, `--outputdir`, `--export-3mf <name>` (relative to outputdir), `--debug 2`. Writes `result.json` (`return_code`, `error_string`, per-plate `warning_message`) into the output dir (and into the cwd when nothing is sliced, e.g. `--help`).
- Config keys are **not** CLI flags in this build (`--curr_bed_type` → "Invalid option"). Overrides go into the flattened JSON instead: `curr_bed_type` in the process file works (output bed `textured_plate`, bed temp 55 °C for PLA), `filament_colour` in the filament file works.
- `--repetitions` is rejected ("can not set repetitions when slice all", also with `--slice 1`). Passing the STL N times gives N arranged copies.
- A 3MF project slices with its own embedded (already complete) settings; no flattening needed.
- Speed: ~0.5–2 s for small parts on an M-series Mac. Startup cost dominates.
- CLI output passes our own `print_job preflight` (model, nozzle, bed, AMS match by SKU + color).
- Multi-color: STL slicing is single filament by design. A multi-color 3MF project slices, but we warn and suggest checking it in the GUI.
- Linux: release assets are x86-64 AppImages (`BambuStudio_ubu22-…AppImage`, `…ubu24…`, ~190 MB). The `slicer` Docker target extracts the ubu22 one to `/opt/bambustudio` (no FUSE). Runs headless with no display: verified 2026-11-29 in CI (`.github/workflows/slicer-image.yml`). 02.09.02.62 sliced a 20 mm cube for the X1C as the `node` user, with the same 3.96 g as the macOS 2.08 build. The image is 543 MB. The extracted `squashfs-root` is root-only (0700) and needs `chmod -R a+rX`.
