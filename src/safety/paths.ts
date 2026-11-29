import { realpath } from "node:fs/promises";
import path from "node:path";

export class PathGuardError extends Error {
  override name = "PathGuardError";
}

/**
 * Resolve a user-supplied path inside the workspace, or throw.
 *
 * Relative paths are taken relative to the workspace. Absolute paths are
 * allowed only if they already point inside it. `..` escapes, NUL bytes and
 * symlinks that lead outside are all rejected.
 */
export async function resolveInWorkspace(workspaceDir: string, userPath: string): Promise<string> {
  if (typeof userPath !== "string" || userPath.trim() === "") {
    throw new PathGuardError("Path is empty");
  }
  if (userPath.includes("\0")) throw new PathGuardError("Path contains a NUL byte");

  // The root may not exist yet (e.g. templates/ before the first save), so
  // resolve its deepest existing part the same way as the target.
  const root = await realpathOfExistingPrefix(path.resolve(workspaceDir));
  const target = path.resolve(root, userPath);
  // An absolute path may name the workspace through a symlink (macOS: /var →
  // /private/var), so the lexical check accepts either spelling of the root…
  const lexicalRoot = path.resolve(workspaceDir);
  if (!isInside(root, target) && !isInside(lexicalRoot, target)) {
    throw new PathGuardError(`"${userPath}" is outside the workspace`);
  }

  // …and the real check follows symlinks on the deepest existing part and
  // compares against the real root. This is the one that matters.
  const real = await realpathOfExistingPrefix(target);
  assertInside(root, real, userPath);
  return real;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function assertInside(root: string, target: string, shown: string): void {
  const rel = path.relative(root, target);
  if (rel === "") return;
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new PathGuardError(`"${shown}" is outside the workspace`);
  }
}

async function realpathOfExistingPrefix(p: string): Promise<string> {
  let current = p;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return path.join(real, ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return p;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Resolve an input file: inside the workspace, or inside one of the read-only
 * `readDirs`. Relative paths are taken relative to the workspace.
 */
export async function resolveReadable(
  workspaceDir: string,
  readDirs: string[],
  userPath: string,
): Promise<string> {
  const expanded = userPath.replace(/^~(?=\/|$)/, process.env.HOME ?? "~");
  try {
    return await resolveInWorkspace(workspaceDir, expanded);
  } catch (err) {
    if (!path.isAbsolute(expanded)) throw err;
    for (const dir of readDirs) {
      try {
        return await resolveInWorkspace(dir, expanded);
      } catch {
        // try the next one
      }
    }
    throw new PathGuardError(
      `"${userPath}" is outside the workspace${readDirs.length ? " and the allowed read folders" : ""}. Put the file in the workspace, or add its folder to workspace.readDirs.`,
    );
  }
}
