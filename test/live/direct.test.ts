/**
 * Read-only direct LAN checks against the real printers (Phase 2).
 *   npm run test:live
 * Logs in over MQTT (asks for one status dump), FTPS (lists files) and checks
 * the camera port. Sends no commands. Printers without an accessCode are skipped.
 */
import { afterAll, describe, expect, it } from "vitest";
import { DirectPool } from "../../src/bambu/pool.js";
import { directAms, directStatus } from "../../src/bambu/report.js";
import { loadConfig } from "../../src/config/load.js";
import { HaClient } from "../../src/ha/client.js";
import { Logger } from "../../src/log.js";
import { PrinterService } from "../../src/printers/service.js";
import { briefAms, briefStatus } from "../../src/printers/views.js";
import { PrinterRegistry } from "../../src/registry/registry.js";

const { config, redactor } = await loadConfig();
const log = new Logger(redactor, "warn");
const ha = config.homeAssistant
  ? new HaClient({ ...config.homeAssistant, printers: config.printers, log, redactor })
  : undefined;
const pool = new DirectPool({ idleTimeoutSec: 5, persistent: false });
const service = new PrinterService(new PrinterRegistry(config.printers), ha, redactor, false, {
  pool,
});
const secrets = config.printers
  .flatMap((p) => [p.serial, p.accessCode ?? ""])
  .filter((s) => s.length >= 4);
const show = (label: string, v: unknown) => {
  const text = JSON.stringify(redactor.redactValue(v));
  for (const s of secrets) expect(text).not.toContain(s);
  console.info(label, text); // eslint-disable-line no-console
};

afterAll(async () => {
  ha?.close();
  await pool.closeAll();
});

describe("live direct LAN (read-only)", () => {
  for (const p of config.printers) {
    describe.skipIf(!p.accessCode)(p.name, () => {
      it("capability probe", async () => {
        const caps = await service.capabilities(p, true);
        show(`${p.id} caps`, caps);
        expect(caps.lanReachable.ok).toBe(true);
      });

      it("status and AMS straight from MQTT", async () => {
        // Bypass HA on purpose to check the direct normalizer against real reports.
        const target = { host: p.host ?? "", serial: p.serial, accessCode: p.accessCode ?? "" };
        if (!target.host) {
          const caps = await service.capabilities(p);
          expect(caps.lanAuth.ok, "set host or let HA provide it").toBe(true);
        }
        const { report, at } = await pool.run(
          p.id,
          await (
            service as unknown as { directTarget(x: typeof p): Promise<typeof target> }
          ).directTarget(p),
          async (m) => ({
            report: await m.snapshot(),
            at: m.lastReportAt,
          }),
        );
        const s = directStatus(p, report, at);
        show(`${p.id} direct status`, briefStatus(s));
        show(`${p.id} direct ams`, briefAms(directAms(p, report)));
        expect(s.state).not.toBe("unknown");
      });

      it("SD card listing", async () => {
        const groups = await service.files(p);
        show(
          `${p.id} files`,
          Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length])),
        );
        expect(Object.keys(groups)).toContain("root");
      });
    });
  }
});
