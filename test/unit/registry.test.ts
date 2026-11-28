import { describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/load.js";
import { PrinterRegistry, UnknownPrinterError } from "../../src/registry/registry.js";
import { FIXTURE_ENV, FIXTURE_YAML } from "../fixtures/config.js";

const reg = new PrinterRegistry(parseConfig(FIXTURE_YAML, FIXTURE_ENV).config.printers);

describe("PrinterRegistry", () => {
  it.each(["x1c-main", "Main X1C", "MAIN", " left "])("resolves %j", (ref) => {
    expect(reg.get(ref).id).toBe("x1c-main");
  });

  it("names known printers when lookup fails", () => {
    expect(() => reg.get("nope")).toThrow(UnknownPrinterError);
    expect(() => reg.get("nope")).toThrow(/x1c-main, x1c-two/);
  });
});
