import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppContext } from "./context.js";
import { registerPrompts } from "./prompts.js";
import { registerResources } from "./resources.js";
import { registerAmsTool } from "./tools/ams.js";
import { registerCameraTool } from "./tools/camera.js";
import { registerControlTool } from "./tools/control.js";
import { registerFilesTool } from "./tools/files.js";
import { registerMeshTool } from "./tools/mesh.js";
import { registerPrintJobTool } from "./tools/print_job.js";
import { registerPrintersTool } from "./tools/printers.js";
import { registerSliceTool } from "./tools/slice.js";
import { registerStatusTool } from "./tools/status.js";

/**
 * One McpServer per MCP session. Cheap to build: all shared state lives in
 * AppContext, so the HTTP transport can create one per request.
 */
export function createMcpServer(ctx: AppContext): McpServer {
  const server = new McpServer(
    { name: "bambu-mcp", version: ctx.version },
    {
      instructions:
        "Bambu Lab printers. Read the bambu_guide prompt before taking physical actions.",
    },
  );
  registerPrintersTool(server, ctx);
  registerStatusTool(server, ctx);
  registerCameraTool(server, ctx);
  registerAmsTool(server, ctx);
  registerFilesTool(server, ctx);
  registerControlTool(server, ctx);
  registerPrintJobTool(server, ctx);
  registerMeshTool(server, ctx);
  if (ctx.slicer) registerSliceTool(server, ctx, ctx.slicer);
  registerResources(server, ctx);
  registerPrompts(server, ctx);
  return server;
}
