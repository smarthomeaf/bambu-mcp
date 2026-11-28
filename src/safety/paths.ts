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

  const root = await realpathOrSelf(path.resolve(workspaceDir));
  const target = path.resolve(root, userPath);
  assertInside(root, target, userPath);

  // Follow symlinks on the deepest part of the path that exists today.
  const real = await realpathOfExistingPrefix(target);
  assertInside(root, real, userPath);
  return target;
}

function assertInside(root: string, target: string, shown: string): void {
  const rel = path.relative(root, target);
  if (rel === "") return;
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new PathGuardError(`"${shown}" is outside the workspace`);
  }
}

async function realpathOrSelf(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return p;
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
