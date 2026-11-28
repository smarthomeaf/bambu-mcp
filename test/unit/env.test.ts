import { describe, expect, it } from "vitest";
import { expandEnv } from "../../src/config/env.js";

describe("expandEnv", () => {
  it("expands nested string leaves only", () => {
    const { value, missing } = expandEnv(
      { a: "${X}", b: ["x-${X}-y", 3, true], c: { d: "${Y:-fallback}" } },
      { X: "1" },
    );
    expect(value).toEqual({ a: "1", b: ["x-1-y", 3, true], c: { d: "fallback" } });
    expect(missing).toEqual([]);
  });

  it("reports every missing variable with its path", () => {
    const { missing } = expandEnv({ printers: [{ serial: "${S}" }], t: "${T}" }, {});
    expect(missing).toEqual([
      { variable: "S", path: "printers[0].serial" },
      { variable: "T", path: "t" },
    ]);
  });

  it("does not let env values inject structure", () => {
    const { value } = expandEnv({ a: "${X}" }, { X: "foo\nb: injected" });
    expect(value).toEqual({ a: "foo\nb: injected" });
  });

  it("treats an empty env value as unset", () => {
    expect(expandEnv("${X:-d}", { X: "" }).value).toBe("d");
  });
});
