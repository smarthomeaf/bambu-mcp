import { describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/load.js";
import { discoverPrinters, watchedEntityIds } from "../../src/ha/discovery.js";
import { CONFIG_ENV, CONFIG_YAML, DEVICES, ENTITIES } from "../fixtures/ha.js";

const { config } = parseConfig(CONFIG_YAML, CONFIG_ENV);
const d = discoverPrinters(config.printers, DEVICES, ENTITIES);

describe("discoverPrinters", () => {
  it("matches printers by serial and reports the rest", () => {
    expect([...d.maps.keys()]).toEqual(["x1c-main", "x1c-two"]);
    expect(d.unmatched).toEqual([
      { printerId: "x1c-ghost", reason: expect.stringContaining("serial") },
    ]);
  });

  it("keys entities by unique_id, not entity_id", () => {
    const b = d.maps.get("x1c-two")!;
    expect(b.entities.door_open).toBe("binary_sensor.printer_b_door");
    expect(b.entities.hms).toBe("binary_sensor.printer_b_hms_errors_b");
  });

  it("separates the camera entity from the camera switch", () => {
    const a = d.maps.get("x1c-main")!;
    expect(a.entities.camera).toBe("camera.printer_a_camera");
    expect(a.entities.camera_enabled).toBe("switch.printer_a_camera");
  });

  it("finds AMS units in order with trays and the external spool", () => {
    const b = d.maps.get("x1c-two")!;
    expect(b.ams.map((a) => [a.unit, a.model])).toEqual([
      [1, "AMS"],
      [2, "AMS"],
    ]);
    expect(b.ams[1]!.trays[1]).toBe("sensor.printer_b_ams_2_tray_1");
    expect(b.externalSpool).toBe("sensor.printer_b_spool_external_spool");
    const a = d.maps.get("x1c-main")!;
    expect(a.ams[0]!.entities.drying).toBe("binary_sensor.printer_a_ams_1_drying");
  });

  it("skips disabled entities", () => {
    expect(d.maps.get("x1c-main")!.entities.wifi_signal).toBeUndefined();
  });

  it("honours an explicit haDeviceId", () => {
    const printers = config.printers.map((p) =>
      p.id === "x1c-ghost" ? { ...p, haDeviceId: "devB" } : p,
    );
    expect(discoverPrinters(printers, DEVICES, ENTITIES).maps.get("x1c-ghost")?.deviceId).toBe(
      "devB",
    );
  });

  it("lists every watched entity once", () => {
    const ids = watchedEntityIds(d.maps.values());
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("sensor.printer_a_ams_1_tray_3");
  });
});
