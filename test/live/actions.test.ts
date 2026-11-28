/**
 * PHYSICAL live test: toggles the chamber light on ONE printer and puts it back.
 * Runs only with BAMBU_LIVE_ACTIONS=1 and BAMBU_LIVE_PRINTER=<id>, and only
 * after the owner has said yes in that session (CLAUDE.md rule 2).
 *   BAMBU_LIVE_ACTIONS=1 BAMBU_LIVE_PRINTER=x1c-1 npm run test:live -- actions
 */
import { afterAll, describe, expect, it } from "vitest";
import { DirectPool } from "../../src/bambu/pool.js";
import { loadConfig } from "../../src/config/load.js";
import { execute, plan } from "../../src/control/control.js";
import { RateLimiter } from "../../src/control/rate.js";
import { HaClient } from "../../src/ha/client.js";
import { Logger } from "../../src/log.js";
import { PrinterService } from "../../src/printers/service.js";
import { PrinterRegistry } from "../../src/registry/registry.js";

const enabled = process.env.BAMBU_LIVE_ACTIONS === "1" && !!process.env.BAMBU_LIVE_PRINTER;

describe.skipIf(!enabled)("live action: chamber light toggle", async () => {
  const { config, redactor } = await loadConfig();
  const log = new Logger(redactor, "info");
  const ha = config.homeAssistant
    ? new HaClient({ ...config.homeAssistant, printers: config.printers, log, redactor })
    : undefined;
  const pool = new DirectPool({ idleTimeoutSec: 5, persistent: false });
  const registry = new PrinterRegistry(config.printers);
  const service = new PrinterService(registry, ha, redactor, false, { pool });
  const deps = { config, service, limiter: new RateLimiter(1000), log, redactor };
  const p = registry.get(process.env.BAMBU_LIVE_PRINTER ?? "");

  afterAll(async () => {
    ha?.close();
    await pool.closeAll();
  });

  it("toggles the light, sees it change, and restores it", async () => {
    const before = (await service.status(p)).light;
    expect(before === "on" || before === "off").toBe(true);
    const flipped = before === "on" ? "off" : "on";

    const pl = await plan(deps, p, { action: "light", mode: flipped });
    expect(pl.blocked).toBeUndefined();
    console.info("route:", pl.routeDetail, pl.warnings); // eslint-disable-line no-console
    expect((await execute(deps, p, pl)).done).toBe(true);

    let seen: string | null = null;
    for (let i = 0; i < 10 && seen !== flipped; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      seen = (await service.status(p)).light;
    }
    // Restore before asserting, so a failure never leaves the light changed.
    await execute(deps, p, await plan(deps, p, { action: "light", mode: before as "on" | "off" }));
    expect(seen, "the printer's light did not change").toBe(flipped);
  }, 60000);
});
