import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppContext } from "./context.js";
import { registerPrintersTool } from "./tools/printers.js";

/**
 * One McpServer per MCP session. Cheap to build: all shared state lives in
 * AppContext, so the HTTP transport can create one per request.
 */
export function createMcpServer(ctx: AppContext): McpServer {
  const server = new McpServer({ name: "bambu-mcp", version: ctx.version });
  registerPrintersTool(server, ctx);
  return server;
}
