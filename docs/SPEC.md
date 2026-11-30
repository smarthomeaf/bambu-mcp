# bambu-mcp: Specification

## 1. Goals

- One MCP server that manages **multiple Bambu printers by name** (starting with two X1Cs).
- **Hybrid data path:** read status from Home Assistant (ha-bambulab), talk to printers directly only for file uploads and print commands.
- **Works with or without Developer Mode.** Capabilities light up based on what the printer and HA actually allow.
- Full workflow: monitor, control, AMS management, print pre-sliced 3MF, optional CLI slicing, basic STL editing.
- **Token-efficient:** about 9 grouped tools instead of 40+.
- Safe by default: previews before physical actions, preflight checks before prints, no secrets in output.

## 2. Non-goals

- Non-Bambu printers (OctoPrint, Klipper, etc.).
- Bambu cloud API or reusing Bambu's app certificate to bypass firmware authorization. Not doing it.
- Replacing Bambu Studio's GUI for complex multi-color slicing. The GUI-sliced `.gcode.3mf` is the primary print path.
- Hard-coded personal workflows (one reference project ships a dog-collar-charm tool; we use a template system instead).

## 3. Architecture

```
MCP client (Claude Code / Desktop / other)
        │  stdio or Streamable HTTP
        ▼
┌───────────────────────────────────────────────┐
│ bambu-mcp                                     │
│                                               │
│  MCP layer: tools, resources, prompt          │
│        │                                      │
│  PrinterRegistry ── Capability probe          │
│        │                                      │
│  ┌─────┴────────┬──────────────┬───────────┐  │
│  │ HA adapter   │ Direct LAN   │ Workshop  │  │
│  │ (status,     │ (MQTT cmds,  │ (3MF parse│  │
│  │  basic ctrl) │  FTPS, cam)  │  slicing, │  │
│  │              │              │  STL ops) │  │
│  └─────┬────────┴──────┬───────┴───────────┘  │
└────────┼───────────────┼──────────────────────┘
         ▼               ▼
   Home Assistant    X1C #1, X1C #2
   (ha-bambulab)     (MQTT 8883, FTPS 990, RTSPS 322)
```

### 3.1 Data routing rules

| Need | First choice | Fallback |
|---|---|---|
| Status, temps, progress, AMS trays, HMS | HA entities | Direct MQTT `pushall` (on demand, pooled, closes after `idleTimeoutSec`). Used only when HA can't answer |
| Pause / resume / stop, speed | Direct MQTT (needs Developer Mode). ha-bambulab creates **no** pause/resume/stop/speed entities on these printers in their current mode | Not available; say why |
| Chamber light | HA `light.*` entity. **Verified 2026-11-28** without Developer Mode (printer 1, cloud MQTT, mid-print: off then on, HA reflected each change within ~1 s, print unaffected) | Direct MQTT (flashing is direct only) |
| Skip objects, AMS dry, RFID reread, gcode (temps, fans) | HA services `bambu_lab.skip_objects`, `start_filament_drying`/`stop_filament_drying`, `read_rfid`, `send_command` exist (**VERIFY** they work without Developer Mode) | Direct MQTT (needs Developer Mode) |
| Upload file, start 3MF print | Direct FTPS + MQTT (needs Developer Mode). HA has `bambu_lab.print_project_file`, but only for a file already on the SD card | Not available; say why |
| Camera snapshot | HA camera entity via `/api/camera_proxy` | Direct RTSPS via ffmpeg (X1/H2; needs access code + LAN liveview) |
| SD card file list | Direct FTPS (port 990) | Not available; say why |

Checked against the owner's HA on 2026-11-27 (ha-bambulab, X1C firmware 01.12.00.00, both printers with MQTT encryption on and Developer LAN mode off). Physical tests of the HA controls wait for Phase 3 and the owner's OK.

### 3.2 Direct connection policy

Bambu printers reportedly get unstable with several concurrent local MQTT clients (HA, Bambu Studio, us). So:

- No persistent direct MQTT connection by default. Connect on demand, do the job, keep alive briefly (`idleTimeoutSec`, default 60) while a print is being started or monitored, then disconnect.
- One connection per printer max, pooled by printer id. Serialize commands per printer.
- Config option `direct.persistent: true` for anyone running without HA.

## 4. Capability gating

Each printer has a capability set. HA-derived entries are live; the direct LAN probe runs **on demand** (`printers action:capabilities`) and is cached for 5 minutes (`refresh: true` forces a new probe). We deliberately don't probe on a timer: every probe is an extra MQTT login on a printer that already has Home Assistant connected (§3.2).

The probe is read-only: TCP checks on 8883/990/322, an MQTT login (no publish), an FTPS login (no listing), and an ffmpeg presence check. It never grabs a camera frame or sends a command.

```ts
type Capabilities = {
  haStatus: boolean;      // HA reachable and printer device found
  haControl: boolean;     // HA control entities present and responsive (VERIFY)
  haCamera: boolean;
  lanReachable: boolean;  // TCP 8883 open
  lanAuth: boolean;       // MQTT login with bblp + access code succeeds
  lanControl: boolean;    // commands accepted (Developer Mode on)
  ftps: boolean;
  camera: boolean;        // RTSPS reachable and ffmpeg present
  slicer: boolean;        // slicer binary found
};
```

- `lanControl` detection: ha-bambulab has a **`developer_lan_mode`** binary sensor (diagnostic) that reports Developer Mode directly, so we read that first. Without HA: (b) probe with a state-preserving command in Phase 2; (c) config override. Related HA diagnostics: `mqtt_mode` (`bambu_cloud` | `local`), `mqtt_encryption`, `hybrid_mode_blocks_control`.
- Phase 1 reports each capability as `{ ok: true | false | null, detail, fix }`; `null` means not probed yet (the direct LAN probes arrive in Phase 2).
- Config override per printer: `control: auto | direct | ha | readonly`. `ha` = never connect directly; `direct` = skip HA for this printer.
- `host` is optional when HA is available: the printer's IP comes from ha-bambulab's `ip_address` sensor. `accessCode` is required for anything direct.
- Tools check capabilities before acting. A blocked action returns a structured error: what's missing and how to enable it (e.g. "Enable LAN Only + Developer Mode on the printer: Settings > Network").

## 5. Printer registry

Config file `bambu-mcp.yaml` (path via `BAMBU_MCP_CONFIG`):

```yaml
homeAssistant:
  url: http://homeassistant.local:8123
  token: ${HA_TOKEN}            # long-lived access token

printers:
  - id: x1c-main
    name: "Main X1C"
    aliases: [main, left]
    model: x1c
    host: 192.168.x.x
    serial: ${X1C_MAIN_SERIAL}
    accessCode: ${X1C_MAIN_CODE}
    haDeviceId: auto            # or explicit HA device id; auto = match by serial
    control: auto
    defaults:
      bedType: textured_plate
      nozzleDiameter: 0.4

  - id: x1c-two
    name: "Second X1C"
    aliases: [right]
    model: x1c
    host: 192.168.x.y
    serial: ${X1C_TWO_SERIAL}
    accessCode: ${X1C_TWO_CODE}
    haDeviceId: auto
    control: auto

direct:
  idleTimeoutSec: 60
  persistent: false

slicer:
  enabled: false
  type: bambustudio
  path: /opt/bambustudio/AppRun   # optional; auto-detected (macOS app, /opt/bambustudio, PATH)
  # profilesDir / userPresetsDir: optional; auto-detected
  timeoutSec: 600

workspace:
  dir: /data/workspace          # uploads, temp files, templates; relative paths resolve next to this file
  readDirs: [~/Downloads]       # optional: extra folders input files may be READ from (never written)
  templatesDir: /data/templates
  maxFileMB: 200

safety:
  maxNozzleC: 300
  maxBedC: 110
  requireConfirm: true
```

Rules:
- Any tool's `printer` argument accepts id, name, or alias, case-insensitive.
- `printer: "auto"` on print jobs picks the best printer: idle, no active HMS errors, plate/nozzle compatible, and AMS has the required filaments. Ties go to the printer with the most remaining filament for the job. Return which printer was chosen and why.
- Optional `discover` action finds printers on the LAN (Bambu printers announce via SSDP; **VERIFY** port and payload) to help fill in config. Never writes config itself.

## 6. Tool catalog

Nine tools. Each has an `action` where it makes sense. Keep descriptions short.

### 6.1 `printers`
List printers and their state at a glance.
- `action: list` — id, name, model, state (idle/printing/paused/error/offline), progress, ETA, active HMS count, capabilities summary.
- `action: capabilities` — full capability set for one printer, with how-to-enable hints.
- `action: discover` — LAN discovery results.

### 6.2 `status`
Detailed status for one printer (or `all`).
- Fields: state, job name, progress %, layer x/y, time remaining, nozzle/bed/chamber temps and targets, fan speeds, speed mode, light, AMS summary, HMS errors with readable descriptions, data source (ha | direct) and timestamp.
- `detail: brief | full` to control token size. Default brief.
- `action: events` (Phase 7, `src/events/tracker.ts`): what happened since seq `since`. Event kinds: started, paused, resumed, finished, failed, offline, online, and new non-info HMS errors. Returns up to 20 events plus a `cursor` to pass back as `since`. The tracker diffs HA's live state (HA-only reads, never a direct connection). The first look at each printer is a baseline, not an event. Events live in memory (last 200) and are lost on restart.
- `action: wait`: one printer; blocks until its print finishes, fails, pauses, goes offline or raises an HMS error, or until `timeoutSec` (default 50, max 300). Keep it under the client's tool timeout (about 60 s on Claude Desktop). Returns at once if the printer isn't printing.
- Why pull instead of push: MCP clients don't surface server-initiated messages mid-conversation, and the HTTP transport is stateless. Phone alerts are Home Assistant's job.

### 6.3 `control`
Act on a running or idle printer. Built in Phase 3 (`src/control/`).
- `pause`, `resume`, `stop` (stop is not resumable; the preview says so)
- `light` (`on | off | flashing`)
- `speed` (`silent | standard | sport | ludicrous`)
- `temperature` (`nozzle | bed`, °C, 0 = off; clamped to the lower of `safety` config and the model's own maximum; refused while printing unless `force: true`)
- `fan` (`part | aux | chamber`, 0–100 %; refused for fans the model doesn't have)
- `clear_errors`
- `skip_objects` (object ids; checked against the current print's `printable_objects`; refuses skipping everything)

**Flow.** `plan()` gathers HA state, Developer Mode, the direct target and current status, checks arguments, state and safety limits, and picks a route, without sending anything. Without `confirm: true` the tool returns that preview (effect, route, warnings) and does nothing. A blocked plan returns `isError` with the reason and fix. `execute()` runs only an unblocked plan, rate-limited to one command per second per printer, and logs every action (printer, action, effect, route, outcome; no secrets).

**Confirm.** `stop`, `temperature`, `fan` and `skip_objects` always need `confirm: true`. Everything else needs it while `safety.requireConfirm` is true (the default).

**Routes** (in order; `control: ha|direct|readonly` per printer narrows them):

| Action | Home Assistant | Direct MQTT |
|---|---|---|
| light on/off | `light.turn_on/off` on the chamber light entity | `system.ledctrl` |
| light flashing | — | `system.ledctrl` |
| pause / resume / stop | — (ha-bambulab has no entities for these here) | `print.pause/resume/stop` |
| speed | — | `print.print_speed` |
| temperature / fan | `bambu_lab.send_command` (gcode) | `print.gcode_line` |
| skip_objects | `bambu_lab.skip_objects` | `print.skip_objects` |
| clear_errors | — | `print.clean_print_error` |

Direct is refused when ha-bambulab reports Developer LAN mode off (the printer would silently ignore it); the fix says how to enable it. HA routes other than the light entity are flagged "unverified" in the preview until a live test proves them. The light entity was verified on 2026-11-28. A direct command waits up to 3 s for the printer to echo its `sequence_id`; no echo is reported, not treated as success.

### 6.4 `camera`
- `action: snapshot` — JPEG from HA camera entity or direct RTSPS. Returns image content block plus source. Optional `save: true` writes to workspace.

### 6.5 `ams`
- `inventory` — per tray: slot, type, color (name + hex), brand/SKU (`tray_info_idx`), remaining %, humidity, resolved slicer profile and match confidence.
- `match` — dry run: given a 3MF (and `plate`), map its filaments to trays per printer. Tiers: same Bambu filament id + color, then same material + color (perceptual distance ≤ 40), then same material + same color *name* (accepted, preflight warns). Never claims a tray twice. Missing reasons: `no_loaded_match | color_mismatch | exhausted | no_sku`. Phase 4.
- `dry` — start/stop drying on heated AMS units (`confirm: true`). X1C with standard AMS may not support this; capability check.
- `reread_rfid` — one slot (`confirm: true`, idle only; can move filament).

### 6.6 `print_job`
The main print path. Input is a `.gcode.3mf` (GUI-sliced recommended), from the workspace or a `readDirs` folder. Built in Phase 4 (`src/threemf`, `src/ams/match.ts`, `src/safety/preflight.ts`, `src/print/job.ts`).
- `inspect` — plates, sliced or not, objects, filaments (type, color, Bambu id, grams), estimated time and grams, printer model, nozzle, bed type.
- `objects` — object ids for a plate (for `skip_objects`).
- `preflight` — every check without printing (see §7). `snapshot: true` attaches a camera frame.
- `start` — re-runs the plan with fresh state, then upload via FTPS (`/cache/<sanitized name>`) and start. Without `confirm: true`: the full preview (printer and why, AMS trays, calibration, estimate, checklist, route). Any failing check blocks it.
- `upload` — upload only (confirm-gated), no print.
- Params: `file`, `printer` (name or `auto`), `plate`, `ams` (`auto` | `none` | `[trayIndex per filament]`), `calibrate` (`full` | `bed_leveling` | `none`), `timelapse`, `ignoreHms`, `snapshot`, `confirm`.
- **Start route:** direct `project_file` over MQTT when Developer Mode is on (or unknown); otherwise Home Assistant `bambu_lab.print_project_file` (flagged unverified). Upload always needs the access code (FTPS).
- **Queue** (Phase 7, `src/print/queue.ts`): `queue_add` (`file` must be sliced; `printer` pins it, else any; the job's `plate`/`ams`/`calibrate`/`timelapse` are stored), `queue` (list), `queue_remove` (`id`), `queue_next` (optional `printer`). `queue_next` walks jobs FIFO and returns the first one whose preflight passes on a free printer: the plan, why, and the `start` call to make. It never uploads or starts. A successful `start` of a queued file removes that job. Stored in `<workspace>/queue.json` (atomic writes, max 100 jobs).
- **`printer: auto`:** plans every printer; keeps those whose checks all pass; ties go to the most remaining filament across the assigned trays. Returns the choice, why, and each other printer's reason.

### 6.7 `files`
Printer SD card.
- `list` — grouped by root, `cache/`, `timelapse/` (optional `dir`: root | cache | timelapse | logs). Phase 2.
- `delete` — `confirm: true`; only `/cache/` and `/timelapse/`, one plain file name, no traversal. Phase 4.
- `download` — pull a file from `/cache/`, `/timelapse/` or `/logs/` into `workspace/downloads/<printer>/<dir>/`. Phase 4.

### 6.8 `slice` (optional module, registered only when `slicer.enabled`)
Built in Phase 6 (`src/slice/`). Bambu Studio CLI with flattened presets (see PROTOCOL: the CLI drops inherited settings, including the start gcode).
- `slice` — STL (single filament, auto-oriented and arranged) or unsliced 3MF project into `<workspace>/sliced/<name>.gcode.3mf` (then `.v2`, `.v3`…; never overwrites). Input from the workspace or a `readDirs` folder.
  - STL needs `printer`: model and nozzle (from HA) pick the machine preset; `process` / `template` / the machine's default pick the process; `filament` (preset name) or `tray` (trayIndex) picks the filament. With neither, the active tray, else the first loaded one, with a warning. A tray maps to a preset by Bambu id, else `Generic <type>`, and its color is written into the preset. Bed type: argument, template, what HA reports, then the machine default. `copies` (1–20). `overrides`: process keys only, never `*gcode*` or identity keys, values keep the preset's shape (`20%`, arrays).
  - 3MF project: sliced with its own settings. Changing printer, filament or settings in a project → GUI. Refused if the project is for another model.
  - Output is checked: sliced, and for the target printer's model (else not saved). Multi-color output gets a warning. Returns time, grams, filaments, warnings and the `print_job preflight` call to run next. Slicing never sends anything to a printer.
- `profiles` — machine preset for the printer, its default process, and compatible process presets (`process` filters by substring); `filament` lists matching filament presets.
- `templates` — list, or show one (`template`). `save_template` — `template` (name), optional `process`, `filament`, `bedType`, `overrides`. Stored as JSON in `workspace.templatesDir`; never overwritten.
- One slice at a time; `slicer.timeoutSec` (600) kills a stuck run. `printers capabilities` reports whether the binary and presets were found.

### 6.9 `mesh`
STL operations (Phase 5, `src/mesh/`). Input from the workspace or a `readDirs` folder. Never overwrites the input: writes `name.v2.stl`, `name.v3.stl`… next to a workspace input, or in `<workspace>/mesh/` for a read-only input. Files are opened with `wx`, so an existing output is never replaced.
- `info` (bounding box, triangles, surface area, closed-solid check, volume, genus)
- `scale` (`factor` uniform or `[x,y,z]`, or `fitTo` = longest side in mm)
- `rotate` (`degrees: [x,y,z]`, about the model's center)
- `lay_flat` (largest convex-hull face down; works on any mesh)
- `center` (X/Y on the origin, lowest point on Z = 0)
- `extend_base` (`mm`: extrudes the footprint just above the bed down and unions it on; needs a closed solid)
- `repair` (drops degenerate triangles, merges coincident vertices, rebuilds through manifold with outward winding; reports plainly when holes or self-intersections remain; never invents geometry)

STL read: binary and ASCII (binary detected by exact size, so binary files whose header starts with "solid" still work). Write: binary. Plain transforms work on any STL; solid operations use `manifold-3d` (WASM, Apache-2.0, ~3 MB). Verified in Node 2026-11-28 (9 ms init); CI loads it inside the Docker image.

### 6.10 Resources and prompt
- Resources: `bambu://printers`, `bambu://printer/{id}/status`, `bambu://printer/{id}/ams`, `bambu://printer/{id}/hms`.
- Prompt: `bambu_guide` — short operating rules for the model: always preflight, never start without explicit user go-ahead, prefer GUI-sliced files, how to pick a printer.

## 7. Safety model

Preflight runs before every `print_job start` and returns a checklist:

1. Printer is online, idle/finished/failed (not busy), no print error. Fatal/serious HMS errors fail unless `ignoreHms: true`; others warn.
2. File is sliced (has `Metadata/plate_N.gcode`) and the embedded printer model matches the target printer. **Hard fail on mismatch.** Wrong-model gcode can crash the nozzle into the bed.
3. Nozzle diameter in file matches printer config.
4. Bed type in file matches the printer's configured plate (`defaults.bedType`), or warn.
5. AMS mapping resolves for every required filament; no slot claimed twice.
6. Enough filament remaining per slot, when the AMS reports it (warn only; RFID % is of a 1 kg spool, rough). Similar-but-not-exact colors warn.
7. File size under limit; filename sanitized to plain ASCII ending `.gcode.3mf`.
8. Optional: attach a fresh camera snapshot to the preview so the human can confirm the bed is clear. The server cannot know the bed is clear; the human confirms.

General:
- `confirm: true` required for: print start, stop, temperature, fan, AMS dry, RFID reread, file delete. Without it: return a preview, do nothing.
- Temperature clamps from `safety` config and per-model limits.
- Secrets redacted everywhere. Error messages never echo URLs containing credentials (the RTSPS URL embeds the access code).
- Path safety: all local paths resolve inside `workspace.dir`; reject traversal.
- Rate limit physical actions per printer (e.g. no more than one command per second) to avoid flooding MQTT.

## 8. Home Assistant adapter

- Auth: long-lived token. WebSocket for registries and states, REST for camera frames (and service calls later).
- Discovery: `config/device_registry/list` + `config/entity_registry/list` over WebSocket. Keep devices with a `bambu_lab` identifier. A printer device has identifier `["bambu_lab", <serial>]` and no `via_device_id`; AMS and external-spool devices point at it through `via_device_id`. Match by serial or explicit `haDeviceId`. Refreshed every 10 minutes and whenever a configured printer is missing.
- States: one `subscribe_entities` subscription filtered to the mapped entity ids. Reads are served from memory, so we never pull every state of a large install (the owner's has ~3,000 devices). Reconnects with backoff and re-subscribes.
- Camera: `GET /api/camera_proxy/<camera entity>` with the bearer token.

### 8.1 Entity map (verified 2026-11-27)

**Map by registry `unique_id`, never by entity id.** Entity ids are renamable and already differ between the owner's two printers (`..._enclosure_door` vs `..._door`, `..._hms_errors` vs others).

Printer entities: `unique_id = <serial>_<key>`. Keys we use:

| Key | Domain | Meaning |
|---|---|---|
| `online` | binary_sensor | Printer connected |
| `print_status` | sensor (enum) | `running`, `pause`, `prepare`, `init`, `slicing`, `finish`, `failed`, `idle`, `offline`, `unknown` |
| `stage` | sensor (enum) | Detailed stage (`printing`, `auto_bed_leveling`, `paused_filament_runout`, ~80 values) |
| `print_progress`, `current_layer`, `total_layers` | sensor | % and layers |
| `remaining_time` | sensor | **Hours** (float) |
| `start_time`, `end_time` | sensor | ISO timestamps |
| `subtask_name`, `gcode_file`, `print_type` | sensor | Job name, plate path, `cloud`/`local`/... |
| `print_weight`, `print_length` | sensor | g, m |
| `nozzle_temp`, `target_nozzle_temp`, `bed_temp`, `target_bed_temp`, `chamber_temp` | sensor | °C |
| `cooling_fan_speed` (part), `aux_fan_speed`, `chamber_fan_speed`, `heatbreak_fan_speed` | sensor | % |
| `speed_profile` | sensor (enum) | `silent`/`standard`/`sport`/`ludicrous`; attribute `modifier` = % |
| `chamber_light` | light | on/off |
| `door_open` | binary_sensor | Enclosure door |
| `nozzle_diameter`, `nozzle_type` | sensor | mm, e.g. `hardened_steel` |
| `print_bed_type` | sensor | e.g. `textured_plate` |
| `active_tray` | sensor | Name of the feeding tray; attributes include `ams_index` (255 = external), `tray_index` |
| `printable_objects`, `skipped_objects` | sensor | Count; attribute `objects` = `{ "<id>": "<name>" }` (ids for `skip_objects`) |
| `hms` | binary_sensor | On when HMS errors; attributes `Count`, then per error `<n>-Code` (`HMS_0C00_0100_0001_0004`), `<n>-Error` (text), `<n>-Wiki` (URL), `<n>-Severity` (`fatal`...). Verified 2026-11-27 |
| `print_error` | binary_sensor | Print error flag |
| `camera` | camera | Snapshot source; its attributes carry an `access_token` (redacted) |
| `camera` | switch | Camera enabled (mapped as `camera_enabled`) |
| `developer_lan_mode`, `mqtt_mode`, `mqtt_encryption`, `hybrid_mode_blocks_control` | diagnostics | Capability hints (§4) |
| `serial`, `printer_name`, `ip_address` | sensor | Contain the serial or IP: never output |

AMS entities: `unique_id = <MODEL>_<serial>_AMS_<amsSerial>_<key>`; unit number from the device name suffix `_AMS_<n>`. Keys: `tray_1`..`tray_4`, `humidity` (%), `humidity_index` (1–5), `temperature`, `active_ams`, and on heated units (AMS 2 Pro / HT) `drying` + `remaining_drying_time` (hours).

Tray attributes: `name`, `type`, `filament_id` (= `tray_info_idx`, e.g. `GFA00`), `color` (`#RRGGBBAA`), `cols`, `remain` (%; `-1` and `remain_enabled: false` when not tracked), `empty`, `active`, `nozzle_temp_min/max`, `tag_uid`, `tray_uuid` (RFID ids: never output).

External spool: its own device (model `External Spool`) with one sensor using the same tray attributes; reported as `trayIndex` 254.

The owner's hardware: printer 1 has one **AMS 2 Pro** (heated, so drying is possible); printer 2 has **two standard AMS** (trays 0–7).

### 8.2 ha-bambulab services

`bambu_lab.send_command` (gcode), `print_project_file` (file already on SD), `skip_objects`, `move_axis`, `load_filament`, `unload_filament`, `extrude_retract`, `set_filament`, `read_rfid`, `start_filament_drying` / `stop_filament_drying` (AMS 2 Pro / HT), `get_filament_data`. All physical: none are called before Phase 3, and only with confirm gating.

## 9. Transports and deployment

- `MCP_TRANSPORT=stdio` (default) or `streamable-http`.
- HTTP mode: bind address, port, path configurable (`http:` in the YAML; `MCP_HTTP_HOST` / `MCP_HTTP_PORT` / `MCP_HTTP_TOKEN` override). Require a bearer token (`MCP_HTTP_TOKEN`) even on the LAN; the server refuses to start without one. Origin allowlist (`http.allowedOrigins`; requests with no `Origin` header, i.e. non-browser clients, pass on the token alone) and optional Host allowlist (`http.allowedHosts`) against DNS rebinding.
- HTTP is **stateless** (fresh MCP server per POST; shared state lives in the process). GET/DELETE on the MCP path return 405. Phase 7 chose pull-based events (`status events` / `wait`), so no stateful sessions are needed.
- Docker: Node slim base, non-root user, `/data` volume for config, workspace, templates. Slicer support as a separate optional image (`docker build --target slicer -t bambu-mcp:slicer .`) because Bambu Studio is heavy (x86-64 only). ffmpeg included in the base image for camera.
- Health endpoint `/healthz` in HTTP mode (no secrets, no printer details).
- Web UI (`src/ui/`, `ui/`), HTTP mode only, off unless `ui.enabled`. Served at `/ui/` by the same process.
  - **Auth:** sign in with the MCP bearer token. The browser gets an HttpOnly, `SameSite=Strict` cookie (`Path=/ui`, 7 days) holding an expiry signed with a key derived from the token, so it survives restarts and dies when the token changes. The cookie never works on the MCP path. Sign-in failures are capped at 10 a minute.
  - **Requests:** writes need the `x-bambu-ui: 1` header and a same-origin `Origin`; `http.allowedHosts` applies to every UI request. Strict CSP, no inline script or style, and all data is rendered with `textContent`.
  - **Status page:** printer state, job, temperatures, HMS errors and AMS trays from Home Assistant only (a polling page never opens a direct printer connection). It also shows the event log, the queue, workspace files and the last 100 info+ server log lines (already redacted). The capabilities probe runs only when the user clicks.
  - **Settings page:** a fixed set of fields. Per printer: name, aliases, model, host, control, bed type, nozzle diameter, and the access code and serial (write-only). Also the HA URL and token (write-only), `slicer.enabled` and `slicer.timeoutSec`, the safety temperature limits, and `workspace.maxFileMB`. `http:` and paths are not editable, so the UI can't lock itself out.
  - **Secrets:** never written to the YAML and never sent back; the page shows only "set (secrets file / environment / yaml)" or "not set". On save, a secret goes to `secretsFile` under the variable the YAML already references (`${X1C_2_CODE:-}` → `X1C_2_CODE`). A literal or missing field is replaced with a new `${BAMBU_<ID>_ACCESS_CODE:-}` reference.
  - **Saving:** the YAML is edited with the `yaml` Document API, so comments stay. Each save is validated with the startup schema against the env the next start will see, before anything is written. Writes are atomic, the previous file is kept as `.bak`, and the secrets file is chmod 600. Changes apply on restart. "Restart now" (`ui.allowRestart`) exits cleanly and relies on the supervisor (pm2, a Docker restart policy, systemd).
  - **No physical actions:** nothing in the UI prints, heats, moves or deletes.
- `secretsFile` (top-level, optional): `KEY=value` lines (sh-sourceable; values limited to characters that need no quoting), read before `${VAR}` expansion; its values win over the environment. A missing file counts as empty.
- `bambu-mcp-bridge` (`src/bridge.ts`): stdio ↔ Streamable HTTP for clients that only launch local servers (Claude Desktop). It needs `BAMBU_MCP_URL` and `BAMBU_MCP_TOKEN_FILE` (or `BAMBU_MCP_TOKEN`), and forwards every message as-is. A request that can't reach the server gets a JSON-RPC error naming the host. The token is redacted from its logs.

## 10. Proposed source layout

```
src/
  index.ts                 # entry; picks transport
  config/                  # zod schema, env expansion, loader
  registry/                # PrinterRegistry, alias resolution, auto-pick
  capabilities/            # probe + cache
  ha/                      # HA REST/WS client, entity mapper, status normalizer
  bambu/                   # clean-room protocol: mqtt client, commands, ftps, camera, hms codes
    mqtt.ts
    commands.ts            # payload builders (pure functions, snapshot tested)
    ftps.ts
    camera.ts
    hms.ts                 # HMS code -> human text table
    models.ts              # per-model quirks and limits
  threemf/                 # parse plates, objects, filaments, md5, model id
  ams/                     # inventory normalize, matcher
  events/                  # print event log from HA state (status events / wait)
  print/                   # job planning, start, queue
  slice/                   # optional bambu studio cli wrapper, profile flattener, templates
  mesh/                    # stl io + manifold ops
  tools/                   # one file per MCP tool, thin; call into modules above
  ui/                      # web UI routes (auth, status/settings API); static files in /ui
  safety/                  # preflight, confirm gating, redaction, path guard
test/
  fixtures/                # sample 3mf metadata, mqtt push payloads, HA states
```

## 11. Testing

- Unit: payload builders, 3MF parsing, AMS matcher, alias resolution, preflight rules, redaction. Fixture-driven.
- Fake printer: a local MQTT broker + FTPS stub that records commands, for end-to-end tool tests without hardware.
- Live (opt-in, read-only): capability probe, HA entity mapping, status, AMS inventory, camera snapshot, file list.
- Live actions (opt-in, `BAMBU_LIVE_ACTIONS=1`, still confirm with the owner): light toggle, then pause/resume on a sacrificial print, then a small calibration print.
