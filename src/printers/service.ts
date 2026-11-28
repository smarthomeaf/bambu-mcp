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

const NOT_PROBED: Capability = { ok: null, detail: "Direct LAN probe arrives in Phase 2" };

/**
 * Source routing for reads (SPEC §3.1). Phase 1: Home Assistant only.
 * Phase 2 adds the direct MQTT fallback behind the same methods.
 */
export class PrinterService {
  constructor(
    private registry: PrinterRegistry,
    private ha: HaClient | undefined,
    private redactor: Redactor,
    private slicerEnabled = false,
  ) {}

  /** Resolve `all` or a single id/name/alias. */
  select(ref: string | undefined): PrinterConfig[] {
    if (!ref || ref.trim().toLowerCase() === "all") return [...this.registry.printers];
    return [this.registry.get(ref)];
  }

  async status(p: PrinterConfig): Promise<PrinterStatus> {
    const { ha, map } = await this.haMap(p);
    return normalizeStatus(p, map, (id) => ha.getState(id));
  }

  async ams(p: PrinterConfig): Promise<AmsInventory> {
    const { ha, map } = await this.haMap(p);
    if (!map.ams.length && !map.externalSpool) {
      throw new CapabilityError(`${p.name} has no AMS or external spool in Home Assistant`);
    }
    return normalizeAms(p, map, (id) => ha.getState(id));
  }

  async snapshot(p: PrinterConfig): Promise<{ data: Buffer; mimeType: string; source: "ha" }> {
    const { ha, map } = await this.haMap(p);
    const cam = map.entities.camera;
    if (!cam) {
      throw new CapabilityError(`${p.name} has no camera entity in Home Assistant`);
    }
    const st = ha.getState(cam);
    const enabledSwitch = ha.getState(map.entities.camera_enabled);
    if (enabledSwitch?.state === "off") {
      throw new CapabilityError(
        `${p.name}'s camera is turned off in Home Assistant`,
        `Turn on the "Camera" switch on the printer's device page (${map.entities.camera_enabled}).`,
      );
    }
    if (!st || st.state === "unavailable") {
      throw new CapabilityError(
        `${p.name}'s camera is unavailable in Home Assistant`,
        "Check that LAN liveview is enabled on the printer (Settings > Network) and the printer is online. A direct RTSPS fallback arrives in Phase 2.",
      );
    }
    return { ...(await ha.cameraSnapshot(cam)), source: "ha" };
  }

  async capabilities(p: PrinterConfig): Promise<Capabilities> {
    const caps: Capabilities = {
      haStatus: { ok: false },
      haControl: { ok: false },
      haCamera: { ok: false },
      lanReachable: { ...NOT_PROBED },
      lanAuth: { ...NOT_PROBED },
      lanControl: { ...NOT_PROBED },
      ftps: { ...NOT_PROBED },
      camera: { ...NOT_PROBED },
      slicer: this.slicerEnabled
        ? { ok: null, detail: "Slicer support arrives in Phase 6" }
        : { ok: false, detail: "Slicing is off", fix: "Set slicer.enabled: true (Phase 6)" },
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
      caps.lanControl = {
        ok: dev === "on" ? null : dev === "off" ? false : null,
        detail:
          dev === "on"
            ? "Developer LAN mode is on (per HA); direct commands still to be probed in Phase 2"
            : dev === "off"
              ? "Developer LAN mode is off (per HA)"
              : "Developer LAN mode unknown",
        fix:
          dev === "off"
            ? "On the printer: Settings > Network > enable LAN Only Mode, then Developer Mode"
            : undefined,
      };
    } catch (err) {
      const fix = err instanceof CapabilityError ? err.fix : undefined;
      caps.haStatus = { ok: false, detail: safeErrorMessage(err, this.redactor), fix };
      caps.haCamera = { ok: false, detail: "Needs Home Assistant" };
      caps.haControl = { ok: false, detail: "Needs Home Assistant" };
    }
    return caps;
  }

  private async haMap(p: PrinterConfig): Promise<{ ha: HaClient; map: PrinterEntityMap }> {
    if (!this.ha) {
      throw new CapabilityError(
        "Home Assistant is not configured, and direct status arrives in Phase 2",
        "Add a homeAssistant: { url, token } section to the config",
      );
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
