/**
 * Nearest plain-English name for a filament color, so "white PLA" can match
 * `#FFFFFFFF`. Deliberately coarse: these are the words people use for spools.
 */

const NAMED: [string, [number, number, number]][] = [
  ["black", [0, 0, 0]],
  ["dark gray", [64, 64, 64]],
  ["gray", [142, 144, 137]],
  ["silver", [192, 192, 192]],
  ["white", [255, 255, 255]],
  ["beige", [222, 205, 170]],
  ["brown", [120, 72, 40]],
  ["red", [200, 30, 30]],
  ["maroon", [110, 20, 30]],
  ["pink", [245, 150, 180]],
  ["magenta", [200, 40, 160]],
  ["orange", [245, 120, 20]],
  ["gold", [210, 170, 60]],
  ["yellow", [245, 220, 30]],
  ["lime", [150, 210, 40]],
  ["green", [30, 150, 60]],
  ["dark green", [20, 80, 40]],
  ["teal", [20, 140, 140]],
  ["cyan", [40, 200, 220]],
  ["light blue", [120, 180, 230]],
  ["blue", [30, 80, 200]],
  ["navy", [20, 30, 90]],
  ["purple", [120, 60, 170]],
];

/** Normalize Bambu's `#RRGGBBAA` (or `RRGGBB`) to `#RRGGBB`. */
export function normalizeHex(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = /^#?([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(raw.trim());
  return m?.[1] ? `#${m[1].toUpperCase()}` : null;
}

export function colorName(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const;
  let best = "unknown";
  let bestD = Infinity;
  for (const [name, c] of NAMED) {
    // Weighted RGB distance ("redmean"), cheap and good enough for naming.
    const rm = (rgb[0] + c[0]) / 2;
    const dr = rgb[0] - c[0];
    const dg = rgb[1] - c[1];
    const db = rgb[2] - c[2];
    const d = (2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db;
    if (d < bestD) {
      bestD = d;
      best = name;
    }
  }
  return best;
}
