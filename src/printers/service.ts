import { grabFrame, ffmpegAvailable, supportsRtsps, type Spawn } from "../bambu/camera.js";
import {
  listFiles,
  LISTED_DIRS,
  withFtps,
  type FtpFactory,
  type FtpLike,
  type RemoteFile,
} from "../bambu/ftps.js";
import { DirectError, type BambuMqtt, type MqttTarget } from "../bambu/mqtt.js";
import { tcpOpen } from "../bambu/net.js";
import type { DirectPool } from "../bambu/pool.js";
import { directAms, directStatus } from "../bambu/report.js";
import type { PrinterConfig } from "../config/schema.js";
import type { HaClient } from "../ha/client.js";
import type { PrinterEntityMap } from "../ha/discovery.js";
import { normalizeAms, normalizeStatus } from "../ha/normalize.js";
import type { AmsInventory, PrinterStatus } from "../model/types.js";
import type { PrinterRegistry } from "../registry/registry.js";
import { safeErrorMessage, type Redactor } from "../safety/redact.js";

/** A capability is missing. `fix` tells the human how to enable it. */
export class CapabilityError extends Error {
  override name = "CapabilityError";
  constructor(
    message: string,
    readonly fix?: string,
  ) {
    super(message);
  }
}

export type Capability = { ok: boolean | null; detail?: string; fix?: string };
export type Capabilities = Record<
  | "haStatus"
  | "haControl"
  | "haCamera"
  | "lanReachable"
  | "lanAuth"
  | "lanControl"
  | "ftps"
  | "camera"
  | "slicer",
  Capability
>;

export type DirectDeps = {
  pool: DirectPool;
  ftpFactory?: FtpFactory;
  spawnImpl?: Spawn;
  ffmpeg?: string;
  tcpOpen?: typeof tcpOpen;
  probeCacheMs?: number;
};

export type ControlContext = {
  haMap?: { ha: HaClient; map: PrinterEntityMap };
  haError?: string;
  devMode: boolean | null;
  directTarget?: MqttTarget;
  directError?: { message: string; fix?: string };
  status?: PrinterStatus;
  statusError?: string;
  objects?: Record<string, string>;
};

type Probe = Pick<Capabilities, "lanReachable" | "lanAuth" | "ftps" | "camera"> & { at: number };

const FIX_ACCESS_CODE =
  'Add accessCode for this printer (printer screen: Settings > Network, "Access Code"; keep it in secrets, not the YAML)';
const FIX_HOST = "Set host for this printer, or let Home Assistant provide it (ip_address sensor)";
const FIX_DEV_MODE =
  "On the printer: Settings > Network > enable LAN Only Mode, then Developer Mode";

/**
 * Source routing (SPEC §3.1). Reads go to Home Assistant first and fall back
 * to a short-lived direct MQTT connection only when HA can't answer, so we
 * don't add MQTT clients to the printers when we don't need to.
 */
export class PrinterService {
  private probes = new Map<string, Probe>();

  constructor(
    private registry: PrinterRegistry,
    private ha: HaClient | undefined,
    private redactor: Redactor,
    /** false = slicing off; otherwise a probe for the slicer capability. */
    private slicerCheck: false | (() => Promise<Capability>) = false,
    private direct?: DirectDeps,
  ) {}

  /** Resolve `all` or a single id/name/alias. */
  select(ref: string | undefined): PrinterConfig[] {
    if (!ref || ref.trim().toLowerCase() === "all") return [...this.registry.printers];
    return [this.registry.get(ref)];
  }

  async status(p: PrinterConfig): Promise<PrinterStatus> {
    return this.haThenDirect(
      p,
      async () => {
        const { ha, map } = await this.haMap(p);
        return normalizeStatus(p, map, (id) => ha.getState(id));
      },
      async (target) => {
        const { report, at } = await this.directReport(p, target);
        return directStatus(p, report, at);
      },
    );
  }

  /** Home Assistant only, never a direct connection (for the event tracker). */
  async haStatus(p: PrinterConfig): Promise<PrinterStatus> {
    const { ha, map } = await this.haMap(p);
    return normalizeStatus(p, map, (id) => ha.getState(id));
  }

  /** Home Assistant only, never a direct connection (for the web UI). */
  async haAms(p: PrinterConfig): Promise<AmsInventory> {
    const { ha, map } = await this.haMap(p);
    return normalizeAms(p, map, (id) => ha.getState(id));
  }

  async ams(p: PrinterConfig): Promise<AmsInventory> {
    return this.haThenDirect(
      p,
      async () => {
        const { ha, map } = await this.haMap(p);
        if (!map.ams.length && !map.externalSpool) {
          throw new CapabilityError(`${p.name} has no AMS or external spool in Home Assistant`);
        }
        return normalizeAms(p, map, (id) => ha.getState(id));
      },
      async (target) => directAms(p, (await this.directReport(p, target)).report),
    );
  }

  async snapshot(
    p: PrinterConfig,
  ): Promise<{ data: Buffer; mimeType: string; source: "ha" | "direct" }> {
    return this.haThenDirect(
      p,
      async (): Promise<{ data: Buffer; mimeType: string; source: "ha" | "direct" }> => ({
        ...(await this.haSnapshot(p)),
        source: "ha",
      }),
      async (target) => {
        if (!supportsRtsps(p.model)) {
          throw new CapabilityError(
            `Direct camera for ${p.model} isn't supported yet (RTSPS is X1/H2 only)`,
          );
        }
        const data = await grabFrame(target, {
          ffmpeg: this.direct?.ffmpeg,
          spawnImpl: this.direct?.spawnImpl,
        });
        return { data, mimeType: "image/jpeg", source: "direct" as const };
      },
    );
  }

  /** SD card listing over FTPS, grouped by directory. */
  async files(p: PrinterConfig, dir?: string): Promise<Record<string, RemoteFile[]>> {
    const target = await this.directTarget(p);
    const dirs = dir ? [dir] : ["/", ...LISTED_DIRS.map((d) => `/${d}`)];
    return this.wrapDirect(p, "FTPS", () =>
      withFtps(
        target,
        async (c) => {
          const out: Record<string, RemoteFile[]> = {};
          for (const d of dirs) {
            const files = await listFiles(c, d).catch(() => null);
            if (!files) continue; // a missing dir (e.g. no timelapse/) isn't an error
            const key = d === "/" ? "root" : d.replace(/^\//, "");
            out[key] =
              d === "/"
                ? files.filter((f) => !f.isDir || !LISTED_DIRS.includes(f.name as never))
                : files;
          }
          return out;
        },
        this.direct?.ftpFactory,
      ),
    );
  }

  async capabilities(p: PrinterConfig, refresh = false): Promise<Capabilities> {
    const caps: Capabilities = {
      haStatus: { ok: false },
      haControl: { ok: false },
      haCamera: { ok: false },
      lanReachable: { ok: null },
      lanAuth: { ok: null },
      lanControl: { ok: null, detail: "Developer LAN mode unknown" },
      ftps: { ok: null },
      camera: { ok: null },
      slicer: this.slicerCheck
        ? await this.slicerCheck()
        : { ok: false, detail: "Slicing is off", fix: "Set slicer.enabled: true" },
    };
    try {
      const { ha, map } = await this.haMap(p);
      caps.haStatus = { ok: true };
      const cam = ha.getState(map.entities.camera);
      caps.haCamera =
        cam && cam.state !== "unavailable"
          ? { ok: true }
          : {
              ok: false,
              detail: "Camera entity unavailable",
              fix: "Enable LAN liveview on the printer and the Camera switch in HA",
            };
      const dev = ha.getState(map.entities.developer_lan_mode)?.state;
      const mode = ha.getState(map.entities.mqtt_mode)?.state;
      const blocked = ha.getState(map.entities.hybrid_mode_blocks_control)?.state === "on";
      // ha-bambulab creates no pause/resume/stop buttons for these printers in
      // their current mode; only the chamber light entity and bambu_lab.* services.
      // Whether those work without Developer Mode is unverified (needs a physical test).
      caps.haControl = {
        ok: blocked ? false : null,
        detail: blocked
          ? "ha-bambulab reports control is blocked (hybrid MQTT)"
          : `Unverified. Chamber light + bambu_lab services exist; no pause/stop entities. MQTT mode: ${mode ?? "unknown"}`,
      };
      // Developer Mode comes from ha-bambulab's sensor. Commands are never sent
      // to "test" it; Phase 3 confirms with a real (approved) light toggle.
      caps.lanControl =
        dev === "on"
          ? { ok: true, detail: "Developer LAN mode is on (per HA)" }
          : dev === "off"
            ? { ok: false, detail: "Developer LAN mode is off (per HA)", fix: FIX_DEV_MODE }
            : { ok: null, detail: "Developer LAN mode unknown" };
    } catch (err) {
      const fix = err instanceof CapabilityError ? err.fix : undefined;
      caps.haStatus = { ok: false, detail: safeErrorMessage(err, this.redactor), fix };
      caps.haCamera = { ok: false, detail: "Needs Home Assistant" };
      caps.haControl = { ok: false, detail: "Needs Home Assistant" };
    }
    Object.assign(caps, await this.probe(p, refresh));
    return caps;
  }

  /**
   * Direct LAN probe: TCP 8883, MQTT login, FTPS login, camera port + ffmpeg.
   * Read-only (no pushall, no commands). Cached; `refresh` forces a new probe.
   */
  private async probe(p: PrinterConfig, refresh: boolean): Promise<Omit<Probe, "at">> {
    const cached = this.probes.get(p.id);
    const ttl = this.direct?.probeCacheMs ?? 300_000;
    if (!refresh && cached && Date.now() - cached.at < ttl) {
      return {
        lanReachable: cached.lanReachable,
        lanAuth: cached.lanAuth,
        ftps: cached.ftps,
        camera: cached.camera,
      };
    }
    const out: Omit<Probe, "at"> = {
      lanReachable: { ok: null },
      lanAuth: { ok: null },
      ftps: { ok: null },
      camera: { ok: null },
    };
    if (!this.direct) {
      const off = { ok: null, detail: "Direct LAN access is not set up" };
      return { lanReachable: off, lanAuth: off, ftps: off, camera: off };
    }
    let target: MqttTarget;
    try {
      target = await this.directTarget(p);
    } catch (err) {
      const c = {
        ok: null,
        detail: safeErrorMessage(err, this.redactor),
        fix: err instanceof CapabilityError ? err.fix : undefined,
      };
      return { lanReachable: c, lanAuth: c, ftps: c, camera: c };
    }
    const open = this.direct.tcpOpen ?? tcpOpen;
    const [mqttPort, ftpsPort, camPort] = await Promise.all([
      open(target.host, 8883),
      open(target.host, 990),
      open(target.host, 322),
    ]);
    out.lanReachable = mqttPort
      ? { ok: true }
      : {
          ok: false,
          detail: `${target.host}:8883 is not answering`,
          fix: "Check the printer is on and the host/IP is right",
        };

    if (mqttPort) {
      try {
        await this.direct.pool.run(p.id, target, (m) => m.connect());
        out.lanAuth = { ok: true };
      } catch (err) {
        out.lanAuth = this.failCap(err);
      }
    } else out.lanAuth = { ok: null, detail: "Needs the MQTT port" };

    if (ftpsPort) {
      try {
        await withFtps(target, async () => undefined, this.direct.ftpFactory);
        out.ftps = { ok: true };
      } catch (err) {
        out.ftps = this.failCap(err);
      }
    } else out.ftps = { ok: false, detail: `${target.host}:990 is not answering` };

    if (!supportsRtsps(p.model)) {
      out.camera = { ok: false, detail: `Direct camera for ${p.model} isn't supported yet` };
    } else if (!(await ffmpegAvailable(this.direct.ffmpeg, this.direct.spawnImpl))) {
      out.camera = {
        ok: false,
        detail: "ffmpeg is not installed",
        fix: "brew install ffmpeg (the Docker image has it)",
      };
    } else {
      out.camera = camPort
        ? { ok: true, detail: "RTSPS port open (frame not fetched by the probe)" }
        : {
            ok: false,
            detail: `${target.host}:322 is not answering`,
            fix: "Enable LAN liveview on the printer (Settings > Network)",
          };
    }
    this.probes.set(p.id, { ...out, at: Date.now() });
    return out;
  }

  /**
   * Everything the control planner needs to pick a route, gathered without
   * sending anything to the printer: HA mapping, Developer Mode (from HA),
   * direct target, current status and the printable object ids.
   */
  async controlContext(p: PrinterConfig): Promise<ControlContext> {
    const ctx: ControlContext = { devMode: null };
    try {
      ctx.haMap = await this.haMap(p);
      const dev = ctx.haMap.ha.getState(ctx.haMap.map.entities.developer_lan_mode)?.state;
      ctx.devMode = dev === "on" ? true : dev === "off" ? false : null;
      const objs = ctx.haMap.ha.getState(ctx.haMap.map.entities.printable_objects)?.attributes
        .objects;
      if (objs && typeof objs === "object") ctx.objects = objs as Record<string, string>;
    } catch (err) {
      ctx.haError = safeErrorMessage(err, this.redactor);
    }
    try {
      ctx.directTarget = await this.directTarget(p);
    } catch (err) {
      ctx.directError = {
        message: safeErrorMessage(err, this.redactor),
        fix: err instanceof CapabilityError ? err.fix : undefined,
      };
    }
    try {
      ctx.status = await this.status(p);
    } catch (err) {
      ctx.statusError = safeErrorMessage(err, this.redactor);
    }
    return ctx;
  }

  /** Run something over FTPS on this printer (callers gate writes). */
  async withPrinterFtps<T>(p: PrinterConfig, fn: (c: FtpLike) => Promise<T>): Promise<T> {
    const target = await this.directTarget(p);
    return this.wrapDirect(p, "FTPS", () => withFtps(target, fn, this.direct?.ftpFactory));
  }

  /** Run something on the printer's pooled direct connection. */
  runDirect<T>(p: PrinterConfig, target: MqttTarget, fn: (m: BambuMqtt) => Promise<T>): Promise<T> {
    const direct = this.direct;
    if (!direct) throw new CapabilityError("Direct LAN access is not set up");
    return this.wrapDirect(p, "MQTT", () => direct.pool.run(p.id, target, fn));
  }

  private failCap(err: unknown): Capability {
    const kind = err instanceof DirectError ? err.kind : undefined;
    return {
      ok: false,
      detail: safeErrorMessage(err, this.redactor),
      fix:
        kind === "auth"
          ? "Check the access code on the printer screen (Settings > Network); it changes if refreshed"
          : undefined,
    };
  }

  /** Try Home Assistant; if it can't answer and direct access is set up, go direct. */
  private async haThenDirect<T>(
    p: PrinterConfig,
    viaHa: () => Promise<T>,
    viaDirect: (t: MqttTarget) => Promise<T>,
  ): Promise<T> {
    let haErr: unknown;
    try {
      return await viaHa();
    } catch (err) {
      haErr = err;
    }
    let target: MqttTarget;
    try {
      target = await this.directTarget(p);
    } catch {
      throw haErr; // no direct path configured: the HA reason is the useful one
    }
    try {
      return await this.wrapDirect(p, "MQTT", () => viaDirect(target));
    } catch (directErr) {
      const haMsg = safeErrorMessage(haErr, this.redactor);
      const dMsg = safeErrorMessage(directErr, this.redactor);
      const fix =
        (directErr instanceof CapabilityError && directErr.fix) ||
        (haErr instanceof CapabilityError && haErr.fix) ||
        undefined;
      throw new CapabilityError(`Home Assistant: ${haMsg}. Direct: ${dMsg}`, fix);
    }
  }

  private async wrapDirect<T>(p: PrinterConfig, what: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof DirectError) {
        throw new CapabilityError(
          `${p.name} (${what}): ${err.message}`,
          err.kind === "auth"
            ? "Check the access code on the printer screen (Settings > Network)"
            : undefined,
        );
      }
      throw err;
    }
  }

  private async directReport(p: PrinterConfig, target: MqttTarget) {
    if (!this.direct) throw new CapabilityError("Direct LAN access is not set up");
    return this.direct.pool.run(p.id, target, async (m) => ({
      report: await m.snapshot(),
      at: m.lastReportAt,
    }));
  }

  /** Host, serial and access code for direct access. Host can come from HA's ip_address sensor. */
  private async directTarget(p: PrinterConfig): Promise<MqttTarget> {
    if (!this.direct) {
      throw new CapabilityError("Direct LAN access is not set up");
    }
    if (p.control === "ha") {
      throw new CapabilityError(
        `${p.name} is set to control: ha (no direct connections)`,
        "Set control: auto or direct",
      );
    }
    if (!p.accessCode)
      throw new CapabilityError(`${p.name} has no access code configured`, FIX_ACCESS_CODE);
    let host = p.host;
    if (!host && this.ha) {
      try {
        const { ha, map } = await this.haMap(p);
        const ip = ha.getState(map.entities.ip_address)?.state;
        if (ip && /^[0-9a-fA-F:.]+$/.test(ip)) host = ip;
      } catch {
        // fall through to the error below
      }
    }
    if (!host) throw new CapabilityError(`${p.name} has no host configured`, FIX_HOST);
    return { host, serial: p.serial, accessCode: p.accessCode };
  }

  private async haSnapshot(p: PrinterConfig): Promise<{ data: Buffer; mimeType: string }> {
    const { ha, map } = await this.haMap(p);
    const cam = map.entities.camera;
    if (!cam) throw new CapabilityError(`${p.name} has no camera entity in Home Assistant`);
    if (ha.getState(map.entities.camera_enabled)?.state === "off") {
      throw new CapabilityError(
        `${p.name}'s camera is turned off in Home Assistant`,
        `Turn on the "Camera" switch on the printer's device page (${map.entities.camera_enabled}).`,
      );
    }
    const st = ha.getState(cam);
    if (!st || st.state === "unavailable") {
      throw new CapabilityError(
        `${p.name}'s camera is unavailable in Home Assistant`,
        "Check that LAN liveview is enabled on the printer (Settings > Network) and the printer is online.",
      );
    }
    return ha.cameraSnapshot(cam);
  }

  private async haMap(p: PrinterConfig): Promise<{ ha: HaClient; map: PrinterEntityMap }> {
    if (!this.ha) {
      throw new CapabilityError(
        "Home Assistant is not configured",
        "Add a homeAssistant: { url, token } section to the config",
      );
    }
    if (p.control === "direct") {
      throw new CapabilityError(`${p.name} is set to control: direct (Home Assistant not used)`);
    }
    let d;
    try {
      d = await this.ha.ready();
    } catch (err) {
      throw new CapabilityError(
        `Home Assistant is unreachable: ${safeErrorMessage(err, this.redactor)}`,
        "Check homeAssistant.url and that the token is a valid long-lived access token",
      );
    }
    let map = d.maps.get(p.id);
    if (!map) {
      // Maybe the device was added since the last discovery.
      d = await this.ha.ready(true);
      map = d.maps.get(p.id);
    }
    if (!map) {
      const reason = d.unmatched.find((u) => u.printerId === p.id)?.reason ?? "not found";
      throw new CapabilityError(
        `${p.name} isn't in Home Assistant: ${reason}`,
        "Check the printer's `serial` (or set haDeviceId) in the config",
      );
    }
    return { ha: this.ha, map };
  }
}
