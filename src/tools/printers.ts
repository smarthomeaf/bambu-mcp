import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { errorResult, jsonResult } from "./result.js";

// Phase 0: config-only. Live state, capabilities and discover arrive in Phases 1–2
// as more values in the same `action` enum (no new tools).
export function registerPrintersTool(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "printers",
    {
      description: "List configured Bambu printers.",
      inputSchema: { action: z.enum(["list"]).default("list") },
      annotations: { readOnlyHint: true },
    },
    async ({ action }) => {
      try {
        switch (action) {
          case "list":
            return jsonResult(
              ctx.registry.printers.map((p) => ({
                id: p.id,
                name: p.name,
                aliases: p.aliases,
                model: p.model,
                state: "unknown",
              })),
              ctx.redactor,
            );
        }
      } catch (err) {
        return errorResult(err, ctx.redactor);
      }
    },
  );
}
