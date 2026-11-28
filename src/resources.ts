import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppContext } from "./context.js";
import { briefAms, briefStatus, listRow } from "./printers/views.js";
import { errorText, perPrinter } from "./tools/result.js";

/** Read-only resources mirroring the tools, for clients that prefer resources. */
export function registerResources(server: McpServer, ctx: AppContext): void {
  const json = (uri: URL, value: unknown) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: "application/json",
        text: JSON.stringify(ctx.redactor.redactValue(value)),
      },
    ],
  });
  const safe = async (uri: URL, fn: () => Promise<unknown>) => {
    try {
      return json(uri, await fn());
    } catch (err) {
      return json(uri, { error: errorText(err, ctx.redactor) });
    }
  };
  const list = async () => ({
    resources: ctx.registry.printers.flatMap((p) =>
      ["status", "ams", "hms"].map((kind) => ({
        uri: `bambu://printer/${p.id}/${kind}`,
        name: `${p.name} ${kind}`,
        mimeType: "application/json",
      })),
    ),
  });

  server.registerResource(
    "printers",
    "bambu://printers",
    { description: "All printers at a glance", mimeType: "application/json" },
    (uri) =>
      safe(uri, () =>
        perPrinter(
          [...ctx.registry.printers],
          async (p) => listRow(await ctx.printers.status(p)),
          ctx.redactor,
        ),
      ),
  );

  const byPrinter = (kind: string, description: string, fn: (id: string) => Promise<unknown>) =>
    server.registerResource(
      `printer-${kind}`,
      new ResourceTemplate(`bambu://printer/{id}/${kind}`, { list }),
      { description, mimeType: "application/json" },
      (uri, vars) => safe(uri, () => fn(String(vars.id))),
    );

  byPrinter("status", "Brief status for one printer", async (id) =>
    briefStatus(await ctx.printers.status(ctx.registry.get(id))),
  );
  byPrinter("ams", "AMS inventory for one printer", async (id) =>
    briefAms(await ctx.printers.ams(ctx.registry.get(id))),
  );
  byPrinter("hms", "Active HMS errors for one printer", async (id) => {
    const s = await ctx.printers.status(ctx.registry.get(id));
    return { id: s.id, printError: s.printError, hms: s.hms };
  });
}
