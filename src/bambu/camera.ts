/**
 * X1-series camera: one JPEG frame from the RTSPS stream via ffmpeg.
 *
 *   rtsps://bblp:<access code>@<host>:322/streaming/live/1
 *
 * The URL contains the access code, so it is never logged or put in an error.
 * We pass it to ffmpeg as an argument (visible in this Mac's process list for
 * the second it runs); there's no stdin option for an input URL.
 * A1/P1 use a different protocol (TCP 6000) and are not supported here.
 */
import { spawn } from "node:child_process";
import { DirectError, type MqttTarget } from "./mqtt.js";

export type Spawn = typeof spawn;

const RTSPS_MODELS = new Set(["x1c", "x1", "x1e", "h2d"]);

export function supportsRtsps(model: string): boolean {
  return RTSPS_MODELS.has(model);
}

export async function grabFrame(
  target: MqttTarget,
  opts: { ffmpeg?: string; timeoutMs?: number; spawnImpl?: Spawn } = {},
): Promise<Buffer> {
  const url = `rtsps://bblp:${encodeURIComponent(target.accessCode)}@${target.host}:322/streaming/live/1`;
  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-rtsp_transport",
    "tcp",
    "-i",
    url,
    "-frames:v",
    "1",
    "-f",
    "image2",
    "-c:v",
    "mjpeg",
    "pipe:1",
  ];
  const run = opts.spawnImpl ?? spawn;
  return new Promise<Buffer>((resolve, reject) => {
    let child;
    try {
      child = run(opts.ffmpeg ?? "ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      return reject(new DirectError("ffmpeg is not installed", "protocol"));
    }
    const chunks: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new DirectError(
          `No camera frame from ${target.host}:322 in time (is LAN liveview on?)`,
          "timeout",
        ),
      );
    }, opts.timeoutMs ?? 15000);
    child.stdout?.on("data", (c: Buffer) => chunks.push(c));
    child.stderr?.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        new DirectError(
          err.code === "ENOENT" ? "ffmpeg is not installed" : "Couldn't run ffmpeg",
          "protocol",
        ),
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const data = Buffer.concat(chunks);
      if (code === 0 && data.length > 0) return resolve(data);
      // ffmpeg echoes the input URL in some errors: never pass stderr through.
      const kind = /401|unauthori[sz]ed/i.test(stderr)
        ? "auth"
        : /refused|unreachable|timed out/i.test(stderr)
          ? "unreachable"
          : "protocol";
      reject(
        new DirectError(
          kind === "auth"
            ? "The printer's camera rejected the access code"
            : `Couldn't read a frame from the printer camera at ${target.host}:322 (is LAN liveview on?)`,
          kind,
        ),
      );
    });
  });
}

/** True when an ffmpeg binary runs. */
export function ffmpegAvailable(ffmpeg = "ffmpeg", spawnImpl: Spawn = spawn): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = spawnImpl(ffmpeg, ["-version"], { stdio: "ignore" });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
}
