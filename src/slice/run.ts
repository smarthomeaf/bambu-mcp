/** Run the Bambu Studio CLI: one slice at a time, hard timeout, bounded output. */
import { spawn } from "node:child_process";

export type RunResult = { code: number | null; timedOut: boolean; output: string };

const MAX_OUTPUT = 64 * 1024;
let queue: Promise<unknown> = Promise.resolve();

/** Slicing is CPU- and memory-heavy; never run two at once. */
export function runSlicer(
  bin: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number },
): Promise<RunResult> {
  const run = queue.then(() => runOnce(bin, args, opts));
  queue = run.catch(() => undefined);
  return run;
}

function runOnce(
  bin: string,
  args: string[],
  { cwd, timeoutMs }: { cwd: string; timeoutMs: number },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (b: Buffer) => {
      output = (output + b.toString("utf8")).slice(-MAX_OUTPUT);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut, output });
    });
  });
}

/** Last few error-ish lines of slicer output, for a readable message. */
export function errorLines(output: string, max = 5): string[] {
  return output
    .split(/\r?\n/)
    .filter((l) => /\[error\]|error:|invalid|failed/i.test(l))
    .map((l) => l.replace(/^\[[^\]]*\]\s*\[[^\]]*\]\s*\[\w+\]\s*/, "").trim())
    .filter(Boolean)
    .slice(-max);
}
