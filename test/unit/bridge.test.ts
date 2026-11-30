import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bridge, readToken } from "../../src/bridge.js";
import { parseConfig } from "../../src/config/load.js";
import type { AppContext } from "../../src/context.js";
import { RateLimiter } from "../../src/control/rate.js";
import { Logger } from "../../src/log.js";
import { PrinterService } from "../../src/printers/service.js";
import { PrinterRegistry } from "../../src/registry/registry.js";
import { Redactor } from "../../src/safety/redact.js";
import { buildHttpApp } from "../../src/transport/http.js";
import { FIXTURE_ENV, FIXTURE_YAML } from "../fixtures/config.js";

const TOKEN = FIXTURE_ENV.MCP_HTTP_TOKEN;
let server: Server;
let url: URL;

beforeAll(async () => {
  const { config, redactor } = parseConfig(FIXTURE_YAML, FIXTURE_ENV);
  const registry = new PrinterRegistry(config.printers);
  const ctx: AppContext = {
    config,
    registry,
    ha: undefined,
    printers: new PrinterService(registry, undefined, redactor),
    limiter: new RateLimiter(0),
    redactor,
    log: new Logger(redactor, "error"),
    version: "test",
  };
  server = await new Promise<Server>((resolve) => {
    const s = buildHttpApp(ctx).listen(0, "127.0.0.1", () => resolve(s));
  });
  url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

/** A client talking to the bridge the way Claude Desktop talks to stdio. */
async function viaBridge(token: string, target = url) {
  const lines: string[] = [];
  const redactor = new Redactor().add(token);
  const log = new Logger(redactor, "debug", (l) => lines.push(l));
  const [clientSide, bridgeSide] = InMemoryTransport.createLinkedPair();
  const remote = new StreamableHTTPClientTransport(target, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await bridge(bridgeSide, remote, { log, redactor, target: target.host });
  const client = new Client({ name: "t", version: "0" });
  return { client, clientSide, lines };
}

describe("bambu-mcp-bridge", () => {
  it("forwards a full MCP session to the HTTP server", async () => {
    const { client, clientSide } = await viaBridge(TOKEN);
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("status");
    const r = await client.callTool({ name: "printers", arguments: {} });
    expect(JSON.stringify(r.content)).toContain("x1c-main");
    await client.close();
  });

  it("turns an unreachable or rejecting server into an error reply, without leaking the token", async () => {
    const { client, clientSide, lines } = await viaBridge("wrong-token-1234567890");
    await expect(client.connect(clientSide)).rejects.toThrow(/unreachable/);
    expect(lines.join("\n")).not.toContain("wrong-token-1234567890");

    const dead = await viaBridge(TOKEN, new URL("http://127.0.0.1:1/mcp"));
    await expect(dead.client.connect(dead.clientSide)).rejects.toThrow(
      /127\.0\.0\.1:1 is unreachable/,
    );
  });

  it("reads the token from a file or the environment", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tok-"));
    await writeFile(path.join(dir, "t"), "  abc123\n");
    expect(readToken({ BAMBU_MCP_TOKEN_FILE: path.join(dir, "t") })).toBe("abc123");
    expect(readToken({ BAMBU_MCP_TOKEN: "xyz" })).toBe("xyz");
    expect(() => readToken({})).toThrow(/BAMBU_MCP_TOKEN/);
  });
});
