import { describe, expect, it } from "vitest";
import { BambuMqtt, deepMerge, DirectError } from "../../src/bambu/mqtt.js";
import { DirectPool } from "../../src/bambu/pool.js";
import { fakeMqtt, REPORT_PRINTING } from "../fixtures/fake-printer.js";

const target = { host: "192.0.2.10", serial: "00M00A000000001", accessCode: "12345678" };

describe("BambuMqtt", () => {
  it("connects with bblp + access code over mqtts:8883 and subscribes to the report topic", async () => {
    const fake = fakeMqtt();
    const m = new BambuMqtt(target, { connect: fake.connect });
    const report = await m.snapshot();
    expect(fake.connects[0]).toEqual({
      url: "mqtts://192.0.2.10:8883",
      username: "bblp",
      password: "12345678",
    });
    expect(fake.published[0]).toEqual({
      topic: "device/00M00A000000001/request",
      payload: { pushing: { sequence_id: "1", command: "pushall" } },
    });
    expect(report.print?.gcode_state).toBe("RUNNING");
    await m.close();
  });

  it("re-asks after a sparse first report (settle retry)", async () => {
    const fake = fakeMqtt({ sparseFirst: true });
    const m = new BambuMqtt(target, { connect: fake.connect, settleMs: 20 });
    const report = await m.snapshot();
    expect(fake.pushalls()).toBe(2);
    expect(report.print?.mc_percent).toBe(42);
  });

  it("merges delta reports into one state", async () => {
    const fake = fakeMqtt({ deltas: true });
    const m = new BambuMqtt(target, { connect: fake.connect, settleMs: 20 });
    await m.snapshot();
    await new Promise((r) => setTimeout(r, 10));
    expect(m.merged.print?.mc_percent).toBe(42);
    expect((m.merged.print?.ams as { ams: unknown[] }).ams).toHaveLength(1);
  });

  it("classifies a rejected access code", async () => {
    const m = new BambuMqtt(target, { connect: fakeMqtt({ rejectAuth: true }).connect });
    await expect(m.snapshot()).rejects.toMatchObject({ kind: "auth" });
  });

  it("classifies an unreachable printer", async () => {
    const m = new BambuMqtt(target, { connect: fakeMqtt({ unreachable: true }).connect });
    const err = await m.snapshot().catch((e: DirectError) => e);
    expect(err).toMatchObject({ kind: "unreachable" });
    expect(String(err)).not.toContain("12345678");
  });

  it("times out when the printer never reports", async () => {
    const m = new BambuMqtt(target, {
      connect: fakeMqtt({ silent: true }).connect,
      settleMs: 10,
      snapshotTimeoutMs: 50,
    });
    await expect(m.snapshot()).rejects.toMatchObject({ kind: "timeout" });
  });
});

describe("deepMerge", () => {
  it("merges objects and replaces arrays", () => {
    expect(
      deepMerge(
        { print: { a: 1, hms: [1], n: { x: 1 } } },
        { print: { b: 2, hms: [], n: { y: 2 } } },
      ),
    ).toEqual({
      print: { a: 1, b: 2, hms: [], n: { x: 1, y: 2 } },
    });
  });
});

describe("DirectPool", () => {
  it("reuses one connection per printer and serializes work", async () => {
    const fake = fakeMqtt();
    const pool = new DirectPool({
      idleTimeoutSec: 60,
      persistent: false,
      mqtt: { connect: fake.connect },
    });
    const order: string[] = [];
    await Promise.all([
      pool.run("p", target, async (m) => {
        await m.snapshot();
        order.push("a-start");
        await new Promise((r) => setTimeout(r, 20));
        order.push("a-end");
      }),
      pool.run("p", target, async () => {
        order.push("b");
      }),
    ]);
    expect(order).toEqual(["a-start", "a-end", "b"]);
    expect(fake.connects).toHaveLength(1);
    await pool.closeAll();
  });

  it("closes the connection after the idle timeout", async () => {
    const fake = fakeMqtt();
    const pool = new DirectPool({
      idleTimeoutSec: 0.02,
      persistent: false,
      mqtt: { connect: fake.connect },
    });
    await pool.run("p", target, (m) => m.snapshot());
    expect(pool.isOpen("p")).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(pool.isOpen("p")).toBe(false);
  });

  it("drops a connection after a failure so the next job reconnects", async () => {
    const fake = fakeMqtt();
    const pool = new DirectPool({
      idleTimeoutSec: 60,
      persistent: false,
      mqtt: { connect: fake.connect },
    });
    await expect(
      pool.run("p", target, async (m) => {
        await m.connect();
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await pool.run("p", target, (m) => m.snapshot());
    expect(fake.connects).toHaveLength(2);
    await pool.closeAll();
  });

  it("keeps the fixture honest", () => {
    expect(REPORT_PRINTING.print.gcode_state).toBe("RUNNING");
  });
});
