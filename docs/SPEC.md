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
| Status, temps, progress, AMS trays, HMS | HA entities | Direct MQTT `push_all` (on-demand, then disconnect) |
| Pause / resume / stop, chamber light, speed | HA (if ha-bambulab exposes control and it works in current mode) | Direct MQTT (needs Developer Mode) |
| Upload file, start 3MF print, skip objects, AMS dry, temps, fans | Direct MQTT/FTPS (needs Developer Mode) | Not available; say why |
| Camera snapshot | HA camera entity | Direct RTSPS (needs LAN access) |

**VERIFY:** which controls ha-bambulab exposes and whether they function without Developer Mode. Check against the owner's HA instance in Phase 1 and update this table.

### 3.2 Direct connection policy

Bambu printers reportedly get unstable with several concurrent local MQTT clients (HA, Bambu Studio, us). So:

- No persistent direct MQTT connection by default. Connect on demand, do the job, keep alive briefly (`idleTimeoutSec`, default 60) while a print is being started or monitored, then disconnect.
- One connection per printer max, pooled by printer id. Serialize commands per printer.
- Config option `direct.persistent: true` for anyone running without HA.

## 4. Capability gating

Each printer has a capability set, computed at startup and refreshed every `capabilityRefreshSec` (default 300) or on demand:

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

- `lanControl` detection: **VERIFY in Phase 1.** Candidate methods: (a) a ha-bambulab sensor that reports developer/LAN mode, if one exists; (b) send a harmless state-preserving command (e.g. set chamber light to its current value) and check the report reflects acceptance; (c) config override.
- Config override per printer: `control: auto | direct | ha | readonly`.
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
  path: /opt/bambustudio/bin/bambu-studio
  flattenProfiles: true

workspace:
  dir: /data/workspace          # uploads, temp files, templates; relative paths resolve next to this file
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

### 6.3 `control`
Act on a running or idle printer. Physical changes require `confirm: true`.
- `pause`, `resume`, `stop` (stop is not resumable; say so in preview)
- `light` (`on | off | flashing`)
- `speed` (`silent | standard | sport | ludicrous`)
- `temperature` (`nozzle | bed`, °C, clamped to safety limits; refuse while printing unless `force: true`)
- `fan` (`part | aux | chamber`, 0–100)
- `clear_errors`
- `skip_objects` (object ids; get them from `print_job action:objects`)

### 6.4 `camera`
- `action: snapshot` — JPEG from HA camera entity or direct RTSPS. Returns image content block plus source. Optional `save: true` writes to workspace.

### 6.5 `ams`
- `inventory` — per tray: slot, type, color (name + hex), brand/SKU (`tray_info_idx`), remaining %, humidity, resolved slicer profile and match confidence.
- `match` — dry run: given a sliced 3MF, map required filaments to trays per printer. Reports missing with reasons: `no_loaded_match | color_mismatch | exhausted | no_sku`.
- `dry` — start/stop drying on heated AMS units (`confirm: true`). X1C with standard AMS may not support this; capability check.
- `reread_rfid` — one slot (`confirm: true`, idle only; can move filament).

### 6.6 `print_job`
The main print path. Input is a `.gcode.3mf` (GUI-sliced recommended).
- `inspect` — plates, objects with ids, filaments required, estimated time and grams, target printer model, bed type embedded in the file.
- `objects` — object ids for a plate (for `skip_objects`).
- `preflight` — run every check without printing (see §7). Returns pass/warn/fail list.
- `start` — preflight, upload via FTPS, send `project_file`. Params: `file`, `printer` (name or `auto`), `plate`, `ams: auto | [slots]`, `bedLeveling`, `flowCali`, `vibrationCali`, `timelapse`. Requires `confirm: true`. Without confirm, returns the full preview: which printer, which AMS slots, calibration flags, estimated time.
- `upload` — upload only, no print.

### 6.7 `files`
Printer SD card.
- `list` — grouped by `cache/`, `timelapse/`, root.
- `delete` — `confirm: true`; only within allowed dirs; reject `..`.
- `download` — pull a file (e.g. timelapse) into the workspace.

### 6.8 `slice` (optional module, off unless `slicer.enabled`)
- `slice` — STL or unsliced 3MF to `.gcode.3mf` via Bambu Studio CLI. Params: `template` or explicit profiles, `printer` (to get model, nozzle, and live AMS filament), `orient`, `arrange`, `copies`, `plate`.
- `templates` — list / save / inspect templates (a saved 3MF or profile JSON reused for process settings).
- Clearly label CLI slicing as best-effort: single-color reliable, multi-color should go through the GUI.

### 6.9 `mesh`
STL operations in the workspace. Never overwrites the input; writes `name.v2.stl` etc.
- `info` (bounding box, triangles, volume, manifold check)
- `scale` (uniform or per-axis, or `fitTo` mm)
- `rotate`
- `lay_flat` (largest convex-hull face down)
- `center`
- `extend_base` (mm)
- `repair` (merge vertices, fix normals)

Recommendation: use `manifold-3d` (WASM) for robust mesh ops and manifold checks rather than hand-rolled Three.js geometry. **VERIFY** it fits the Docker image size budget.

### 6.10 Resources and prompt
- Resources: `bambu://printers`, `bambu://printer/{id}/status`, `bambu://printer/{id}/ams`, `bambu://printer/{id}/hms`.
- Prompt: `bambu_guide` — short operating rules for the model: always preflight, never start without explicit user go-ahead, prefer GUI-sliced files, how to pick a printer.

## 7. Safety model

Preflight runs before every `print_job start` and returns a checklist:

1. Printer is idle and not in error; no unacknowledged HMS errors.
2. File is sliced (has `Metadata/plate_N.gcode`) and the embedded printer model matches the target printer. **Hard fail on mismatch.** Wrong-model gcode can crash the nozzle into the bed.
3. Nozzle diameter in file matches printer config.
4. Bed type in file matches the printer's configured plate, or warn.
5. AMS mapping resolves for every required filament; no slot claimed twice.
6. Enough filament remaining per slot, when the AMS reports it (warn only; RFID estimates are rough).
7. File size under limit; filename sanitized to plain ASCII ending `.gcode.3mf`.
8. Optional: attach a fresh camera snapshot to the preview so the human can confirm the bed is clear. The server cannot know the bed is clear; the human confirms.

General:
- `confirm: true` required for: print start, stop, temperature, fan, AMS dry, RFID reread, file delete. Without it: return a preview, do nothing.
- Temperature clamps from `safety` config and per-model limits.
- Secrets redacted everywhere. Error messages never echo URLs containing credentials (the RTSPS URL embeds the access code).
- Path safety: all local paths resolve inside `workspace.dir`; reject traversal.
- Rate limit physical actions per printer (e.g. no more than one command per second) to avoid flooding MQTT.

## 8. Home Assistant adapter

- Auth: long-lived token. REST for state reads and service calls; WebSocket for registry queries.
- Discovery: list devices and entities from the device/entity registries, filter `platform == "bambu_lab"`, match devices to printers by serial (in device identifiers) or explicit `haDeviceId`.
- Build an entity map per printer once at startup (refresh on demand): progress, stage, temps, targets, fans, speed, light, AMS tray entities, HMS/error entities, camera, control buttons.
- **VERIFY** exact entity naming and attributes against the owner's instance. Don't hard-code entity ids; map by translation key / unique id suffix where possible.
- Optional later: subscribe to state changes over WebSocket to support "notify me when the print finishes" style resources.

## 9. Transports and deployment

- `MCP_TRANSPORT=stdio` (default) or `streamable-http`.
- HTTP mode: bind address, port, path configurable (`http:` in the YAML; `MCP_HTTP_HOST` / `MCP_HTTP_PORT` / `MCP_HTTP_TOKEN` override). Require a bearer token (`MCP_HTTP_TOKEN`) even on the LAN; the server refuses to start without one. Origin allowlist (`http.allowedOrigins`; requests with no `Origin` header, i.e. non-browser clients, pass on the token alone) and optional Host allowlist (`http.allowedHosts`) against DNS rebinding.
- HTTP is **stateless** (fresh MCP server per POST; shared state lives in the process). GET/DELETE on the MCP path return 405. Phase 7 notifications may need stateful sessions.
- Docker: Node slim base, non-root user, `/data` volume for config, workspace, templates. Slicer support as a separate optional image tag (`bambu-mcp:slicer`) because Bambu Studio is heavy. ffmpeg included in the base image for camera.
- Health endpoint `/healthz` in HTTP mode (no secrets, no printer details).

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
  slice/                   # optional bambu studio cli wrapper, profile flattener, templates
  mesh/                    # stl io + manifold ops
  tools/                   # one file per MCP tool, thin; call into modules above
  safety/                  # preflight, confirm gating, redaction, path guard
test/
  fixtures/                # sample 3mf metadata, mqtt push payloads, HA states
```

## 11. Testing

- Unit: payload builders, 3MF parsing, AMS matcher, alias resolution, preflight rules, redaction. Fixture-driven.
- Fake printer: a local MQTT broker + FTPS stub that records commands, for end-to-end tool tests without hardware.
- Live (opt-in, read-only): capability probe, HA entity mapping, status, AMS inventory, camera snapshot, file list.
- Live actions (opt-in, `BAMBU_LIVE_ACTIONS=1`, still confirm with the owner): light toggle, then pause/resume on a sacrificial print, then a small calibration print.
