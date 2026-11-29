import { mkdir, mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { PathGuardError, resolveInWorkspace } from "../../src/safety/paths.js";

let ws: string;
let outside: string;

beforeAll(async () => {
  const base = await mkdtemp(path.join(tmpdir(), "bambu-ws-"));
  ws = path.join(base, "workspace");
  outside = path.join(base, "outside");
  await mkdir(path.join(ws, "models"), { recursive: true });
  await mkdir(outside);
  await symlink(outside, path.join(ws, "escape"));
});

describe("resolveInWorkspace", () => {
  it("resolves relative paths inside the workspace", async () => {
    const p = await resolveInWorkspace(ws, "models/part.stl");
    expect(p.endsWith(path.join("workspace", "models", "part.stl"))).toBe(true);
  });

  it("allows not-yet-existing nested paths", async () => {
    await expect(resolveInWorkspace(ws, "new/dir/file.3mf")).resolves.toContain("new");
  });

  it.each(["../outside/x", "models/../../x", "/etc/passwd", "a\0b", "", "  "])(
    "rejects %j",
    async (p) => {
      await expect(resolveInWorkspace(ws, p)).rejects.toBeInstanceOf(PathGuardError);
    },
  );

  it("accepts an absolute path that names the workspace through a symlink", async () => {
    const link = path.join(path.dirname(ws), "ws-link");
    await symlink(ws, link);
    await expect(
      resolveInWorkspace(link, path.join(link, "models", "part.stl")),
    ).resolves.toContain("part.stl");
  });

  it("rejects symlinks that lead outside", async () => {
    await expect(resolveInWorkspace(ws, "escape/secret.txt")).rejects.toBeInstanceOf(
      PathGuardError,
    );
  });

  it("accepts a root that doesn't exist yet (macOS /var → /private/var)", async () => {
    const root = path.join(ws, "not-yet", "templates");
    const got = await resolveInWorkspace(root, "strong.json");
    expect(path.basename(got)).toBe("strong.json");
    await expect(resolveInWorkspace(root, "../../x.json")).rejects.toBeInstanceOf(PathGuardError);
  });
});
