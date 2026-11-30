/**
 * The secrets file: shell-style `KEY=value` lines (the same file a start
 * script can `source`). The config references these with `${KEY}`; the web
 * UI writes them here so secrets never land in the YAML.
 *
 * Values are restricted to characters that need no quoting in sh, so the file
 * stays safe to source and trivial to parse.
 */

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** No spaces, quotes, `$`, backticks, backslashes or shell operators. */
export const SAFE_SECRET = /^[A-Za-z0-9._\-+/=:@%,~^]+$/;

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    const m = LINE.exec(line);
    if (!m?.[1]) continue;
    out[m[1]] = unquote((m[2] ?? "").trim());
  }
  return out;
}

function unquote(v: string): string {
  if (v.length >= 2 && (v[0] === "'" || v[0] === '"') && v.at(-1) === v[0]) return v.slice(1, -1);
  return v.replace(/\s+#.*$/, "");
}

/**
 * Set (string) or remove (null) keys, keeping every other line and comment.
 * New keys go at the end.
 */
export function updateEnvFile(text: string, updates: Record<string, string | null>): string {
  for (const [k, v] of Object.entries(updates)) {
    if (!ENV_NAME.test(k)) throw new Error(`Invalid variable name "${k}"`);
    if (v !== null && !SAFE_SECRET.test(v)) {
      throw new Error(
        `The value for ${k} has characters that aren't allowed (spaces, quotes, $, \\, \` or ;)`,
      );
    }
  }
  const pending = new Map(Object.entries(updates));
  const lines = text === "" ? [] : text.replace(/\n$/, "").split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    const m = LINE.exec(line);
    const key = m?.[1];
    if (key && pending.has(key)) {
      const v = pending.get(key);
      pending.delete(key);
      if (v !== null && v !== undefined) out.push(`${key}=${v}`);
      continue; // a later duplicate of an updated key is dropped too
    }
    if (key && key in updates) continue;
    out.push(line);
  }
  for (const [k, v] of pending) if (v !== null) out.push(`${k}=${v}`);
  return out.length ? out.join("\n") + "\n" : "";
}
