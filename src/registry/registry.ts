import type { PrinterConfig } from "../config/schema.js";

export class UnknownPrinterError extends Error {
  override name = "UnknownPrinterError";
}

/** Named printer registry: resolve id, name or alias (case-insensitive). */
export class PrinterRegistry {
  private byKey = new Map<string, PrinterConfig>();

  constructor(readonly printers: readonly PrinterConfig[]) {
    for (const p of printers) {
      for (const key of [p.id, p.name, ...p.aliases]) this.byKey.set(key.toLowerCase(), p);
    }
  }

  find(ref: string): PrinterConfig | undefined {
    return this.byKey.get(ref.trim().toLowerCase());
  }

  get(ref: string): PrinterConfig {
    const p = this.find(ref);
    if (!p) {
      const known = this.printers.map((x) => x.id).join(", ");
      throw new UnknownPrinterError(`No printer called "${ref}". Known printers: ${known}`);
    }
    return p;
  }
}
