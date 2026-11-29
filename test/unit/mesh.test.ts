import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/load.js";
import { loadStl, nextVersionPath, saveStl } from "../../src/mesh/files.js";
import {
  bbox,
  centerSoup,
  extendBase,
  fitFactor,
  info,
  layFlat,
  repair,
  rotateSoup,
  rotationTo,
  scaleSoup,
  signedVolume,
  solidCheck,
} from "../../src/mesh/ops.js";
import { parseStl, writeStlBinary } from "../../src/mesh/stl.js";
import { CONFIG_ENV, CONFIG_YAML } from "../fixtures/ha.js";

/** Axis-aligned box from (x0,y0,z0) with outward winding. */
function box(sx: number, sy: number, sz: number, [x0, y0, z0] = [0, 0, 0]): Float32Array {
  const v = (i: number) => [x0 + (i & 1 ? sx : 0), y0 + (i & 2 ? sy : 0), z0 + (i & 4 ? sz : 0)];
  const faces = [
    [0, 2, 3, 1],
    [4, 5, 7, 6],
    [0, 1, 5, 4],
    [2, 6, 7, 3],
    [0, 4, 6, 2],
    [1, 3, 7, 5],
  ];
  const out: number[] = [];
  for (const [a, b, c, d] of faces)
    out.push(...v(a!), ...v(b!), ...v(c!), ...v(a!), ...v(c!), ...v(d!));
  return Float32Array.from(out);
}

const close = (a: number[], b: number[], eps = 1e-3) =>
  a.every((v, i) => Math.abs(v - (b[i] as number)) < eps);

describe("STL I/O", () => {
  it("round-trips binary", () => {
    const soup = box(10, 20, 30);
    const back = parseStl(writeStlBinary(soup));
    expect(Array.from(back.positions)).toEqual(Array.from(soup));
  });

  it("reads ASCII", () => {
    const ascii = `solid test\n facet normal 0 0 1\n  outer loop\n   vertex 0 0 0\n   vertex 1 0 0\n   vertex 0 1 0\n  endloop\n endfacet\nendsolid test\n`;
    const s = parseStl(new TextEncoder().encode(ascii));
    expect(s.name).toBe("test");
    expect(Array.from(s.positions)).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  });

  it("treats a binary file whose header starts with 'solid' as binary", () => {
    const bin = writeStlBinary(box(1, 1, 1), "solid but actually binary");
    expect(parseStl(bin).positions.length).toBe(12 * 9);
  });

  it("rejects junk", () => {
    expect(() => parseStl(new TextEncoder().encode("hello"))).toThrow(/Not an STL/);
  });
});

describe("transforms", () => {
  it("scales and fits", () => {
    const s = scaleSoup(box(10, 20, 30), [2, 2, 2]);
    expect(bbox(s).size).toEqual([20, 40, 60]);
    expect(fitFactor([10, 20, 40], { max: 80 })).toBe(2);
    expect(fitFactor([10, 20, 40], { x: 5, max: 80 })).toBe(0.5);
    expect(() => scaleSoup(box(1, 1, 1), [0, 1, 1])).toThrow();
  });

  it("rotates about the center", () => {
    const r = rotateSoup(box(10, 20, 30), [90, 0, 0]);
    expect(close(bbox(r).size, [10, 30, 20])).toBe(true);
  });

  it("centers X/Y and drops to Z=0", () => {
    const c = bbox(centerSoup(box(10, 20, 30, [5, 5, 5])));
    expect(close(c.min, [-5, -10, 0])).toBe(true);
  });

  it("keeps outward winding (positive volume)", () => {
    expect(signedVolume(rotateSoup(box(2, 3, 4), [30, 45, 60]))).toBeCloseTo(24, 3);
  });

  it("rotationTo maps one vector onto another, including opposites", () => {
    for (const [a, b] of [
      [
        [1, 0, 0],
        [0, 0, -1],
      ],
      [
        [0, 0, 1],
        [0, 0, -1],
      ],
      [
        [0, 0, -1],
        [0, 0, -1],
      ],
    ] as [number[], number[]][]) {
      const m = rotationTo(a as never, b as never);
      const r = [0, 1, 2].map(
        (i) =>
          (m[i * 3] as number) * a[0]! +
          (m[i * 3 + 1] as number) * a[1]! +
          (m[i * 3 + 2] as number) * a[2]!,
      );
      expect(close(r, b)).toBe(true);
    }
  });
});

describe("manifold-backed ops", () => {
  it("info: manifold box with volume", async () => {
    const i = await info({ positions: box(10, 20, 30), name: null });
    expect(i).toMatchObject({
      triangles: 12,
      manifold: true,
      status: "NoError",
      volumeMm3: 6000,
      size: [10, 20, 30],
      genus: 0,
    });
  });

  it("detects an open mesh", async () => {
    const open = box(10, 10, 10).slice(0, 11 * 9); // one triangle missing
    expect((await solidCheck(open)).manifold).toBe(false);
  });

  it("lay_flat puts the largest face down", async () => {
    // A 40x40x2 slab standing on its edge should end up lying on its 40x40 face.
    const standing = rotateSoup(box(40, 40, 2), [90, 0, 0]);
    expect(bbox(standing).size[2]).toBeCloseTo(40, 3);
    const r = await layFlat(standing);
    const b = bbox(r.positions);
    expect(b.size[2]).toBeCloseTo(2, 3);
    expect(b.min[2]).toBeCloseTo(0, 5);
    expect(r.faceArea).toBeCloseTo(1600, 1);
  });

  it("extend_base adds a foot of the footprint's area", async () => {
    const out = await extendBase(box(10, 10, 10), 2);
    const i = await info({ positions: out, name: null });
    expect(i.size[2]).toBeCloseTo(12, 2);
    expect(i.volumeMm3).toBeCloseTo(1200, 0);
    expect(i.manifold).toBe(true);
  });

  it("extend_base refuses an open mesh with a hint", async () => {
    await expect(extendBase(box(10, 10, 10).slice(0, 99), 2)).rejects.toThrow(/run repair first/);
  });

  it("repair drops degenerate triangles and rebuilds a solid", async () => {
    const withJunk = new Float32Array([...box(10, 10, 10), 0, 0, 0, 1, 1, 1, 2, 2, 2]); // a zero-area sliver
    const r = await repair(withJunk);
    expect(r).toMatchObject({ fixed: true, after: "NoError", removedDegenerate: 1 });
    expect(signedVolume(r.positions)).toBeCloseTo(1000, 1);
  });

  it("repair says plainly when it can't close a hole", async () => {
    const r = await repair(box(10, 10, 10).slice(0, 11 * 9));
    expect(r.fixed).toBe(false);
    expect(r.after).not.toBe("NoError");
  });
});

describe("versioned outputs", () => {
  async function cfg() {
    const ws = await mkdtemp(path.join(tmpdir(), "bambu-mesh-ws-"));
    const ro = await mkdtemp(path.join(tmpdir(), "bambu-mesh-ro-"));
    const { config } = parseConfig(
      `${CONFIG_YAML}\nworkspace:\n  dir: ${ws}\n  readDirs: [${ro}]\n`,
      CONFIG_ENV,
    );
    return { config, ws, ro };
  }

  it("writes part.v2.stl, then v3, next to a workspace input, never touching it", async () => {
    const { config, ws } = await cfg();
    const input = path.join(ws, "part.stl");
    const original = writeStlBinary(box(1, 1, 1));
    await writeFile(input, original);
    const { abs } = await loadStl(config, "part.stl");
    const v2 = await nextVersionPath(config, abs);
    expect(path.basename(v2)).toBe("part.v2.stl");
    await saveStl(config, v2, box(2, 2, 2), "test");
    expect(path.basename(await nextVersionPath(config, abs))).toBe("part.v3.stl");
    expect(path.basename(await nextVersionPath(config, v2))).toBe("part.v3.stl");
    expect(new Uint8Array(await readFile(input))).toEqual(original);
  });

  it("puts outputs for read-only inputs in workspace/mesh/", async () => {
    const { config, ws, ro } = await cfg();
    await writeFile(path.join(ro, "Downloaded Model.stl"), writeStlBinary(box(1, 1, 1)));
    const { abs } = await loadStl(config, path.join(ro, "Downloaded Model.stl"));
    const out = await nextVersionPath(config, abs);
    const rel = await saveStl(config, out, box(1, 1, 1), "x");
    expect(rel).toBe(path.join("mesh", "Downloaded Model.v2.stl"));
    expect(await readdir(ro)).toEqual(["Downloaded Model.stl"]);
    expect(ws).toBeTruthy();
  });

  it("refuses to overwrite an existing output", async () => {
    const { config, ws } = await cfg();
    await writeFile(path.join(ws, "a.v2.stl"), "x");
    await expect(saveStl(config, path.join(ws, "a.v2.stl"), box(1, 1, 1), "x")).rejects.toThrow(
      /EEXIST/,
    );
  });
});
