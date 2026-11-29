import { access, readFile, stat, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { Config } from "../config/schema.js";
import { resolveInWorkspace, resolveReadable } from "../safety/paths.js";
import { parseStl, writeStlBinary, type Soup } from "./stl.js";

export async function loadStl(
  config: Config,
  userPath: string,
): Promise<{ abs: string; soup: Soup; bytes: number }> {
  const abs = await resolveReadable(config.workspace.dir, config.workspace.readDirs, userPath);
  if (!/\.stl$/i.test(abs)) throw new Error("Expected an .stl file");
  const st = await stat(abs).catch(() => null);
  if (!st?.isFile()) throw new Error(`No such file: ${userPath}`);
  if (st.size > config.workspace.maxFileMB * 1024 * 1024)
    throw new Error(`File is over the ${config.workspace.maxFileMB} MB limit`);
  return { abs, soup: parseStl(new Uint8Array(await readFile(abs))), bytes: st.size };
}

/**
 * Next free versioned name: part.stl → part.v2.stl → part.v3.stl. Inputs from
 * the workspace get their output next to them; inputs from a read-only folder
 * get it in <workspace>/mesh/. Never returns the input path.
 */
export async function nextVersionPath(config: Config, inputAbs: string): Promise<string> {
  const ws = await resolveInWorkspace(config.workspace.dir, ".");
  const inside =
    !path.relative(ws, inputAbs).startsWith("..") && !path.isAbsolute(path.relative(ws, inputAbs));
  const dir = inside ? path.dirname(inputAbs) : path.join(ws, "mesh");
  const base = path.basename(inputAbs).replace(/\.stl$/i, "");
  const m = /^(.*)\.v(\d+)$/.exec(base);
  const stem = m?.[1] ?? base;
  let n = m?.[2] ? Number(m[2]) + 1 : 2;
  for (; ; n++) {
    const candidate = path.join(dir, `${stem}.v${n}.stl`);
    const exists = await access(candidate).then(
      () => true,
      () => false,
    );
    if (!exists && candidate !== inputAbs) return candidate;
  }
}

export async function saveStl(
  config: Config,
  abs: string,
  positions: Float32Array,
  note: string,
): Promise<string> {
  // Re-check the output is in the workspace (never a read-only folder).
  const rel = path.relative(await resolveInWorkspace(config.workspace.dir, "."), abs);
  const safe = await resolveInWorkspace(config.workspace.dir, rel);
  await mkdir(path.dirname(safe), { recursive: true });
  await writeFile(safe, writeStlBinary(positions, `bambu-mcp: ${note}`), { flag: "wx" });
  return rel;
}
