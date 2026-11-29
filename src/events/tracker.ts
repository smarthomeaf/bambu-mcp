/**
 * Print events from Home Assistant's live state.
 *
 * MCP clients can't take pushes mid-conversation, so instead of alerts we
 * keep a short in-memory log of what changed (started, paused, finished,
 * failed, went offline, new HMS errors) and let `status` read it or wait on
 * it. The log is lost on restart; Home Assistant keeps the long history.
 */
import type { PrinterConfig } from "../config/schema.js";
import type { Logger } from "../log.js";
import type { PrinterState, PrinterStatus } from "../model/types.js";
import type { PrinterRegistry } from "../registry/registry.js";

export type EventKind =
  "started" | "paused" | "resumed" | "finished" | "failed" | "offline" | "online" | "hms";

export type PrintEvent = {
  seq: number;
  at: string; // ISO
  printer: string;
  kind: EventKind;
  job: string | null;
  detail?: string;
};

/** Events that end a `wait`: the print stopped, or needs a human. */
const ENDS_WAIT = new Set<EventKind>(["finished", "failed", "paused", "offline", "hms"]);
const ACTIVE = new Set<PrinterState>(["printing", "preparing"]);
const MAX_EVENTS = 200;

type Snap = { state: PrinterState; online: boolean; job: string | null; hms: Set<string> };

export type StatusSource = { status(p: PrinterConfig): Promise<PrinterStatus> };

export class EventTracker {
  private events: PrintEvent[] = [];
  private seq = 0;
  private last = new Map<string, Snap>();
  private waiters = new Set<{ printer: string; fn: (e: PrintEvent) => void }>();
  private pending?: NodeJS.Timeout;
  private scanning = false;

  constructor(
    private registry: PrinterRegistry,
    private source: StatusSource,
    private log: Logger,
    private now: () => Date = () => new Date(),
  ) {}

  /** Debounced: HA sends bursts of entity changes per report. */
  notify(): void {
    if (this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = undefined;
      void this.scan();
    }, 250);
    this.pending.unref?.();
  }

  /** Compare every printer with its last snapshot and record what changed. */
  async scan(): Promise<void> {
    if (this.scanning) return this.notify();
    this.scanning = true;
    try {
      for (const p of this.registry.printers) {
        const s = await this.source.status(p).catch(() => null);
        if (!s) continue;
        this.diff(p.id, s);
      }
    } finally {
      this.scanning = false;
    }
  }

  private diff(id: string, s: PrinterStatus): void {
    const next: Snap = {
      state: s.state,
      online: s.online,
      job: s.job.name,
      hms: new Set(s.hms.filter((h) => h.severity !== "info").map((h) => h.code)),
    };
    const prev = this.last.get(id);
    this.last.set(id, next);
    if (!prev) return; // first look is the baseline, not an event

    if (prev.online && !next.online) this.add(id, "offline", prev.job);
    if (!prev.online && next.online) this.add(id, "online", next.job);
    if (next.online && prev.state !== next.state) {
      const job = next.job ?? prev.job;
      if (next.state === "finished") this.add(id, "finished", job);
      else if (next.state === "failed") this.add(id, "failed", job);
      else if (next.state === "paused") this.add(id, "paused", job);
      else if (ACTIVE.has(next.state) && prev.state === "paused") this.add(id, "resumed", job);
      else if (ACTIVE.has(next.state) && !ACTIVE.has(prev.state)) this.add(id, "started", job);
    }
    for (const h of s.hms) {
      if (h.severity === "info" || prev.hms.has(h.code)) continue;
      this.add(
        id,
        "hms",
        next.job,
        `${h.code} (${h.severity})${h.description ? ` ${h.description}` : ""}`,
      );
    }
  }

  private add(printer: string, kind: EventKind, job: string | null, detail?: string): void {
    const e: PrintEvent = {
      seq: ++this.seq,
      at: this.now().toISOString(),
      printer,
      kind,
      job,
      detail,
    };
    this.events.push(e);
    if (this.events.length > MAX_EVENTS) this.events.shift();
    this.log.info("print event", { printer, kind });
    for (const w of [...this.waiters]) if (w.printer === printer && ENDS_WAIT.has(kind)) w.fn(e);
  }

  /** Events after `since` (seq), newest last; all printers unless filtered. */
  list(opts: { since?: number; printers?: string[]; limit?: number } = {}): {
    events: PrintEvent[];
    cursor: number;
  } {
    const ids = opts.printers && new Set(opts.printers);
    const hits = this.events.filter(
      (e) => e.seq > (opts.since ?? 0) && (!ids || ids.has(e.printer)),
    );
    return { events: hits.slice(-(opts.limit ?? 20)), cursor: this.seq };
  }

  /**
   * Wait until the printer's print ends or needs attention, or the timeout.
   * Returns null on timeout.
   */
  wait(printer: string, timeoutMs: number): Promise<PrintEvent | null> {
    return new Promise((resolve) => {
      const w = {
        printer,
        fn: (e: PrintEvent) => {
          clearTimeout(timer);
          this.waiters.delete(w);
          resolve(e);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.delete(w);
        resolve(null);
      }, timeoutMs);
      this.waiters.add(w);
    });
  }
}
