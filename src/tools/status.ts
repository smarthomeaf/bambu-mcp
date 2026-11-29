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
        "Printer status: state, job, progress, time left, temps, fans, HMS errors; detail=full adds AMS. events: what happened (started/finished/failed/paused/HMS) after seq `since`. wait: block until the print ends or needs attention.",
      inputSchema: {
        printer: z.string().default("all").describe("id, name, alias or 'all'"),
        detail: z.enum(["brief", "full"]).default("brief"),
        action: z.enum(["now", "events", "wait"]).default("now"),
        since: z.number().int().min(0).max(1e9).optional(),
        timeoutSec: z.number().int().min(5).max(300).default(50),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ printer, detail, action, since, timeoutSec }) => {
      try {
        const targets = ctx.printers.select(printer);
        if (action !== "now") {
          if (!ctx.events)
            throw new Error("Events need Home Assistant (homeAssistant in the config)");
          if (action === "events") {
            const all = printer.trim().toLowerCase() === "all";
            return jsonResult(
              ctx.events.list({ since, printers: all ? undefined : targets.map((p) => p.id) }),
              ctx.redactor,
            );
          }
          const p = targets.length === 1 ? targets[0] : undefined;
          if (!p) throw new Error("wait takes one printer");
          const before = await ctx.printers.status(p);
          if (!["printing", "preparing"].includes(before.state)) {
            return jsonResult(
              { waited: false, why: `${p.name} isn't printing`, status: briefStatus(before) },
              ctx.redactor,
            );
          }
          const event = await ctx.events.wait(p.id, timeoutSec * 1000);
          const after = await ctx.printers.status(p);
          return jsonResult(
            {
              waited: true,
              event: event ?? undefined,
              timedOut: !event,
              status: briefStatus(after),
            },
            ctx.redactor,
          );
        }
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
