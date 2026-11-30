import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/load.js";
import type { AppContext } from "../../src/context.js";
import { RateLimiter } from "../../src/control/rate.js";
import { Logger } from "../../src/log.js";
import { PrinterService } from "../../src/printers/service.js";
import { PrinterRegistry } from "../../src/registry/registry.js";
import { buildHttpApp } from "../../src/transport/http.js";
import { FIXTURE_ENV, FIXTURE_YAML } from "../fixtures/config.js";

const TOKEN = FIXTURE_ENV.MCP_HTTP_TOKEN;
let server: Server;
let base: string;
let cfgPath: string;
let secPath: string;
let restarts = 0;
const logLines: string[] = [];

beforeAll(async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bambu-ui-"));
  cfgPath = path.join(dir, "bambu-mcp.yaml");
  secPath = path.join(dir, "secrets.env");
  await writeFile(
    cfgPath,
    FIXTURE_YAML.replace("http:\n", "secretsFile: ./secrets.env\nui:\n  enabled: true\nhttp:\n"),
  );
  const env = { ...FIXTURE_ENV, X1C_TWO_CODE: undefined };
  const loaded = await loadConfig(env, cfgPath);
  const { config, redactor } = loaded;
  const registry = new PrinterRegistry(config.printers);
  const log = new Logger(redactor, "info", (l) => logLines.push(l));
  const ctx: AppContext = {
    config,
    registry,
    ha: undefined,
    printers: new PrinterService(registry, undefined, redactor),
    limiter: new RateLimiter(0),
    redactor,
    log,
    version: "test",
    configPath: loaded.path,
    secretsPath: loaded.secretsPath,
    restart: () => restarts++,
  };
  // Settings are validated against process.env; give it the fixture env.
  Object.assign(process.env, FIXTURE_ENV);
  delete process.env.X1C_TWO_CODE;
  server = await new Promise<Server>((resolve) => {
    const s = buildHttpApp(ctx).listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/ui/api/${p}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-bambu-ui": "1", ...headers },
    body: JSON.stringify(body),
  });

async function login(): Promise<string> {
  const res = await post("login", { token: TOKEN });
  expect(res.status).toBe(200);
  const set = res.headers.get("set-cookie") ?? "";
  expect(set).toMatch(/HttpOnly/);
  expect(set).toMatch(/SameSite=Strict/);
  expect(set).not.toContain(TOKEN);
  return set.split(";")[0]!;
}

describe("web UI", () => {
  it("serves the page with a strict CSP and no data", async () => {
    const res = await fetch(`${base}/ui/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const html = await res.text();
    expect(html).toContain("<title>bambu-mcp</title>");
    expect((await fetch(`${base}/ui/app.js`)).headers.get("content-type")).toMatch(/javascript/);
    expect((await fetch(`${base}/ui/secrets.env`)).status).toBe(404);
  });

  it("requires sign-in for data", async () => {
    for (const p of ["session", "status", "settings", "capabilities?printer=x1c-main"]) {
      expect((await fetch(`${base}/ui/api/${p}`)).status).toBe(401);
    }
    expect((await post("settings", {})).status).toBe(401);
    expect((await post("restart", {})).status).toBe(401);
  });

  it("rejects a wrong token, and forged cookies", async () => {
    expect((await post("login", { token: "nope" })).status).toBe(401);
    const res = await fetch(`${base}/ui/api/session`, {
      headers: { cookie: "bambu_ui=99999999999.AAAA" },
    });
    expect(res.status).toBe(401);
  });

  it("needs the custom header and a same-origin Origin for writes", async () => {
    const cookie = await login();
    const noHeader = await fetch(`${base}/ui/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: "{}",
    });
    expect(noHeader.status).toBe(403);
    const evil = await post("settings", {}, { cookie, origin: "http://evil.example" });
    expect(evil.status).toBe(403);
  });

  it("shows status without HA and without secrets", async () => {
    const cookie = await login();
    const res = await fetch(`${base}/ui/api/status`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text);
    expect(body.ha).toBe(false);
    expect(body.printers).toHaveLength(2);
    expect(body.printers[0].statusError).toBeTruthy();
    for (const s of Object.values(FIXTURE_ENV)) expect(text).not.toContain(s);
  });

  it("saves an access code without ever returning or logging it", async () => {
    const cookie = await login();
    const before = (await (
      await fetch(`${base}/ui/api/settings`, { headers: { cookie } })
    ).json()) as { printers: { accessCode: { set: boolean } }[] };
    expect(before.printers[1]!.accessCode.set).toBe(false);

    const res = await post(
      "settings",
      { printers: { "x1c-two": { accessCode: "24681357" } } },
      { cookie, origin: base },
    );
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain("24681357");
    const body = JSON.parse(text);
    expect(body.changed).toEqual(["x1c-two.accessCode"]);
    expect(body.view.printers[1].accessCode).toEqual({ set: true, where: "secrets file" });
    expect(body.view.restartPending).toBe(true);
    expect(await readFile(secPath, "utf8")).toBe("X1C_TWO_CODE=24681357\n");
    expect(logLines.join("\n")).not.toContain("24681357");
    expect(await readFile(cfgPath, "utf8")).not.toContain("24681357");
  });

  it("returns validation errors as 400", async () => {
    const cookie = await login();
    const res = await post("settings", { safety: { maxNozzleC: 999 } }, { cookie });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/maxNozzleC/);
  });

  it("restarts on request", async () => {
    const cookie = await login();
    const res = await post("restart", {}, { cookie });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 400));
    expect(restarts).toBe(1);
  });

  it("leaves the MCP endpoint on bearer auth only (a UI cookie isn't enough)", async () => {
    const cookie = await login();
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });
});
