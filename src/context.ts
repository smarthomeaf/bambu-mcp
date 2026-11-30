import type { Config } from "./config/schema.js";
import type { RateLimiter } from "./control/rate.js";
import type { HaClient } from "./ha/client.js";
import type { Logger } from "./log.js";
import type { PrinterService } from "./printers/service.js";
import type { PrinterRegistry } from "./registry/registry.js";
import type { Redactor } from "./safety/redact.js";
import type { Slicer } from "./slice/slice.js";
import type { EventTracker } from "./events/tracker.js";

/** Long-lived state shared by every MCP session. Built once at startup. */
export type AppContext = {
  config: Config;
  registry: PrinterRegistry;
  redactor: Redactor;
  log: Logger;
  version: string;
  ha: HaClient | undefined;
  printers: PrinterService;
  limiter: RateLimiter;
  /** Present only when slicer.enabled. */
  slicer?: Slicer;
  /** Present when Home Assistant is configured. */
  events?: EventTracker;
  /** Set by index.ts: where the config came from, for the web UI's settings page. */
  configPath?: string;
  secretsPath?: string;
  /** Exit so the supervisor restarts us (web UI). */
  restart?: () => void;
};
