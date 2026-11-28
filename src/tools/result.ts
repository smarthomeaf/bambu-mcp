import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { safeErrorMessage, type Redactor } from "../safety/redact.js";

/** Compact JSON tool result. Everything passes through the redactor on the way out. */
export function jsonResult(value: unknown, redactor: Redactor): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(redactor.redactValue(value)) }] };
}

export function errorResult(err: unknown, redactor: Redactor): CallToolResult {
  return { isError: true, content: [{ type: "text", text: safeErrorMessage(err, redactor) }] };
}
