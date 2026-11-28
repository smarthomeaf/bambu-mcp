# CLAUDE.md

Instructions for Claude Code working in this repo.

## What this is

A self-hosted MCP server for Bambu Lab printers, built for the owner's home setup: two X1C printers, both already in Home Assistant via the ha-bambulab integration. It combines the best ideas from the existing open-source Bambu MCP servers into one clean, token-efficient, multi-printer server.

Working name: `bambu-mcp`. Rename freely.

Read these before writing code:

- `docs/SPEC.md` — architecture, tool catalog, config, safety model. The source of truth.
- `docs/PROTOCOL.md` — Bambu LAN protocol notes (MQTT, FTPS, camera, print payloads).
- `docs/PRIOR-ART.md` — what we took from each existing project and what we left behind.
- `TASKS.md` — phased build plan. Work it in order and tick items off.

## Stack

- TypeScript 6 (strict), Node 22.12+ (vitest 5 needs it; Docker image uses Node 24)
- `@modelcontextprotocol/sdk` for the server; both stdio and Streamable HTTP transports
- `mqtt` for printer MQTT, `basic-ftp` for FTPS, `zod` for tool schemas and config validation
- `vitest` for tests
- Dockerfile for the home-lab deployment

## Ground rules

1. **Clean-room implementation.** Several reference projects are GPL-2.0 or AGPL-3.0. Do not copy their code. Implement from the protocol notes in `docs/PROTOCOL.md` and the public OpenBambuAPI docs. We want to keep the license choice open (likely MIT).
2. **Safety first. These are physical machines with 300°C nozzles.**
   - Never start a print, change temperatures, move filament, or delete files during development or tests unless the owner explicitly says to in that session.
   - Integration tests against real printers are read-only by default. Anything that acts on hardware sits behind `BAMBU_LIVE_ACTIONS=1` and still asks first.
   - Every destructive or physical tool action requires `confirm: true` in the call. Without it the tool returns a preview of what it would do.
3. **Never log or return secrets.** Access codes, HA tokens, and serials stay out of logs, errors, and tool output. Redact in error messages.
4. **Few tools, rich actions.** Don't add a new MCP tool per verb. Extend the existing grouped tools with an `action` enum (see SPEC). Tool descriptions should be short and precise; they are paid for in tokens on every turn.
5. **Home Assistant is the primary status source.** Don't open a direct MQTT connection to a printer just to read status if HA has it. Direct connections are for uploads and print commands.
6. **Degrade gracefully.** If a capability isn't available (no Developer Mode, HA down, no slicer installed), the tool says so plainly and suggests the fix. It never crashes the server.

## Commands

```
npm run dev          # stdio, watch mode
npm run dev:http     # Streamable HTTP on :3000 (needs MCP_HTTP_TOKEN)
npm test             # unit tests, no hardware
npm run test:live    # read-only checks against real printers + HA (test/live/)
npm run lint         # eslint; also format:check, typecheck
npm run build
docker build -t bambu-mcp .
```

CI (`.github/workflows/ci.yml`) runs lint, format, typecheck, tests, build and a Docker build on every PR.

Config: copy `bambu-mcp.example.yaml` to `bambu-mcp.yaml` (git-ignored) or set `BAMBU_MCP_CONFIG`. Relative workspace paths resolve next to the config file.

Logging goes to **stderr only** (`src/log.ts`); stdout is the stdio MCP channel. ESLint bans `console`. Tool output goes through `jsonResult`/`errorResult` in `src/tools/result.ts`, which redact.

## Conventions

- `src/` layout is in SPEC.md. Keep protocol code (`src/bambu/`) free of MCP concerns so it's reusable.
- Config is YAML plus environment variables for secrets. Validate with zod at startup and fail with a clear message.
- Prefer small, testable modules. Protocol payload builders get unit tests with fixture snapshots.
- When you discover something about the printers or ha-bambulab that contradicts the docs, update `docs/PROTOCOL.md` or `docs/SPEC.md` in the same change. Items marked **VERIFY** in the docs are guesses until confirmed.

## Open decisions (ask the owner, don't assume)

- Where it runs: Docker on the home lab, stdio on his Mac, or both. Build both transports; ask before writing deployment docs.
- Whether the X1Cs go into LAN Only + Developer Mode. The server must work either way (see Capability gating in SPEC).
