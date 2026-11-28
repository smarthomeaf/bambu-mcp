/**
 * Per-model quirks and hard limits. The config's `safety` limits can only
 * lower these, never raise them.
 */
import type { Fan } from "./commands.js";

export type ModelLimits = {
  maxNozzleC: number;
  maxBedC: number;
  fans: Fan[];
  enclosed: boolean;
};

const X1: ModelLimits = {
  maxNozzleC: 300,
  maxBedC: 110,
  fans: ["part", "aux", "chamber"],
  enclosed: true,
};

const LIMITS: Record<string, ModelLimits> = {
  x1c: X1,
  x1: X1,
  x1e: { ...X1, maxNozzleC: 320, maxBedC: 120 },
  p1s: { maxNozzleC: 300, maxBedC: 100, fans: ["part", "aux", "chamber"], enclosed: true },
  p1p: { maxNozzleC: 300, maxBedC: 100, fans: ["part", "aux"], enclosed: false },
  a1: { maxNozzleC: 300, maxBedC: 100, fans: ["part"], enclosed: false },
  a1mini: { maxNozzleC: 300, maxBedC: 80, fans: ["part"], enclosed: false },
  h2d: { maxNozzleC: 350, maxBedC: 120, fans: ["part", "aux", "chamber"], enclosed: true },
};

export function limitsFor(model: string): ModelLimits {
  return LIMITS[model] ?? X1;
}
