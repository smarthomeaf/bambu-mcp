/**
 * Printer SD card over implicit FTPS (port 990, user `bblp`, password = access code).
 *
 * The printer's FTPS server requires TLS session reuse between the control
 * and data channels; basic-ftp's implicit mode does that.
 * Writes are only reachable through confirm-gated tools; remote paths are
 * checked by `assertRemotePath` (allowed dirs, no traversal).
 */
import { Client, FileType, type FileInfo } from "basic-ftp";
import { DirectError, type MqttTarget } from "./mqtt.js";

export type RemoteFile = {
  path: string;
  name: string;
  size: number;
  isDir: boolean;
  modifiedAt: string | null;
};

export type FtpLike = Pick<
  Client,
  "access" | "list" | "close" | "ensureDir" | "uploadFrom" | "remove" | "downloadTo" | "cd"
>;
export type FtpFactory = () => FtpLike;

/** Directories we show; anything else at the root is listed under "root". */
export const LISTED_DIRS = ["cache", "timelapse"] as const;

const defaultFactory: FtpFactory = () => new Client(15000);

export async function withFtps<T>(
  target: MqttTarget,
  fn: (c: FtpLike) => Promise<T>,
  factory: FtpFactory = defaultFactory,
): Promise<T> {
  const client = factory();
  try {
    await client.access({
      host: target.host,
      port: 990,
      user: "bblp",
      password: target.accessCode,
      secure: "implicit",
      secureOptions: { rejectUnauthorized: false }, // self-signed printer cert
    });
  } catch (err) {
    client.close();
    throw classifyFtp(err, target.host);
  }
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

export async function listFiles(c: FtpLike, dir = "/"): Promise<RemoteFile[]> {
  const base = dir.endsWith("/") ? dir : `${dir}/`;
  const entries: FileInfo[] = await c.list(base);
  return entries
    .filter((e) => e.name !== "." && e.name !== "..")
    .map((e) => ({
      path: `${base}${e.name}`,
      name: e.name,
      size: e.size,
      isDir: e.type === FileType.Directory,
      modifiedAt: e.modifiedAt ? e.modifiedAt.toISOString() : null,
    }))
    .sort(
      (a, b) =>
        (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? "") || a.name.localeCompare(b.name),
    );
}

function classifyFtp(err: unknown, host: string): DirectError {
  const e = err as { code?: string | number; message?: string };
  if (e.code === 530 || /530|login/i.test(e.message ?? "")) {
    return new DirectError("The printer's FTPS server rejected the access code", "auth");
  }
  if (e.code === "ECONNREFUSED" || e.code === "EHOSTUNREACH" || e.code === "ENETUNREACH") {
    return new DirectError(
      `Can't reach the printer's FTPS server at ${host}:990 (${e.code})`,
      "unreachable",
    );
  }
  if (/timeout/i.test(e.message ?? "") || e.code === "ETIMEDOUT") {
    return new DirectError(`Timed out reaching ${host}:990`, "timeout");
  }
  return new DirectError(`FTPS error talking to ${host}: ${e.message ?? "unknown"}`, "protocol");
}

/** Remote dirs we may write to or delete from. */
export const WRITABLE_DIRS = ["cache", "timelapse"] as const;

export class RemotePathError extends Error {
  override name = "RemotePathError";
}

/** `/cache/a.gcode.3mf` style paths only: an allowed dir, one plain file name, no traversal. */
export function assertRemotePath(
  path: string,
  dirs: readonly string[] = WRITABLE_DIRS,
): { dir: string; name: string } {
  const m = /^\/?([A-Za-z0-9_-]+)\/([^/\\]+)$/.exec(path.trim());
  if (!m?.[1] || !m[2] || m[2] === "." || m[2] === ".." || m[2].includes("\0")) {
    throw new RemotePathError(`"${path}" isn't a file path like /cache/name.gcode.3mf`);
  }
  if (!dirs.includes(m[1]))
    throw new RemotePathError(`Only ${dirs.map((d) => `/${d}/`).join(", ")} are allowed`);
  return { dir: m[1], name: m[2] };
}

/**
 * Upload into /<dir>/ by basename after ensureDir (avoids the cache/cache/
 * double-path bug some clients hit). Returns the remote path.
 */
export async function uploadFile(
  c: FtpLike,
  localPath: string,
  remoteName: string,
  dir = "cache",
): Promise<string> {
  assertRemotePath(`/${dir}/${remoteName}`);
  await c.cd("/");
  await c.ensureDir(`/${dir}`);
  await c.uploadFrom(localPath, remoteName);
  return `/${dir}/${remoteName}`;
}
