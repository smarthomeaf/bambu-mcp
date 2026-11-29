import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { matchFilaments } from "../ams/match.js";
import { loadJobFile } from "../print/job.js";
import { briefAms } from "../printers/views.js";
import { errorResult, jsonResult, oneOrMany, perPrinter } from "./result.js";

// dry / reread_rfid join this enum later (confirm-gated).
export function registerAmsTool(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "ams",
    {
      description:
        "AMS filament. inventory: trays (type, color, Bambu id, remaining %) and humidity. match: trays a .3mf would use.",
      inputSchema: {
        action: z.enum(["inventory", "match"]).default("inventory"),
        printer: z.string().default("all").describe("id, name, alias or 'all'"),
        file: z.string().optional().describe("match: the .3mf"),
        plate: z.number().int().min(1).max(99).default(1),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ action, printer, file, plate }) => {
      try {
        if (action === "match") {
          if (!file) throw new Error("match needs file");
          const f = await loadJobFile(ctx.config, file);
          const pl = f.parsed.plates.find((x) => x.index === plate);
          if (!pl) throw new Error(`No plate ${plate} in the file`);
          const rows = await perPrinter(
            ctx.printers.select(printer),
            async (p) => {
              const m = matchFilaments(pl.filaments, (await ctx.printers.ams(p)).trays);
              return {
                printer: p.id,
                ok: m.ok,
                mapping: m.mapping,
                trays: m.assignments.map((a) => `filament ${a.filament} → ${a.tray}`),
                missing: m.missing.length ? m.missing : undefined,
              };
            },
            ctx.redactor,
          );
          return jsonResult(oneOrMany(rows), ctx.redactor);
        }
        const rows = await perPrinter(
          ctx.printers.select(printer),
          async (p) => briefAms(await ctx.printers.ams(p)),
          ctx.redactor,
        );
        return jsonResult(oneOrMany(rows), ctx.redactor);
      } catch (err) {
        return errorResult(err, ctx.redactor);
      }
    },
  );
}
