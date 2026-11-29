import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { CONTROL_ACTIONS, execute, plan, previewOf } from "../control/control.js";
import { errorResult, jsonResult } from "./result.js";

export function registerControlTool(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "control",
    {
      description:
        "Act on a printer. Without confirm:true it only previews; show the user and get their OK. stop can't be undone.",
      inputSchema: {
        printer: z.string().describe("id, name or alias"),
        action: z.enum(CONTROL_ACTIONS),
        mode: z
          .enum(["on", "off", "flashing", "silent", "standard", "sport", "ludicrous"])
          .optional()
          .describe("light or speed"),
        heater: z.enum(["nozzle", "bed"]).optional(),
        fan: z.enum(["part", "aux", "chamber"]).optional(),
        value: z.number().optional().describe("°C (0=off) or fan %"),
        objects: z
          .array(
            z
              .number()
              .int()
              .min(0)
              .max(2 ** 31),
          )
          .optional(),
        force: z.boolean().default(false).describe("skip state checks, not limits"),
        confirm: z.boolean().default(false),
      },
      annotations: { destructiveHint: true, readOnlyHint: false },
    },
    async ({ printer, confirm, ...req }) => {
      try {
        if (printer.trim().toLowerCase() === "all")
          throw new Error("Control acts on one printer at a time");
        const p = ctx.registry.get(printer);
        const deps = {
          config: ctx.config,
          service: ctx.printers,
          limiter: ctx.limiter,
          log: ctx.log,
          redactor: ctx.redactor,
        };
        const planned = await plan(deps, p, req);
        if (planned.blocked) {
          return {
            ...jsonResult({ ...previewOf(planned), done: false }, ctx.redactor),
            isError: true,
          };
        }
        if (planned.needsConfirm && !confirm) {
          return jsonResult(
            {
              preview: true,
              ...previewOf(planned),
              next: "Nothing was sent. Call again with confirm: true after the user agrees.",
            },
            ctx.redactor,
          );
        }
        return jsonResult(
          { ...(await execute(deps, p, planned)), warnings: planned.warnings },
          ctx.redactor,
        );
      } catch (err) {
        return errorResult(err, ctx.redactor);
      }
    },
  );
}
