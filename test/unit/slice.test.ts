import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/load.js";
import { Logger } from "../../src/log.js";
import type { AmsTray } from "../../src/model/types.js";
import type { PrinterService } from "../../src/printers/service.js";
import { Redactor } from "../../src/safety/redact.js";
import { locateSlicer, SlicerMissingError } from "../../src/slice/locate.js";
import {
  applyOverrides,
  assertComplete,
  ProfileError,
  ProfileStore,
} from "../../src/slice/profiles.js";
import { errorLines } from "../../src/slice/run.js";
import { Slicer } from "../../src/slice/slice.js";
import { listTemplates, loadTemplate, saveTemplate } from "../../src/slice/templates.js";
import { CONFIG_ENV, CONFIG_YAML } from "../fixtures/ha.js";
import { make3mf } from "../fixtures/threemf.js";

const START = "; start\nG28\n" + "M400\n".repeat(100);
const X1C = "Bambu Lab X1 Carbon 0.4 nozzle";

/** A tiny preset tree shaped like Bambu Studio's (inherits + include). */
async function presetTree(root: string) {
  const sys = path.join(root, "system");
  const user = path.join(root, "user");
  const put = async (base: string, type: string, name: string, body: object) => {
    await mkdir(path.join(base, type), { recursive: true });
    await writeFile(path.join(base, type, `${name}.json`), JSON.stringify({ type, name, ...body }));
  };
  await put(sys, "machine", "fdm_common", { machine_start_gcode: START, bed: "x" });
  await put(sys, "machine", "tpl_end", { machine_end_gcode: "M400" });
  await put(sys, "machine", X1C, {
    inherits: "fdm_common",
    include: ["tpl_end"],
    instantiation: "true",
    printer_model: "Bambu Lab X1 Carbon",
    nozzle_diameter: ["0.4"],
    default_print_profile: "0.20mm Standard @BBL X1C",
    default_bed_type: "Textured PEI Plate",
  });
  await put(sys, "machine", "Bambu Lab X1 Carbon 0.2 nozzle", {
    inherits: "fdm_common",
    instantiation: "true",
    printer_model: "Bambu Lab X1 Carbon",
    nozzle_diameter: ["0.2"],
  });
  await put(sys, "process", "fdm_process_common", {
    layer_height: "0.2",
    sparse_infill_density: "15%",
    wall_loops: "2",
    bridge_speed: ["50", "50"],
    enable_support: "0",
  });
  await put(sys, "process", "0.20mm Standard @BBL X1C", {
    inherits: "fdm_process_common",
    instantiation: "true",
    sparse_infill_density: "20%",
    compatible_printers: [X1C],
  });
  await put(sys, "process", "0.08mm Extra Fine @BBL P1S", {
    inherits: "fdm_process_common",
    instantiation: "true",
    layer_height: "0.08",
    compatible_printers: ["Bambu Lab P1S 0.4 nozzle"],
  });
  await put(sys, "filament", "Bambu PLA Basic @base", {
    filament_id: "GFA00",
    filament_type: ["PLA"],
    filament_density: ["1.26"],
    filament_colour: ["#00AE42"],
  });
  await put(sys, "filament", "Bambu PLA Basic @BBL X1C", {
    inherits: "Bambu PLA Basic @base",
    instantiation: "true",
    nozzle_temperature: ["220"],
    compatible_printers: [X1C],
  });
  await put(sys, "filament", "Generic PETG @BBL X1C", {
    instantiation: "true",
    filament_id: "GFG99",
    filament_type: ["PETG"],
    filament_density: ["1.27"],
    compatible_printers: [X1C],
  });
  await put(user, "filament", "My PLA", {
    inherits: "Bambu PLA Basic @BBL X1C",
    from: "User",
    nozzle_temperature: ["215"],
  });
  return { sys, user };
}

describe("ProfileStore", () => {
  let store: ProfileStore;
  beforeEach(async () => {
    const { sys, user } = await presetTree(await mkdtemp(path.join(tmpdir(), "presets-")));
    store = new ProfileStore({ system: [sys], user: [user] });
    await store.load();
  });

  it("flattens inherits and include, own keys winning", () => {
    const m = store.flatten("machine", X1C);
    expect(m.machine_start_gcode).toBe(START); // from the parent
    expect(m.machine_end_gcode).toBe("M400"); // from the include
    expect(m.inherits).toBeUndefined();
    expect(m.include).toBeUndefined();
    const f = store.flatten("filament", "My PLA");
    expect(f).toMatchObject({ filament_id: "GFA00", nozzle_temperature: ["215"] });
    expect(store.flatten("process", "0.20mm Standard @BBL X1C").sparse_infill_density).toBe("20%");
  });

  it("finds the machine by model and nozzle, and filters by compatibility", () => {
    expect(store.machineFor("x1c", 0.4).name).toBe(X1C);
    expect(store.machineFor("x1c", 0.2).name).toBe("Bambu Lab X1 Carbon 0.2 nozzle");
    expect(() => store.machineFor("x1c", 0.6)).toThrow(ProfileError);
    expect(store.processesFor(X1C).map((p) => p.name)).toEqual(["0.20mm Standard @BBL X1C"]);
    expect(store.list("filament").map((e) => e.name)).toContain("My PLA");
  });

  it("maps an AMS tray to a preset by Bambu id, else Generic by type", () => {
    expect(store.filamentForTray(X1C, { filamentId: "GFA00", type: "PLA" })).toMatchObject({
      how: "id",
      preset: { name: "Bambu PLA Basic @BBL X1C" }, // never the user's "My PLA"
    });
    expect(store.filamentForTray(X1C, { filamentId: "GFX42", type: "PETG" })).toMatchObject({
      how: "generic",
      preset: { name: "Generic PETG @BBL X1C" },
    });
    expect(store.filamentForTray(X1C, { filamentId: null, type: "TPU" })).toBeNull();
  });

  it("detects inheritance loops", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "loop-"));
    await mkdir(path.join(dir, "machine"), { recursive: true });
    await mkdir(path.join(dir, "process"), { recursive: true });
    await writeFile(path.join(dir, "machine", "m.json"), JSON.stringify({ name: "m" }));
    await writeFile(
      path.join(dir, "process", "a.json"),
      JSON.stringify({ name: "a", inherits: "b" }),
    );
    await writeFile(
      path.join(dir, "process", "b.json"),
      JSON.stringify({ name: "b", inherits: "a" }),
    );
    const s = new ProfileStore({ system: [dir], user: [] });
    await s.load();
    expect(() => s.flatten("process", "a")).toThrow(/loops/);
  });

  it("refuses presets that lost their start gcode or density", () => {
    const m = store.flatten("machine", X1C);
    const p = store.flatten("process", "0.20mm Standard @BBL X1C");
    const f = store.flatten("filament", "Bambu PLA Basic @BBL X1C");
    expect(() => assertComplete(m, p, f)).not.toThrow();
    expect(() => assertComplete({ ...m, machine_start_gcode: "G28" }, p, f)).toThrow(/start gcode/);
    expect(() => assertComplete(m, p, { ...f, filament_density: ["0"] })).toThrow(/density/);
  });
});

describe("applyOverrides", () => {
  const process = {
    name: "p",
    sparse_infill_density: "15%",
    wall_loops: "2",
    bridge_speed: ["50", "50"],
    enable_support: "0",
    layer_change_gcode: "",
  };

  it("keeps the preset's value shapes", () => {
    const { preset, applied } = applyOverrides(process, {
      sparse_infill_density: 25,
      wall_loops: 4,
      bridge_speed: 40,
      enable_support: true,
    });
    expect(preset).toMatchObject({
      sparse_infill_density: "25%",
      wall_loops: "4",
      bridge_speed: ["40", "40"],
      enable_support: "1",
    });
    expect(applied).toContain("sparse_infill_density=25%");
  });

  it("never touches gcode, identity keys or unknown keys", () => {
    expect(() => applyOverrides(process, { layer_change_gcode: "M104 S300" })).toThrow(/can't/);
    expect(() => applyOverrides(process, { inherits: "x" })).toThrow(/can't/);
    expect(() => applyOverrides(process, { nozzle_temperature: 300 })).toThrow(/isn't a setting/);
  });
});

describe("templates", () => {
  it("saves, lists, loads, and never overwrites", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "tpl-"));
    await saveTemplate(dir, "strong", {
      process: "0.20mm Standard @BBL X1C",
      overrides: { wall_loops: 4 },
    });
    expect(await loadTemplate(dir, "strong")).toMatchObject({ overrides: { wall_loops: 4 } });
    expect(await listTemplates(dir)).toEqual([{ name: "strong" }]);
    await expect(saveTemplate(dir, "strong", {})).rejects.toThrow(/already exists/);
    await expect(saveTemplate(dir, "../evil", {})).rejects.toThrow(/names are/);
    await expect(loadTemplate(dir, "nope")).rejects.toThrow(/No template/);
  });
});

describe("locateSlicer", () => {
  it("explains a missing binary with a fix", async () => {
    const err = await locateSlicer({
      enabled: true,
      type: "bambustudio",
      flattenProfiles: true,
      timeoutSec: 10,
      path: "/nonexistent/bambu-studio",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SlicerMissingError);
    expect((err as SlicerMissingError).fix).toMatch(/slicer.path/);
  });

  it("pulls readable lines out of slicer output", () => {
    const out =
      "[2026-11-28 23:45:42.573762] [0x1] [error]   Invalid params: can not set repetitions\nrun found error, exit\n";
    expect(errorLines(out)).toEqual(["Invalid params: can not set repetitions"]);
  });
});

/**
 * Fake Bambu Studio: records its args and the preset JSONs it was given, then
 * writes a canned .gcode.3mf + result.json (or fails / hangs on request).
 */
const FAKE = `#!/bin/sh
echo "$@" > "$FAKE_KEEP/args.txt"
cp ./*.json "$FAKE_KEEP/" 2>/dev/null
out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--outputdir" ]; then out="$a"; fi
  prev="$a"
done
case "$FAKE_MODE" in
  fail) echo "[2026-11-28] [0x1] [error]   Invalid params: boom"; exit 254 ;;
  hang) sleep 5 ;;
esac
cp "$FAKE_OUT" "$out/out.gcode.3mf"
echo '{"return_code":0,"error_string":"Success.","sliced_plates":[{"id":1,"warning_message":""}]}' > "$out/result.json"
`;

describe("Slicer.slice (fake CLI)", () => {
  const trays: AmsTray[] = [
    {
      unit: 1,
      slot: 1,
      trayIndex: 0,
      empty: false,
      active: false,
      type: "PLA",
      name: "Bambu PLA Basic",
      filamentId: "GFA00",
      color: { hex: "#FF9016", name: "orange" },
      remainPct: 80,
      nozzleTempC: null,
    },
    {
      unit: 1,
      slot: 2,
      trayIndex: 1,
      empty: false,
      active: true,
      type: "PETG",
      name: "Generic PETG",
      filamentId: "GFX42",
      color: { hex: "#000000", name: "black" },
      remainPct: 50,
      nozzleTempC: null,
    },
  ];
  const service = {
    status: async () => ({ nozzle: { diameter: 0.4 }, bedType: "cool_plate" }),
    ams: async () => ({ id: "x1c-main", name: "Main X1C", units: [], trays }),
  } as unknown as PrinterService;

  async function setup(
    out = make3mf({ filaments: [{ id: 1, type: "PLA", color: "#FF9016", idx: "GFA00", g: 6 }] }),
  ) {
    const root = await mkdtemp(path.join(tmpdir(), "slicer-"));
    const { sys, user } = await presetTree(root);
    const bin = path.join(root, "bambu-studio");
    await writeFile(bin, FAKE);
    await chmod(bin, 0o755);
    const keep = path.join(root, "keep");
    await mkdir(keep);
    await writeFile(path.join(root, "out.gcode.3mf"), out);
    const ws = path.join(root, "ws");
    await mkdir(ws);
    await writeFile(path.join(ws, "part.stl"), "solid x\nendsolid x\n");
    await writeFile(path.join(ws, "proj.3mf"), make3mf({ sliced: false }));
    process.env.FAKE_KEEP = keep;
    process.env.FAKE_OUT = path.join(root, "out.gcode.3mf");
    process.env.FAKE_MODE = "";
    const { config } = parseConfig(
      `${CONFIG_YAML}\nworkspace:\n  dir: ${ws}\n  templatesDir: ${path.join(root, "tpl")}\nslicer:\n  enabled: true\n  path: ${bin}\n  profilesDir: ${sys}\n  userPresetsDir: ${user}\n  timeoutSec: 1\n`,
      CONFIG_ENV,
    );
    const slicer = new Slicer(config, new Logger(new Redactor(), "error"));
    const printer = config.printers[0];
    if (!printer) throw new Error("no printer");
    return { slicer, printer, keep, ws, config };
  }

  const base = { copies: 1, orient: true, plate: 0 };

  it("slices an STL with flattened presets, a tray's filament, and versioned output", async () => {
    const { slicer, printer, keep, ws } = await setup();
    const r = await slicer.slice(
      { ...base, file: "part.stl", printer, tray: 0, copies: 2, overrides: { wall_loops: 3 } },
      service,
    );
    expect(r).toMatchObject({
      saved: "sliced/part.gcode.3mf",
      input: "stl",
      profiles: {
        machine: X1C,
        process: "0.20mm Standard @BBL X1C",
        filament: "Bambu PLA Basic @BBL X1C",
      },
      bedType: "cool_plate", // what the printer reports
      overrides: ["wall_loops=3"],
      plates: [{ plate: 1, objects: 2 }],
    });
    expect(r.next).toContain("print_job preflight");

    const args = await readFile(path.join(keep, "args.txt"), "utf8");
    expect(args).toMatch(/--load-settings \S*machine\.json;\S*process\.json/);
    expect(args.match(/part\.stl/g)).toHaveLength(2); // copies
    const machine = JSON.parse(await readFile(path.join(keep, "machine.json"), "utf8"));
    expect(machine.machine_start_gcode).toBe(START);
    const filament = JSON.parse(await readFile(path.join(keep, "filament.json"), "utf8"));
    expect(filament).toMatchObject({
      filament_id: "GFA00",
      filament_colour: ["#FF9016"],
      filament_density: ["1.26"],
    });
    const proc = JSON.parse(await readFile(path.join(keep, "process.json"), "utf8"));
    expect(proc).toMatchObject({ curr_bed_type: "Cool Plate", wall_loops: "3" });

    const again = await slicer.slice({ ...base, file: "part.stl", printer, tray: 0 }, service);
    expect(again.saved).toBe("sliced/part.v2.gcode.3mf");
    // Scratch dirs are cleaned up.
    expect(await readdir(path.join(ws, ".slicing"))).toEqual([]);
  });

  it("defaults to the active tray and says so; generic preset when no exact match", async () => {
    const { slicer, printer } = await setup(
      make3mf({ filaments: [{ id: 1, type: "PETG", color: "#000000", idx: "GFG99" }] }),
    );
    const r = await slicer.slice({ ...base, file: "part.stl", printer }, service);
    expect(r.profiles?.filament).toBe("Generic PETG @BBL X1C");
    expect(r.filamentFrom).toMatch(/tray 1/);
    expect(r.warnings.join(" ")).toMatch(/active tray/);
    expect(r.warnings.join(" ")).toMatch(/No exact preset/);
  });

  it("uses a template and lets call arguments win", async () => {
    const { slicer, printer, config, keep } = await setup();
    await saveTemplate(config.workspace.templatesDir, "strong", {
      bedType: "engineering_plate",
      overrides: { wall_loops: 4, sparse_infill_density: 40 },
    });
    await slicer.slice(
      {
        ...base,
        file: "part.stl",
        printer,
        filament: "My PLA",
        template: "strong",
        overrides: { wall_loops: 6 },
      },
      service,
    );
    const proc = JSON.parse(await readFile(path.join(keep, "process.json"), "utf8"));
    expect(proc).toMatchObject({
      curr_bed_type: "Engineering Plate",
      wall_loops: "6",
      sparse_infill_density: "40%",
    });
    const filament = JSON.parse(await readFile(path.join(keep, "filament.json"), "utf8"));
    expect(filament.nozzle_temperature).toEqual(["215"]);
  });

  it("reports slicer errors and timeouts plainly", async () => {
    const { slicer, printer } = await setup();
    process.env.FAKE_MODE = "fail";
    await expect(
      slicer.slice({ ...base, file: "part.stl", printer, tray: 0 }, service),
    ).rejects.toThrow(/Slicing failed: .*boom/);
    process.env.FAKE_MODE = "hang";
    await expect(
      slicer.slice({ ...base, file: "part.stl", printer, tray: 0 }, service),
    ).rejects.toThrow(/over 1 s/);
  }, 10_000);

  it("refuses output sliced for another model", async () => {
    const { slicer, printer, ws } = await setup(
      make3mf({
        modelId: "C12",
        printerModel: "Bambu Lab P1S",
        filaments: [{ id: 1, type: "PLA", color: "#FFFFFF", idx: "GFA00" }],
      }),
    );
    await expect(
      slicer.slice({ ...base, file: "part.stl", printer, tray: 0 }, service),
    ).rejects.toThrow(/not x1c; not saved/);
    expect(await readdir(ws)).not.toContain("sliced");
  });

  it("warns on multi-color 3MF output and keeps 3MF projects on their own settings", async () => {
    const { slicer, printer, keep } = await setup(make3mf());
    const r = await slicer.slice({ ...base, file: "proj.3mf", printer }, service);
    expect(r.input).toBe("3mf");
    expect(r.warnings.join(" ")).toMatch(/Multi-color/);
    const args = await readFile(path.join(keep, "args.txt"), "utf8");
    expect(args).not.toMatch(/--load-settings/);
    await expect(
      slicer.slice({ ...base, file: "proj.3mf", printer, template: "x" }, service),
    ).rejects.toThrow(/own settings/);
  });

  it("rejects sliced files, other extensions, and STL without a printer", async () => {
    const { slicer, printer, ws } = await setup();
    await writeFile(path.join(ws, "done.gcode.3mf"), make3mf());
    await expect(
      slicer.slice({ ...base, file: "done.gcode.3mf", printer }, service),
    ).rejects.toThrow(/already sliced/);
    await expect(slicer.slice({ ...base, file: "x.obj", printer }, service)).rejects.toThrow(
      /\.stl/,
    );
    await expect(slicer.slice({ ...base, file: "part.stl" }, service)).rejects.toThrow(
      /needs a printer/,
    );
    await expect(
      slicer.slice({ ...base, file: "../../etc/passwd.stl", printer }, service),
    ).rejects.toThrow(/outside/);
  });

  it("check() reports the install for the capabilities probe", async () => {
    const { slicer } = await setup();
    expect(await slicer.check()).toMatchObject({ ok: true });
  });
});
