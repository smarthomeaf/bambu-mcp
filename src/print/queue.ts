/**
 * Print queue across printers. A queued job is a sliced file plus the
 * print_job options to use. The queue never starts anything: `next` finds the
 * first job (FIFO) that passes preflight on a free printer and returns that
 * plan, and starting it still goes through `print_job start` + confirm.
 *
 * Stored as JSON in <workspace>/queue.json so it survives restarts.
 */
import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { Config } from "../config/schema.js";
import { resolveInWorkspace } from "../safety/paths.js";
import {
  choosePrinter,
  loadJobFile,
  planJob,
  type JobDeps,
  type JobOptions,
  type JobPlan,
} from "./job.js";

const entrySchema = z.object({
  id: z.string(),
  file: z.string(), // as the user gave it
  abs: z.string(), // resolved, for matching on start
  printer: z.string().optional(), // pinned printer id; unset = any
  plate: z.number().int().min(1),
  ams: z.union([z.literal("auto"), z.literal("none"), z.array(z.number().int())]),
  calibrate: z.enum(["full", "bed_leveling", "none"]),
  timelapse: z.boolean(),
  addedAt: z.string(),
});
export type QueueEntry = z.infer<typeof entrySchema>;
const fileSchema = z.object({ jobs: z.array(entrySchema) });

export type QueueJobArgs = Pick<QueueEntry, "plate" | "ams" | "calibrate" | "timelapse">;

/** The same option mapping print_job uses. */
export function jobOptions(a: QueueJobArgs): JobOptions {
  const full = a.calibrate === "full";
  return {
    plate: a.plate,
    ams: a.ams === "none" ? "auto" : a.ams,
    useAms: a.ams !== "none",
    bedLeveling: a.calibrate !== "none",
    flowCali: full,
    vibrationCali: full,
    layerInspect: full,
    timelapse: a.timelapse,
  };
}

let lock: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = lock.then(fn);
  lock = run.catch(() => undefined);
  return run;
}

export class PrintQueue {
  constructor(private config: Config) {}

  private async file(): Promise<string> {
    return resolveInWorkspace(this.config.workspace.dir, "queue.json");
  }

  async list(): Promise<QueueEntry[]> {
    const f = await this.file();
    const text = await readFile(f, "utf8").catch(() => null);
    if (!text) return [];
    const parsed = fileSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new Error(`queue.json is invalid; fix or delete ${f}`);
    return parsed.data.jobs;
  }

  private async save(jobs: QueueEntry[]): Promise<void> {
    const f = await this.file();
    const tmp = path.join(path.dirname(f), `.queue.${process.pid}.tmp`);
    await writeFile(tmp, JSON.stringify({ jobs }, null, 2) + "\n");
    await rename(tmp, f); // atomic replace
  }

  /** Validate the file (exists, sliced) and append it. */
  add(file: string, printer: string | undefined, a: QueueJobArgs): Promise<QueueEntry> {
    return serial(async () => {
      const loaded = await loadJobFile(this.config, file);
      if (!loaded.parsed.sliced) throw new Error("Only sliced files (.gcode.3mf) can be queued");
      if (!loaded.parsed.plates.some((p) => p.index === a.plate && p.sliced)) {
        throw new Error(`Plate ${a.plate} isn't sliced in that file`);
      }
      const jobs = await this.list();
      if (jobs.length >= 100) throw new Error("The queue is full (100 jobs)");
      const entry: QueueEntry = {
        id: randomBytes(3).toString("hex"),
        file,
        abs: loaded.path,
        printer,
        ...a,
        addedAt: new Date().toISOString(),
      };
      await this.save([...jobs, entry]);
      return entry;
    });
  }

  remove(id: string): Promise<QueueEntry> {
    return serial(async () => {
      const jobs = await this.list();
      const hit = jobs.find((j) => j.id === id);
      if (!hit) throw new Error(`No queued job "${id}"`);
      await this.save(jobs.filter((j) => j !== hit));
      return hit;
    });
  }

  /** After a successful start: drop the first queued job for that file and printer. */
  started(abs: string, printer: string): Promise<QueueEntry | null> {
    return serial(async () => {
      const jobs = await this.list().catch(() => []);
      const hit = jobs.find((j) => j.abs === abs && (!j.printer || j.printer === printer));
      if (hit) await this.save(jobs.filter((j) => j !== hit));
      return hit ?? null;
    });
  }

  /**
   * First job (FIFO) that passes preflight on a printer. `only` limits the
   * printers considered. Read-only: nothing is uploaded or started.
   */
  async next(
    deps: JobDeps,
    only?: string,
  ): Promise<
    | { job: QueueEntry; plan: JobPlan; why: string }
    | { job: null; skipped: { id: string; file: string; why: string }[] }
  > {
    const skipped: { id: string; file: string; why: string }[] = [];
    for (const job of await this.list()) {
      if (only && job.printer && job.printer !== only) {
        skipped.push({ id: job.id, file: job.file, why: `pinned to ${job.printer}` });
        continue;
      }
      const loaded = await loadJobFile(this.config, job.file).catch((err: unknown) => err as Error);
      if (loaded instanceof Error) {
        skipped.push({ id: job.id, file: job.file, why: loaded.message });
        continue;
      }
      const opts = jobOptions(job);
      const target = job.printer ?? only;
      if (target) {
        const plan = await planJob(deps, deps.registry.get(target), loaded, opts);
        if (plan.passed) return { job, plan, why: `${plan.printerName} passes every check` };
        skipped.push({ id: job.id, file: job.file, why: failReason(plan) });
        continue;
      }
      const auto = await choosePrinter(deps, loaded, opts);
      if (auto.chosen) return { job, plan: auto.chosen, why: auto.why };
      skipped.push({
        id: job.id,
        file: job.file,
        why: auto.candidates.map((c) => `${c.printer}: ${c.reason}`).join("; "),
      });
    }
    return { job: null, skipped };
  }
}

function failReason(plan: JobPlan): string {
  return (
    plan.blocked ??
    plan.checks
      .filter((c) => c.status === "fail")
      .map((c) => c.message)
      .join("; ")
  );
}
