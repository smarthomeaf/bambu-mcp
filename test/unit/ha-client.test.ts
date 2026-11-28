import { describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/load.js";
import { HaClient } from "../../src/ha/client.js";
import { HaSocket } from "../../src/ha/ws.js";
import { Logger } from "../../src/log.js";
import { PrinterService } from "../../src/printers/service.js";
import { PrinterRegistry } from "../../src/registry/registry.js";
import { fakeWebSocket } from "../fixtures/fake-ha.js";
import { CONFIG_ENV, CONFIG_YAML } from "../fixtures/ha.js";

const { config, redactor } = parseConfig(CONFIG_YAML, CONFIG_ENV);
const logs: string[] = [];
const log = new Logger(redactor, "debug", (l) => logs.push(l));

function setup(opts: { rejectAuth?: boolean; fetchImpl?: typeof fetch } = {}) {
  const fake = fakeWebSocket({ token: CONFIG_ENV.HA_TOKEN, rejectAuth: opts.rejectAuth });
  const socket = new HaSocket({
    url: "http://ha.test:8123",
    token: CONFIG_ENV.HA_TOKEN,
    WebSocketImpl: fake.Impl,
    requestTimeoutMs: 500,
  });
  const ha = new HaClient({
    url: "http://ha.test:8123",
    token: CONFIG_ENV.HA_TOKEN,
    printers: config.printers,
    log,
    redactor,
    socket,
    fetchImpl: opts.fetchImpl,
  });
  const registry = new PrinterRegistry(config.printers);
  return { fake, ha, service: new PrinterService(registry, ha, redactor), registry };
}

describe("HaSocket", () => {
  it("connects to /api/websocket and authenticates", async () => {
    const { fake, ha } = setup();
    await ha.ready();
    expect(fake.sockets[0]!.url).toBe("ws://ha.test:8123/api/websocket");
    expect(fake.sent[0]).toEqual({ type: "auth", access_token: CONFIG_ENV.HA_TOKEN });
    ha.close();
  });

  it("explains a rejected token without echoing it", async () => {
    const { service, registry } = setup({ rejectAuth: true });
    const err = await service
      .status(registry.get("main"))
      .catch((e: Error & { fix?: string }) => e);
    expect(String(err)).toContain("rejected the access token");
    expect(String(err)).not.toContain(CONFIG_ENV.HA_TOKEN);
    expect((err as { fix?: string }).fix).toContain("long-lived access token");
  });
});

describe("HaClient + PrinterService", () => {
  it("subscribes only to ha-bambulab entities and serves status from memory", async () => {
    const { fake, service, registry, ha } = setup();
    const s = await service.status(registry.get("two"));
    expect(s).toMatchObject({ state: "printing", job: { progressPct: 63 } });
    const sub = fake.sent.find((m) => m.type === "subscribe_entities") as { entity_ids: string[] };
    expect(sub.entity_ids.every((id) => id.includes("printer_"))).toBe(true);

    // A pushed change is reflected on the next read without a new request.
    const before = fake.sent.length;
    fake.sockets[0]!.change("sensor.printer_b_print_progress", { s: "64", lu: 1795000000 });
    expect((await service.status(registry.get("two"))).job.progressPct).toBe(64);
    expect(fake.sent.length).toBe(before);
    ha.close();
  });

  it("says plainly when a configured printer isn't in HA", async () => {
    const { service, registry, ha } = setup();
    await expect(service.status(registry.get("ghost"))).rejects.toThrow(/isn't in Home Assistant/);
    ha.close();
  });

  it("reports capabilities, including Developer Mode off with the fix", async () => {
    const { service, registry, ha } = setup();
    const caps = await service.capabilities(registry.get("main"));
    expect(caps.haStatus.ok).toBe(true);
    expect(caps.haCamera.ok).toBe(true);
    expect(caps.lanControl).toMatchObject({
      ok: false,
      fix: expect.stringContaining("Developer Mode"),
    });
    expect(caps.lanReachable.ok).toBeNull();
    const capsB = await service.capabilities(registry.get("two"));
    expect(capsB.haCamera.ok).toBe(false);
    ha.close();
  });

  it("fetches camera frames through camera_proxy with the token", async () => {
    let seen: { url: string; auth: string | null } | undefined;
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      seen = { url: String(url), auth: new Headers(init.headers).get("authorization") };
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        headers: { "content-type": "image/jpeg" },
      });
    }) as unknown as typeof fetch;
    const { service, registry, ha } = setup({ fetchImpl });
    const shot = await service.snapshot(registry.get("main"));
    expect(shot.mimeType).toBe("image/jpeg");
    expect(seen?.url).toBe("http://ha.test:8123/api/camera_proxy/camera.printer_a_camera");
    expect(seen?.auth).toBe(`Bearer ${CONFIG_ENV.HA_TOKEN}`);
    // Printer B's camera is unavailable: clear message and a fix.
    await expect(service.snapshot(registry.get("two"))).rejects.toMatchObject({
      fix: expect.stringContaining("LAN liveview"),
    });
    ha.close();
  });

  it("never logs the token or a serial", async () => {
    const { service, registry, ha } = setup();
    await service.status(registry.get("main"));
    ha.close();
    const all = logs.join("\n");
    for (const v of Object.values(CONFIG_ENV)) expect(all).not.toContain(v);
  });
});
