import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { briefAms } from "../printers/views.js";
import { errorResult, jsonResult, oneOrMany, perPrinter } from "./result.js";

// match / dry / reread_rfid join this enum in Phases 3–4.
export function registerAmsTool(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "ams",
    {
      description:
        "AMS filament. inventory: per tray type, name, color, Bambu filament id, remaining %, plus unit humidity/temp/drying. trayIndex is the ams_mapping slot.",
      inputSchema: {
        action: z.enum(["inventory"]).default("inventory"),
        printer: z.string().default("all").describe("id, name, alias or 'all'"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ printer }) => {
      try {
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
