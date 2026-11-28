/**
 * Print a pre-sliced .gcode.3mf (SPEC §6.6, §7).
 *
 * planJob() reads the file, live status and AMS, matches filaments, runs the
 * preflight and picks the start route, sending nothing. startJob() re-plans
 * with fresh state and, only if every check still passes, uploads over FTPS
 * and starts the print. Callers enforce confirm.
 */
import { readFile, stat } from "node:fs/promises";
import { manualMapping, matchFilaments, type MatchResult } from "../ams/match.js";
import { projectFile } from "../bambu/commands.js";
import { uploadFile } from "../bambu/ftps.js";
import type { CommandAck } from "../bambu/mqtt.js";
import type { Config, PrinterConfig } from "../config/schema.js";
import type { Logger } from "../log.js";
import type { AmsInventory, PrinterStatus } from "../model/types.js";
import type { PrinterService } from "../printers/service.js";
import type { PrinterRegistry } from "../registry/registry.js";
import { resolveReadable } from "../safety/paths.js";
import { preflight, preflightPassed, sanitizeRemoteName, type Check } from "../safety/preflight.js";
import { safeErrorMessage, type Redactor } from "../safety/redact.js";
import { parse3mf, type ThreeMf, type ThreeMfPlate } from "../threemf/parse.js";

export type JobDeps = {
  config: Config;
  registry: PrinterRegistry;
  service: PrinterService;
  log: Logger;
  redactor: Redactor;
};

export type JobOptions = {
  plate: number;
  ams?: "auto" | number[];
  useAms?: boolean;
  bedLeveling?: boolean;
  flowCali?: boolean;
  vibrationCali?: boolean;
  layerInspect?: boolean;
  timelapse?: boolean;
  ignoreHms?: boolean;
};

export type LoadedFile = {
  path: string;
  name: string;
  size: number;
  data: Uint8Array;
  parsed: ThreeMf;
};

export type JobPlan = {
  printer: string;
  printerName: string;
  file: string;
  plate: number;
  remoteName: string;
  estimate: { minutes: number | null; grams: number | null };
  flags: Required<Omit<JobOptions, "plate" | "ams" | "ignoreHms">>;
  ams: MatchResult | null;
  checks: Check[];
  passed: boolean;
  route: { upload: "ftps"; start: "ha" | "direct" | null; detail: string };
  warnings: string[];
  blocked?: string;
  fix?: string;
};

export async function loadJobFile(config: Config, userPath: string): Promise<LoadedFile> {
  const path = await resolveReadable(config.workspace.dir, config.workspace.readDirs, userPath);
  if (!/\.3mf$/i.test(path)) throw new Error("Expected a .3mf / .gcode.3mf file");
  const st = await stat(path).catch(() => null);
  if (!st?.isFile()) throw new Error(`No such file: ${userPath}`);
  if (st.size > config.workspace.maxFileMB * 1024 * 1024) {
    throw new Error(
      `File is ${(st.size / 1048576).toFixed(1)} MB, over the ${config.workspace.maxFileMB} MB limit`,
    );
  }
  const data = new Uint8Array(await readFile(path));
  return { path, name: path.split("/").pop() ?? path, size: st.size, data, parsed: parse3mf(data) };
}

/** What `print_job inspect` shows. */
export function describeFile(f: LoadedFile) {
  return {
    file: f.name,
    sizeMB: Number((f.size / 1048576).toFixed(2)),
    sliced: f.parsed.sliced,
    printer: f.parsed.printerModelName ?? f.parsed.printerModel,
    nozzle: f.parsed.nozzleDiameter,
    bedType: f.parsed.bedType,
    plates: f.parsed.plates.map((p) => ({
      plate: p.index,
      sliced: p.sliced,
      minutes: p.predictionSec !== null ? Math.round(p.predictionSec / 60) : undefined,
      grams: p.weightG ?? undefined,
      bedType: p.bedType ?? undefined,
      objects: p.objects.length,
      filaments: p.filaments.map(
        (x) =>
          `${x.id}: ${[x.type, x.color, x.filamentId].filter(Boolean).join(" ")}${x.usedG !== null ? ` (${x.usedG} g)` : ""}`,
      ),
    })),
  };
}

export async function planJob(
  deps: JobDeps,
  p: PrinterConfig,
  file: LoadedFile,
  o: JobOptions,
): Promise<JobPlan> {
  const plate = file.parsed.plates.find((x) => x.index === o.plate);
  const useAms = o.useAms ?? true;
  const flags = {
    useAms,
    bedLeveling: o.bedLeveling ?? true,
    flowCali: o.flowCali ?? true,
    vibrationCali: o.vibrationCali ?? true,
    layerInspect: o.layerInspect ?? true,
    timelapse: o.timelapse ?? false,
  };
  let status: PrinterStatus | null = null;
  let statusError: string | undefined;
  try {
    status = await deps.service.status(p);
  } catch (err) {
    statusError = safeErrorMessage(err, deps.redactor);
  }
  let inventory: AmsInventory | null = null;
  if (useAms) inventory = await deps.service.ams(p).catch(() => null);
  const required = requiredFilaments(plate);
  const ams: MatchResult | null =
    !useAms || !inventory
      ? null
      : Array.isArray(o.ams)
        ? manualMapping(required, o.ams, inventory.trays)
        : matchFilaments(required, inventory.trays);
  const remoteName = sanitizeRemoteName(file.name);
  const checks = preflight({
    printer: p,
    status,
    statusError,
    file: file.parsed,
    plate,
    plateIndex: o.plate,
    ams,
    useAms,
    fileSizeBytes: file.size,
    remoteName,
    config: deps.config,
    ignoreHms: o.ignoreHms,
  });

  // Route: upload is always FTPS; start via direct MQTT (needs Developer Mode)
  // or ha-bambulab's print_project_file (unverified without it).
  const ctx = await deps.service.controlContext(p);
  const warnings: string[] = [];
  let start: JobPlan["route"]["start"] = null;
  let detail = "";
  let blocked: string | undefined;
  let fix: string | undefined;
  if (p.control === "readonly") {
    blocked = `${p.name} is configured read-only`;
  } else if (!ctx.directTarget) {
    blocked = `Can't upload to ${p.name}: ${ctx.directError?.message ?? "no direct access"}`;
    fix = ctx.directError?.fix;
  } else if (ctx.devMode !== false && p.control !== "ha") {
    start = "direct";
    detail = "Upload over FTPS, start with project_file over MQTT";
    if (ctx.devMode === null)
      warnings.push("Developer Mode state is unknown; the printer may ignore the start command.");
  } else if (ctx.haMap && p.control !== "direct") {
    start = "ha";
    detail = "Upload over FTPS, start with Home Assistant bambu_lab.print_project_file";
    warnings.push(
      "Starting through Home Assistant without Developer Mode is unverified. Watch the printer after confirming.",
    );
  } else {
    blocked = `Can't start a print on ${p.name}: Developer LAN mode is off and Home Assistant isn't available`;
    fix = "On the printer: Settings > Network > enable LAN Only Mode, then Developer Mode";
  }

  return {
    printer: p.id,
    printerName: p.name,
    file: file.name,
    plate: o.plate,
    remoteName,
    estimate: {
      minutes: plate?.predictionSec != null ? Math.round(plate.predictionSec / 60) : null,
      grams: plate?.weightG ?? null,
    },
    flags,
    ams,
    checks,
    passed: preflightPassed(checks) && !blocked,
    route: { upload: "ftps", start, detail },
    warnings,
    blocked,
    fix,
  };
}

/** Only the filaments this plate uses (sliced files say; else all project filaments). */
function requiredFilaments(plate: ThreeMfPlate | undefined) {
  if (!plate) return [];
  const used = plate.filaments.filter((f) => f.usedG === null || f.usedG > 0);
  return used.length ? used : plate.filaments;
}

export type AutoChoice = {
  chosen: JobPlan | null;
  why: string;
  candidates: { printer: string; ok: boolean; reason: string }[];
};

/** printer: "auto" — idle, preflight clean, AMS has everything; ties go to most remaining filament. */
export async function choosePrinter(
  deps: JobDeps,
  file: LoadedFile,
  o: JobOptions,
): Promise<AutoChoice> {
  const plans = await Promise.all(deps.registry.printers.map((p) => planJob(deps, p, file, o)));
  const candidates = plans.map((pl) => {
    const fail = pl.checks.filter((c) => c.status === "fail").map((c) => c.message);
    return {
      printer: pl.printer,
      ok: pl.passed,
      reason: pl.passed ? "all checks pass" : (pl.blocked ?? fail.join("; ")),
    };
  });
  const ok = plans.filter((pl) => pl.passed);
  if (!ok.length) return { chosen: null, why: "No printer passes every check", candidates };
  const score = (pl: JobPlan) =>
    (pl.ams?.assignments ?? []).reduce((n, a) => n + (a.remainPct ?? 50), 0);
  ok.sort((a, b) => score(b) - score(a));
  const best = ok[0] as JobPlan;
  const why =
    ok.length === 1
      ? `${best.printerName} is the only printer that passes every check`
      : `${best.printerName} passes every check and has the most of the needed filament left`;
  return { chosen: best, why, candidates };
}

export type StartResult = {
  done: boolean;
  printer: string;
  uploaded?: string;
  route?: "ha" | "direct";
  detail: string;
  ack?: CommandAck;
};

export async function uploadOnly(
  deps: JobDeps,
  p: PrinterConfig,
  file: LoadedFile,
): Promise<string> {
  const remote = sanitizeRemoteName(file.name);
  const path = await deps.service.withPrinterFtps(p, (c) => uploadFile(c, file.path, remote));
  deps.log.info("upload", { printer: p.id, remote: path, bytes: file.size });
  return path;
}

export async function startJob(
  deps: JobDeps,
  p: PrinterConfig,
  file: LoadedFile,
  o: JobOptions,
): Promise<StartResult> {
  // Fresh plan: state may have changed since the preview.
  const pl = await planJob(deps, p, file, o);
  if (!pl.passed || !pl.route.start) {
    return {
      done: false,
      printer: p.id,
      detail: `Not started: ${
        pl.blocked ??
        pl.checks
          .filter((c) => c.status === "fail")
          .map((c) => c.message)
          .join("; ")
      }`,
    };
  }
  const plate = file.parsed.plates.find((x) => x.index === o.plate);
  let remotePath: string;
  try {
    remotePath = await uploadOnly(deps, p, file);
  } catch (err) {
    return {
      done: false,
      printer: p.id,
      detail: `Upload failed: ${safeErrorMessage(err, deps.redactor)}`,
    };
  }
  const mapping = pl.ams?.mapping ?? [-1, -1, -1, -1, -1];
  try {
    if (pl.route.start === "direct") {
      const ctx = await deps.service.controlContext(p);
      if (!ctx.directTarget)
        throw new Error(ctx.directError?.message ?? "Direct access unavailable");
      const ack = await deps.service.runDirect(p, ctx.directTarget, (m) =>
        m.command(
          (seq) =>
            projectFile(seq, {
              plate: o.plate,
              remotePath,
              md5: plate?.gcodeMd5 ?? null,
              amsMapping: mapping,
              useAms: pl.flags.useAms,
              bedType: plate?.bedType ?? undefined,
              timelapse: pl.flags.timelapse,
              bedLeveling: pl.flags.bedLeveling,
              flowCali: pl.flags.flowCali,
              vibrationCali: pl.flags.vibrationCali,
              layerInspect: pl.flags.layerInspect,
            }),
          5000,
        ),
      );
      const failed = ack.acked && ack.result === "fail";
      deps.log.info("print start", {
        printer: p.id,
        file: remotePath,
        plate: o.plate,
        route: "direct",
        outcome: failed ? "rejected" : ack.acked ? "acked" : "no-ack",
      });
      return {
        done: !failed,
        printer: p.id,
        uploaded: remotePath,
        route: "direct",
        ack,
        detail: failed
          ? `The printer rejected the print${ack.reason ? `: ${ack.reason}` : ""}`
          : "Print sent. Watch the first layer (status / camera).",
      };
    }
    const ctx = await deps.service.controlContext(p);
    if (!ctx.haMap) throw new Error(`Home Assistant became unavailable: ${ctx.haError ?? ""}`);
    await ctx.haMap.ha.callService("bambu_lab", "print_project_file", {
      device_id: ctx.haMap.map.deviceId,
      filepath: remotePath.replace(/^\//, ""),
      plate: o.plate,
      timelapse: pl.flags.timelapse,
      bed_leveling: pl.flags.bedLeveling,
      flow_cali: pl.flags.flowCali,
      vibration_cali: pl.flags.vibrationCali,
      layer_inspect: pl.flags.layerInspect,
      use_ams: pl.flags.useAms,
      ams_mapping: mapping.join(","),
    });
    deps.log.info("print start", {
      printer: p.id,
      file: remotePath,
      plate: o.plate,
      route: "ha",
      outcome: "sent",
    });
    return {
      done: true,
      printer: p.id,
      uploaded: remotePath,
      route: "ha",
      detail: "Print sent via Home Assistant. Check status to confirm it started.",
    };
  } catch (err) {
    return {
      done: false,
      printer: p.id,
      uploaded: remotePath,
      detail: `Uploaded, but starting failed: ${safeErrorMessage(err, deps.redactor)}`,
    };
  }
}
