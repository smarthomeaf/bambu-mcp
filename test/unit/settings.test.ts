import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SettingsError, SettingsStore } from "../../src/config/edit.js";
import { loadConfig } from "../../src/config/load.js";
import { parseEnvFile, updateEnvFile } from "../../src/config/secrets.js";
import { FIXTURE_ENV, FIXTURE_YAML } from "../fixtures/config.js";

describe("secrets file", () => {
  it("parses KEY=value lines, comments, export and quotes", () => {
    expect(parseEnvFile("# c\nA=1\nexport B='two'\nC=\"3\"\n\nD=4 # trailing\nbad line\n")).toEqual(
      { A: "1", B: "two", C: "3", D: "4" },
    );
  });

  it("updates in place, removes, appends and keeps comments", () => {
    const out = updateEnvFile("# keep\nA=1\nB=2\nA=dup\n", { A: "9", B: null, C: "3" });
    expect(out).toBe("# keep\nA=9\nC=3\n");
  });

  it("rejects values that would be unsafe to source", () => {
    for (const v of ["a b", "a'b", "$(x)", "a;b", "`x`", 'a"b']) {
      expect(() => updateEnvFile("", { A: v })).toThrow(/aren't allowed/);
    }
  });
});

const YAML =
  "# my config\n" +
  FIXTURE_YAML.replace("http:\n", "secretsFile: ./secrets.env\nhttp:\n") +
  "slicer:\n  enabled: false # off for now\n";

async function setup(secrets = "") {
  const dir = await mkdtemp(path.join(tmpdir(), "bambu-settings-"));
  const cfg = path.join(dir, "bambu-mcp.yaml");
  const sec = path.join(dir, "secrets.env");
  await writeFile(cfg, YAML, { mode: 0o600 });
  if (secrets) await writeFile(sec, secrets, { mode: 0o600 });
  // X1C_TWO_CODE is not in the environment: printer two has no access code.
  const env = { ...FIXTURE_ENV, X1C_TWO_CODE: undefined };
  const store = new SettingsStore(cfg, sec, env);
  await store.init();
  return { dir, cfg, sec, env, store };
}

describe("SettingsStore", () => {
  it("shows settings and secret state without secret values", async () => {
    const { store } = await setup();
    const v = await store.view();
    const two = v.printers.find((p) => p.id === "x1c-two")!;
    expect(two.accessCode).toEqual({ set: false, where: null });
    expect(v.printers[0]!.accessCode).toEqual({ set: true, where: "environment" });
    expect(v.restartPending).toBe(false);
    const json = JSON.stringify(v);
    for (const s of Object.values(FIXTURE_ENV)) expect(json).not.toContain(s);
  });

  it("writes an access code to the secrets file and keeps the YAML reference", async () => {
    const { store, cfg, sec, env } = await setup("OTHER=keep\n");
    const before = await readFile(cfg, "utf8");
    const r = await store.save({ printers: { "x1c-two": { accessCode: "11223344" } } });
    expect(r.changed).toEqual(["x1c-two.accessCode"]);
    expect(await readFile(sec, "utf8")).toBe("OTHER=keep\nX1C_TWO_CODE=11223344\n");
    expect(await readFile(cfg, "utf8")).toBe(before); // already a ${X1C_TWO_CODE:-} reference
    expect((await stat(sec)).mode & 0o777).toBe(0o600);
    const v = await store.view();
    expect(v.printers[1]!.accessCode).toEqual({ set: true, where: "secrets file" });
    expect(v.restartPending).toBe(true);
    // The next start sees it.
    const loaded = await loadConfig(env, cfg);
    expect(loaded.config.printers[1]!.accessCode).toBe("11223344");
  });

  it("moves a literal secret out of the YAML into a new variable", async () => {
    const { store, cfg, sec } = await setup();
    const yaml = (await readFile(cfg, "utf8")).replace("${X1C_MAIN_CODE}", '"99990000"');
    await writeFile(cfg, yaml);
    expect((await store.view()).printers[0]!.accessCode.where).toBe("yaml");
    await store.save({ printers: { "x1c-main": { accessCode: "55556666" } } });
    const after = await readFile(cfg, "utf8");
    expect(after).not.toContain("99990000");
    expect(after).toMatch(/accessCode: "?\$\{BAMBU_X1C_MAIN_ACCESS_CODE:-\}"?\n/);
    expect(await readFile(sec, "utf8")).toBe("BAMBU_X1C_MAIN_ACCESS_CODE=55556666\n");
  });

  it("edits plain fields, keeps comments, and backs up the old file", async () => {
    const { store, cfg } = await setup();
    const r = await store.save({
      printers: {
        "x1c-two": { name: "Printer Two", aliases: ["two", "right"], host: "192.0.2.22" },
      },
      slicer: { enabled: true },
      safety: { maxNozzleC: 280 },
    });
    expect(r.changed).toEqual([
      "x1c-two.name",
      "x1c-two.aliases",
      "x1c-two.host",
      "slicer.enabled",
      "safety.maxNozzleC",
    ]);
    const after = await readFile(cfg, "utf8");
    expect(after).toContain("# my config");
    expect(after).toContain("# off for now");
    expect(after).toContain("name: Printer Two");
    expect(after).toContain("host: 192.0.2.22");
    expect(after).toContain("aliases: [two, right]"); // flow style kept
    expect(after).toMatch(/safety:\s+maxNozzleC: 280/);
    expect(await readFile(cfg + ".bak", "utf8")).toBe(YAML);
    const v = await store.view();
    expect(v.slicer.enabled).toBe(true);
    expect(v.printers[1]!.aliases).toEqual(["two", "right"]);
  });

  it("clears a host with null and reports no change for equal values", async () => {
    const { store, cfg } = await setup();
    expect((await store.save({ printers: { "x1c-main": { name: "Main X1C" } } })).changed).toEqual(
      [],
    );
    await store.save({ printers: { "x1c-main": { host: null } } });
    expect(await readFile(cfg, "utf8")).not.toContain("192.0.2.10");
  });

  it("refuses a save that wouldn't pass startup validation and writes nothing", async () => {
    const { store, cfg } = await setup();
    await expect(
      store.save({ printers: { "x1c-two": { aliases: ["main"] } } }), // clashes with x1c-main
    ).rejects.toThrow(SettingsError);
    expect(await readFile(cfg, "utf8")).toBe(YAML);
  });

  it("rejects unknown fields, unknown printers and unsafe secrets", async () => {
    const { store } = await setup();
    await expect(store.save({ http: { token: "x" } })).rejects.toThrow(SettingsError);
    await expect(store.save({ printers: { nope: { name: "x" } } })).rejects.toThrow(/No printer/);
    await expect(store.save({ printers: { "x1c-two": { accessCode: "a b" } } })).rejects.toThrow(
      SettingsError,
    );
  });

  it("needs secretsFile to save secrets", async () => {
    const { cfg, env } = await setup();
    const store = new SettingsStore(cfg, undefined, env);
    await expect(
      store.save({ printers: { "x1c-two": { accessCode: "11223344" } } }),
    ).rejects.toThrow(/secretsFile/);
  });

  it("removes an access code with null", async () => {
    const { store, sec } = await setup("X1C_TWO_CODE=11223344\n");
    await store.save({ printers: { "x1c-two": { accessCode: null } } });
    expect(await readFile(sec, "utf8")).toBe("");
  });
});

describe("loadConfig with secretsFile", () => {
  it("lets the secrets file win over the environment", async () => {
    const { cfg, env } = await setup("X1C_MAIN_CODE=00001111\n");
    const loaded = await loadConfig(env, cfg);
    expect(loaded.config.printers[0]!.accessCode).toBe("00001111");
    expect(loaded.secretsPath).toBe(path.join(path.dirname(cfg), "secrets.env"));
    expect(loaded.redactor.redact("code 00001111")).not.toContain("00001111");
  });

  it("treats a missing secrets file as empty", async () => {
    const { cfg, env } = await setup();
    const loaded = await loadConfig(env, cfg);
    expect(loaded.config.printers[1]!.accessCode).toBeUndefined();
  });
});
