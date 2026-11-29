/**
 * Slice templates: named, reusable settings, stored as small JSON files in
 * `workspace.templatesDir`. A template picks a process preset and optionally
 * a bed type, a filament preset and process overrides.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { resolveInWorkspace } from "../safety/paths.js";

export const BED_TYPES = [
  "textured_plate",
  "cool_plate",
  "engineering_plate",
  "hot_plate",
] as const;
export type BedType = (typeof BED_TYPES)[number];

/** Our bed keys → the slicer's `curr_bed_type` values. */
export const SLICER_BED: Record<BedType, string> = {
  textured_plate: "Textured PEI Plate",
  cool_plate: "Cool Plate",
  engineering_plate: "Engineering Plate",
  hot_plate: "High Temp Plate",
};

const scalar = z.union([z.string(), z.number(), z.boolean()]);

export const templateSchema = z.object({
  description: z.string().max(200).optional(),
  process: z.string().min(1).optional(),
  filament: z.string().min(1).optional(),
  bedType: z.enum(BED_TYPES).optional(),
  overrides: z.record(z.string(), scalar).optional(),
});
export type Template = z.infer<typeof templateSchema>;

const NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/i;

function fileFor(dir: string, name: string): Promise<string> {
  if (!NAME.test(name)) {
    throw new Error("Template names are letters, digits, - and _ (up to 48)");
  }
  return resolveInWorkspace(dir, `${name}.json`);
}

export async function listTemplates(
  dir: string,
): Promise<{ name: string; description?: string }[]> {
  const items = await readdir(dir).catch(() => [] as string[]);
  const out: { name: string; description?: string }[] = [];
  for (const f of items.filter((x) => x.endsWith(".json")).sort()) {
    const name = f.slice(0, -5);
    if (!NAME.test(name)) continue;
    const t = await loadTemplate(dir, name).catch(() => null);
    out.push(t ? { name, description: t.description } : { name, description: "(invalid file)" });
  }
  return out;
}

export async function loadTemplate(dir: string, name: string): Promise<Template> {
  const file = await fileFor(dir, name);
  const text = await readFile(file, "utf8").catch(() => {
    throw new Error(`No template "${name}". List them with action: templates`);
  });
  const parsed = templateSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`Template "${name}" is invalid: ${parsed.error.message}`);
  return parsed.data;
}

/** New templates only; an existing one is never overwritten. */
export async function saveTemplate(dir: string, name: string, t: Template): Promise<string> {
  const file = await fileFor(dir, name);
  await mkdir(path.dirname(file), { recursive: true });
  try {
    await writeFile(file, JSON.stringify(templateSchema.parse(t), null, 2) + "\n", { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `Template "${name}" already exists; pick another name or delete ${name}.json`,
        {
          cause: err,
        },
      );
    }
    throw err;
  }
  return file;
}
