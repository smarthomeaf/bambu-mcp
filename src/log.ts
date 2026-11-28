import { Redactor } from "./safety/redact.js";

/**
 * Minimal structured logger. Always writes to stderr: in stdio mode stdout is
 * the MCP protocol channel, and a stray line there corrupts the session.
 * Every line goes through the redactor.
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type LogLevel = keyof typeof LEVELS;

export class Logger {
  constructor(
    private redactor: Redactor,
    private level: LogLevel = parseLevel(process.env.LOG_LEVEL),
    private write: (line: string) => void = (line) => process.stderr.write(line + "\n"),
  ) {}

  setRedactor(r: Redactor): void {
    this.redactor = r;
  }

  debug(msg: string, fields?: Record<string, unknown>): void {
    this.log("debug", msg, fields);
  }
  info(msg: string, fields?: Record<string, unknown>): void {
    this.log("info", msg, fields);
  }
  warn(msg: string, fields?: Record<string, unknown>): void {
    this.log("warn", msg, fields);
  }
  error(msg: string, fields?: Record<string, unknown>): void {
    this.log("error", msg, fields);
  }

  private log(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    if (LEVELS[level] < LEVELS[this.level]) return;
    const entry = {
      t: new Date().toISOString(),
      level,
      msg: this.redactor.redact(msg),
      ...(fields ? this.redactor.redactValue(fields) : {}),
    };
    this.write(JSON.stringify(entry));
  }
}

function parseLevel(v: string | undefined): LogLevel {
  return v && v in LEVELS ? (v as LogLevel) : "info";
}
