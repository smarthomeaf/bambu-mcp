import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { AppContext } from "../context.js";
import { createMcpServer } from "../server.js";

export async function startStdio(ctx: AppContext): Promise<() => Promise<void>> {
  const server = createMcpServer(ctx);
  await server.connect(new StdioServerTransport());
  ctx.log.info("bambu-mcp ready on stdio", { printers: ctx.registry.printers.length });
  return () => server.close();
}
