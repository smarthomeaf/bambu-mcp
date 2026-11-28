import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseConfig } from "../../src/config/load.js";
import { FIXTURE_ENV, FIXTURE_YAML } from "../fixtures/config.js";

const errorOf = (fn: () => unknown): ConfigError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ConfigError) return e;
    throw e;
  }
  throw new Error("expected ConfigError");
};

describe("parseConfig", () => {
  it("parses the fixture and applies defaults", () => {
    const { config } = parseConfig(FIXTURE_YAML, FIXTURE_ENV);
    expect(config.printers).toHaveLength(2);
    expect(config.printers[0]).toMatchObject({ control: "auto", haDeviceId: "auto" });
    expect(config.printers[1]?.host).toBeUndefined();
    expect(config.safety).toEqual({ maxNozzleC: 300, maxBedC: 110, requireConfirm: true });
    expect(config.http).toMatchObject({ host: "127.0.0.1", port: 3000, path: "/mcp" });
  });

  it("treats ${VAR:-} as not set", () => {
    const { config } = parseConfig(FIXTURE_YAML, { ...FIXTURE_ENV, X1C_TWO_CODE: "" });
    expect(config.printers[1]?.accessCode).toBeUndefined();
  });

  it("lists missing env vars without leaking set ones", () => {
    const err = errorOf(() => parseConfig(FIXTURE_YAML, { ...FIXTURE_ENV, HA_TOKEN: undefined }));
    expect(err.message).toContain("HA_TOKEN (used at homeAssistant.token)");
    expect(err.message).not.toContain(FIXTURE_ENV.X1C_MAIN_CODE);
  });

  it("reports schema problems with paths", () => {
    const bad = FIXTURE_YAML.replace("model: x1c", "model: x9000");
    const err = errorOf(() => parseConfig(bad, FIXTURE_ENV));
    expect(err.message).toMatch(/printers\[0\]\.model/);
  });

  it("rejects duplicate aliases across printers", () => {
    const bad = FIXTURE_YAML.replace("aliases: [right]", "aliases: [MAIN]");
    expect(errorOf(() => parseConfig(bad, FIXTURE_ENV)).message).toContain(
      '"main" is used by both',
    );
  });

  it("rejects reserved names", () => {
    const bad = FIXTURE_YAML.replace("aliases: [right]", "aliases: [auto]");
    expect(errorOf(() => parseConfig(bad, FIXTURE_ENV)).message).toContain("reserved");
  });

  it("does not echo YAML content on parse errors", () => {
    const err = errorOf(() => parseConfig("token: [12345678", FIXTURE_ENV));
    expect(err.message).not.toContain("12345678");
  });

  it("lets MCP_HTTP_* env override the YAML", () => {
    const { config } = parseConfig(FIXTURE_YAML, {
      ...FIXTURE_ENV,
      MCP_HTTP_HOST: "0.0.0.0",
      MCP_HTTP_PORT: "8080",
    });
    expect(config.http).toMatchObject({ host: "0.0.0.0", port: 8080 });
  });

  it("registers every secret with the redactor", () => {
    const { redactor } = parseConfig(FIXTURE_YAML, FIXTURE_ENV);
    const text = Object.values(FIXTURE_ENV).join(" ");
    for (const v of Object.values(FIXTURE_ENV)) expect(redactor.redact(text)).not.toContain(v);
  });
});

describe("loadConfig", () => {
  it("gives a helpful message when the file is missing", async () => {
    await expect(loadConfig({}, "/nonexistent/bambu-mcp.yaml")).rejects.toThrow(/example\.yaml/);
  });

  it("resolves workspace paths next to the config file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "bambu-cfg-"));
    const file = path.join(dir, "bambu-mcp.yaml");
    await writeFile(file, FIXTURE_YAML);
    const { config } = await loadConfig(FIXTURE_ENV, file);
    expect(config.workspace.dir).toBe(path.join(dir, "workspace"));
  });
});
