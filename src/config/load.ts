import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parse as parseYaml, YAMLParseError } from "yaml";
import type { z } from "zod";
import { Redactor } from "../safety/redact.js";
import { expandEnv } from "./env.js";
import { parseEnvFile } from "./secrets.js";
import { configSchema, type Config } from "./schema.js";

export const DEFAULT_CONFIG_PATH = "./bambu-mcp.yaml";

/** Startup config problem. The message is meant to be read by a human and is already redaction-safe. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

export type LoadedConfig = {
  config: Config;
  path: string;
  redactor: Redactor;
  /** Absolute path of `secretsFile`, when configured. */
  secretsPath?: string;
};

export async function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  file = env.BAMBU_MCP_CONFIG || DEFAULT_CONFIG_PATH,
): Promise<LoadedConfig> {
  const abs = path.resolve(file);
  let text: string;
  try {
    text = await readFile(abs, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new ConfigError(
        `Config file not found: ${abs}\n` +
          `Copy bambu-mcp.example.yaml to bambu-mcp.yaml (or set BAMBU_MCP_CONFIG) and fill it in.`,
      );
    }
    throw new ConfigError(`Can't read config file ${abs}: ${code ?? "unknown error"}`);
  }
  const base = path.dirname(abs);
  const secretsPath = secretsPathFor(text, base);
  if (secretsPath) env = { ...env, ...(await readSecretsFile(secretsPath)) };
  const loaded = parseConfig(text, env);
  const ws = loaded.config.workspace;
  ws.dir = path.resolve(base, ws.dir);
  ws.templatesDir = path.resolve(base, ws.templatesDir);
  ws.readDirs = ws.readDirs.map((d) => path.resolve(base, d.replace(/^~(?=\/|$)/, homedir())));
  return { ...loaded, path: abs, secretsPath };
}

/** `secretsFile` from the raw YAML (before expansion), resolved next to the config. */
export function secretsPathFor(text: string, base: string): string | undefined {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch {
    return undefined; // parseConfig reports the YAML error
  }
  const f = (raw as { secretsFile?: unknown } | null)?.secretsFile;
  if (typeof f !== "string" || !f.trim() || f.includes("${")) return undefined;
  return path.resolve(base, f.trim().replace(/^~(?=\/|$)/, homedir()));
}

/** A missing secrets file is empty (the UI creates it on first save). */
export async function readSecretsFile(file: string): Promise<Record<string, string>> {
  try {
    return parseEnvFile(await readFile(file, "utf8"));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return {};
    throw new ConfigError(`Can't read secrets file ${file}: ${code ?? "unknown error"}`);
  }
}

export function parseConfig(text: string, env: NodeJS.ProcessEnv): Omit<LoadedConfig, "path"> {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    const where =
      err instanceof YAMLParseError && err.linePos ? ` at line ${err.linePos[0].line}` : "";
    // Don't echo YAML content: the line may hold a literal secret.
    throw new ConfigError(`Config is not valid YAML${where}.`);
  }

  const { value, missing } = expandEnv(raw ?? {}, env);
  if (missing.length) {
    const lines = missing.map((m) => `  - ${m.variable} (used at ${m.path})`);
    throw new ConfigError(
      `Config references environment variables that are not set:\n${lines.join("\n")}`,
    );
  }

  // Overrides that make container deployment easy without editing YAML.
  const withOverrides = applyEnvOverrides(value as Record<string, unknown>, env);

  const result = configSchema.safeParse(withOverrides);
  if (!result.success) throw new ConfigError(formatIssues(result.error));

  const config = result.data;
  return { config, redactor: redactorFor(config) };
}

function applyEnvOverrides(
  cfg: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> {
  const http = { ...((cfg.http as Record<string, unknown> | undefined) ?? {}) };
  if (env.MCP_HTTP_HOST) http.host = env.MCP_HTTP_HOST;
  if (env.MCP_HTTP_PORT) http.port = env.MCP_HTTP_PORT;
  if (env.MCP_HTTP_TOKEN) http.token = env.MCP_HTTP_TOKEN;
  return { ...cfg, http };
}

/** Every value that must never appear in output. */
export function redactorFor(config: Config): Redactor {
  const r = new Redactor();
  r.add(config.homeAssistant?.token, config.http.token);
  for (const p of config.printers) r.add(p.accessCode, p.serial);
  return r;
}

function formatIssues(error: z.ZodError): string {
  // Zod messages describe the rule, not the value, so they're safe to show.
  const lines = error.issues.map((i) => {
    const where = i.path.length
      ? i.path
          .map((p) => (typeof p === "number" ? `[${p}]` : `.${String(p)}`))
          .join("")
          .replace(/^\./, "")
      : "(root)";
    return `  - ${where}: ${i.message}`;
  });
  return `Config is invalid:\n${lines.join("\n")}`;
}
