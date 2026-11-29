import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import {
  choosePrinter,
  describeFile,
  loadJobFile,
  planJob,
  startJob,
  uploadOnly,
  type JobDeps,
  type JobPlan,
} from "../print/job.js";
import { jobOptions, PrintQueue } from "../print/queue.js";
import { errorResult, jsonResult } from "./result.js";

export function registerPrintJobTool(server: McpServer, ctx: AppContext): void {
  const queue = new PrintQueue(ctx.config);
  server.registerTool(
    "print_job",
    {
      description:
        "Print a sliced .gcode.3mf. inspect/objects/preflight are read-only. start/upload without confirm:true return a preview. printer may be 'auto'. queue_add/queue/queue_remove(id); queue_next picks a job for a free printer (never starts it).",
      inputSchema: {
        action: z.enum([
          "inspect",
          "objects",
          "preflight",
          "start",
          "upload",
          "queue_add",
          "queue",
          "queue_remove",
          "queue_next",
        ]),
        file: z.string().optional(),
        id: z.string().optional(),
        printer: z.string().optional(),
        plate: z.number().int().min(1).max(99).default(1),
        ams: z
          .union([z.enum(["auto", "none"]), z.array(z.number().int().min(0).max(254))])
          .default("auto")
          .describe("or trayIndex per filament"),
        calibrate: z.enum(["full", "bed_leveling", "none"]).default("full"),
        timelapse: z.boolean().default(false),
        ignoreHms: z.boolean().default(false),
        snapshot: z.boolean().default(false).describe("attach a bed photo"),
        confirm: z.boolean().default(false),
      },
      annotations: { destructiveHint: true, readOnlyHint: false },
    },
    async (args) => {
      try {
        const deps: JobDeps = {
          config: ctx.config,
          registry: ctx.registry,
          service: ctx.printers,
          log: ctx.log,
          redactor: ctx.redactor,
        };
        const auto_ = !args.printer || args.printer.trim().toLowerCase() === "auto";
        const jobArgs = {
          plate: args.plate,
          ams: args.ams,
          calibrate: args.calibrate,
          timelapse: args.timelapse,
        };

        if (args.action === "queue") return jsonResult({ jobs: await queue.list() }, ctx.redactor);
        if (args.action === "queue_remove") {
          if (!args.id) throw new Error("queue_remove needs id");
          return jsonResult({ done: true, removed: await queue.remove(args.id) }, ctx.redactor);
        }
        if (args.action === "queue_next") {
          const only = auto_ ? undefined : ctx.registry.get(args.printer ?? "").id;
          const r = await queue.next(deps, only);
          if (!r.job) {
            return jsonResult(
              {
                job: null,
                why: "No queued job passes preflight on a free printer",
                skipped: r.skipped,
              },
              ctx.redactor,
            );
          }
          return jsonResult(
            {
              job: r.job.id,
              chosenBecause: r.why,
              ...viewPlan(r.plan),
              next: `Nothing was sent. To print it: print_job start file:"${r.job.file}" printer:${r.plan.printer} with the same options; show the preview and get the user's OK first.`,
            },
            ctx.redactor,
          );
        }

        if (!args.file) throw new Error(`${args.action} needs file`);
        if (args.action === "queue_add") {
          const pinned = auto_ ? undefined : ctx.registry.get(args.printer ?? "").id;
          const entry = await queue.add(args.file, pinned, jobArgs);
          return jsonResult(
            { done: true, queued: entry, position: (await queue.list()).length },
            ctx.redactor,
          );
        }

        const file = await loadJobFile(ctx.config, args.file);
        const opts = { ...jobOptions(jobArgs), ignoreHms: args.ignoreHms };

        if (args.action === "inspect") return jsonResult(describeFile(file), ctx.redactor);
        if (args.action === "objects") {
          const plate = file.parsed.plates.find((p) => p.index === args.plate);
          if (!plate) throw new Error(`No plate ${args.plate} in the file`);
          return jsonResult({ plate: plate.index, objects: plate.objects }, ctx.redactor);
        }

        // Pick the printer.
        let auto: Awaited<ReturnType<typeof choosePrinter>> | undefined;
        let plan: JobPlan;
        if (auto_) {
          auto = await choosePrinter(deps, file, opts);
          if (!auto.chosen) {
            return {
              ...jsonResult(
                { done: false, why: auto.why, candidates: auto.candidates },
                ctx.redactor,
              ),
              isError: true,
            };
          }
          plan = auto.chosen;
        } else {
          plan = await planJob(deps, ctx.registry.get(args.printer ?? ""), file, opts);
        }
        const p = ctx.registry.get(plan.printer);
        const choice = auto ? { chosenBecause: auto.why, candidates: auto.candidates } : {};
        const view = viewPlan(plan);

        if (args.action === "preflight") {
          return withSnapshot(
            ctx,
            p.id,
            args.snapshot,
            jsonResult({ ...choice, ...view }, ctx.redactor),
          );
        }
        if (args.action === "upload") {
          if (!args.confirm) {
            return jsonResult(
              {
                preview: true,
                ...choice,
                printer: p.id,
                uploadAs: `/cache/${plan.remoteName}`,
                next: "Call again with confirm: true to upload (no print starts).",
              },
              ctx.redactor,
            );
          }
          const remote = await uploadOnly(deps, p, file);
          return jsonResult({ done: true, printer: p.id, uploaded: remote }, ctx.redactor);
        }
        // start
        if (!plan.passed) {
          return withSnapshot(ctx, p.id, args.snapshot, {
            ...jsonResult({ ...choice, ...view, done: false }, ctx.redactor),
            isError: true,
          });
        }
        if (!args.confirm) {
          return withSnapshot(
            ctx,
            p.id,
            args.snapshot,
            jsonResult(
              {
                preview: true,
                ...choice,
                ...view,
                next: "Nothing was sent. Show this to the user, have them confirm the bed is clear, then call again with confirm: true.",
              },
              ctx.redactor,
            ),
          );
        }
        const started = await startJob(deps, p, file, opts);
        const dequeued = started.done ? await queue.started(file.path, p.id) : null;
        return jsonResult(
          { ...choice, ...started, dequeued: dequeued?.id ?? undefined },
          ctx.redactor,
        );
      } catch (err) {
        return errorResult(err, ctx.redactor);
      }
    },
  );
}

function viewPlan(pl: JobPlan) {
  return {
    printer: pl.printer,
    file: pl.file,
    plate: pl.plate,
    uploadAs: `/cache/${pl.remoteName}`,
    estimate: pl.estimate,
    flags: pl.flags,
    ams: pl.ams && {
      mapping: pl.ams.mapping,
      trays: pl.ams.assignments.map((a) => `filament ${a.filament} → ${a.tray}`),
      missing: pl.ams.missing.length ? pl.ams.missing : undefined,
    },
    checks: pl.checks.map(
      (c) => `${c.status.toUpperCase()} ${c.id}: ${c.message}${c.fix ? ` (fix: ${c.fix})` : ""}`,
    ),
    passed: pl.passed,
    route: pl.route.start ? pl.route.detail : undefined,
    blocked: pl.blocked,
    fix: pl.fix,
    warnings: pl.warnings.length ? pl.warnings : undefined,
  };
}

async function withSnapshot(
  ctx: AppContext,
  printerId: string,
  want: boolean,
  result: CallToolResult,
): Promise<CallToolResult> {
  if (!want) return result;
  try {
    const shot = await ctx.printers.snapshot(ctx.registry.get(printerId));
    return {
      ...result,
      content: [
        ...result.content,
        { type: "image", data: shot.data.toString("base64"), mimeType: shot.mimeType },
      ],
    };
  } catch (err) {
    return {
      ...result,
      content: [
        ...result.content,
        {
          type: "text",
          text: `Snapshot unavailable: ${ctx.redactor.redact(String((err as Error).message))}`,
        },
      ],
    };
  }
}
