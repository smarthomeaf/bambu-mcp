/**
 * Map a print's filaments to loaded AMS trays (SPEC §6.5 `match`, §7.5).
 *
 * Preference per required filament, never claiming a tray twice:
 *   1. same Bambu filament id (tray_info_idx) and same color
 *   2. same material type and same color
 *   3. same material type and the same color *name* (e.g. #161616 and #000000
 *      are both "black"): accepted, but flagged so the preflight warns
 * "Same color" is a perceptual distance under COLOR_TOLERANCE, so #FFFFFF and
 * #FEFEFE match but white and silver don't.
 *
 * Output `mapping` is the X1/P1/A1 `ams_mapping`: position = project filament
 * index (id - 1), value = global tray index (unit*4 + slot, 254 = external), -1 unused.
 */
import type { AmsTray } from "../model/types.js";
import { colorName } from "./colors.js";
import type { ThreeMfFilament } from "../threemf/parse.js";

export type MissingReason = "no_loaded_match" | "color_mismatch" | "exhausted" | "no_sku";

export type Assignment = {
  filament: number;
  trayIndex: number;
  unit: number | "external";
  slot: number | null;
  /** similar_color: same material and color name (e.g. both "black"), not an exact color match. */
  match: "sku_and_color" | "type_and_color" | "type_and_similar_color";
  tray: string; // human label, e.g. "AMS 1 slot 3: Bambu PLA Basic, white"
  remainPct: number | null;
};

export type Missing = {
  filament: number;
  wanted: string;
  reason: MissingReason;
  detail: string;
};

export type MatchResult = {
  ok: boolean;
  mapping: number[];
  assignments: Assignment[];
  missing: Missing[];
};

export const COLOR_TOLERANCE = 40;

export function colorDistance(a: string, b: string): number {
  const p = (h: string) => {
    const n = parseInt(h.replace("#", "").slice(0, 6), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const;
  };
  const [r1, g1, b1] = p(a);
  const [r2, g2, b2] = p(b);
  const rm = (r1 + r2) / 2;
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return Math.sqrt(((512 + rm) * dr * dr) / 256 + 4 * dg * dg + ((767 - rm) * db * db) / 256);
}

const sameColor = (a: string | null, b: string | null) =>
  !a || !b ? false : colorDistance(a, b) <= COLOR_TOLERANCE;

const sameType = (a: string | null, b: string | null) =>
  !!a && !!b && a.replace(/-AMS$/i, "").toUpperCase() === b.replace(/-AMS$/i, "").toUpperCase();

export function trayLabel(t: AmsTray): string {
  const where = t.unit === "external" ? "External spool" : `AMS ${t.unit} slot ${t.slot}`;
  const what = [t.name ?? t.type, t.color?.name].filter(Boolean).join(", ");
  return `${where}: ${what || "empty"}`;
}

function wantedLabel(f: ThreeMfFilament): string {
  return [f.type, f.color, f.filamentId].filter(Boolean).join(" ");
}

export function matchFilaments(required: ThreeMfFilament[], trays: AmsTray[]): MatchResult {
  const claimed = new Set<number>();
  const assignments: Assignment[] = [];
  const missing: Missing[] = [];
  const loaded = trays.filter((t) => !t.empty);
  const usable = (t: AmsTray) => !claimed.has(t.trayIndex) && t.remainPct !== 0;

  // Most constrained first: filaments with a SKU before generic ones.
  const order = [...required].sort(
    (a, b) => Number(!!b.filamentId) - Number(!!a.filamentId) || a.id - b.id,
  );

  for (const f of order) {
    if (!f.type && !f.filamentId) {
      missing.push({
        filament: f.id,
        wanted: "unknown",
        reason: "no_sku",
        detail: "The file doesn't say which filament this is",
      });
      continue;
    }
    const bySku = loaded.find(
      (t) =>
        usable(t) &&
        f.filamentId &&
        t.filamentId === f.filamentId &&
        sameColor(t.color?.hex ?? null, f.color),
    );
    const byType =
      bySku ??
      loaded.find(
        (t) => usable(t) && sameType(t.type, f.type) && sameColor(t.color?.hex ?? null, f.color),
      );
    const bySimilar =
      byType ??
      loaded.find(
        (t) =>
          usable(t) &&
          sameType(t.type, f.type) &&
          !!t.color &&
          !!f.color &&
          colorName(t.color.hex) === colorName(f.color),
      );
    const hit = bySimilar;
    if (hit) {
      claimed.add(hit.trayIndex);
      assignments.push({
        filament: f.id,
        trayIndex: hit.trayIndex,
        unit: hit.unit,
        slot: hit.slot,
        match: bySku ? "sku_and_color" : byType ? "type_and_color" : "type_and_similar_color",
        tray: trayLabel(hit),
        remainPct: hit.remainPct,
      });
      continue;
    }
    // Explain why not.
    const sameMaterial = loaded.filter(
      (t) => sameType(t.type, f.type) || (f.filamentId && t.filamentId === f.filamentId),
    );
    const exhausted = sameMaterial.find(
      (t) => sameColor(t.color?.hex ?? null, f.color) && t.remainPct === 0,
    );
    const takenMatch = sameMaterial.find(
      (t) => sameColor(t.color?.hex ?? null, f.color) && claimed.has(t.trayIndex),
    );
    if (exhausted) {
      missing.push({
        filament: f.id,
        wanted: wantedLabel(f),
        reason: "exhausted",
        detail: `${trayLabel(exhausted)} is empty (0%)`,
      });
    } else if (takenMatch) {
      missing.push({
        filament: f.id,
        wanted: wantedLabel(f),
        reason: "no_loaded_match",
        detail: `The only match (${trayLabel(takenMatch)}) is already used by another filament in this print`,
      });
    } else if (sameMaterial.length) {
      missing.push({
        filament: f.id,
        wanted: wantedLabel(f),
        reason: "color_mismatch",
        detail: `${f.type ?? "Material"} is loaded but in other colors: ${sameMaterial.map(trayLabel).join("; ")}`,
      });
    } else {
      missing.push({
        filament: f.id,
        wanted: wantedLabel(f),
        reason: "no_loaded_match",
        detail: `No ${f.type ?? f.filamentId} loaded`,
      });
    }
  }

  assignments.sort((a, b) => a.filament - b.filament);
  missing.sort((a, b) => a.filament - b.filament);
  const len = Math.max(5, ...required.map((f) => f.id));
  const mapping = Array.from({ length: len }, () => -1);
  for (const a of assignments) mapping[a.filament - 1] = a.trayIndex;
  return { ok: missing.length === 0, mapping, assignments, missing };
}

/** Validate an explicit `ams: [trayIndex...]` choice (one per required filament, in filament order). */
export function manualMapping(
  required: ThreeMfFilament[],
  trayIndexes: number[],
  trays: AmsTray[],
): MatchResult {
  const sorted = [...required].sort((a, b) => a.id - b.id);
  const missing: Missing[] = [];
  const assignments: Assignment[] = [];
  if (trayIndexes.length !== sorted.length) {
    missing.push({
      filament: 0,
      wanted: `${sorted.length} trays`,
      reason: "no_loaded_match",
      detail: `Give one tray per filament (${sorted.length}), got ${trayIndexes.length}`,
    });
  }
  const seen = new Set<number>();
  sorted.forEach((f, i) => {
    const idx = trayIndexes[i];
    if (idx === undefined) return;
    const t = trays.find((x) => x.trayIndex === idx);
    if (!t || t.empty) {
      missing.push({
        filament: f.id,
        wanted: wantedLabel(f),
        reason: "no_loaded_match",
        detail: `Tray ${idx} is empty or doesn't exist`,
      });
    } else if (seen.has(idx)) {
      missing.push({
        filament: f.id,
        wanted: wantedLabel(f),
        reason: "no_loaded_match",
        detail: `Tray ${idx} is used twice`,
      });
    } else {
      seen.add(idx);
      assignments.push({
        filament: f.id,
        trayIndex: idx,
        unit: t.unit,
        slot: t.slot,
        match: "type_and_color",
        tray: trayLabel(t),
        remainPct: t.remainPct,
      });
    }
  });
  const len = Math.max(5, ...required.map((f) => f.id));
  const mapping = Array.from({ length: len }, () => -1);
  for (const a of assignments) mapping[a.filament - 1] = a.trayIndex;
  return { ok: missing.length === 0, mapping, assignments, missing };
}
