# Prior Art: What We Took, What We Left

Reviewed November 2026. Ideas only; no code copied.

## DMontgomery40/bambu-printer-mcp (TypeScript, GPL-2.0)
The most complete and most battle-tested.

**Take:**
- AMS auto-match by RFID on `(tray_info_idx, color)`, tracking claimed slots, with a dry-run and structured "missing" reasons.
- Per-model print payload builders (X1/P1/A1 vs H2 `ams_mapping2`).
- FTPS upload fix (upload by basename after `ensureDir`) and session-reuse awareness.
- Settle-time retry for sparse first MQTT pushes.
- `confirm: true` gate on destructive actions; path traversal rejection.
- Mandatory printer model to avoid wrong-model gcode.
- Templates for reusable slice settings; profile flattening for CLI slicing.
- Camera: RTSPS for X1, TCP-6000 for A1/P1.
- Skip objects, speed modes, HMS as a resource.

**Leave:**
- 40+ tools exposed individually (heavy on tokens; their own README suggests wrapping it).
- Per-call host/serial/token args for multi-printer. We use a named registry.
- No persistent state; every status call is a fresh MQTT round trip.
- Personal one-off tools (collar charm).
- Install docs pointing at a different owner's repo and npm scope. A supply-chain smell; we publish from one place.

## synman/bambu-mcp (Python)
**Take:**
- Encrypted secrets store idea (we use env/Docker secrets, but same intent: no plaintext codes in config files).
- LAN discovery via SSDP.
- A system prompt resource carrying behavioral rules for the model (`bambu_guide`).

**Leave:**
- 85 tools. Way too many.

## schwarztim/bambu-mcp (TypeScript, MIT)
**Take:**
- Clean config shape, simple install.

**Leave:**
- Using Bambu's own X.509 app certificate to bypass firmware authorization. Fragile (revocable) and not something we want to depend on. We use Developer Mode or HA instead.
- Cloud API cookie auth.

## Cloud MCP variants (Railway-hosted, cloud API)
**Leave:** All of it. Hosting printer control on a public cloud endpoint with Bambu account credentials is the wrong trust model for a home lab.

## Malicious-looking clones
At least one repo (`offthehook-implication870/bambu-printer-mcp`) shows the pattern of a cloned project distributing a zip from its `dist` folder. Do not use or reference.

## ha-bambulab (Home Assistant integration)
Already running at the owner's house for both X1Cs.

**Take:**
- It is our primary status source. It already maintains state, handles reconnects, and exposes entities for temps, progress, AMS, HMS, and camera.
- Possibly control entities too (**VERIFY** what works without Developer Mode).

## Bambuddy (AGPL-3.0)
Referenced by DMontgomery40 for workflow priorities. Worth reading for UX ideas (printer fleet view, queueing). AGPL; ideas only.

## What's new in ours
1. Named multi-printer registry with aliases and `printer: auto` selection.
2. Hybrid HA + direct routing, minimizing MQTT clients on the printers.
3. Capability gating so it works whether or not Developer Mode is on, and tells you exactly what's missing.
4. ~9 grouped tools with `action` enums and `brief/full` detail levels.
5. Preflight checklist with a hard model/nozzle match and optional camera snapshot for "is the bed clear".
6. Manifold-based mesh ops instead of raw geometry hacks.
7. One license, one repo, clean-room.
