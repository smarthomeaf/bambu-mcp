import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { applyOverrides, first, str } from "../slice/profiles.js";
import type { Slicer } from "../slice/slice.js";
import { BED_TYPES, listTemplates, loadTemplate, saveTemplate } from "../slice/templates.js";
import { errorResult, jsonResult } from "./result.js";

const scalar = z.union([z.string(), z.number(), z.boolean()]);

export function registerSliceTool(server: McpServer, ctx: AppContext, slicer: Slicer): void {
  server.registerTool(
    "slice",
    {
      description:
        "Bambu Studio CLI: STL (one color) or unsliced 3MF into sliced/. Filament: preset or AMS tray. profiles filters by process/filament.",
      inputSchema: {
        action: z.enum(["slice", "profiles", "templates", "save_template"]).default("slice"),
        file: z.string().optional(),
        printer: z.string().optional(),
        template: z.string().optional(),
        process: z.string().optional(),
        filament: z.string().optional(),
        tray: z.number().int().min(0).max(254).optional(),
        bedType: z.enum(BED_TYPES).optional(),
        copies: z.number().int().min(1).max(20).default(1),
        overrides: z.record(z.string(), scalar).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) => {
      try {
        const printer =
          a.printer && a.printer.trim().toLowerCase() !== "auto"
            ? ctx.registry.get(a.printer)
            : undefined;

        if (a.action === "templates") {
          const dir = ctx.config.workspace.templatesDir;
          if (a.template)
            return jsonResult(
              { template: a.template, ...(await loadTemplate(dir, a.template)) },
              ctx.redactor,
            );
          return jsonResult({ templates: await listTemplates(dir) }, ctx.redactor);
        }

        if (a.action === "save_template") {
          if (!a.template) throw new Error("save_template needs template (the name)");
          const store = await slicer.profiles();
          if (a.process && !store.has("process", a.process))
            throw new Error(`No process preset named "${a.process}"`);
          if (a.filament && !store.has("filament", a.filament))
            throw new Error(`No filament preset named "${a.filament}"`);
          if (a.overrides && a.process) {
            applyOverrides(store.flatten("process", a.process), a.overrides); // validates keys
          }
          await saveTemplate(ctx.config.workspace.templatesDir, a.template, {
            process: a.process,
            filament: a.filament,
            bedType: a.bedType,
            overrides: a.overrides,
          });
          return jsonResult({ done: true, saved: a.template }, ctx.redactor);
        }

        if (a.action === "profiles") {
          const p = printer ?? ctx.registry.printers[0];
          if (!p) throw new Error("No printers configured");
          const store = await slicer.profiles();
          const status = await ctx.printers.status(p).catch(() => null);
          const machine = store.machineFor(p.model, status?.nozzle.diameter ?? 0.4);
          // process / filament act as substring filters here; filaments only list when asked.
          const has = (q: string | undefined) => (n: string) =>
            !q || n.toLowerCase().includes(q.toLowerCase());
          const processes = store
            .processesFor(machine.name)
            .filter((x) => has(a.process)(x.name))
            .map((x) => `${x.name} (${String(first(x.layer_height))} mm)`);
          const filaments = a.filament
            ? store
                .filamentsFor(machine.name)
                .filter((x) => has(a.filament)(x.name))
                .map((x) => x.name)
            : undefined;
          return jsonResult(
            {
              printer: p.id,
              machine: machine.name,
              defaultProcess: str(machine.default_print_profile),
              processes: processes.slice(0, 40),
              filaments: filaments?.slice(0, 40),
              more:
                processes.length > 40 || (filaments?.length ?? 0) > 40
                  ? "narrow with process / filament"
                  : undefined,
            },
            ctx.redactor,
          );
        }

        if (!a.file) throw new Error("slice needs file");
        const result = await slicer.slice(
          {
            file: a.file,
            printer,
            template: a.template,
            process: a.process,
            filament: a.filament,
            tray: a.tray,
            bedType: a.bedType,
            copies: a.copies,
            orient: true,
            plate: 0,
            overrides: a.overrides,
          },
          ctx.printers,
        );
        return jsonResult(result, ctx.redactor);
      } catch (err) {
        return errorResult(err, ctx.redactor);
      }
    },
  );
}
