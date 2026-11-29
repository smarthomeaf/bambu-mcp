# TASKS

Work top to bottom. Each phase should end with something usable. Ask the owner before any step that touches real hardware beyond reading.

## Phase 0: Scaffold
- [x] Init TS project (strict), eslint, prettier, vitest
- [x] MCP server skeleton with stdio and Streamable HTTP transports (`MCP_TRANSPORT`)
- [x] Bearer token auth + origin allowlist for HTTP mode; `/healthz`
- [x] Config loader: YAML + `${ENV}` expansion, zod validation, clear startup errors
- [x] Redaction utility (access codes, tokens, serials, RTSPS URLs) wired into logger and error formatting
- [x] Path guard for workspace
- [x] Dockerfile (non-root, `/data` volume, ffmpeg included) — built in CI; no Docker on the Mac

## Phase 1: Read-only, via Home Assistant
- [x] HA client (REST + WebSocket): registries + filtered `subscribe_entities`, reconnect, camera_proxy
- [x] Discover ha-bambulab devices/entities; match to configured printers by serial
- [x] **VERIFY** and document the entity map in `docs/SPEC.md` §8 (use the owner's live HA).
- [x] Status normalizer -> common `PrinterStatus` type
- [x] Tools: `printers` (list, capabilities), `status` (brief/full), `camera` (HA source), `ams inventory`
- [x] Resources: `bambu://printers`, `bambu://printer/{id}/status|ams|hms`
- [x] HMS codes: decode, severity, wiki link; descriptions come from ha-bambulab (no local copy of Bambu's table, see PROTOCOL.md)
- [x] `bambu_guide` prompt
- [x] Live read-only test against both X1Cs (`test/live/ha.test.ts`, 9/9 on 2026-11-27)

**Milestone:** "How are my prints doing?" works across both printers with zero direct printer connections.

## Phase 2: Capability probe + direct LAN (read)
- [x] Clean-room MQTT client: connect, subscribe, pushall, merged state, settle retry, short-lived connection policy, per-printer serialization
- [x] Capability probe (`lanReachable`, `lanAuth`, `ftps`, `camera`) — on demand, cached 5 min, read-only
- [x] **VERIFY** a reliable `lanControl` (Developer Mode) detection method; document it — ha-bambulab's `developer_lan_mode` sensor (SPEC §4); direct probe still needed without HA
- [x] Direct status fallback when HA is down (status + AMS)
- [x] Direct RTSPS camera fallback (ffmpeg), URL never logged
- [x] `files list` via FTPS
- [ ] Live read-only probe against both X1Cs (needs the access codes)

**Milestone:** capability report clearly shows what each printer allows today.

## Phase 3: Control
- [x] Command payload builders (pure, snapshot tested) per model (`src/bambu/commands.ts`, `models.ts`)
- [x] Routing: HA control first where it works, direct second, per SPEC §3.1 / §6.3
- [x] `control` tool: pause, resume, stop, light, speed, temperature, fan, clear_errors, skip_objects
- [x] Confirm gating + previews; safety clamps; per-printer rate limit; audit log
- [x] Fake MQTT printer for end-to-end tests (acks, rejects, silent) + fake HA service calls
- [x] Live test (with the owner's OK): light toggle only — passed 2026-11-28 on printer 1 via HA, mid-print, print unaffected

## Phase 4: Print pre-sliced 3MF
- [x] 3MF parser: plates, objects, filaments, model id, nozzle, grams, time, md5 (layout verified on a real unsliced project; sliced parts VERIFY)
- [x] `print_job inspect | objects`
- [x] AMS matcher (`ams match`) with claimed-slot tracking and structured missing reasons (checked on the cassette file vs both live AMS)
- [x] Preflight (SPEC §7), including hard model/nozzle mismatch fail and optional snapshot
- [x] FTPS upload (basename after ensureDir) — session reuse still to verify live
- [x] `project_file` builder + `print_job start | upload` (direct, or HA print_project_file when Developer Mode is off)
- [x] `printer: auto` selection with explanation
- [x] `files delete | download`
- [ ] Live test (with the owner's OK): small calibration print on one X1C — needs access codes and a sliced .gcode.3mf

**Milestone:** "Print this file on whichever printer has white PLA loaded" works end to end.

## Phase 5: STL editing
- [x] STL read/write (binary + ASCII) — checked on real binary and ASCII files from Downloads
- [x] **VERIFY** `manifold-3d` WASM works in Node + Docker within size budget — Node verified (9 ms init, ~3 MB); CI loads it in the image and prints the image size
- [x] `mesh` actions: info, scale (incl. fitTo), rotate, lay_flat, center, extend_base, repair
- [x] Never overwrite input; versioned outputs

## Phase 6: CLI slicing (optional module)
- [x] Bambu Studio CLI wrapper with profile flattening (verified on 2.08.02 / macOS: without it the start gcode is lost)
- [x] Templates: list / save / inspect
- [x] Live AMS filament auto-selection for single-color slices
- [x] `slicer` Docker image variant (`--target slicer`; headless run verified in CI, 543 MB)
- [x] Clearly label multi-color as GUI-only

## Phase 7: Nice to have
- [x] HA WebSocket subscriptions for "notify when done" / failure alerts: `status events` / `status wait`, pull-based (MCP clients can't take pushes mid-chat; phone alerts stay with HA)
- [x] Timelapse download and listing: already covered by `files list dir:timelapse` / `files download` (Phase 4)
- [x] Print queue across both printers: `print_job queue_add/queue/queue_remove/queue_next`; suggests, never starts
- [ ] H2-series payload support (if the owner ever adds one); skipped, no H2 to test against
- [ ] Live check: see a real `finished` event and `wait` return during a print
- [x] Publish: MIT, public repo with personal details scrubbed from history
