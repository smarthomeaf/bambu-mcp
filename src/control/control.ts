/**
 * Control planner and executor (SPEC §6.3, §7).
 *
 * plan() decides everything without touching the printer: which route
 * (Home Assistant or direct MQTT), whether the printer's state allows it,
 * safety clamps, and a human-readable preview. execute() only runs a plan
 * that is not blocked and, when required, was confirmed.
 */
import {
  assertFan,
  clearErrors,
  fanGcode,
  gcodeLine,
  light,
  printCommand,
  skipObjects,
  speed,
  temperatureGcode,
  type Fan,
  type Heater,
  type LightMode,
  type Payload,
  type SpeedMode,
} from "../bambu/commands.js";
import { limitsFor } from "../bambu/models.js";
import type { CommandAck } from "../bambu/mqtt.js";
import type { Config, PrinterConfig } from "../config/schema.js";
import type { Logger } from "../log.js";
import type { PrinterState } from "../model/types.js";
import type { ControlContext, PrinterService } from "../printers/service.js";
import type { Redactor } from "../safety/redact.js";
import { safeErrorMessage } from "../safety/redact.js";
import type { RateLimiter } from "./rate.js";

export const CONTROL_ACTIONS = [
  "pause",
  "resume",
  "stop",
  "light",
  "speed",
  "temperature",
  "fan",
  "clear_errors",
  "skip_objects",
] as const;
export type ControlAction = (typeof CONTROL_ACTIONS)[number];

export type ControlRequest = {
  action: ControlAction;
  mode?: LightMode | SpeedMode;
  heater?: Heater;
  fan?: Fan;
  value?: number;
  objects?: number[];
  force?: boolean;
};

/** Always need confirm, whatever safety.requireConfirm says (SPEC §7). */
const ALWAYS_CONFIRM = new Set<ControlAction>(["stop", "temperature", "fan", "skip_objects"]);

type HaCall = {
  domain: string;
  service: string;
  data: Record<string, unknown>;
  target?: { entity_id?: string; device_id?: string };
};
type Route =
  | { via: "ha"; call: HaCall; describe: string; verified: boolean }
  | { via: "direct"; build: (seq: number) => Payload; describe: string };

export type Plan = {
  printer: string;
  action: ControlAction;
  effect: string;
  route?: "ha" | "direct";
  routeDetail?: string;
  warnings: string[];
  needsConfirm: boolean;
  blocked?: { reason: string; fix?: string };
  /** Internal; not serialized. */
  _route?: Route;
};

export type ControlDeps = {
  config: Config;
  service: PrinterService;
  limiter: RateLimiter;
  log: Logger;
  redactor: Redactor;
};

const FIX_DEV_MODE =
  "On the printer: Settings > Network > enable LAN Only Mode, then Developer Mode";

export async function plan(
  deps: ControlDeps,
  p: PrinterConfig,
  req: ControlRequest,
): Promise<Plan> {
  const ctx = await deps.service.controlContext(p);
  const out: Plan = {
    printer: p.id,
    action: req.action,
    effect: "",
    warnings: [],
    needsConfirm: ALWAYS_CONFIRM.has(req.action) || deps.config.safety.requireConfirm,
  };
  const block = (reason: string, fix?: string): Plan => ({ ...out, blocked: { reason, fix } });

  if (p.control === "readonly")
    return block(
      `${p.name} is configured read-only (control: readonly)`,
      "Set control: auto in the config",
    );

  // ---- validate arguments and describe the effect
  let directBuild: ((seq: number) => Payload) | undefined;
  let haCall: HaCall | undefined;
  const map = ctx.haMap?.map;
  const device = map?.deviceId;

  switch (req.action) {
    case "pause":
    case "resume":
    case "stop": {
      const verb = req.action;
      out.effect = `${cap(verb)} the current print on ${p.name}`;
      if (verb === "stop")
        out.warnings.push(
          "Stop is not resumable: the print is cancelled. Pause if you might continue.",
        );
      const ok: Record<string, PrinterState[]> = {
        pause: ["printing", "preparing"],
        resume: ["paused"],
        stop: ["printing", "paused", "preparing"],
      };
      const st = stateCheck(ctx, ok[verb] ?? [], req.force, out);
      if (st) return block(st.reason, st.fix);
      directBuild = (seq) => printCommand(seq, verb);
      break;
    }
    case "light": {
      const mode = req.mode as LightMode | undefined;
      if (mode !== "on" && mode !== "off" && mode !== "flashing")
        return block("light needs mode: on, off or flashing");
      out.effect = `Turn ${p.name}'s chamber light ${mode}`;
      directBuild = (seq) => light(seq, mode);
      if (map?.entities.chamber_light && mode !== "flashing") {
        haCall = {
          domain: "light",
          service: mode === "on" ? "turn_on" : "turn_off",
          data: {},
          target: { entity_id: map.entities.chamber_light },
        };
      }
      break;
    }
    case "speed": {
      const mode = req.mode as SpeedMode | undefined;
      if (!mode || !["silent", "standard", "sport", "ludicrous"].includes(mode)) {
        return block("speed needs mode: silent, standard, sport or ludicrous");
      }
      out.effect = `Set ${p.name}'s print speed to ${mode}`;
      if (mode === "ludicrous")
        out.warnings.push("Ludicrous speed raises the risk of print failures and ringing.");
      const st = stateCheck(ctx, ["printing", "paused"], req.force, out);
      if (st) return block(st.reason, st.fix);
      directBuild = (seq) => speed(seq, mode);
      break;
    }
    case "temperature": {
      const heater = req.heater;
      if (heater !== "nozzle" && heater !== "bed")
        return block("temperature needs heater: nozzle or bed");
      if (typeof req.value !== "number" || !Number.isFinite(req.value))
        return block("temperature needs value (°C)");
      const lim = limitsFor(p.model);
      const max = Math.min(
        heater === "nozzle" ? deps.config.safety.maxNozzleC : deps.config.safety.maxBedC,
        heater === "nozzle" ? lim.maxNozzleC : lim.maxBedC,
      );
      if (req.value < 0) return block("Temperature can't be negative");
      if (req.value > max) {
        return block(
          `${req.value}°C is above the ${heater} limit of ${max}°C for ${p.name}`,
          "Lower the value, or raise safety limits in the config (never above the printer's own maximum)",
        );
      }
      const active = ["printing", "paused", "preparing"] as PrinterState[];
      if (ctx.status && active.includes(ctx.status.state) && !req.force) {
        return block(
          `${p.name} is ${ctx.status.state}; changing temperatures mid-print can ruin it`,
          "Pass force: true if you really mean it",
        );
      }
      if (!ctx.status)
        out.warnings.push(`Couldn't read ${p.name}'s state (${ctx.statusError ?? "unknown"}).`);
      out.effect =
        req.value === 0
          ? `Turn off ${p.name}'s ${heater} heater`
          : `Heat ${p.name}'s ${heater} to ${Math.round(req.value)}°C`;
      if (req.value > 0)
        out.warnings.push(
          "The heater stays on until you turn it off or a print ends. Don't leave a hot, idle printer unattended.",
        );
      const g = temperatureGcode(heater, req.value);
      directBuild = (seq) => gcodeLine(seq, g);
      if (device)
        haCall = {
          domain: "bambu_lab",
          service: "send_command",
          data: { device_id: device, command: g },
        };
      break;
    }
    case "fan": {
      const fan = req.fan;
      if (fan !== "part" && fan !== "aux" && fan !== "chamber")
        return block("fan needs fan: part, aux or chamber");
      if (typeof req.value !== "number" || req.value < 0 || req.value > 100)
        return block("fan needs value 0–100 (%)");
      try {
        assertFan(p, fan);
      } catch (err) {
        return block((err as Error).message);
      }
      out.effect = `Set ${p.name}'s ${fan} fan to ${Math.round(req.value)}%`;
      if (ctx.status?.state === "printing")
        out.warnings.push("The print's own gcode may override this at the next fan change.");
      const g = fanGcode(fan, req.value);
      directBuild = (seq) => gcodeLine(seq, g);
      if (device)
        haCall = {
          domain: "bambu_lab",
          service: "send_command",
          data: { device_id: device, command: g },
        };
      break;
    }
    case "clear_errors": {
      out.effect = `Clear the print error on ${p.name}`;
      directBuild = (seq) => clearErrors(seq);
      out.warnings.push("Payload for clearing errors is unverified on this firmware.");
      break;
    }
    case "skip_objects": {
      const ids = req.objects ?? [];
      if (!ids.length || ids.some((n) => !Number.isInteger(n) || n < 0))
        return block("skip_objects needs objects: [ids] (from print_job objects or status)");
      const st = stateCheck(ctx, ["printing", "paused"], req.force, out);
      if (st) return block(st.reason, st.fix);
      if (ctx.objects) {
        const known = Object.keys(ctx.objects).map(Number);
        const unknown = ids.filter((i) => !known.includes(i));
        if (unknown.length)
          return block(
            `Object ids not in the current print: ${unknown.join(", ")}`,
            `Known ids: ${known.join(", ")}`,
          );
        if (known.every((k) => ids.includes(k)))
          return block("That skips every object; stop the print instead");
        out.effect = `Skip ${ids.map((i) => `${i} (${ctx.objects?.[String(i)] ?? "?"})`).join(", ")} on ${p.name}. Skipped objects can't be un-skipped.`;
      } else {
        out.effect = `Skip objects ${ids.join(", ")} on ${p.name}. Skipped objects can't be un-skipped.`;
        out.warnings.push("Couldn't check the ids against the current print.");
      }
      directBuild = (seq) => skipObjects(seq, ids);
      if (device)
        haCall = {
          domain: "bambu_lab",
          service: "skip_objects",
          data: { device_id: device, objects: ids.join(",") },
        };
      break;
    }
  }

  // ---- pick a route
  const allowHa = p.control === "auto" || p.control === "ha";
  const allowDirect = p.control === "auto" || p.control === "direct";
  const haOk = allowHa && haCall && ctx.haMap;
  const directReason = !allowDirect
    ? `${p.name} is set to control: ${p.control}`
    : ctx.directError
      ? ctx.directError.message
      : ctx.devMode === false
        ? "Developer LAN mode is off, so the printer ignores direct commands"
        : undefined;
  const directFix = ctx.directError?.fix ?? (ctx.devMode === false ? FIX_DEV_MODE : undefined);

  // Chamber light through HA is a plain entity; the gcode/skip services are
  // ha-bambulab's and unverified without Developer Mode.
  if (haOk && haCall) {
    const verified = haCall.domain === "light";
    out._route = {
      via: "ha",
      call: haCall,
      describe: `Home Assistant ${haCall.domain}.${haCall.service}`,
      verified,
    };
    if (!verified) {
      out.warnings.push(
        ctx.devMode === false
          ? "Developer Mode is off; it's unverified whether ha-bambulab can do this in that mode. Check the result after."
          : "This Home Assistant route is untested on these printers. Check the result after.",
      );
    }
  } else if (!directReason && directBuild && ctx.directTarget) {
    out._route = { via: "direct", build: directBuild, describe: "Direct MQTT to the printer" };
    if (ctx.devMode === null)
      out.warnings.push("Developer Mode state is unknown; the printer may ignore the command.");
  } else {
    const why = !haCall
      ? `Home Assistant can't do ${req.action}, and direct: ${directReason ?? "not available"}`
      : `Home Assistant: ${ctx.haError ?? "not available"}; direct: ${directReason ?? "not available"}`;
    return block(`No way to ${req.action} ${p.name} right now. ${why}`, directFix);
  }
  out.route = out._route.via;
  out.routeDetail = out._route.describe;
  return out;
}

export type ExecResult = {
  done: boolean;
  printer: string;
  action: ControlAction;
  route?: "ha" | "direct";
  detail: string;
  ack?: CommandAck;
};

export async function execute(
  deps: ControlDeps,
  p: PrinterConfig,
  planned: Plan,
): Promise<ExecResult> {
  const route = planned._route;
  if (planned.blocked || !route) {
    return {
      done: false,
      printer: p.id,
      action: planned.action,
      detail: planned.blocked?.reason ?? "No route",
    };
  }
  return deps.limiter.run(p.id, async () => {
    const started = Date.now();
    try {
      if (route.via === "ha") {
        const ctx = await deps.service.controlContext(p);
        if (!ctx.haMap) throw new Error(`Home Assistant became unavailable: ${ctx.haError ?? ""}`);
        await ctx.haMap.ha.callService(
          route.call.domain,
          route.call.service,
          route.call.data,
          route.call.target,
        );
        audit(deps, p, planned, "ha", "sent");
        return {
          done: true,
          printer: p.id,
          action: planned.action,
          route: "ha",
          detail: `Sent via ${route.describe}. Check status to confirm the printer did it.`,
        };
      }
      const ctx = await deps.service.controlContext(p);
      if (!ctx.directTarget)
        throw new Error(ctx.directError?.message ?? "Direct access unavailable");
      const ack = await deps.service.runDirect(p, ctx.directTarget, (m) => m.command(route.build));
      const failed = ack.acked && ack.result === "fail";
      audit(deps, p, planned, "direct", failed ? "rejected" : ack.acked ? "acked" : "no-ack");
      return {
        done: !failed,
        printer: p.id,
        action: planned.action,
        route: "direct",
        ack,
        detail: failed
          ? `The printer rejected the command${ack.reason ? `: ${ack.reason}` : ""}`
          : ack.acked
            ? "The printer acknowledged the command"
            : "Sent; the printer didn't acknowledge within 3 s. Check status to confirm.",
      };
    } catch (err) {
      const msg = safeErrorMessage(err, deps.redactor);
      deps.log.warn("control failed", {
        printer: p.id,
        action: planned.action,
        route: route.via,
        error: msg,
        ms: Date.now() - started,
      });
      return { done: false, printer: p.id, action: planned.action, route: route.via, detail: msg };
    }
  });
}

/** The public shape of a plan (no internal route object). */
export function previewOf(pl: Plan): Omit<Plan, "_route"> {
  return Object.fromEntries(Object.entries(pl).filter(([k]) => k !== "_route")) as Omit<
    Plan,
    "_route"
  >;
}

function stateCheck(
  ctx: ControlContext,
  allowed: PrinterState[],
  force: boolean | undefined,
  out: Plan,
): { reason: string; fix?: string } | undefined {
  if (!ctx.status) {
    out.warnings.push(`Couldn't read the printer's state (${ctx.statusError ?? "unknown"}).`);
    return undefined;
  }
  if (allowed.includes(ctx.status.state) || force) return undefined;
  return {
    reason: `${ctx.status.name} is ${ctx.status.state}; ${out.action} needs it to be ${allowed.join(" or ")}`,
    fix: "Check status first. Pass force: true only if the reported state is wrong.",
  };
}

function audit(deps: ControlDeps, p: PrinterConfig, pl: Plan, via: string, outcome: string): void {
  deps.log.info("control", {
    printer: p.id,
    action: pl.action,
    effect: pl.effect,
    route: via,
    outcome,
  });
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
