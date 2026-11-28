/**
 * `${VAR}` / `${VAR:-default}` expansion over an already-parsed YAML tree.
 *
 * Expanding after parsing (not on the raw text) means an env value can never
 * inject YAML structure. Only string leaves are touched.
 */

const REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

export type MissingEnv = { variable: string; path: string };

export function expandEnv(
  value: unknown,
  env: NodeJS.ProcessEnv,
  path = "",
  missing: MissingEnv[] = [],
): { value: unknown; missing: MissingEnv[] } {
  if (typeof value === "string") {
    const out = value.replace(REF, (_m, name: string, fallback: string | undefined) => {
      const v = env[name];
      if (v !== undefined && v !== "") return v;
      if (fallback !== undefined) return fallback;
      missing.push({ variable: name, path: path || "(root)" });
      return "";
    });
    return { value: out, missing };
  }
  if (Array.isArray(value)) {
    return {
      value: value.map((v, i) => expandEnv(v, env, `${path}[${i}]`, missing).value),
      missing,
    };
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = expandEnv(v, env, path ? `${path}.${k}` : k, missing).value;
    }
    return { value: out, missing };
  }
  return { value, missing };
}
