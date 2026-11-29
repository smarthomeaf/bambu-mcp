/**
 * Find the Bambu Studio binary and its preset folders.
 *
 * System presets: the slicer's data dir copy first (the GUI keeps it updated
 * from Bambu's servers), then the copy bundled with the app. User presets:
 * every account folder under `<datadir>/user/`.
 */
import { access, constants, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Config } from "../config/schema.js";
import type { ProfileRoots } from "./profiles.js";

export type SlicerInstall = { bin: string; roots: ProfileRoots };

export class SlicerMissingError extends Error {
  override name = "SlicerMissingError";
  constructor(
    message: string,
    readonly fix: string,
  ) {
    super(message);
  }
}

const expand = (p: string) => p.replace(/^~(?=\/|$)/, os.homedir());

const MAC_APP = "/Applications/BambuStudio.app";
const CANDIDATE_BINS = [
  `${MAC_APP}/Contents/MacOS/BambuStudio`,
  // Extracted AppImage: AppRun sets up the bundled libraries, so prefer it.
  "/opt/bambustudio/AppRun",
  "/opt/bambustudio/bin/bambu-studio",
];

export async function locateSlicer(cfg: Config["slicer"]): Promise<SlicerInstall> {
  const bin = cfg.path
    ? expand(cfg.path)
    : await firstExecutable([...CANDIDATE_BINS, ...onPath("bambu-studio")]);
  if (!bin || !(await isExecutable(bin))) {
    throw new SlicerMissingError(
      cfg.path ? `Bambu Studio not found at ${cfg.path}` : "Bambu Studio isn't installed",
      cfg.path
        ? "Fix slicer.path in the config"
        : "Install Bambu Studio, or set slicer.path. In Docker, use the bambu-mcp:slicer image.",
    );
  }

  const appDir = bundleProfiles(bin);
  const dataDir = defaultDataDir();
  const system = cfg.profilesDir
    ? [expand(cfg.profilesDir)]
    : await existing([path.join(dataDir, "system", "BBL"), appDir]);
  const user = cfg.userPresetsDir
    ? [expand(cfg.userPresetsDir)]
    : await subdirs(path.join(dataDir, "user"));
  if (system.length === 0) {
    throw new SlicerMissingError(
      "Found Bambu Studio but not its presets",
      "Set slicer.profilesDir to the folder holding machine/, process/ and filament/ (…/profiles/BBL)",
    );
  }
  return { bin, roots: { system, user } };
}

function bundleProfiles(bin: string): string {
  // macOS: …/BambuStudio.app/Contents/MacOS/BambuStudio → Contents/Resources/profiles/BBL
  if (bin.includes(".app/Contents/MacOS/")) {
    return path.join(bin.split("/Contents/MacOS/")[0] ?? "", "Contents/Resources/profiles/BBL");
  }
  // Linux: <prefix>/bin/bambu-studio or <prefix>/AppRun → <prefix>/resources/profiles/BBL
  const prefix =
    path.basename(path.dirname(bin)) === "bin"
      ? path.dirname(path.dirname(bin))
      : path.dirname(bin);
  return path.join(prefix, "resources/profiles/BBL");
}

function defaultDataDir(): string {
  return process.platform === "darwin"
    ? path.join(os.homedir(), "Library/Application Support/BambuStudio")
    : path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "BambuStudio");
}

function onPath(name: string): string[] {
  return (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((d) => path.join(d, name));
}

async function isExecutable(p: string): Promise<boolean> {
  try {
    await access(p, constants.X_OK);
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

async function firstExecutable(paths: string[]): Promise<string | null> {
  for (const p of paths) if (await isExecutable(p)) return p;
  return null;
}

async function existing(dirs: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const d of dirs) {
    if (
      await stat(path.join(d, "machine")).then(
        (s) => s.isDirectory(),
        () => false,
      )
    )
      out.push(d);
  }
  return out;
}

async function subdirs(dir: string): Promise<string[]> {
  const items = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return items
    .filter((i) => i.isDirectory())
    .map((i) => path.join(dir, i.name))
    .sort();
}
