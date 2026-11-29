import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { loadStl, nextVersionPath, saveStl } from "../mesh/files.js";
import {
  bbox,
  centerSoup,
  extendBase,
  fitFactor,
  info,
  layFlat,
  repair,
  rotateSoup,
  scaleSoup,
} from "../mesh/ops.js";
import { errorResult, jsonResult } from "./result.js";

const vec3 = z.tuple([z.number(), z.number(), z.number()]);

export function registerMeshTool(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "mesh",
    {
      description: "STL edits. info reads; the rest write name.vN.stl, never the input.",
      inputSchema: {
        action: z.enum(["info", "scale", "rotate", "lay_flat", "center", "extend_base", "repair"]),
        file: z.string(),
        factor: z.union([z.number(), vec3]).optional().describe("scale"),
        fitTo: z.number().optional().describe("scale: longest side in mm"),
        degrees: vec3.optional().describe("rotate x,y,z"),
        mm: z.number().optional().describe("extend_base"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) => {
      try {
        const { abs, soup } = await loadStl(ctx.config, a.file);
        if (a.action === "info")
          return jsonResult({ file: a.file, ...(await info(soup)) }, ctx.redactor);

        let out: Float32Array;
        let note: string;
        const extra: Record<string, unknown> = {};
        switch (a.action) {
          case "scale": {
            const size = bbox(soup.positions).size;
            const s: [number, number, number] = a.fitTo
              ? (() => {
                  const f = fitFactor(size, { max: a.fitTo });
                  return [f, f, f];
                })()
              : typeof a.factor === "number"
                ? [a.factor, a.factor, a.factor]
                : (a.factor ??
                  (() => {
                    throw new Error("scale needs factor or fitTo");
                  })());
            out = scaleSoup(soup.positions, s);
            note = `scale ${s.map((v) => v.toFixed(4)).join(",")}`;
            extra.factor = s;
            break;
          }
          case "rotate":
            if (!a.degrees) throw new Error("rotate needs degrees: [x, y, z]");
            out = rotateSoup(soup.positions, a.degrees);
            note = `rotate ${a.degrees.join(",")}`;
            break;
          case "lay_flat": {
            const r = await layFlat(soup.positions);
            out = r.positions;
            note = "lay_flat";
            extra.contactAreaMm2 = Math.round(r.faceArea * 100) / 100;
            break;
          }
          case "center":
            out = centerSoup(soup.positions);
            note = "center";
            break;
          case "extend_base":
            if (a.mm === undefined) throw new Error("extend_base needs mm");
            out = await extendBase(soup.positions, a.mm);
            note = `extend_base ${a.mm}`;
            break;
          case "repair": {
            const r = await repair(soup.positions);
            out = r.positions;
            note = "repair";
            Object.assign(extra, {
              before: r.before,
              after: r.after,
              removedDegenerate: r.removedDegenerate,
              fixed: r.fixed,
            });
            if (!r.fixed)
              extra.hint =
                "Still not a closed solid (holes or self-intersections). Try Bambu Studio's repair, or fix it in the CAD source.";
            break;
          }
        }
        const target = await nextVersionPath(ctx.config, abs);
        const saved = await saveStl(ctx.config, target, out, note);
        ctx.log.info("mesh", { action: a.action, input: a.file, output: saved });
        return jsonResult(
          {
            action: a.action,
            input: a.file,
            output: saved,
            ...extra,
            result: await info({ positions: out, name: null }),
          },
          ctx.redactor,
        );
      } catch (err) {
        return errorResult(err, ctx.redactor);
      }
    },
  );
}
