import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/load.js";
import type { AppContext } from "../../src/context.js";
import { Logger } from "../../src/log.js";
import { RateLimiter } from "../../src/control/rate.js";
import { PrinterService } from "../../src/printers/service.js";
import { PrinterRegistry } from "../../src/registry/registry.js";
import { buildHttpApp } from "../../src/transport/http.js";
import { FIXTURE_ENV, FIXTURE_YAML } from "../fixtures/config.js";

const TOKEN = FIXTURE_ENV.MCP_HTTP_TOKEN;
let server: Server;
let base: string;
const logLines: string[] = [];

beforeAll(async () => {
  const { config, redactor } = parseConfig(
    FIXTURE_YAML.replace("http:\n", "http:\n  allowedOrigins: [http://ok.example]\n"),
    FIXTURE_ENV,
  );
  const registry = new PrinterRegistry(config.printers);
  const ctx: AppContext = {
    config,
    registry,
    ha: undefined,
    printers: new PrinterService(registry, undefined, redactor),
    limiter: new RateLimiter(0),
    redactor,
    log: new Logger(redactor, "debug", (l) => logLines.push(l)),
    version: "test",
  };
  server = await new Promise<Server>((resolve) => {
    const s = buildHttpApp(ctx).listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

const rpc = (headers: Record<string, string>) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

describe("HTTP transport", () => {
  it("serves /healthz without auth and without printer details", async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ status: "ok", version: "test" });
  });

  it("rejects requests without a token", async () => {
    const res = await rpc({});
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("rejects a wrong token", async () => {
    expect((await rpc({ authorization: "Bearer nope" })).status).toBe(401);
  });

  it("rejects origins not on the allowlist, even with a token", async () => {
    const res = await rpc({ authorization: `Bearer ${TOKEN}`, origin: "http://evil.example" });
    expect(res.status).toBe(403);
  });

  it("returns 405 for GET on the MCP path", async () => {
    const res = await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(405);
  });

  it("speaks MCP with a valid token and returns no secrets", async () => {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${TOKEN}`, origin: "http://ok.example" } },
      }),
    );
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "ams",
      "camera",
      "control",
      "files",
      "mesh",
      "print_job",
      "printers",
      "status",
    ]);

    // No HA configured in this test: tools degrade with a clear reason and fix.
    const result = await client.callTool({ name: "printers", arguments: { action: "list" } });
    const text = JSON.stringify(result);
    expect(text).toContain("x1c-main");
    expect(text).toContain("Home Assistant is not configured");
    expect(text).toContain("Fix:");
    for (const secret of Object.values(FIXTURE_ENV)) expect(text).not.toContain(secret);
    await client.close();
  });

  it("never writes secrets to the log", () => {
    const all = logLines.join("\n");
    for (const secret of Object.values(FIXTURE_ENV)) expect(all).not.toContain(secret);
  });
});
