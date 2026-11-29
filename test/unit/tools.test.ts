import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/load.js";
import type { AppContext } from "../../src/context.js";
import { HaClient } from "../../src/ha/client.js";
import { HaSocket } from "../../src/ha/ws.js";
import { Logger } from "../../src/log.js";
import { RateLimiter } from "../../src/control/rate.js";
import { PrinterService } from "../../src/printers/service.js";
import { PrinterRegistry } from "../../src/registry/registry.js";
import { Slicer } from "../../src/slice/slice.js";
import { createMcpServer } from "../../src/server.js";
import { fakeWebSocket } from "../fixtures/fake-ha.js";
import { CONFIG_ENV, CONFIG_YAML } from "../fixtures/ha.js";

let client: Client;
let ha: HaClient;
let workspace: string;
let fakeHa: ReturnType<typeof fakeWebSocket>;
// Anything sensitive in the fixtures: serials, tokens, RFID ids, camera token.
const SECRETS = [
  ...Object.values(CONFIG_ENV),
  "fake-camera-token",
  "1111222233334444",
  "AAAABBBBCCCCDDDD",
];

beforeAll(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "bambu-tools-"));
  const { config, redactor } = parseConfig(CONFIG_YAML, CONFIG_ENV);
  config.workspace.dir = workspace;
  const fake = fakeWebSocket({ token: CONFIG_ENV.HA_TOKEN });
  fakeHa = fake;
  const log = new Logger(redactor, "error", () => undefined);
  ha = new HaClient({
    url: "http://ha.test:8123",
    token: CONFIG_ENV.HA_TOKEN,
    printers: config.printers,
    log,
    redactor,
    socket: new HaSocket({
      url: "http://ha.test:8123",
      token: CONFIG_ENV.HA_TOKEN,
      WebSocketImpl: fake.Impl,
    }),
    fetchImpl: (async () =>
      new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
        headers: { "content-type": "image/jpeg" },
      })) as unknown as typeof fetch,
  });
  const registry = new PrinterRegistry(config.printers);
  const ctx: AppContext = {
    config,
    registry,
    redactor,
    log,
    version: "test",
    ha,
    printers: new PrinterService(registry, ha, redactor),
    limiter: new RateLimiter(0),
    slicer: new Slicer(config, log), // registered so the size budget counts it
  };
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(ctx).connect(a);
  client = new Client({ name: "t", version: "0" });
  await client.connect(b);
});

afterAll(async () => {
  await client.close();
  ha.close();
});

const call = async (name: string, args: Record<string, unknown>) => {
  const r = (await client.callTool({ name, arguments: args })) as {
    content: { type: string; text?: string; data?: string }[];
    isError?: boolean;
  };
  const raw = JSON.stringify(r);
  for (const s of SECRETS) expect(raw, `leaked ${s}`).not.toContain(s);
  return r;
};
const json = (r: { content: { text?: string }[] }) =>
  JSON.parse(r.content.find((c) => c.text)!.text!);

describe("tools over MCP (fake Home Assistant)", () => {
  it("printers list covers every printer, with per-printer errors", async () => {
    const rows = json(await call("printers", { action: "list" }));
    expect(rows.map((r: { id: string }) => r.id)).toEqual(["x1c-main", "x1c-two", "x1c-ghost"]);
    expect(rows[1]).toMatchObject({ state: "printing", progressPct: 63 });
    expect(rows[2].error).toContain("isn't in Home Assistant");
  });

  it("status brief for one printer by alias", async () => {
    const s = json(await call("status", { printer: "two" }));
    expect(s).toMatchObject({ id: "x1c-two", state: "printing", nozzle: "220/220°C" });
    expect(s.hms[0].code).toBe("0700_2000_0002_0001");
  });

  it("status full includes AMS", async () => {
    const s = json(await call("status", { printer: "main", detail: "full" }));
    expect(s.ams.trays.length).toBe(5);
    expect(s.lan.developerMode).toBe(false);
  });

  it("ams inventory shows color names and trayIndex", async () => {
    const inv = json(await call("ams", { printer: "main" }));
    expect(inv.trays[2]).toMatchObject({ trayIndex: 2, color: "white #FFFFFF", type: "PLA" });
  });

  it("camera snapshot returns an image block and can save to the workspace", async () => {
    const r = await call("camera", { printer: "main", save: true });
    expect(r.content[0]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    expect(json(r).saved).toMatch(/^snapshots\/x1c-main-.*\.jpg$/);
  });

  it("camera refuses 'all'", async () => {
    const r = await call("camera", { printer: "all" });
    expect(r.isError).toBe(true);
  });

  it("capabilities explain Developer Mode", async () => {
    const c = json(await call("printers", { action: "capabilities", printer: "main" }));
    expect(c.lanControl.fix).toContain("Developer Mode");
  });

  it("unknown printer names the known ones", async () => {
    const r = await call("status", { printer: "nope" });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("x1c-main");
  });

  it("resources and the guide prompt are listed", async () => {
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toContain("bambu://printer/x1c-two/hms");
    const hms = await client.readResource({ uri: "bambu://printer/x1c-two/hms" });
    expect(JSON.parse(String((hms.contents[0] as { text: string }).text)).hms).toHaveLength(1);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(["bambu_guide"]);
  });

  it("control previews without confirm and acts only with it", async () => {
    const preview = json(await call("control", { printer: "main", action: "light", mode: "off" }));
    expect(preview).toMatchObject({
      preview: true,
      route: "ha",
      effect: "Turn Main X1C's chamber light off",
    });
    expect(fakeHa.services).toHaveLength(0);

    const done = json(
      await call("control", { printer: "main", action: "light", mode: "off", confirm: true }),
    );
    expect(done).toMatchObject({ done: true, route: "ha" });
    expect(fakeHa.services).toHaveLength(1);
  });

  it("control explains a blocked action as an error", async () => {
    const r = await call("control", { printer: "two", action: "pause", confirm: true });
    expect(r.isError).toBe(true);
    expect(json(r).blocked.fix).toMatch(/Developer Mode|accessCode|access code/i);
    expect(fakeHa.services).toHaveLength(1); // nothing new sent
  });

  it("tool descriptions stay short (they cost tokens every turn)", async () => {
    const { tools } = await client.listTools();
    const total = tools.reduce((n, t) => n + JSON.stringify(t).length, 0);
    // Every tool definition is paid for on every turn. SPEC plans 9 tools (slice only when enabled);
    // keep the whole set under ~1,750 tokens (7,000 chars).
    expect(total).toBeLessThan(7000);
  });
});
