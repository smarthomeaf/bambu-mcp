/**
 * Mesh operations on STL triangle soups (SPEC §6.9).
 *
 * Plain transforms (scale, rotate, center) work on any STL, manifold or not.
 * Operations that need a solid (volume, manifold check, extend_base, repair)
 * go through manifold-3d (WASM, Apache-2.0). Every Manifold object lives in
 * WASM memory and is freed with delete() before returning.
 */
import Module from "manifold-3d";
import type { Soup } from "./stl.js";
import { normal } from "./stl.js";

type Wasm = Awaited<ReturnType<typeof Module>>;
type M = InstanceType<Wasm["Manifold"]>;
type Vec3 = [number, number, number];

let wasmPromise: Promise<Wasm> | undefined;
export function manifoldLib(): Promise<Wasm> {
  wasmPromise ??= Module().then((w) => {
    w.setup();
    return w;
  });
  return wasmPromise;
}

export type Box = { min: Vec3; max: Vec3; size: Vec3 };

export function bbox(p: Float32Array): Box {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = p[i + k] as number;
      if (v < (min[k] as number)) min[k] = v;
      if (v > (max[k] as number)) max[k] = v;
    }
  }
  if (p.length === 0) return { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0] };
  return { min, max, size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] };
}

/** Apply a 3x3 matrix (row-major) then a translation. */
export function transform(p: Float32Array, m: number[], t: Vec3 = [0, 0, 0]): Float32Array {
  const out = new Float32Array(p.length);
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i] as number;
    const y = p[i + 1] as number;
    const z = p[i + 2] as number;
    out[i] = (m[0] as number) * x + (m[1] as number) * y + (m[2] as number) * z + t[0];
    out[i + 1] = (m[3] as number) * x + (m[4] as number) * y + (m[5] as number) * z + t[1];
    out[i + 2] = (m[6] as number) * x + (m[7] as number) * y + (m[8] as number) * z + t[2];
  }
  // A mirroring transform (negative determinant) flips triangle winding; fix it.
  if (det(m) < 0) flipWinding(out);
  return out;
}

function det(m: number[]): number {
  const [a, b, c, d, e, f, g, h, i] = m as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
}

function flipWinding(p: Float32Array): void {
  for (let t = 0; t < p.length; t += 9) {
    for (let k = 0; k < 3; k++) {
      const a = p[t + 3 + k] as number;
      p[t + 3 + k] = p[t + 6 + k] as number;
      p[t + 6 + k] = a;
    }
  }
}

export function scaleSoup(p: Float32Array, s: Vec3): Float32Array {
  if (s.some((v) => !(v > 0) || !Number.isFinite(v)))
    throw new RangeError("Scale factors must be positive");
  return transform(p, [s[0], 0, 0, 0, s[1], 0, 0, 0, s[2]]);
}

/** Uniform factor so the model fits inside the given size(s) in mm. */
export function fitFactor(
  size: Vec3,
  fit: { x?: number; y?: number; z?: number; max?: number },
): number {
  const limits: number[] = [];
  if (fit.x) limits.push(fit.x / size[0]);
  if (fit.y) limits.push(fit.y / size[1]);
  if (fit.z) limits.push(fit.z / size[2]);
  if (fit.max) limits.push(fit.max / Math.max(...size));
  if (!limits.length) throw new RangeError("fitTo needs x, y, z or max (mm)");
  const f = Math.min(...limits.filter(Number.isFinite));
  if (!(f > 0) || !Number.isFinite(f)) throw new RangeError("Can't fit a flat or empty model");
  return f;
}

/** Rotate by Euler angles in degrees, applied X then Y then Z, about the model's center. */
export function rotateSoup(p: Float32Array, deg: Vec3): Float32Array {
  const [ax, ay, az] = deg.map((d) => (d * Math.PI) / 180) as Vec3;
  const cx = Math.cos(ax),
    sx = Math.sin(ax),
    cy = Math.cos(ay),
    sy = Math.sin(ay),
    cz = Math.cos(az),
    sz = Math.sin(az);
  const rx = [1, 0, 0, 0, cx, -sx, 0, sx, cx];
  const ry = [cy, 0, sy, 0, 1, 0, -sy, 0, cy];
  const rz = [cz, -sz, 0, sz, cz, 0, 0, 0, 1];
  const r = mul(rz, mul(ry, rx));
  const b = bbox(p);
  const c: Vec3 = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
  const moved = transform(p, [1, 0, 0, 0, 1, 0, 0, 0, 1], [-c[0], -c[1], -c[2]]);
  return transform(moved, r, c);
}

function mul(a: number[], b: number[]): number[] {
  const o = new Array<number>(9).fill(0);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      for (let k = 0; k < 3; k++)
        o[i * 3 + j] =
          (o[i * 3 + j] as number) + (a[i * 3 + k] as number) * (b[k * 3 + j] as number);
  return o;
}

/** Center X/Y on the origin and put the lowest point on Z = 0. */
export function centerSoup(p: Float32Array): Float32Array {
  const b = bbox(p);
  return transform(
    p,
    [1, 0, 0, 0, 1, 0, 0, 0, 1],
    [-(b.min[0] + b.max[0]) / 2, -(b.min[1] + b.max[1]) / 2, -b.min[2]],
  );
}

export function surfaceArea(p: Float32Array): number {
  let a = 0;
  for (let t = 0; t < p.length; t += 9) a += triArea(p.subarray(t, t + 9));
  return a;
}

function triArea(p: ArrayLike<number>): number {
  const ux = (p[3] as number) - (p[0] as number),
    uy = (p[4] as number) - (p[1] as number),
    uz = (p[5] as number) - (p[2] as number);
  const vx = (p[6] as number) - (p[0] as number),
    vy = (p[7] as number) - (p[1] as number),
    vz = (p[8] as number) - (p[2] as number);
  return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
}

/** Signed volume of a closed, consistently wound soup (meaningless if not closed). */
export function signedVolume(p: Float32Array): number {
  let v = 0;
  for (let t = 0; t < p.length; t += 9) {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = p.subarray(t, t + 9) as unknown as number[];
    v +=
      ((ax as number) * ((by as number) * (cz as number) - (bz as number) * (cy as number)) -
        (ay as number) * ((bx as number) * (cz as number) - (bz as number) * (cx as number)) +
        (az as number) * ((bx as number) * (cy as number) - (by as number) * (cx as number))) /
      6;
  }
  return v;
}

/** Drop zero-area triangles. */
export function dropDegenerate(p: Float32Array): { positions: Float32Array; removed: number } {
  const keep: number[] = [];
  for (let t = 0; t < p.length; t += 9) if (triArea(p.subarray(t, t + 9)) > 1e-12) keep.push(t);
  const out = new Float32Array(keep.length * 9);
  keep.forEach((t, i) => out.set(p.subarray(t, t + 9), i * 9));
  return { positions: out, removed: p.length / 9 - keep.length };
}

// ---------------------------------------------------------------- manifold

export class NotSolidError extends Error {
  override name = "NotSolidError";
}

export type SolidCheck = {
  manifold: boolean;
  status: string;
  volume: number | null;
  genus: number | null;
};

async function withManifold<T>(soup: Float32Array, fn: (m: M, w: Wasm) => T): Promise<T> {
  const w = await manifoldLib();
  const n = soup.length / 3;
  const triVerts = new Uint32Array(n);
  for (let i = 0; i < n; i++) triVerts[i] = i;
  const mesh = new w.Mesh({ numProp: 3, vertProperties: soup, triVerts });
  mesh.merge(); // STL lost vertex sharing; re-link coincident vertices
  let m: M;
  try {
    m = w.Manifold.ofMesh(mesh);
  } catch (err) {
    // ofMesh throws (rather than returning a status) for meshes that aren't closed solids.
    throw new NotSolidError((err as Error).message || "NotManifold", { cause: err });
  }
  try {
    return fn(m, w);
  } finally {
    m.delete();
  }
}

/** Manifold check + volume. Never throws for a bad mesh; reports it. */
export async function solidCheck(soup: Float32Array): Promise<SolidCheck> {
  try {
    return await withManifold(soup, (m) => {
      const status = m.status();
      return status === "NoError"
        ? { manifold: true, status, volume: m.volume(), genus: m.genus() }
        : { manifold: false, status, volume: null, genus: null };
    });
  } catch (err) {
    return {
      manifold: false,
      status: (err as Error).message || "NotManifold",
      volume: null,
      genus: null,
    };
  }
}

function toSoup(m: M): Float32Array {
  const mesh = m.getMesh();
  const out = new Float32Array(mesh.triVerts.length * 3);
  for (let i = 0; i < mesh.triVerts.length; i++) {
    const v = mesh.triVerts[i] as number;
    out[i * 3] = mesh.vertProperties[v * mesh.numProp] as number;
    out[i * 3 + 1] = mesh.vertProperties[v * mesh.numProp + 1] as number;
    out[i * 3 + 2] = mesh.vertProperties[v * mesh.numProp + 2] as number;
  }
  return out;
}

/**
 * Lay flat: put the largest face of the convex hull on the bed. Works on any
 * mesh (the hull is built from the vertices). Returns the rotated, centered
 * soup and the chosen face's area.
 */
export async function layFlat(
  soup: Float32Array,
): Promise<{ positions: Float32Array; faceArea: number }> {
  const w = await manifoldLib();
  const pts: Vec3[] = [];
  for (let i = 0; i < soup.length; i += 3)
    pts.push([soup[i] as number, soup[i + 1] as number, soup[i + 2] as number]);
  const hull = w.Manifold.hull(pts);
  let best: { n: Vec3; area: number } | undefined;
  try {
    const hs = toSoup(hull);
    const buckets = new Map<string, { n: Vec3; area: number }>();
    for (let t = 0; t < hs.length; t += 9) {
      const tri = hs.subarray(t, t + 9);
      const n = normal(tri);
      const key = n.map((v) => v.toFixed(3)).join(",");
      const b = buckets.get(key) ?? { n, area: 0 };
      b.area += triArea(tri);
      buckets.set(key, b);
    }
    for (const b of buckets.values()) if (!best || b.area > best.area) best = b;
  } finally {
    hull.delete();
  }
  if (!best) throw new Error("Can't find a face to lay flat on (empty model?)");
  return {
    positions: centerSoup(transform(soup, rotationTo(best.n, [0, 0, -1]))),
    faceArea: best.area,
  };
}

/** Rotation matrix taking unit vector a onto unit vector b (Rodrigues). */
export function rotationTo(a: Vec3, b: Vec3): number[] {
  const v: Vec3 = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const c = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  if (c > 1 - 1e-9) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  if (c < -1 + 1e-9) {
    // Opposite: rotate 180° about any axis perpendicular to a.
    const axis: Vec3 = Math.abs(a[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const p: Vec3 = [
      a[1] * axis[2] - a[2] * axis[1],
      a[2] * axis[0] - a[0] * axis[2],
      a[0] * axis[1] - a[1] * axis[0],
    ];
    const l = Math.hypot(...p);
    const [x, y, z] = p.map((q) => q / l) as Vec3;
    return [
      2 * x * x - 1,
      2 * x * y,
      2 * x * z,
      2 * x * y,
      2 * y * y - 1,
      2 * y * z,
      2 * x * z,
      2 * y * z,
      2 * z * z - 1,
    ];
  }
  const k = 1 / (1 + c);
  const [x, y, z] = v;
  return [
    1 - k * (y * y + z * z),
    k * x * y - z,
    k * x * z + y,
    k * x * y + z,
    1 - k * (x * x + z * z),
    k * y * z - x,
    k * x * z - y,
    k * y * z + x,
    1 - k * (x * x + y * y),
  ];
}

/**
 * Extend the base: extrude the model's bottom outline down by `mm` and union
 * it on, so a model with a thin or uneven bottom gets a flat foot. Needs a
 * manifold mesh. The result sits on Z = 0.
 */
export async function extendBase(soup: Float32Array, mm: number): Promise<Float32Array> {
  try {
    return await extendBaseInner(soup, mm);
  } catch (err) {
    if (err instanceof NotSolidError) {
      throw new Error(`extend_base needs a closed solid (${err.message}); run repair first`, {
        cause: err,
      });
    }
    throw err;
  }
}

async function extendBaseInner(soup: Float32Array, mm: number): Promise<Float32Array> {
  if (!(mm > 0) || mm > 50) throw new RangeError("extend_base needs mm between 0 and 50");
  const placed = centerSoupZ(soup);
  return withManifold(placed, (m, w) => {
    if (m.status() !== "NoError")
      throw new Error(`extend_base needs a manifold mesh (${m.status()}); run repair first`);
    const section = m.slice(0.05); // just above the bed: the footprint
    try {
      if (section.isEmpty())
        throw new Error("The model has no footprint near the bed; lay it flat first");
      const foot = w.Manifold.extrude(section, mm + 0.05);
      const down = foot.translate(0, 0, -mm);
      const joined = w.Manifold.union(m, down);
      try {
        return centerSoupZ(toSoup(joined));
      } finally {
        foot.delete();
        down.delete();
        joined.delete();
      }
    } finally {
      section.delete();
    }
  });
}

/** Put the lowest point on Z = 0 without moving X/Y. */
function centerSoupZ(p: Float32Array): Float32Array {
  return transform(p, [1, 0, 0, 0, 1, 0, 0, 0, 1], [0, 0, -bbox(p).min[2]]);
}

export type RepairResult = {
  positions: Float32Array;
  before: string;
  after: string;
  removedDegenerate: number;
  fixed: boolean;
};

/**
 * Repair: drop degenerate triangles, merge coincident vertices and rebuild
 * through manifold (consistent winding). If the mesh is still not manifold
 * (real holes, self-intersections), say so; we don't invent geometry.
 */
export async function repair(soup: Float32Array): Promise<RepairResult> {
  const before = (await solidCheck(soup)).status;
  const { positions, removed } = dropDegenerate(soup);
  const rebuilt = await withManifold(positions, (m) =>
    m.status() === "NoError" ? toSoup(m) : null,
  ).catch((err: unknown) => {
    if (err instanceof NotSolidError) return null; // still not a closed solid
    throw err;
  });
  if (rebuilt) {
    // manifold may orient a closed mesh inside-out if the input was; fix by volume sign.
    if (signedVolume(rebuilt) < 0) flipWinding(rebuilt);
    return {
      positions: rebuilt,
      before,
      after: "NoError",
      removedDegenerate: removed,
      fixed: true,
    };
  }
  return {
    positions,
    before,
    after: (await solidCheck(positions)).status,
    removedDegenerate: removed,
    fixed: false,
  };
}

export type Info = {
  triangles: number;
  size: Vec3;
  min: Vec3;
  max: Vec3;
  surfaceAreaMm2: number;
  manifold: boolean;
  status: string;
  volumeMm3: number | null;
  genus: number | null;
};

export async function info(s: Soup): Promise<Info> {
  const b = bbox(s.positions);
  const solid = await solidCheck(s.positions);
  const r = (n: number) => Math.round(n * 100) / 100;
  return {
    triangles: s.positions.length / 9,
    size: b.size.map(r) as Vec3,
    min: b.min.map(r) as Vec3,
    max: b.max.map(r) as Vec3,
    surfaceAreaMm2: r(surfaceArea(s.positions)),
    manifold: solid.manifold,
    status: solid.status,
    volumeMm3: solid.volume === null ? null : r(solid.volume),
    genus: solid.genus,
  };
}
