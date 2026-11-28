import type { HmsError } from "../model/types.js";

/**
 * HMS (Health Management System) codes.
 *
 * Wire format (direct MQTT, Phase 2): `print.hms[] = { attr, code }`, two
 * 32-bit ints. The display code is the 4 hex words `AAAA_AAAA_CCCC_CCCC`.
 * Severity is the high 16 bits of `code`: 1 fatal, 2 serious, 3 common, 4 info
 * (matches ha-bambulab on a live error, 2026-11-27).
 *
 * Descriptions: ha-bambulab already ships Bambu's published text in the HMS
 * entity attributes, so we prefer that. Locally we only build the wiki link;
 * we don't maintain our own copy of Bambu's table.
 */

const SEVERITY: Record<number, HmsError["severity"]> = {
  1: "fatal",
  2: "serious",
  3: "common",
  4: "info",
};

const CODE_RE = /^[0-9A-F]{4}_[0-9A-F]{4}_[0-9A-F]{4}_[0-9A-F]{4}$/;

export function formatHmsCode(attr: number, code: number): string {
  const hex = (n: number) => (n >>> 0).toString(16).toUpperCase().padStart(8, "0");
  const a = hex(attr);
  const c = hex(code);
  return `${a.slice(0, 4)}_${a.slice(4)}_${c.slice(0, 4)}_${c.slice(4)}`;
}

export function severityOf(code: string): HmsError["severity"] {
  if (!CODE_RE.test(code)) return "unknown";
  return SEVERITY[parseInt(code.slice(10, 14), 16)] ?? "unknown";
}

/** Bambu wiki page for an HMS code. X1 scheme verified; other families VERIFY. */
export function hmsWikiUrl(code: string, model = "x1"): string | null {
  if (!CODE_RE.test(code)) return null;
  const family = model.startsWith("p1")
    ? "p1"
    : model.startsWith("a1")
      ? "a1"
      : model.startsWith("h2")
        ? "h2d"
        : "x1";
  return `https://wiki.bambulab.com/en/${family}/troubleshooting/hmscode/${code}`;
}

/** Pull the code out of free text like "HMS_0700_2000_0002_0001: AMS1 Slot1 ..." */
export function extractHmsCode(text: string): string | null {
  const m = /([0-9A-Fa-f]{4})[_-]([0-9A-Fa-f]{4})[_-]([0-9A-Fa-f]{4})[_-]([0-9A-Fa-f]{4})/.exec(
    text,
  );
  return m ? m.slice(1, 5).join("_").toUpperCase() : null;
}

export function buildHmsError(
  code: string,
  description: string | null,
  model: string,
  url?: string | null,
): HmsError {
  const severity = severityOf(code);
  return {
    code,
    severity,
    description: description?.trim() || null,
    url: url ?? hmsWikiUrl(code, model),
  };
}
