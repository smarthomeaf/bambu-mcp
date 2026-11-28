import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { resolveInWorkspace } from "../safety/paths.js";
import { errorResult } from "./result.js";

export function registerCameraTool(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "camera",
    {
      description:
        "Camera snapshot (JPEG) from a printer. save=true also writes it to the workspace.",
      inputSchema: {
        action: z.enum(["snapshot"]).default("snapshot"),
        printer: z.string().describe("id, name or alias"),
        save: z.boolean().default(false),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ printer, save }) => {
      try {
        if (printer.trim().toLowerCase() === "all")
          throw new Error("Pick one printer for a snapshot");
        const [p] = ctx.printers.select(printer);
        if (!p) throw new Error("Pick one printer for a snapshot");
        const shot = await ctx.printers.snapshot(p);
        const takenAt = new Date().toISOString();
        let saved: string | undefined;
        if (save) {
          const ext = shot.mimeType === "image/png" ? "png" : "jpg";
          const rel = path.join("snapshots", `${p.id}-${takenAt.replace(/[:.]/g, "-")}.${ext}`);
          const abs = await resolveInWorkspace(ctx.config.workspace.dir, rel);
          await mkdir(path.dirname(abs), { recursive: true });
          await writeFile(abs, shot.data);
          saved = rel;
        }
        const meta = { printer: p.id, source: shot.source, takenAt, ...(saved ? { saved } : {}) };
        return {
          content: [
            { type: "image", data: shot.data.toString("base64"), mimeType: shot.mimeType },
            { type: "text", text: JSON.stringify(meta) },
          ],
        };
      } catch (err) {
        return errorResult(err, ctx.redactor);
      }
    },
  );
}
