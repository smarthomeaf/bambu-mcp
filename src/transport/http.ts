import { timingSafeEqual, createHash } from "node:crypto";
import type { Server } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type NextFunction, type Request, type Response } from "express";
import type { AppContext } from "../context.js";
import { createMcpServer } from "../server.js";
import { safeErrorMessage } from "../safety/redact.js";
import { mountUi, type UiOptions } from "../ui/routes.js";

/**
 * Streamable HTTP, stateless: a fresh McpServer + transport per POST.
 * Shared state lives in AppContext, so nothing is lost between requests.
 * (Phase 7 "notify when done" may need stateful sessions; revisit then.)
 */
export function buildHttpApp(ctx: AppContext, uiOptions?: UiOptions): express.Express {
  const { http } = ctx.config;
  if (!http.token) {
    // Checked again here so the app can never be built without auth.
    throw new Error("HTTP transport needs a bearer token: set MCP_HTTP_TOKEN or http.token.");
  }
  const expected = digest(http.token);

  const app = express();
  app.disable("x-powered-by");

  // No auth, no secrets, no printer details.
  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok", version: ctx.version });
  });

  if (ctx.config.ui.enabled) mountUi(app, ctx, uiOptions);

  const guard = (req: Request, res: Response, next: NextFunction) => {
    if (http.allowedHosts.length) {
      const host = req.headers.host ?? "";
      if (!http.allowedHosts.includes(host)) return deny(res, 403, "Host not allowed");
    }
    const origin = req.headers.origin;
    if (origin && !http.allowedOrigins.includes(origin)) {
      return deny(res, 403, "Origin not allowed");
    }
    const auth = req.headers.authorization ?? "";
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    if (!m?.[1] || !timingSafeEqual(digest(m[1]), expected)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="bambu-mcp"');
      return deny(res, 401, "Missing or invalid bearer token");
    }
    next();
  };

  app.post(http.path, guard, express.json({ limit: "4mb" }), async (req, res) => {
    const server = createMcpServer(ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      ctx.log.error("MCP request failed", { error: safeErrorMessage(err, ctx.redactor) });
      if (!res.headersSent) {
        res.status(500).json(rpcError(-32603, "Internal server error"));
      }
    }
  });

  // Stateless mode has no SSE stream to resume and no session to delete.
  app.all(http.path, guard, (_req, res) => {
    res.status(405).setHeader("Allow", "POST").json(rpcError(-32000, "Method not allowed"));
  });

  return app;
}

export async function startHttp(ctx: AppContext): Promise<() => Promise<void>> {
  const app = buildHttpApp(ctx);
  const { host, port, path } = ctx.config.http;
  const server: Server = await new Promise((resolve, reject) => {
    const s = app.listen(port, host, () => resolve(s));
    s.once("error", reject);
  });
  const addr = server.address();
  const shown =
    typeof addr === "object" && addr ? `${addr.address}:${addr.port}` : `${host}:${port}`;
  ctx.log.info(`bambu-mcp ready on http://${shown}${path}`, {
    printers: ctx.registry.printers.length,
  });
  if (ctx.config.ui.enabled) ctx.log.info(`web UI on http://${shown}/ui/`);
  if (
    host !== "127.0.0.1" &&
    host !== "localhost" &&
    host !== "::1" &&
    !ctx.config.http.allowedHosts.length
  ) {
    ctx.log.warn(
      "Listening beyond localhost without http.allowedHosts; relying on bearer token only",
    );
  }
  return () => new Promise((resolve) => server.close(() => resolve()));
}

function deny(res: Response, status: number, message: string): void {
  res.status(status).json(rpcError(-32001, message));
}

function rpcError(code: number, message: string) {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
}

function digest(s: string): Buffer {
  // Hash first so timingSafeEqual always compares equal-length buffers.
  return createHash("sha256").update(s).digest();
}
