import { describe, expect, it } from "vitest";
import { REDACTED, Redactor, safeErrorMessage } from "../../src/safety/redact.js";

const r = new Redactor().add("12345678", "00M00A000000001", "ha-token-abc", "x", undefined);

describe("Redactor", () => {
  it("removes registered secrets anywhere in a string", () => {
    expect(r.redact("code=12345678 serial 00M00A000000001!")).not.toMatch(/12345678|00M00A/);
  });

  it("ignores values too short to be secrets", () => {
    expect(r.redact("x marks the spot")).toBe("x marks the spot");
  });

  it("strips credentials from URLs it was never told about", () => {
    const out = r.redact("ffmpeg failed: rtsps://bblp:99999999@192.0.2.10:322/streaming/live/1");
    expect(out).toBe(`ffmpeg failed: rtsps://${REDACTED}@192.0.2.10:322/streaming/live/1`);
  });

  it("strips bearer tokens and key=value secrets", () => {
    expect(r.redact("Authorization: Bearer abc.def-ghi")).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(r.redact('{"access_code":"5555"}')).toBe(`{"access_code":"${REDACTED}"}`);
    expect(r.redact("password=hunter22 ok")).toBe(`password=${REDACTED} ok`);
  });

  it("deep-redacts objects, including secret-named keys", () => {
    const out = r.redactValue({
      host: "192.0.2.10",
      accessCode: "zzzzzzzz",
      nested: [{ msg: "token ha-token-abc used" }],
      serial: "anything",
    });
    expect(out).toEqual({
      host: "192.0.2.10",
      accessCode: REDACTED,
      nested: [{ msg: `token ${REDACTED} used` }],
      serial: REDACTED,
    });
  });

  it("prints an object shared by two keys both times (not a loop)", () => {
    const r = new Redactor();
    const cap = { ok: null, detail: "no access code" };
    expect(r.redactValue({ lanReachable: cap, lanAuth: cap, list: [cap, cap] })).toEqual({
      lanReachable: cap,
      lanAuth: cap,
      list: [cap, cap],
    });
  });

  it("survives circular structures", () => {
    const a: Record<string, unknown> = { n: 1 };
    a.self = a;
    expect(r.redactValue(a)).toEqual({ n: 1, self: "[Circular]" });
  });

  it("makes error messages safe", () => {
    expect(safeErrorMessage(new Error("login failed for 12345678"), r)).toBe(
      `login failed for ${REDACTED}`,
    );
  });
});
