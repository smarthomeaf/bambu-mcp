/**
 * Web UI at /ui (HTTP transport only, off unless ui.enabled).
 *
 * - Sign in with the same bearer token the MCP endpoint uses; the browser
 *   gets an HttpOnly, SameSite=Strict cookie signed with a key derived from
 *   that token (it survives restarts and dies when the token changes).
 * - Read-only status comes from Home Assistant only: no direct printer
 *   connections from a page that polls.
 * - The settings page edits a fixed set of fields. Secrets are write-only.
 * - Nothing here prints, heats, moves or deletes.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { SettingsError, SettingsStore } from "../config/edit.js";
import type { AppContext } from "../context.js";
import { PrintQueue } from "../print/queue.js";
import { briefStatus } from "../printers/views.js";
import { safeErrorMessage } from "../safety/redact.js";

const COOKIE = "bambu_ui";
const SESSION_SEC = 7 * 24 * 3600;
const STATIC: Record<string, string> = {
  "index.html": "text/html; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "app.css": "text/css; charset=utf-8",
};
const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; " +
  "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export type UiOptions = {
  /** Defaults to <repo>/ui. */
  staticDir?: string;
  now?: () => number;
};

export function mountUi(app: express.Express, ctx: AppContext, opts: UiOptions = {}): void {
  const { http } = ctx.config;
  const token = http.token;
  if (!token) throw new Error("The web UI needs http.token");
  const now = opts.now ?? Date.now;
  const key = createHash("sha256").update("bambu-mcp-ui\0").update(token).digest();
  const dir = opts.staticDir ?? new URL("../../ui/", import.meta.url).pathname;
  const files = new Map<string, Buffer>();
  for (const f of Object.keys(STATIC)) files.set(f, readFileSync(path.join(dir, f)));

  const settings =
    ctx.configPath !== undefined
      ? new SettingsStore(ctx.configPath, ctx.secretsPath, process.env)
      : undefined;
  void settings
    ?.init()
    .catch((err: unknown) =>
      ctx.log.warn("ui: can't read config files", { error: safeErrorMessage(err, ctx.redactor) }),
    );

  const fail = (res: Response, status: number, err: unknown) => {
    const msg = typeof err === "string" ? err : safeErrorMessage(err, ctx.redactor);
    res.status(status).json({ error: msg });
  };

  // Host allowlist for every /ui request (DNS-rebinding defence), plus headers.
  const base = (req: Request, res: Response, next: NextFunction) => {
    if (http.allowedHosts.length && !http.allowedHosts.includes(req.headers.host ?? "")) {
      return fail(res, 403, "Host not allowed");
    }
    res.setHeader("Content-Security-Policy", CSP);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    next();
  };

  // State-changing requests: same-origin only (custom header + Origin check).
  const sameOrigin = (req: Request, res: Response, next: NextFunction) => {
    if (req.headers["x-bambu-ui"] !== "1") return fail(res, 403, "Missing x-bambu-ui header");
    const origin = req.headers.origin;
    const host = req.headers.host ?? "";
    if (
      origin &&
      origin !== `http://${host}` &&
      origin !== `https://${host}` &&
      !http.allowedOrigins.includes(origin)
    ) {
      return fail(res, 403, "Origin not allowed");
    }
    next();
  };

  const sign = (exp: number) => createHmac("sha256", key).update(String(exp)).digest("base64url");
  const authed = (req: Request): boolean => {
    const raw = readCookie(req.headers.cookie, COOKIE);
    const m = raw && /^(\d+)\.([A-Za-z0-9_-]+)$/.exec(raw);
    if (!m?.[1] || !m[2]) return false;
    const exp = Number(m[1]);
    if (!(exp > now() / 1000)) return false;
    const a = Buffer.from(m[2]);
    const b = Buffer.from(sign(exp));
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const auth = (req: Request, res: Response, next: NextFunction) =>
    authed(req) ? next() : fail(res, 401, "Sign in first");
  const cookieFlags = (req: Request) =>
    `Path=/ui; HttpOnly; SameSite=Strict${req.secure ? "; Secure" : ""}`;

  const r = express.Router();
  r.use(base);

  r.get("/", (_req, res) => sendStatic(res, "index.html"));
  r.get("/:file", (req, res, next) => {
    const f = String(req.params.file);
    return f in STATIC ? sendStatic(res, f) : next();
  });
  function sendStatic(res: Response, f: string) {
    res.setHeader("Content-Type", STATIC[f] ?? "application/octet-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.send(files.get(f));
  }

  const api = express.Router();
  api.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  api.use(express.json({ limit: "64kb" }));

  // Login: at most 10 failures a minute across all clients.
  let failures: number[] = [];
  api.post("/login", sameOrigin, (req, res) => {
    const t = now();
    failures = failures.filter((f) => t - f < 60_000);
    if (failures.length >= 10) return fail(res, 429, "Too many attempts; wait a minute");
    const given = typeof req.body?.token === "string" ? req.body.token.trim() : "";
    const ok = timingSafeEqual(digest(given), digest(token));
    if (!ok) {
      failures.push(t);
      ctx.log.warn("ui: failed sign-in", { ip: req.ip });
      return fail(res, 401, "Wrong token");
    }
    const exp = Math.floor(t / 1000) + SESSION_SEC;
    res.setHeader(
      "Set-Cookie",
      `${COOKIE}=${exp}.${sign(exp)}; Max-Age=${SESSION_SEC}; ${cookieFlags(req)}`,
    );
    ctx.log.info("ui: signed in", { ip: req.ip });
    res.json({ ok: true });
  });

  api.post("/logout", sameOrigin, (req, res) => {
    res.setHeader("Set-Cookie", `${COOKIE}=; Max-Age=0; ${cookieFlags(req)}`);
    res.json({ ok: true });
  });

  api.get("/session", (req, res) => {
    if (!authed(req)) return fail(res, 401, "Sign in first");
    res.json({
      version: ctx.version,
      allowRestart: ctx.config.ui.allowRestart && !!ctx.restart,
      settings: !!settings,
    });
  });

  api.get("/status", auth, async (_req, res) => {
    const printers = await Promise.all(
      ctx.registry.printers.map(async (p) => {
        const [status, ams] = await Promise.allSettled([
          ctx.printers.haStatus(p),
          ctx.printers.haAms(p),
        ]);
        return {
          id: p.id,
          name: p.name,
          model: p.model,
          status: status.status === "fulfilled" ? briefStatus(status.value) : undefined,
          statusError:
            status.status === "rejected"
              ? safeErrorMessage(status.reason, ctx.redactor)
              : undefined,
          ams:
            ams.status === "fulfilled"
              ? ams.value.trays.map((t) => ({
                  unit: t.unit,
                  slot: t.slot,
                  tray: t.trayIndex,
                  empty: t.empty,
                  active: t.active,
                  type: t.type,
                  name: t.name,
                  color: t.color,
                  remainPct: t.remainPct,
                }))
              : undefined,
          amsError:
            ams.status === "rejected" ? safeErrorMessage(ams.reason, ctx.redactor) : undefined,
        };
      }),
    );
    const queue = await new PrintQueue(ctx.config)
      .list()
      .then((jobs) =>
        jobs.map((j) => ({ id: j.id, file: j.file, printer: j.printer, addedAt: j.addedAt })),
      )
      .catch((err: unknown) => ({ error: safeErrorMessage(err, ctx.redactor) }));
    res.json(
      ctx.redactor.redactValue({
        at: new Date(now()).toISOString(),
        ha: !!ctx.ha,
        printers,
        events: ctx.events?.list({ limit: 50 }).events ?? [],
        queue,
        workspace: await listWorkspace(ctx.config.workspace.dir).catch(() => []),
        log: ctx.log.recent(100),
      }),
    );
  });

  api.get("/capabilities", auth, async (req, res) => {
    try {
      const p = ctx.registry.get(String(req.query.printer ?? ""));
      const caps = await ctx.printers.capabilities(p, req.query.refresh === "1");
      res.json(ctx.redactor.redactValue({ printer: p.id, caps }));
    } catch (err) {
      fail(res, 400, err);
    }
  });

  api.get("/settings", auth, async (_req, res) => {
    if (!settings) return fail(res, 501, "Settings need the config file path");
    try {
      res.json(await settings.view());
    } catch (err) {
      fail(res, err instanceof SettingsError ? 400 : 500, err);
    }
  });

  api.post("/settings", auth, sameOrigin, async (req, res) => {
    if (!settings) return fail(res, 501, "Settings need the config file path");
    try {
      const { changed } = await settings.save(req.body);
      // Field names only; values (and secrets) are never logged.
      if (changed.length) ctx.log.info("ui: settings saved", { changed });
      res.json({ changed, view: await settings.view() });
    } catch (err) {
      fail(res, err instanceof SettingsError ? 400 : 500, err);
    }
  });

  api.post("/restart", auth, sameOrigin, (_req, res) => {
    if (!ctx.config.ui.allowRestart || !ctx.restart) {
      return fail(res, 403, "Restart from the UI is off (ui.allowRestart)");
    }
    ctx.log.info("ui: restart requested");
    res.json({ ok: true });
    const restart = ctx.restart;
    setTimeout(restart, 300).unref?.();
  });

  api.use((_req, res) => fail(res, 404, "Not found"));

  r.use("/api", api);
  // Relative asset URLs need the trailing slash (Express matches /ui and /ui/ alike).
  app.get("/ui", (req, res, next) =>
    req.originalUrl === "/ui" ? res.redirect(301, "/ui/") : next(),
  );
  app.use("/ui", r);
}

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

/** Files in the workspace root and sliced/ (no symlinks, no dotfiles). */
async function listWorkspace(
  dir: string,
): Promise<{ path: string; sizeKB: number; modified: string }[]> {
  const out: { path: string; sizeKB: number; modified: string }[] = [];
  for (const sub of ["", "sliced"]) {
    const names = await readdir(path.join(dir, sub)).catch(() => [] as string[]);
    for (const name of names) {
      if (name.startsWith(".") || name === "queue.json") continue;
      const st = await lstat(path.join(dir, sub, name)).catch(() => null);
      if (!st?.isFile()) continue;
      out.push({
        path: sub ? `${sub}/${name}` : name,
        sizeKB: Math.round(st.size / 1024),
        modified: st.mtime.toISOString(),
      });
    }
  }
  return out.sort((a, b) => b.modified.localeCompare(a.modified)).slice(0, 200);
}
