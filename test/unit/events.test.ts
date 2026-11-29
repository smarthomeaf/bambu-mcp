import { describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/load.js";
import { EventTracker } from "../../src/events/tracker.js";
import { Logger } from "../../src/log.js";
import type { HmsError, PrinterState, PrinterStatus } from "../../src/model/types.js";
import { PrinterRegistry } from "../../src/registry/registry.js";
import { Redactor } from "../../src/safety/redact.js";
import { CONFIG_ENV, CONFIG_YAML } from "../fixtures/ha.js";

type Fake = { state: PrinterState; online?: boolean; job?: string | null; hms?: HmsError[] };

function setup() {
  const { config } = parseConfig(CONFIG_YAML, CONFIG_ENV);
  const registry = new PrinterRegistry(config.printers);
  const now: Record<string, Fake> = {
    "x1c-main": { state: "idle" },
    "x1c-two": { state: "idle" },
    "x1c-ghost": { state: "offline", online: false },
  };
  const source = {
    status: async (p: { id: string }) => {
      const f = now[p.id];
      if (!f) throw new Error("no such printer");
      return {
        state: f.state,
        online: f.online ?? true,
        job: { name: f.job ?? null },
        hms: f.hms ?? [],
      } as unknown as PrinterStatus;
    },
  };
  let t = 0;
  const tracker = new EventTracker(
    registry,
    source,
    new Logger(new Redactor(), "error"),
    () => new Date(Date.UTC(2026, 10, 29, 12, 0, t++)),
  );
  return { tracker, now };
}

describe("EventTracker", () => {
  it("records transitions after a baseline, not the baseline itself", async () => {
    const { tracker, now } = setup();
    await tracker.scan();
    expect(tracker.list().events).toEqual([]);

    now["x1c-main"] = { state: "preparing", job: "benchy" };
    await tracker.scan();
    now["x1c-main"] = { state: "printing", job: "benchy" }; // preparing → printing is not new
    await tracker.scan();
    now["x1c-main"] = { state: "paused", job: "benchy" };
    await tracker.scan();
    now["x1c-main"] = { state: "printing", job: "benchy" };
    await tracker.scan();
    now["x1c-main"] = { state: "finished", job: "benchy" };
    now["x1c-two"] = { state: "idle", online: false };
    await tracker.scan();

    const { events, cursor } = tracker.list();
    expect(events.map((e) => `${e.printer} ${e.kind}`)).toEqual([
      "x1c-main started",
      "x1c-main paused",
      "x1c-main resumed",
      "x1c-main finished",
      "x1c-two offline",
    ]);
    expect(events[0]).toMatchObject({ job: "benchy", seq: 1 });
    expect(tracker.list({ since: 3 }).events.map((e) => e.kind)).toEqual(["finished", "offline"]);
    expect(tracker.list({ printers: ["x1c-two"] }).events).toHaveLength(1);
    expect(cursor).toBe(5);
  });

  it("reports new HMS errors once, ignoring info-level ones", async () => {
    const { tracker, now } = setup();
    await tracker.scan();
    const err: HmsError = {
      code: "0300_0100_0001_0007",
      severity: "serious",
      description: "Nozzle clog",
      url: null,
    };
    const info: HmsError = {
      code: "0500_0400_0001_0001",
      severity: "info",
      description: null,
      url: null,
    };
    now["x1c-main"] = { state: "printing", hms: [err, info] };
    await tracker.scan();
    await tracker.scan(); // same error again: no new event
    const hms = tracker.list().events.filter((e) => e.kind === "hms");
    expect(hms).toHaveLength(1);
    expect(hms[0]?.detail).toMatch(/0300_0100_0001_0007 \(serious\) Nozzle clog/);
  });

  it("wait resolves on the printer's end event, or null on timeout", async () => {
    const { tracker, now } = setup();
    now["x1c-main"] = { state: "printing", job: "a" };
    await tracker.scan();
    const waiting = tracker.wait("x1c-main", 2000);
    now["x1c-two"] = { state: "failed" }; // other printer: ignored
    await tracker.scan();
    now["x1c-main"] = { state: "failed", job: "a" };
    await tracker.scan();
    expect(await waiting).toMatchObject({ printer: "x1c-main", kind: "failed", job: "a" });
    expect(await tracker.wait("x1c-main", 20)).toBeNull();
  });
});
