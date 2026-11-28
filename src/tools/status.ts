import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { briefAms, briefStatus } from "../printers/views.js";
import { errorResult, jsonResult, oneOrMany, perPrinter } from "./result.js";

export function registerStatusTool(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "status",
    {
      description:
        "Detailed printer status: state, job, progress, layers, time left, temps, fans, speed, light, HMS errors. detail=full adds everything incl. AMS.",
      inputSchema: {
        printer: z.string().default("all").describe("id, name, alias or 'all'"),
        detail: z.enum(["brief", "full"]).default("brief"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ printer, detail }) => {
      try {
        const targets = ctx.printers.select(printer);
        const rows = await perPrinter(
          targets,
          async (p) => {
            const s = await ctx.printers.status(p);
            if (detail === "brief") return briefStatus(s);
            const ams = await ctx.printers.ams(p).then(briefAms, () => undefined);
            return { ...s, ams: ams && { units: ams.units, trays: ams.trays } };
          },
          ctx.redactor,
        );
        return jsonResult(oneOrMany(rows), ctx.redactor);
      } catch (err) {
        return errorResult(err, ctx.redactor);
      }
    },
  );
}
