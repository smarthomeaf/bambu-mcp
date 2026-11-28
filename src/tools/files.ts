import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { errorResult, jsonResult } from "./result.js";

const DIRS = { root: "/", cache: "/cache", timelapse: "/timelapse", logs: "/logs" } as const;

// delete / download join this enum in Phase 4 (confirm-gated, path-guarded).
export function registerFilesTool(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "files",
    {
      description:
        "Printer SD card over the LAN (FTPS). list: files grouped by root, cache/, timelapse/.",
      inputSchema: {
        action: z.enum(["list"]).default("list"),
        printer: z.string().describe("id, name or alias"),
        dir: z
          .enum(["root", "cache", "timelapse", "logs"])
          .optional()
          .describe("default: root, cache, timelapse"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ printer, dir }) => {
      try {
        if (printer.trim().toLowerCase() === "all") throw new Error("Pick one printer");
        const [p] = ctx.printers.select(printer);
        if (!p) throw new Error("Pick one printer");
        const groups = await ctx.printers.files(p, dir ? DIRS[dir] : undefined);
        const out = Object.fromEntries(
          Object.entries(groups).map(([k, files]) => [
            k,
            files.map((f) =>
              f.isDir
                ? { name: `${f.name}/` }
                : { name: f.name, size: f.size, modifiedAt: f.modifiedAt ?? undefined },
            ),
          ]),
        );
        return jsonResult({ printer: p.id, ...out }, ctx.redactor);
      } catch (err) {
        return errorResult(err, ctx.redactor);
      }
    },
  );
}
