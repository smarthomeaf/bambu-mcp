#!/usr/bin/env node
/**
 * stdio ↔ Streamable HTTP bridge, for MCP clients that only start local
 * servers (Claude Desktop). It forwards every message both ways and adds the
 * bearer token, so a laptop can use a bambu-mcp running on a home server.
 *
 *   BAMBU_MCP_URL=http://server:3700/mcp
 *   BAMBU_MCP_TOKEN_FILE=~/.config/bambu-mcp/server-http-token   (or BAMBU_MCP_TOKEN)
 *
 * stdout is the MCP channel; diagnostics go to stderr. The token never
 * appears in output.
 */
import { readFileSync } from "node:fs";
import os from "node:os";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { Logger } from "./log.js";
import { Redactor, safeErrorMessage } from "./safety/redact.js";

/**
 * Pipe `local` (what the MCP client talks to) to `remote` (the server).
 * A request that can't reach the server gets a JSON-RPC error back, so the
 * client shows a message instead of waiting forever.
 */
export async function bridge(
  local: Transport,
  remote: Transport,
  opts: { log: Logger; redactor: Redactor; target: string },
): Promise<void> {
  const { log, redactor, target } = opts;
  let closing = false;
  const closeBoth = async () => {
    if (closing) return;
    closing = true;
    await Promise.allSettled([local.close(), remote.close()]);
  };

  local.onmessage = (msg: JSONRPCMessage) => {
    remote.send(msg).catch((err: unknown) => {
      const why = safeErrorMessage(err, redactor);
      log.warn("bridge: send to server failed", { error: why });
      if ("id" in msg && "method" in msg) {
        void local.send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: `bambu-mcp server at ${target} is unreachable: ${why}` },
        });
      }
    });
  };
  remote.onmessage = (msg: JSONRPCMessage) => {
    local
      .send(msg)
      .catch((err: unknown) =>
        log.warn("bridge: send to client failed", { error: safeErrorMessage(err, redactor) }),
      );
  };
  remote.onerror = (err) =>
    log.warn("bridge: server error", { error: safeErrorMessage(err, redactor) });
  local.onerror = (err) =>
    log.warn("bridge: client error", { error: safeErrorMessage(err, redactor) });
  local.onclose = () => void closeBoth();

  await remote.start();
  await local.start();
}

export function readToken(env: NodeJS.ProcessEnv): string {
  if (env.BAMBU_MCP_TOKEN) return env.BAMBU_MCP_TOKEN.trim();
  const file = env.BAMBU_MCP_TOKEN_FILE?.replace(/^~(?=\/|$)/, os.homedir());
  if (!file) throw new Error("Set BAMBU_MCP_TOKEN or BAMBU_MCP_TOKEN_FILE");
  const token = readFileSync(file, "utf8").trim();
  if (!token) throw new Error(`${file} is empty`);
  return token;
}

async function main(): Promise<void> {
  const redactor = new Redactor();
  const log = new Logger(redactor);
  try {
    const raw = process.env.BAMBU_MCP_URL;
    if (!raw) throw new Error("Set BAMBU_MCP_URL, e.g. http://server:3700/mcp");
    const url = new URL(raw);
    const token = readToken(process.env);
    redactor.add(token);
    const remote = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    await bridge(new StdioServerTransport(), remote, { log, redactor, target: url.host });
    log.info("bridge ready", { target: url.host });
  } catch (err) {
    log.error(`bambu-mcp-bridge: ${safeErrorMessage(err, redactor)}`);
    process.exit(1);
  }
}

// Run only as the entry point, not when imported by tests.
if (process.argv[1] && /bridge\.(js|ts)$/.test(process.argv[1])) void main();
