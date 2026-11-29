// Smoke test for the bambu-mcp:slicer image (run by .github/workflows/slicer-image.yml).
// Slices a 20 mm cube for an X1C with flattened presets, using the built dist/.
// Nothing here talks to a printer.
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { locateSlicer } from "/app/dist/slice/locate.js";
import { ProfileStore, assertComplete } from "/app/dist/slice/profiles.js";
import { runSlicer } from "/app/dist/slice/run.js";
import { writeStlBinary } from "/app/dist/mesh/stl.js";
import { parse3mf } from "/app/dist/threemf/parse.js";

const install = await locateSlicer({
  enabled: true,
  type: "bambustudio",
  flattenProfiles: true,
  timeoutSec: 300,
});
console.log("binary", install.bin, "roots", JSON.stringify(install.roots));
const store = new ProfileStore(install.roots);
await store.load();
const machine = store.machineFor("x1c", 0.4);
const process_ = store.flatten("process", String(machine.default_print_profile));
const filament = store.flatten("filament", "Bambu PLA Basic @BBL X1C");
assertComplete(machine, process_, filament);

// 20 mm cube, 12 triangles, outward winding.
const v = (i) => [i & 1 ? 20 : 0, i & 2 ? 20 : 0, i & 4 ? 20 : 0];
const quads = [
  [0, 2, 3, 1],
  [4, 5, 7, 6],
  [0, 1, 5, 4],
  [2, 6, 7, 3],
  [0, 4, 6, 2],
  [1, 3, 7, 5],
];
const tris = quads.flatMap(([a, b, c, d]) => [
  [a, b, c],
  [a, c, d],
]);
const positions = new Float32Array(tris.flatMap((t) => t.flatMap(v)));

const dir = await mkdtemp(path.join(tmpdir(), "smoke-"));
await mkdir(path.join(dir, "out"));
await writeFile(path.join(dir, "cube.stl"), writeStlBinary(positions));
await writeFile(path.join(dir, "m.json"), JSON.stringify(machine));
await writeFile(path.join(dir, "p.json"), JSON.stringify(process_));
await writeFile(path.join(dir, "f.json"), JSON.stringify(filament));
const t0 = Date.now();
const run = await runSlicer(
  install.bin,
  [
    "--debug",
    "2",
    "--orient",
    "1",
    "--arrange",
    "1",
    "--load-settings",
    `${dir}/m.json;${dir}/p.json`,
    "--load-filaments",
    `${dir}/f.json`,
    "--slice",
    "0",
    "--outputdir",
    `${dir}/out`,
    "--export-3mf",
    "out.gcode.3mf",
    `${dir}/cube.stl`,
  ],
  { cwd: dir, timeoutMs: 300_000 },
);
console.log("exit", run.code, "timedOut", run.timedOut, "ms", Date.now() - t0);
if (run.code !== 0) {
  console.log(run.output.slice(-4000));
  process.exit(1);
}
const parsed = parse3mf(new Uint8Array(await readFile(`${dir}/out/out.gcode.3mf`)));
const plate = parsed.plates[0];
console.log(
  JSON.stringify({
    sliced: parsed.sliced,
    model: parsed.printerModel,
    minutes: plate && Math.round((plate.predictionSec ?? 0) / 60),
    grams: plate?.weightG,
  }),
);
if (!parsed.sliced || parsed.printerModel !== "x1c" || !(plate?.weightG > 0)) process.exit(1);
console.log("slicer smoke ok");
