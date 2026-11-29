/**
 * STL / unsliced 3MF → .gcode.3mf through the Bambu Studio CLI.
 *
 * STL: machine preset from the printer's model and nozzle, process from the
 * template or the machine default, filament from a named preset or an AMS
 * tray (single color). All three are flattened (see profiles.ts) and written
 * to a scratch dir with any overrides applied.
 *
 * 3MF project: sliced with the settings saved in it. Changing printer or
 * filaments in a project is a GUI job.
 *
 * Output goes to <workspace>/sliced/ under a fresh name; nothing is
 * overwritten. Slicing never talks to a printer beyond reading status/AMS.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Config, PrinterConfig } from "../config/schema.js";
import type { Logger } from "../log.js";
import type { AmsTray } from "../model/types.js";
import { trayLabel } from "../ams/match.js";
import type { PrinterService } from "../printers/service.js";
import { resolveInWorkspace, resolveReadable } from "../safety/paths.js";
import { normalizeBedType, parse3mf, type ThreeMf } from "../threemf/parse.js";
import { locateSlicer, SlicerMissingError, type SlicerInstall } from "./locate.js";
import {
  applyOverrides,
  assertComplete,
  first,
  ProfileError,
  ProfileStore,
  str,
  type Preset,
} from "./profiles.js";
import { errorLines, runSlicer } from "./run.js";
import { loadTemplate, SLICER_BED, type BedType, type Template } from "./templates.js";

export type SliceParams = {
  file: string;
  printer?: PrinterConfig;
  template?: string;
  process?: string;
  filament?: string;
  tray?: number;
  bedType?: BedType;
  copies: number;
  orient: boolean;
  plate: number;
  overrides?: Record<string, string | number | boolean>;
};

export type SliceResult = {
  saved: string;
  seconds: number;
  input: "stl" | "3mf";
  printer?: string;
  profiles?: { machine: string; process: string; filament: string };
  filamentFrom?: string;
  bedType: string | null;
  overrides?: string[];
  plates: {
    plate: number;
    minutes: number | null;
    grams: number | null;
    objects: number;
    filaments: string[];
  }[];
  warnings: string[];
  next: string;
};

/** Holds the located install and the loaded preset index for the server's lifetime. */
export class Slicer {
  private install: Promise<SlicerInstall> | null = null;
  private store: Promise<ProfileStore> | null = null;

  constructor(
    private config: Config,
    private log: Logger,
  ) {}

  locate(): Promise<SlicerInstall> {
    this.install ??= locateSlicer(this.config.slicer);
    this.install.catch(() => (this.install = null)); // retry after a fix
    return this.install;
  }

  profiles(): Promise<ProfileStore> {
    this.store ??= this.locate().then(async (i) => {
      const s = new ProfileStore(i.roots);
      await s.load();
      return s;
    });
    this.store.catch(() => (this.store = null));
    return this.store;
  }

  /** For the capabilities probe. */
  async check(): Promise<{ ok: boolean; detail?: string; fix?: string }> {
    try {
      const i = await this.locate();
      await this.profiles();
      return { ok: true, detail: `Bambu Studio at ${i.bin}` };
    } catch (err) {
      const fix = err instanceof SlicerMissingError ? err.fix : undefined;
      return { ok: false, detail: (err as Error).message, fix };
    }
  }

  async slice(params: SliceParams, service: PrinterService): Promise<SliceResult> {
    const started = Date.now();
    const install = await this.locate();
    const cfg = this.config;
    const input = await resolveReadable(cfg.workspace.dir, cfg.workspace.readDirs, params.file);
    const kind = /\.stl$/i.test(input) ? "stl" : /\.3mf$/i.test(input) ? "3mf" : null;
    if (!kind) throw new Error("slice takes an .stl or an unsliced .3mf");
    if (/\.gcode\.3mf$/i.test(input)) throw new Error("That file is already sliced; use print_job");
    const st = await stat(input).catch(() => null);
    if (!st?.isFile()) throw new Error(`No such file: ${params.file}`);
    if (st.size > cfg.workspace.maxFileMB * 1024 * 1024) {
      throw new Error(`File is over the ${cfg.workspace.maxFileMB} MB limit`);
    }

    const ws = await resolveInWorkspace(cfg.workspace.dir, ".");
    const tmp = path.join(ws, ".slicing", randomUUID());
    await mkdir(path.join(tmp, "out"), { recursive: true });
    const warnings: string[] = [];
    try {
      let args: string[];
      let meta: Pick<SliceResult, "profiles" | "filamentFrom" | "overrides"> = {};
      let bedType: string | null = null;
      if (kind === "stl") {
        const prep = await this.prepareStl(params, service, tmp, warnings);
        meta = prep.meta;
        bedType = prep.bedType;
        args = [
          "--debug",
          "2",
          "--orient",
          params.orient ? "1" : "0",
          "--arrange",
          "1",
          "--load-settings",
          `${prep.files.machine};${prep.files.process}`,
          "--load-filaments",
          prep.files.filament,
          "--slice",
          "0",
          "--outputdir",
          path.join(tmp, "out"),
          "--export-3mf",
          "out.gcode.3mf",
          ...Array.from({ length: params.copies }, () => input),
        ];
      } else {
        await this.check3mfProject(input, params, warnings);
        args = [
          "--debug",
          "2",
          "--slice",
          String(params.plate),
          "--outputdir",
          path.join(tmp, "out"),
          "--export-3mf",
          "out.gcode.3mf",
          input,
        ];
      }

      this.log.info("slice start", { input: path.basename(input), printer: params.printer?.id });
      const run = await runSlicer(install.bin, args, {
        cwd: tmp,
        timeoutMs: cfg.slicer.timeoutSec * 1000,
      });
      const result = await readResult(path.join(tmp, "out", "result.json"));
      const outFile = path.join(tmp, "out", "out.gcode.3mf");
      const made = await access(outFile).then(
        () => true,
        () => false,
      );
      if (run.timedOut)
        throw new Error(`Slicing took over ${cfg.slicer.timeoutSec} s and was stopped`);
      if (run.code !== 0 || !made || (result && result.return_code !== 0)) {
        const why = [result?.error_string, ...errorLines(run.output)].filter(Boolean);
        throw new Error(`Slicing failed${why.length ? `: ${[...new Set(why)].join("; ")}` : ""}`);
      }
      for (const p of result?.sliced_plates ?? []) {
        if (p.warning_message) warnings.push(`plate ${p.id}: ${p.warning_message}`);
      }

      const parsed = parse3mf(new Uint8Array(await readFile(outFile)));
      checkOutput(parsed, params.printer, warnings);
      const saved = await saveOutput(ws, input, outFile);
      this.log.info("slice done", { saved, ms: Date.now() - started });

      const target = params.printer?.id ?? "auto";
      return {
        saved,
        seconds: Math.round((Date.now() - started) / 100) / 10,
        input: kind,
        printer: params.printer?.id,
        ...meta,
        bedType: normalizeBedType(bedType) ?? parsed.bedType,
        plates: parsed.plates
          .filter((p) => p.sliced)
          .map((p) => ({
            plate: p.index,
            minutes: p.predictionSec !== null ? Math.round(p.predictionSec / 60) : null,
            grams: p.weightG,
            objects: p.objects.length,
            filaments: p.filaments.map((f) =>
              [f.type, f.color, f.usedG !== null ? `${f.usedG} g` : null].filter(Boolean).join(" "),
            ),
          })),
        warnings,
        next: `print_job preflight file:"${saved}" printer:${target}`,
      };
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async prepareStl(
    params: SliceParams,
    service: PrinterService,
    tmp: string,
    warnings: string[],
  ) {
    const store = await this.profiles();
    const tpl: Template = params.template
      ? await loadTemplate(this.config.workspace.templatesDir, params.template)
      : {};
    const p = params.printer;
    if (!p) throw new Error("STL slicing needs a printer (for its model, nozzle and filament)");

    const status = await service.status(p).catch(() => null);
    let nozzle = status?.nozzle.diameter ?? null;
    if (!nozzle) {
      nozzle = 0.4;
      warnings.push("Couldn't read the nozzle size; assumed 0.4 mm");
    }
    const machine = store.machineFor(p.model, nozzle);

    const processName = params.process ?? tpl.process ?? str(machine.default_print_profile);
    if (!processName)
      throw new ProfileError(`No process preset given and ${machine.name} has no default`);
    if (!store.has("process", processName))
      throw new ProfileError(`No process preset named "${processName}"`);
    if (!store.compatible("process", processName, machine.name)) {
      throw new ProfileError(`Process "${processName}" isn't for ${machine.name}`);
    }
    let process = store.flatten("process", processName);

    // Filament: explicit preset, a tray, the template's preset, or the active/first loaded tray.
    let filament: Preset;
    let filamentFrom: string;
    const named = params.filament ?? (params.tray === undefined ? tpl.filament : undefined);
    if (named) {
      if (!store.has("filament", named))
        throw new ProfileError(`No filament preset named "${named}"`);
      if (!store.compatible("filament", named, machine.name)) {
        throw new ProfileError(`Filament "${named}" isn't for ${machine.name}`);
      }
      filament = { ...store.flatten("filament", named) };
      filamentFrom = `preset ${named}`;
    } else {
      const inv = await service.ams(p);
      const loaded = inv.trays.filter((t) => !t.empty);
      const tray: AmsTray | undefined =
        params.tray !== undefined
          ? inv.trays.find((t) => t.trayIndex === params.tray)
          : (loaded.find((t) => t.active) ?? loaded[0]);
      if (!tray) {
        throw new Error(
          params.tray !== undefined
            ? `No tray ${params.tray} on ${p.name}`
            : `${p.name} has no filament loaded`,
        );
      }
      if (tray.empty) throw new Error(`${trayLabel(tray)} is empty`);
      const hit = store.filamentForTray(machine.name, tray);
      if (!hit) {
        throw new ProfileError(
          `No preset for ${trayLabel(tray)} (${tray.filamentId ?? tray.type ?? "unknown"}); pass filament: "<preset name>"`,
        );
      }
      filament = { ...hit.preset };
      if (tray.color) filament.filament_colour = [tray.color.hex];
      filamentFrom = `tray ${tray.trayIndex} (${trayLabel(tray)})`;
      if (hit.how === "generic")
        warnings.push(`No exact preset for ${trayLabel(tray)}; used ${hit.preset.name}`);
      if (params.tray === undefined && loaded.length > 1) {
        warnings.push(
          `Picked ${tray.active ? "the active tray" : "the first loaded tray"}; pass tray to choose another`,
        );
      }
    }

    const bed = params.bedType ?? tpl.bedType ?? asBed(status?.bedType);
    const bedName = bed ? SLICER_BED[bed] : (str(machine.default_bed_type) ?? null);
    if (bedName) process = { ...process, curr_bed_type: bedName };

    const overrides = { ...tpl.overrides, ...params.overrides };
    let applied: string[] = [];
    if (Object.keys(overrides).length) {
      ({ preset: process, applied } = applyOverrides(process, overrides));
    }

    assertComplete(machine, process, filament);
    const files = {
      machine: path.join(tmp, "machine.json"),
      process: path.join(tmp, "process.json"),
      filament: path.join(tmp, "filament.json"),
    };
    await writeFile(files.machine, JSON.stringify(machine));
    await writeFile(files.process, JSON.stringify(process));
    await writeFile(files.filament, JSON.stringify(filament));

    const layer = Number(first(process.layer_height));
    if (!(layer > 0)) warnings.push("Process has no layer height");
    return {
      files,
      bedType: bedName,
      meta: {
        profiles: { machine: machine.name, process: processName, filament: filament.name },
        filamentFrom,
        overrides: applied.length ? applied : undefined,
      },
    };
  }

  private async check3mfProject(input: string, params: SliceParams, warnings: string[]) {
    if (
      params.template ||
      params.process ||
      params.filament ||
      params.tray !== undefined ||
      params.overrides ||
      params.bedType ||
      params.copies > 1
    ) {
      throw new Error(
        "A 3MF project slices with its own settings. To change printer, filaments or settings, open it in Bambu Studio; or slice the STL instead.",
      );
    }
    const parsed = parse3mf(new Uint8Array(await readFile(input)));
    if (parsed.sliced) throw new Error("That file is already sliced; use print_job");
    const p = params.printer;
    if (p && parsed.printerModel && parsed.printerModel !== p.model) {
      throw new Error(
        `The project is set up for ${parsed.printerModelName ?? parsed.printerModel}, but ${p.name} is ${p.model}. Switch the printer in Bambu Studio first.`,
      );
    }
    if (!parsed.printerModel) warnings.push("The project doesn't say which printer it's for");
  }
}

function asBed(v: string | null | undefined): BedType | undefined {
  return v && v in SLICER_BED ? (v as BedType) : undefined;
}

type CliResult = {
  return_code: number;
  error_string?: string;
  sliced_plates?: { id: number; warning_message?: string }[];
};

async function readResult(file: string): Promise<CliResult | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as CliResult;
  } catch {
    return null;
  }
}

/** The output must be sliced, for the right model, and say so plainly about multi-color. */
function checkOutput(
  parsed: ThreeMf,
  printer: PrinterConfig | undefined,
  warnings: string[],
): void {
  if (!parsed.sliced) throw new Error("The slicer produced a file with no gcode");
  if (printer && parsed.printerModel !== printer.model) {
    throw new Error(
      `Sliced output is for ${parsed.printerModelName ?? parsed.printerModel ?? "an unknown printer"}, not ${printer.model}; not saved`,
    );
  }
  const multi = parsed.plates.some((p) => p.filaments.length > 1);
  if (multi) {
    warnings.push(
      "Multi-color: CLI slicing is best-effort here. Check it in Bambu Studio's preview, or slice it there.",
    );
  }
}

/** <workspace>/sliced/<stem>.gcode.3mf, then .v2, .v3…; never overwrites. */
async function saveOutput(ws: string, input: string, outFile: string): Promise<string> {
  const dir = path.join(ws, "sliced");
  await mkdir(dir, { recursive: true });
  const stem = path
    .basename(input)
    .replace(/\.(stl|3mf)$/i, "")
    .replace(/[^\w.-]+/g, "_")
    .slice(0, 40);
  for (let n = 1; n < 1000; n++) {
    const name = n === 1 ? `${stem}.gcode.3mf` : `${stem}.v${n}.gcode.3mf`;
    try {
      await copyFile(outFile, path.join(dir, name), constants.COPYFILE_EXCL);
      return path.join("sliced", name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new Error("Too many versions of this file in sliced/");
}
