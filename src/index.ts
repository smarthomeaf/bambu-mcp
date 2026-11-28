#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { ConfigError, loadConfig } from "./config/load.js";
import type { AppContext } from "./context.js";
import { Logger } from "./log.js";
import { PrinterRegistry } from "./registry/registry.js";
import { Redactor, safeErrorMessage } from "./safety/redact.js";
import { startHttp } from "./transport/http.js";
import { startStdio } from "./transport/stdio.js";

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

    const ctx: AppContext = {
      config,
      registry: new PrinterRegistry(config.printers),
      redactor,
      log,
      version: readVersion(),
    };
    log.info("config loaded", { path: loaded.path, printers: config.printers.map((p) => p.id) });

    const stop = transport === "stdio" ? await startStdio(ctx) : await startHttp(ctx);

    let stopping = false;
    const shutdown = (signal: string) => {
      if (stopping) return;
      stopping = true;
      log.info(`received ${signal}, shutting down`);
      void stop().finally(() => process.exit(0));
    };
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
