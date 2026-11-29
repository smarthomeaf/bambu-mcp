/**
 * Bambu Studio preset store and flattener.
 *
 * Presets are JSON files in `<root>/{machine,process,filament}/`. A preset
 * names its parent with `inherits` and may pull in templates with `include`.
 * The CLI only applies the keys written in the file it is given, so a preset
 * passed as-is loses everything it inherits — including the machine start
 * gcode (checked on Bambu Studio 2.08: 46 chars instead of ~20 000). We
 * resolve the chain ourselves and hand the CLI one self-contained file.
 *
 * Merge order: parent < includes (in order) < the preset's own keys.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { modelFromName } from "../threemf/parse.js";

export type PresetType = "machine" | "process" | "filament";
export const PRESET_TYPES: PresetType[] = ["machine", "process", "filament"];

export type Preset = Record<string, unknown> & { name: string };

type Entry = { name: string; type: PresetType; file: string; raw: Preset; user: boolean };

export class ProfileError extends Error {
  override name = "ProfileError";
}

export type ProfileRoots = { system: string[]; user: string[] };

export class ProfileStore {
  private index: Map<string, Entry> | null = null;
  private flat = new Map<string, Preset>();

  constructor(private roots: ProfileRoots) {}

  /** Earlier roots win on name clashes; user presets beat system ones. */
  async load(): Promise<void> {
    if (this.index) return;
    const index = new Map<string, Entry>();
    const add = async (root: string, user: boolean) => {
      for (const type of PRESET_TYPES) {
        for (const file of await jsonFiles(path.join(root, type))) {
          const raw = await readJson(file);
          if (!raw || typeof raw.name !== "string") continue;
          const key = `${type}:${raw.name}`;
          if (!index.has(key)) index.set(key, { name: raw.name, type, file, raw, user });
        }
      }
    };
    for (const r of this.roots.user) await add(r, true);
    for (const r of this.roots.system) await add(r, false);
    if (![...index.values()].some((e) => e.type === "machine" && !e.user)) {
      throw new ProfileError(
        `No Bambu Studio system presets found (looked in ${this.roots.system.join(", ") || "nowhere"})`,
      );
    }
    this.index = index;
  }

  private entry(type: PresetType, name: string): Entry {
    const e = this.index?.get(`${type}:${name}`);
    if (!e) throw new ProfileError(`No ${type} preset named "${name}"`);
    return e;
  }

  has(type: PresetType, name: string): boolean {
    return !!this.index?.has(`${type}:${name}`);
  }

  /** The preset with its whole inherits/include chain merged in. */
  flatten(type: PresetType, name: string, seen: string[] = []): Preset {
    const key = `${type}:${name}`;
    const cached = this.flat.get(key);
    if (cached) return cached;
    if (seen.includes(key)) throw new ProfileError(`Preset inheritance loops at "${name}"`);
    if (seen.length > 32) throw new ProfileError(`Preset chain too deep at "${name}"`);
    const { raw } = this.entry(type, name);
    let acc: Record<string, unknown> = {};
    if (typeof raw.inherits === "string" && raw.inherits) {
      acc = { ...this.flatten(type, raw.inherits, [...seen, key]) };
    }
    const includes = Array.isArray(raw.include) ? raw.include : [];
    for (const inc of includes) {
      if (typeof inc === "string") Object.assign(acc, this.flatten(type, inc, [...seen, key]));
    }
    const own: Record<string, unknown> = { ...raw };
    delete own.inherits;
    delete own.include;
    const out = { ...acc, ...own, name } as Preset;
    this.flat.set(key, out);
    return out;
  }

  /** Presets a user can pick (system "instantiation" ones, plus all user presets). */
  list(type: PresetType): Entry[] {
    return [...(this.index?.values() ?? [])].filter(
      (e) => e.type === type && (e.user || e.raw.instantiation === "true"),
    );
  }

  /** Is this process/filament preset meant for that machine preset? */
  compatible(type: "process" | "filament", name: string, machine: string): boolean {
    const list = this.flatten(type, name).compatible_printers;
    return !Array.isArray(list) || list.length === 0 || list.includes(machine);
  }

  /** Machine preset for our model key + nozzle, e.g. ("x1c", 0.4) → "Bambu Lab X1 Carbon 0.4 nozzle". */
  machineFor(model: string, nozzle: number): Preset {
    const hits = this.list("machine")
      .filter((e) => !e.user)
      .map((e) => this.flatten("machine", e.name))
      .filter((m) => modelFromName(str(m.printer_model)) === model)
      .filter((m) => Number(first(m.nozzle_diameter)) === nozzle);
    const hit = hits[0];
    if (!hit)
      throw new ProfileError(
        `No Bambu Studio machine preset for ${model} with a ${nozzle} mm nozzle`,
      );
    return hit;
  }

  processesFor(machine: string): Preset[] {
    return this.list("process")
      .filter((e) => this.compatible("process", e.name, machine))
      .map((e) => this.flatten("process", e.name));
  }

  filamentsFor(machine: string): Preset[] {
    return this.list("filament")
      .filter((e) => this.compatible("filament", e.name, machine))
      .map((e) => this.flatten("filament", e.name));
  }

  /**
   * Filament preset for an AMS tray: same Bambu id (tray_info_idx) first,
   * then a Generic preset of the same type. User presets are skipped here so
   * a personal tweak isn't picked silently; name one explicitly to use it.
   */
  filamentForTray(
    machine: string,
    tray: { filamentId: string | null; type: string | null },
  ): { preset: Preset; how: "id" | "generic" } | null {
    const all = this.list("filament")
      .filter((e) => !e.user && this.compatible("filament", e.name, machine))
      .map((e) => this.flatten("filament", e.name));
    if (tray.filamentId) {
      const byId = all.find((f) => f.filament_id === tray.filamentId);
      if (byId) return { preset: byId, how: "id" };
    }
    const type = tray.type?.replace(/-AMS$/i, "").toUpperCase();
    if (!type) return null;
    const generic = all.find(
      (f) => str(first(f.filament_type))?.toUpperCase() === type && /^Generic\b/i.test(f.name),
    );
    return generic ? { preset: generic, how: "generic" } : null;
  }
}

/**
 * Sanity checks on flattened presets before they reach the CLI. A missing
 * start gcode means no homing/levelling/purge on a real machine.
 */
export function assertComplete(machine: Preset, process: Preset, filament: Preset): void {
  const start = str(machine.machine_start_gcode) ?? "";
  if (start.length < 200 || !str(machine.printer_model)) {
    throw new ProfileError(
      `Machine preset "${machine.name}" resolved without a start gcode or model; refusing to slice`,
    );
  }
  if (!(Number(first(process.layer_height)) > 0)) {
    throw new ProfileError(`Process preset "${process.name}" has no layer height`);
  }
  if (!str(first(filament.filament_type)) || !(Number(first(filament.filament_density)) > 0)) {
    throw new ProfileError(`Filament preset "${filament.name}" resolved without a type or density`);
  }
}

/**
 * Apply user overrides to a flattened process preset. Only keys the process
 * already has, and never gcode (that would be arbitrary commands to the
 * machine). Values follow the existing shape: arrays stay arrays, "20%" keeps
 * its percent sign, booleans become "1"/"0".
 */
export function applyOverrides(
  process: Preset,
  overrides: Record<string, string | number | boolean>,
): { preset: Preset; applied: string[] } {
  const out: Preset = { ...process };
  const applied: string[] = [];
  for (const [key, value] of Object.entries(overrides)) {
    if (/gcode|^(name|inherits|include|from|setting_id|compatible_printers.*)$/i.test(key)) {
      throw new ProfileError(`"${key}" can't be overridden`);
    }
    if (!(key in process)) {
      throw new ProfileError(`"${key}" isn't a setting of process "${process.name}"`);
    }
    const current = process[key];
    const sample = Array.isArray(current) ? current[0] : current;
    let v = typeof value === "boolean" ? (value ? "1" : "0") : String(value);
    if (typeof sample === "string" && sample.endsWith("%") && !v.endsWith("%")) v += "%";
    out[key] = Array.isArray(current) ? current.map(() => v) : v;
    applied.push(`${key}=${v}`);
  }
  return { preset: out, applied };
}

export function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

export function first(v: unknown): unknown {
  return Array.isArray(v) ? v[0] : v;
}

async function jsonFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string, depth: number) => {
    const items = await readdir(d, { withFileTypes: true }).catch(() => []);
    for (const it of items) {
      const p = path.join(d, it.name);
      if (it.isDirectory() && depth < 3) await walk(p, depth + 1);
      else if (it.isFile() && it.name.endsWith(".json")) out.push(p);
    }
  };
  await walk(dir, 0);
  return out.sort();
}

async function readJson(file: string): Promise<Preset | null> {
  try {
    const v: unknown = JSON.parse(await readFile(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Preset) : null;
  } catch {
    return null;
  }
}
