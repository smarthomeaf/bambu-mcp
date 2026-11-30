#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { ConfigError, loadConfig } from "./config/load.js";
import type { AppContext } from "./context.js";
import { DirectPool } from "./bambu/pool.js";
import { RateLimiter } from "./control/rate.js";
import { HaClient } from "./ha/client.js";
import { Logger } from "./log.js";
import { PrinterService } from "./printers/service.js";
import { PrinterRegistry } from "./registry/registry.js";
import { Redactor, safeErrorMessage } from "./safety/redact.js";
import { startHttp } from "./transport/http.js";
import { startStdio } from "./transport/stdio.js";
import { Slicer } from "./slice/slice.js";
import { EventTracker } from "./events/tracker.js";

const TRANSPORTS = ["stdio", "streamable-http"] as const;
type Transport = (typeof TRANSPORTS)[number];

async function main(): Promise<void> {
  let redactor = new Redactor();
  const log = new Logger(redactor);

  const transport = (process.env.MCP_TRANSPORT || "stdio") as Transport;
  if (!TRANSPORTS.includes(transport)) {
    fail(log, `MCP_TRANSPORT must be one of: ${TRANSPORTS.join(", ")} (got "${transport}")`);
  }

  try {
    const loaded = await loadConfig();
    redactor = loaded.redactor;
    log.setRedactor(redactor);

    const { config } = loaded;
    if (transport === "streamable-http" && !config.http.token) {
      fail(
        log,
        "HTTP transport needs a bearer token. Set MCP_HTTP_TOKEN (or http.token in the config).",
      );
    }
    await mkdir(config.workspace.dir, { recursive: true });

    const registry = new PrinterRegistry(config.printers);
    const pool = new DirectPool(config.direct);
    const ha = config.homeAssistant
      ? new HaClient({ ...config.homeAssistant, printers: config.printers, log, redactor })
      : undefined;
    const slicer = config.slicer.enabled ? new Slicer(config, log) : undefined;
    const ctx: AppContext = {
      config,
      registry,
      redactor,
      log,
      version: readVersion(),
      ha,
      printers: new PrinterService(registry, ha, redactor, slicer ? () => slicer.check() : false, {
        pool,
      }),
      limiter: new RateLimiter(1000),
      slicer,
      configPath: loaded.path,
      secretsPath: loaded.secretsPath,
    };
    if (ha) {
      // HA-only reads: the tracker must never open a direct printer connection.
      const service = ctx.printers;
      const events = new EventTracker(registry, { status: (p) => service.haStatus(p) }, log);
      ha.onUpdate(() => events.notify());
      ctx.events = events;
    }
    if (!ha)
      log.warn(
        "homeAssistant is not configured; status tools will say so until Phase 2 adds direct status",
      );
    // Warm up discovery in the background; tools retry on demand if this fails.
    ha?.ready().catch((err: unknown) =>
      log.warn("Home Assistant not ready yet", { error: safeErrorMessage(err, redactor) }),
    );
    log.info("config loaded", { path: loaded.path, printers: config.printers.map((p) => p.id) });

    const stopTransport = transport === "stdio" ? await startStdio(ctx) : await startHttp(ctx);
    const stop = async () => {
      ha?.close();
      await pool.closeAll();
      await stopTransport();
    };

    let stopping = false;
    const shutdown = (signal: string) => {
      if (stopping) return;
      stopping = true;
      log.info(`received ${signal}, shutting down`);
      void stop().finally(() => process.exit(0));
    };
    // Web UI restart: exit cleanly and let pm2 / Docker / systemd start us again.
    ctx.restart = () => shutdown("restart request from the web UI");
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  } catch (err) {
    fail(log, err instanceof ConfigError ? err.message : safeErrorMessage(err, redactor));
  }

  // A bug in one tool call must never take the server down.
  process.on("unhandledRejection", (reason) => {
    log.error("unhandled rejection", { error: safeErrorMessage(reason, redactor) });
  });
}

function fail(log: Logger, message: string): never {
  log.error(message);
  process.exit(1);
}

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

void main();
