/**
 * STL read (binary + ASCII) and write (binary). Triangle soup in, triangle
 * soup out: `positions` holds 9 floats per triangle (3 vertices × xyz).
 * File normals are ignored on read and recomputed on write.
 */

export type Soup = { positions: Float32Array; name: string | null };

export class StlError extends Error {
  override name = "StlError";
}

const MAX_TRIANGLES = 10_000_000;

export function parseStl(buf: Uint8Array): Soup {
  if (buf.length >= 84) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const n = dv.getUint32(80, true);
    // Binary if the size adds up exactly; some binary files start with "solid".
    if (84 + n * 50 === buf.length) return parseBinary(dv, n);
  }
  const head = new TextDecoder().decode(buf.subarray(0, Math.min(buf.length, 512)));
  if (/^\s*solid\b/.test(head)) return parseAscii(new TextDecoder().decode(buf));
  throw new StlError("Not an STL file (neither binary nor ASCII STL)");
}

function parseBinary(dv: DataView, n: number): Soup {
  if (n > MAX_TRIANGLES)
    throw new StlError(`STL has ${n} triangles; the limit is ${MAX_TRIANGLES}`);
  const positions = new Float32Array(n * 9);
  for (let t = 0; t < n; t++) {
    const base = 84 + t * 50 + 12; // skip the normal
    for (let k = 0; k < 9; k++) positions[t * 9 + k] = dv.getFloat32(base + k * 4, true);
  }
  return { positions, name: null };
}

function parseAscii(text: string): Soup {
  const name = /^\s*solid[ \t]*([^\r\n]*)/.exec(text)?.[1]?.trim() || null;
  const nums: number[] = [];
  const re = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    nums.push(Number(m[1]), Number(m[2]), Number(m[3]));
    if (nums.length > MAX_TRIANGLES * 9) throw new StlError("STL is too large");
  }
  if (nums.length === 0 || nums.length % 9 !== 0 || nums.some((v) => !Number.isFinite(v))) {
    throw new StlError("ASCII STL has no valid triangles");
  }
  return { positions: Float32Array.from(nums), name };
}

export function writeStlBinary(positions: Float32Array, header = "bambu-mcp"): Uint8Array {
  const n = positions.length / 9;
  const out = new Uint8Array(84 + n * 50);
  const dv = new DataView(out.buffer);
  out.set(new TextEncoder().encode(header.slice(0, 79)), 0);
  dv.setUint32(80, n, true);
  for (let t = 0; t < n; t++) {
    const p = positions.subarray(t * 9, t * 9 + 9);
    const [nx, ny, nz] = normal(p);
    const o = 84 + t * 50;
    dv.setFloat32(o, nx, true);
    dv.setFloat32(o + 4, ny, true);
    dv.setFloat32(o + 8, nz, true);
    for (let k = 0; k < 9; k++) dv.setFloat32(o + 12 + k * 4, p[k] as number, true);
  }
  return out;
}

export function normal(p: ArrayLike<number>): [number, number, number] {
  const ux = (p[3] as number) - (p[0] as number);
  const uy = (p[4] as number) - (p[1] as number);
  const uz = (p[5] as number) - (p[2] as number);
  const vx = (p[6] as number) - (p[0] as number);
  const vy = (p[7] as number) - (p[1] as number);
  const vz = (p[8] as number) - (p[2] as number);
  const x = uy * vz - uz * vy;
  const y = uz * vx - ux * vz;
  const z = ux * vy - uy * vx;
  const len = Math.hypot(x, y, z);
  return len === 0 ? [0, 0, 0] : [x / len, y / len, z / len];
}
