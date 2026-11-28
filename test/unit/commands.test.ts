import { describe, expect, it } from "vitest";
import {
  assertFan,
  clearErrors,
  fanGcode,
  gcodeLine,
  light,
  printCommand,
  skipObjects,
  speed,
  temperatureGcode,
} from "../../src/bambu/commands.js";
import { limitsFor } from "../../src/bambu/models.js";
import { RateLimiter } from "../../src/control/rate.js";

describe("payload builders (snapshot)", () => {
  it("print commands", () => {
    expect(printCommand(7, "pause")).toMatchInlineSnapshot(`
      {
        "print": {
          "command": "pause",
          "param": "",
          "sequence_id": "7",
        },
      }
    `);
    expect(printCommand(8, "stop").print?.command).toBe("stop");
  });

  it("chamber light", () => {
    expect(light(3, "on")).toMatchInlineSnapshot(`
      {
        "system": {
          "command": "ledctrl",
          "interval_time": 0,
          "led_mode": "on",
          "led_node": "chamber_light",
          "led_off_time": 500,
          "led_on_time": 500,
          "loop_times": 0,
          "sequence_id": "3",
        },
      }
    `);
  });

  it("speed levels", () => {
    expect(speed(1, "silent").print?.param).toBe("1");
    expect(speed(1, "ludicrous").print?.param).toBe("4");
  });

  it("gcode lines always end in a newline", () => {
    expect(gcodeLine(2, "M104 S200")).toEqual({
      print: { sequence_id: "2", command: "gcode_line", param: "M104 S200\n" },
    });
  });

  it("temperatures and fans", () => {
    expect(temperatureGcode("nozzle", 219.6)).toBe("M104 S220\n");
    expect(temperatureGcode("bed", 0)).toBe("M140 S0\n");
    expect(fanGcode("part", 100)).toBe("M106 P1 S255\n");
    expect(fanGcode("aux", 50)).toBe("M106 P2 S128\n");
    expect(fanGcode("chamber", 150)).toBe("M106 P3 S255\n");
    expect(fanGcode("part", -5)).toBe("M106 P1 S0\n");
  });

  it("clear errors and skip objects", () => {
    expect(clearErrors(4)).toEqual({
      print: { sequence_id: "4", command: "clean_print_error", subtask_id: "", print_error: 0 },
    });
    expect(skipObjects(5, [409, 877])).toEqual({
      print: { sequence_id: "5", command: "skip_objects", obj_list: [409, 877] },
    });
  });
});

describe("model limits", () => {
  it("knows the X1C and rejects missing fans", () => {
    expect(limitsFor("x1c")).toMatchObject({ maxNozzleC: 300, maxBedC: 110 });
    const a1 = { name: "A1", model: "a1" } as never;
    expect(() => assertFan(a1, "chamber")).toThrow(/no chamber fan/);
  });
});

describe("RateLimiter", () => {
  it("spaces commands per printer and keeps printers independent", async () => {
    let t = 0;
    const sleeps: number[] = [];
    const rl = new RateLimiter(
      1000,
      async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
      () => t,
    );
    await rl.run("a", async () => undefined);
    await rl.run("a", async () => undefined);
    await rl.run("b", async () => undefined);
    expect(sleeps).toEqual([1000]);
  });
});
