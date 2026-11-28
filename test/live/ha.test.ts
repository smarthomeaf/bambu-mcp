/**
 * Read-only checks against the real Home Assistant + printers.
 *   BAMBU_MCP_CONFIG=./bambu-mcp.yaml npm run test:live
 * Opens no connection to the printers themselves and sends no commands.
 */
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/load.js";
import { HaClient } from "../../src/ha/client.js";
import { Logger } from "../../src/log.js";
import { briefAms, briefStatus } from "../../src/printers/views.js";
import { PrinterService } from "../../src/printers/service.js";
import { PrinterRegistry } from "../../src/registry/registry.js";

const { config, redactor } = await loadConfig();
if (!config.homeAssistant) throw new Error("Live tests need homeAssistant in the config");
const log = new Logger(redactor, "warn");
const ha = new HaClient({ ...config.homeAssistant, printers: config.printers, log, redactor });
const service = new PrinterService(new PrinterRegistry(config.printers), ha, redactor);
const secrets = [
  config.homeAssistant.token,
  ...config.printers.flatMap((p) => [p.serial, p.accessCode ?? ""]),
].filter((s) => s.length >= 4);
const noSecrets = (v: unknown) => {
  const text = JSON.stringify(redactor.redactValue(v));
  for (const s of secrets) expect(text).not.toContain(s);
  return text;
};

afterAll(() => ha.close());

describe("live Home Assistant (read-only)", () => {
  it("discovers every configured printer", async () => {
    const d = await ha.ready();
    expect(d.unmatched).toEqual([]);
  });

  for (const p of config.printers) {
    describe(p.name, () => {
      it("status normalizes with real data", async () => {
        const s = await service.status(p);
        expect(s.online).toBe(true);
        expect(s.state).not.toBe("unknown");
        expect(s.nozzle.diameter).toBeGreaterThan(0);
        console.info(p.id, noSecrets(briefStatus(s))); // eslint-disable-line no-console
      });

      it("AMS inventory normalizes", async () => {
        const inv = await service.ams(p);
        expect(inv.trays.length).toBeGreaterThan(0);
        console.info(p.id, noSecrets(briefAms(inv))); // eslint-disable-line no-console
      });

      it("capabilities report", async () => {
        console.info(p.id, noSecrets(await service.capabilities(p))); // eslint-disable-line no-console
      });

      it("camera snapshot via HA (skipped if the camera is unavailable)", async () => {
        const shot = await service.snapshot(p).catch((e: Error) => e);
        if (shot instanceof Error) {
          console.info(p.id, "camera:", redactor.redact(shot.message)); // eslint-disable-line no-console
          return;
        }
        expect(shot.data.length).toBeGreaterThan(1000);
        expect(shot.mimeType).toMatch(/^image\//);
      });
    });
  }
});
