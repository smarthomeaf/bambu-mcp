import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { assertRemotePath } from "../bambu/ftps.js";
import type { AppContext } from "../context.js";
import { resolveInWorkspace } from "../safety/paths.js";
import { errorResult, jsonResult } from "./result.js";

const DIRS = { root: "/", cache: "/cache", timelapse: "/timelapse", logs: "/logs" } as const;

export function registerFilesTool(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "files",
    {
      description:
        "Printer SD card. list; download to the workspace; delete (cache/ or timelapse/, needs confirm:true).",
      inputSchema: {
        action: z.enum(["list", "download", "delete"]).default("list"),
        printer: z.string().describe("id, name or alias"),
        dir: z.enum(["root", "cache", "timelapse", "logs"]).optional().describe("list only"),
        path: z.string().optional().describe("download/delete: e.g. /cache/name.gcode.3mf"),
        confirm: z.boolean().default(false),
      },
      annotations: { destructiveHint: true, readOnlyHint: false },
    },
    async ({ action, printer, dir, path: remote, confirm }) => {
      try {
        if (printer.trim().toLowerCase() === "all") throw new Error("Pick one printer");
        const p = ctx.registry.get(printer);

        if (action === "list") {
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
        }

        if (!remote) throw new Error(`${action} needs path, e.g. /timelapse/video.mp4`);

        if (action === "download") {
          // Downloads may come from any listed dir (incl. logs), never written back.
          const { dir: d, name } = assertRemotePath(remote, ["cache", "timelapse", "logs"]);
          const local = await resolveInWorkspace(
            ctx.config.workspace.dir,
            path.join("downloads", p.id, d, name),
          );
          await mkdir(path.dirname(local), { recursive: true });
          await ctx.printers.withPrinterFtps(p, (c) => c.downloadTo(local, `/${d}/${name}`));
          return jsonResult(
            { done: true, printer: p.id, saved: path.relative(ctx.config.workspace.dir, local) },
            ctx.redactor,
          );
        }

        // delete
        const { dir: d, name } = assertRemotePath(remote);
        if (!confirm) {
          return jsonResult(
            {
              preview: true,
              printer: p.id,
              delete: `/${d}/${name}`,
              next: "This permanently deletes the file from the printer's SD card. Call again with confirm: true after the user agrees.",
            },
            ctx.redactor,
          );
        }
        await ctx.printers.withPrinterFtps(p, (c) => c.remove(`/${d}/${name}`));
        ctx.log.info("file delete", { printer: p.id, path: `/${d}/${name}` });
        return jsonResult({ done: true, printer: p.id, deleted: `/${d}/${name}` }, ctx.redactor);
      } catch (err) {
        return errorResult(err, ctx.redactor);
      }
    },
  );
}
