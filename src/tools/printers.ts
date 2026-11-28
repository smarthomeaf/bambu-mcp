import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { listRow } from "../printers/views.js";
import { errorResult, jsonResult, oneOrMany, perPrinter } from "./result.js";

export function registerPrintersTool(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "printers",
    {
      description:
        "Bambu printers at a glance. list: state, job, progress, ETA, HMS count. capabilities: what each printer allows and how to enable the rest.",
      inputSchema: {
        action: z.enum(["list", "capabilities"]).default("list"),
        printer: z.string().optional().describe("id, name or alias; default all"),
        refresh: z
          .boolean()
          .default(false)
          .describe("capabilities: re-probe the LAN now (else cached 5 min)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ action, printer, refresh }) => {
      try {
        const targets = ctx.printers.select(printer);
        switch (action) {
          case "list":
            return jsonResult(
              await perPrinter(
                targets,
                async (p) => listRow(await ctx.printers.status(p)),
                ctx.redactor,
              ),
              ctx.redactor,
            );
          case "capabilities":
            return jsonResult(
              oneOrMany(
                await perPrinter(
                  targets,
                  async (p) => ({
                    id: p.id,
                    name: p.name,
                    model: p.model,
                    control: p.control,
                    ...(await ctx.printers.capabilities(p, refresh)),
                  }),
                  ctx.redactor,
                ),
              ),
              ctx.redactor,
            );
        }
      } catch (err) {
        return errorResult(err, ctx.redactor);
      }
    },
  );
}
