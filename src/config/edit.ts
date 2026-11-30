/**
 * Settings editing for the web UI.
 *
 * - Plain settings are written into the YAML with the `yaml` Document API, so
 *   comments and layout survive.
 * - Secrets (access codes, serials, the HA token) are never written to the
 *   YAML and never read back out. The YAML field holds a `${VAR}` reference
 *   and the value goes into `secretsFile`.
 * - Every save is validated with the same schema as startup before anything
 *   is written, and the previous files are kept as `.bak`.
 *
 * Changes take effect on restart.
 */
import { createHash } from "node:crypto";
import { chmod, copyFile, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Document, isSeq, parseDocument } from "yaml";
import { z } from "zod";
import { parseConfig } from "./load.js";
import { BED_TYPES, CONTROL_MODES, PRINTER_MODELS, type Config } from "./schema.js";
import { parseEnvFile, SAFE_SECRET, updateEnvFile } from "./secrets.js";

const REF = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(:-[^}]*)?\}$/;

const secret = z
  .string()
  .trim()
  .regex(SAFE_SECRET, "has characters that aren't allowed (spaces, quotes, $, \\, ` or ;)")
  .max(512);

const printerPatch = z
  .object({
    name: z.string().trim().min(1).max(80),
    aliases: z.array(z.string().trim().min(1).max(40)).max(10),
    model: z.enum(PRINTER_MODELS),
    host: z.union([z.string().trim().max(253), z.null()]),
    control: z.enum(CONTROL_MODES),
    bedType: z.union([z.enum(BED_TYPES), z.null()]),
    nozzleDiameter: z.union([z.number().positive().max(2), z.null()]),
    accessCode: z.union([secret, z.null()]), // null = remove
    serial: secret,
  })
  .partial()
  .strict();

export const settingsPatchSchema = z
  .object({
    printers: z.record(z.string(), printerPatch),
    homeAssistant: z.object({ url: z.url(), token: secret }).partial().strict(),
    slicer: z
      .object({ enabled: z.boolean(), timeoutSec: z.number().int().positive().max(3600) })
      .partial()
      .strict(),
    safety: z
      .object({
        maxNozzleC: z.number().int().min(0).max(350),
        maxBedC: z.number().int().min(0).max(120),
      })
      .partial()
      .strict(),
    workspace: z
      .object({ maxFileMB: z.number().positive().max(10000) })
      .partial()
      .strict(),
  })
  .partial()
  .strict();
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;

export type SecretState = { set: boolean; where: "secrets file" | "environment" | "yaml" | null };

export type SettingsView = {
  printers: {
    id: string;
    name: string;
    aliases: string[];
    model: string;
    host: string | null;
    control: string;
    bedType: string | null;
    nozzleDiameter: number | null;
    accessCode: SecretState;
    serial: SecretState;
  }[];
  homeAssistant: { url: string | null; token: SecretState };
  slicer: { enabled: boolean; timeoutSec: number };
  safety: { maxNozzleC: number; maxBedC: number };
  workspace: { maxFileMB: number };
  secretsFile: string | null;
  /** The files changed since this process loaded them: restart to apply. */
  restartPending: boolean;
};

export class SettingsError extends Error {
  override name = "SettingsError";
}

type Files = { yaml: string; secrets: string };

export class SettingsStore {
  private loadedHash?: string;

  constructor(
    private configPath: string,
    private secretsPath: string | undefined,
    /** The environment the server started with. */
    private env: NodeJS.ProcessEnv,
  ) {}

  /** Call once at startup so `restartPending` has a baseline. */
  async init(): Promise<void> {
    this.loadedHash = hash(await this.read());
  }

  async view(): Promise<SettingsView> {
    const files = await this.read();
    const fileVars = parseEnvFile(files.secrets);
    const { config } = this.validate(files.yaml, this.mergedEnv(fileVars));
    const doc = parseDocument(files.yaml);
    const state = (p: (string | number)[]): SecretState => {
      const raw = doc.getIn(p);
      if (raw === undefined || raw === null || raw === "") return { set: false, where: null };
      if (typeof raw !== "string") return { set: true, where: "yaml" };
      const m = REF.exec(raw);
      if (!m?.[1]) return { set: true, where: "yaml" };
      if (fileVars[m[1]]) return { set: true, where: "secrets file" };
      if (this.env[m[1]]) return { set: true, where: "environment" };
      return { set: false, where: null };
    };
    return {
      printers: config.printers.map((p, i) => ({
        id: p.id,
        name: p.name,
        aliases: p.aliases,
        model: p.model,
        host: p.host ?? null,
        control: p.control,
        bedType: p.defaults.bedType ?? null,
        nozzleDiameter: p.defaults.nozzleDiameter ?? null,
        accessCode: state(["printers", i, "accessCode"]),
        serial: state(["printers", i, "serial"]),
      })),
      homeAssistant: {
        url: config.homeAssistant?.url ?? null,
        token: state(["homeAssistant", "token"]),
      },
      slicer: { enabled: config.slicer.enabled, timeoutSec: config.slicer.timeoutSec },
      safety: { maxNozzleC: config.safety.maxNozzleC, maxBedC: config.safety.maxBedC },
      workspace: { maxFileMB: config.workspace.maxFileMB },
      secretsFile: this.secretsPath ? path.basename(this.secretsPath) : null,
      restartPending: this.loadedHash !== undefined && this.loadedHash !== hash(files),
    };
  }

  /** Validate and write. Returns the names of what changed (never values). */
  async save(input: unknown): Promise<{ changed: string[] }> {
    const parsed = settingsPatchSchema.safeParse(input);
    if (!parsed.success) {
      throw new SettingsError(
        parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      );
    }
    const patch = parsed.data;
    const files = await this.read();
    const doc = parseDocument(files.yaml);
    if (doc.errors.length) throw new SettingsError("The config file isn't valid YAML");
    const secrets: Record<string, string | null> = {};
    const secretLabels: Record<string, true> = {};
    let refsAdded = false;
    const changed: string[] = [];

    const setSecret = (
      p: (string | number)[],
      label: string,
      value: string | null,
      fallback: string,
      optional: boolean,
    ) => {
      const raw = doc.getIn(p);
      let name = typeof raw === "string" ? REF.exec(raw)?.[1] : undefined;
      if (!name) {
        name = fallback;
        doc.setIn(p, optional ? `\${${name}:-}` : `\${${name}}`);
        refsAdded = true;
      }
      if (!this.secretsPath) {
        throw new SettingsError(
          "Secrets can't be saved: set secretsFile in the config (e.g. secretsFile: ./secrets.env)",
        );
      }
      secrets[name] = value;
      secretLabels[label] = true;
      changed.push(label);
    };

    for (const [id, pp] of Object.entries(patch.printers ?? {})) {
      const i = printerIndex(doc, id);
      const at = (...k: string[]) => ["printers", i, ...k];
      const envBase = `BAMBU_${id.toUpperCase().replace(/-/g, "_")}`;
      if (pp.name !== undefined) set(doc, at("name"), pp.name, changed, `${id}.name`);
      if (pp.aliases !== undefined) set(doc, at("aliases"), pp.aliases, changed, `${id}.aliases`);
      if (pp.model !== undefined) set(doc, at("model"), pp.model, changed, `${id}.model`);
      if (pp.control !== undefined) set(doc, at("control"), pp.control, changed, `${id}.control`);
      if (pp.host !== undefined) set(doc, at("host"), pp.host || null, changed, `${id}.host`);
      if (pp.bedType !== undefined)
        set(doc, at("defaults", "bedType"), pp.bedType, changed, `${id}.bedType`);
      if (pp.nozzleDiameter !== undefined)
        set(
          doc,
          at("defaults", "nozzleDiameter"),
          pp.nozzleDiameter,
          changed,
          `${id}.nozzleDiameter`,
        );
      if (pp.accessCode !== undefined)
        setSecret(
          at("accessCode"),
          `${id}.accessCode`,
          pp.accessCode,
          `${envBase}_ACCESS_CODE`,
          true,
        );
      if (pp.serial !== undefined)
        setSecret(at("serial"), `${id}.serial`, pp.serial, `${envBase}_SERIAL`, false);
    }
    const ha = patch.homeAssistant ?? {};
    if (ha.url !== undefined)
      set(doc, ["homeAssistant", "url"], ha.url, changed, "homeAssistant.url");
    if (ha.token !== undefined)
      setSecret(
        ["homeAssistant", "token"],
        "homeAssistant.token",
        ha.token,
        "BAMBU_HA_TOKEN",
        false,
      );
    for (const section of ["slicer", "safety", "workspace"] as const) {
      for (const [k, v] of Object.entries(patch[section] ?? {})) {
        set(doc, [section, k], v, changed, `${section}.${k}`);
      }
    }
    if (!changed.length) return { changed };

    const yamlChanged = changed.some((c) => !(c in secretLabels)) || refsAdded;
    const next: Files = {
      yaml: yamlChanged ? doc.toString({ flowCollectionPadding: false }) : files.yaml,
      secrets: Object.keys(secrets).length ? updateEnvFile(files.secrets, secrets) : files.secrets,
    };
    // Validate exactly what the next start will see.
    const env = this.mergedEnv(parseEnvFile(next.secrets), Object.keys(secrets));
    this.validate(next.yaml, env);

    if (next.secrets !== files.secrets && this.secretsPath) {
      await writeAtomic(this.secretsPath, next.secrets);
    }
    if (next.yaml !== files.yaml) await writeAtomic(this.configPath, next.yaml);
    return { changed };
  }

  private async read(): Promise<Files> {
    const yaml = await readFile(this.configPath, "utf8");
    let secrets = "";
    if (this.secretsPath) {
      secrets = await readFile(this.secretsPath, "utf8").catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return "";
        throw err;
      });
    }
    return { yaml, secrets };
  }

  /** Startup env, minus keys being removed, with the secrets file on top (file wins). */
  private mergedEnv(fileVars: Record<string, string>, touched: string[] = []): NodeJS.ProcessEnv {
    const drop = new Set(touched);
    const env = Object.fromEntries(Object.entries(this.env).filter(([k]) => !drop.has(k)));
    return { ...env, ...fileVars };
  }

  private validate(yaml: string, env: NodeJS.ProcessEnv): { config: Config } {
    try {
      return parseConfig(yaml, env);
    } catch (err) {
      // ConfigError messages name fields and variables, never values.
      throw new SettingsError(err instanceof Error ? err.message : "Config is invalid");
    }
  }
}

function printerIndex(doc: Document, id: string): number {
  const n = (doc.getIn(["printers"]) as { items?: unknown[] } | undefined)?.items?.length ?? 0;
  for (let i = 0; i < n; i++) if (doc.getIn(["printers", i, "id"]) === id) return i;
  throw new SettingsError(`No printer with id "${id}" in the config`);
}

function set(
  doc: Document,
  p: (string | number)[],
  value: unknown,
  changed: string[],
  label: string,
): void {
  const before = doc.getIn(p);
  const plain = (v: unknown) =>
    v && typeof v === "object" && "toJSON" in v ? (v as { toJSON(): unknown }).toJSON() : v;
  if (JSON.stringify(plain(before) ?? null) === JSON.stringify(value ?? null)) return;
  if (value === null || value === undefined) doc.deleteIn(p);
  else if (Array.isArray(value) && isSeq(before) && before.flow) {
    // Keep `[a, b]` style lists in that style.
    const node = doc.createNode(value);
    node.flow = true;
    doc.setIn(p, node);
  } else doc.setIn(p, value);
  changed.push(label);
}

async function writeAtomic(file: string, text: string): Promise<void> {
  const mode = await stat(file).then(
    (s) => s.mode & 0o777,
    () => 0o600,
  );
  await copyFile(file, `${file}.bak`).catch(() => undefined);
  await chmod(`${file}.bak`, 0o600).catch(() => undefined);
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  await writeFile(tmp, text, { mode: 0o600 });
  await chmod(tmp, mode);
  await rename(tmp, file);
}

function hash(f: Files): string {
  return createHash("sha256").update(f.yaml).update("\0").update(f.secrets).digest("hex");
}
