import type { AmsInventory, PrinterStatus } from "../model/types.js";

/**
 * Token-sized views of status. Tool output is paid for on every turn, so the
 * brief views drop nulls and anything irrelevant to the current state.
 */

const ACTIVE = new Set(["printing", "paused", "preparing"]);

export function listRow(s: PrinterStatus) {
  return compact({
    id: s.id,
    name: s.name,
    model: s.model,
    state: s.state,
    job: ACTIVE.has(s.state) ? s.job.name : undefined,
    progressPct: ACTIVE.has(s.state) ? s.job.progressPct : undefined,
    remainingMin: ACTIVE.has(s.state) ? s.job.remainingMin : undefined,
    eta: ACTIVE.has(s.state) ? s.job.endTime : undefined,
    hms: s.hms.length || undefined,
    printError: s.printError || undefined,
  });
}

export function briefStatus(s: PrinterStatus) {
  const active = ACTIVE.has(s.state);
  return compact({
    id: s.id,
    name: s.name,
    state: s.state,
    stage: s.stage && s.stage !== "idle" ? s.stage : undefined,
    job:
      active || s.state === "finished" || s.state === "failed"
        ? compact({
            name: s.job.name,
            progressPct: s.job.progressPct,
            layer:
              s.job.layer !== null && s.job.totalLayers
                ? `${s.job.layer}/${s.job.totalLayers}`
                : undefined,
            remainingMin: active ? s.job.remainingMin : undefined,
            eta: active ? s.job.endTime : undefined,
            endedAt: !active ? s.job.endTime : undefined,
          })
        : undefined,
    nozzle: tempStr(s.temps.nozzle),
    bed: tempStr(s.temps.bed),
    chamber: s.temps.chamber ?? undefined,
    activeTray: active ? s.activeTray : undefined,
    hms: s.hms.length ? s.hms : undefined,
    printError: s.printError || undefined,
    source: s.source,
    updatedAt: s.updatedAt,
  });
}

export function briefAms(inv: AmsInventory) {
  return {
    id: inv.id,
    name: inv.name,
    units: inv.units.map((u) => compact({ ...u })),
    trays: inv.trays.map((t) =>
      t.empty
        ? { unit: t.unit, slot: t.slot ?? undefined, trayIndex: t.trayIndex, empty: true }
        : compact({
            unit: t.unit,
            slot: t.slot,
            trayIndex: t.trayIndex,
            active: t.active || undefined,
            type: t.type,
            name: t.name,
            filamentId: t.filamentId,
            color: t.color ? `${t.color.name} ${t.color.hex}` : undefined,
            remainPct: t.remainPct,
          }),
    ),
  };
}

function tempStr(t: { current: number | null; target: number | null }): string | undefined {
  if (t.current === null) return undefined;
  return t.target
    ? `${Math.round(t.current)}/${Math.round(t.target)}°C`
    : `${Math.round(t.current)}°C`;
}

/** Drop null/undefined fields. */
export function compact<T extends Record<string, unknown>>(o: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== null && v !== undefined) out[k] = v;
  return out as Partial<T>;
}
