import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { PrinterConfig } from "../config/schema.js";
import { CapabilityError } from "../printers/service.js";
import { safeErrorMessage, type Redactor } from "../safety/redact.js";

/** Compact JSON tool result. Everything passes through the redactor on the way out. */
export function jsonResult(value: unknown, redactor: Redactor): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(redactor.redactValue(value)) }] };
}

export function errorResult(err: unknown, redactor: Redactor): CallToolResult {
  return { isError: true, content: [{ type: "text", text: errorText(err, redactor) }] };
}

export function errorText(err: unknown, redactor: Redactor): string {
  const msg = safeErrorMessage(err, redactor);
  return err instanceof CapabilityError && err.fix
    ? `${msg}\nFix: ${redactor.redact(err.fix)}`
    : msg;
}

/** Run per printer in parallel; a failure on one printer doesn't hide the others. */
export async function perPrinter<T>(
  printers: PrinterConfig[],
  fn: (p: PrinterConfig) => Promise<T>,
  redactor: Redactor,
): Promise<(T | { id: string; error: string })[]> {
  return Promise.all(
    printers.map((p) =>
      fn(p).catch((err: unknown) => ({ id: p.id, error: errorText(err, redactor) })),
    ),
  );
}

/** One printer → the object itself; several → an array. */
export function oneOrMany<T>(items: T[]): T | T[] {
  return items.length === 1 ? (items[0] as T) : items;
}
