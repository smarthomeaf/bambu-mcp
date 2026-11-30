/**
 * Redaction for anything that leaves the process: logs, errors, tool output.
 *
 * Two layers:
 *  1. Known secrets (access codes, tokens, serials) registered from config,
 *     replaced wherever they appear, even mid-string.
 *  2. Shape-based patterns that catch secrets we were never told about:
 *     credentials inside URLs (the X1 RTSPS URL embeds the access code),
 *     bearer tokens, and key=value pairs with secret-looking keys.
 */

export const REDACTED = "[REDACTED]";

const PATTERNS: [RegExp, string][] = [
  // scheme://user:pass@host  ->  scheme://[REDACTED]@host   (rtsps, ftps, mqtts, http...)
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${REDACTED}@`],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/g, `$1 ${REDACTED}`],
  [
    /\b(access_?code|accessCode|password|passwd|token|secret|api_?key)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
    `$1$2${REDACTED}`,
  ],
];

// Shorter strings are too likely to collide with ordinary text ("0", "on", a temperature).
const MIN_SECRET_LENGTH = 4;

export class Redactor {
  private secrets: string[] = [];

  /** Register values that must never appear in output. Longest first so overlaps redact fully. */
  add(...values: (string | undefined | null)[]): this {
    for (const v of values) {
      if (typeof v === "string" && v.length >= MIN_SECRET_LENGTH && !this.secrets.includes(v)) {
        this.secrets.push(v);
      }
    }
    this.secrets.sort((a, b) => b.length - a.length);
    return this;
  }

  redact(text: string): string {
    let out = text;
    for (const s of this.secrets) out = out.split(s).join(REDACTED);
    for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
    return out;
  }

  /** Deep-redact a JSON-like value. Keys that look secret get their value replaced outright. */
  redactValue<T>(value: T): T {
    return this.walk(value, new WeakSet()) as T;
  }

  private walk(value: unknown, seen: WeakSet<object>): unknown {
    if (typeof value === "string") return this.redact(value);
    if (value instanceof Error) return this.redact(errorText(value));
    if (Array.isArray(value)) return value.map((v) => this.walk(v, seen));
    if (value && typeof value === "object") {
      // `seen` holds the current path only, so an object that appears twice
      // (shared, not nested in itself) is printed both times.
      if (seen.has(value)) return "[Circular]";
      seen.add(value);
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = SECRET_KEY.test(k) && v != null && v !== "" ? REDACTED : this.walk(v, seen);
      }
      seen.delete(value);
      return out;
    }
    return value;
  }
}

// access_token: HA camera entities carry one in their attributes.
const SECRET_KEY =
  /^(access_?code|access_?token|password|passwd|token|secret|api_?key|authorization|serial|serial_?number|tag_?uid|tray_?uuid)$/i;

function errorText(err: Error): string {
  return err.message || err.name;
}

/** Turn any thrown value into a single safe line. Never includes stacks. */
export function safeErrorMessage(err: unknown, redactor: Redactor): string {
  const raw =
    err instanceof Error ? errorText(err) : typeof err === "string" ? err : JSON.stringify(err);
  return redactor.redact(raw ?? "Unknown error");
}
