/**
 * Fake Bambu printer for tests: an in-process stand-in for the MQTT client
 * (reports on pushall), the FTPS client, and ffmpeg. No network.
 * Report fields follow OpenBambuAPI; values are representative of an X1C mid-print.
 */
import { EventEmitter } from "node:events";
import { FileType, type FileInfo } from "basic-ftp";
import type { MqttConnect, MqttLike } from "../../src/bambu/mqtt.js";

export const REPORT_PRINTING = {
  print: {
    gcode_state: "RUNNING",
    mc_percent: 42,
    mc_remaining_time: 75,
    layer_num: 10,
    total_layer_num: 40,
    subtask_name: "Bracket_v2",
    gcode_file: "/data/Metadata/plate_1.gcode",
    print_type: "local",
    nozzle_temper: 219.6,
    nozzle_target_temper: 220,
    bed_temper: 55,
    bed_target_temper: 55,
    chamber_temper: 35,
    cooling_fan_speed: "15",
    big_fan1_speed: "6",
    big_fan2_speed: "0",
    heatbreak_fan_speed: "15",
    spd_lvl: 2,
    spd_mag: 100,
    print_error: 0,
    nozzle_diameter: "0.4",
    nozzle_type: "hardened_steel",
    lights_report: [{ node: "chamber_light", mode: "on" }],
    hms: [{ attr: 0x07002000, code: 0x00020001 }],
    s_obj: [],
    ams: {
      tray_now: "1",
      ams: [
        {
          id: "0",
          humidity: "4",
          humidity_raw: "18",
          temp: "26.5",
          tray: [
            {
              id: "0",
              tray_type: "PLA",
              tray_sub_brands: "PLA Basic",
              tray_color: "FFFFFFFF",
              tray_info_idx: "GFA00",
              remain: 80,
              nozzle_temp_min: "190",
              nozzle_temp_max: "230",
              tag_uid: "1111222233334444",
              tray_uuid: "AAAABBBBCCCCDDDD",
            },
            {
              id: "1",
              tray_type: "PETG",
              tray_sub_brands: "PETG HF",
              tray_color: "1E50C8FF",
              tray_info_idx: "GFG02",
              remain: -1,
            },
            { id: "2" },
            {
              id: "3",
              tray_type: "PLA",
              tray_color: "000000FF",
              tray_info_idx: "GFA00",
              remain: 5,
            },
          ],
        },
      ],
    },
    vt_tray: { id: "254", tray_type: "" },
  },
};

export type FakeMqttOptions = {
  rejectAuth?: boolean;
  unreachable?: boolean;
  /** Send only module info on the first pushall (like an idle printer). */
  sparseFirst?: boolean;
  /** Send the report as several deltas. */
  deltas?: boolean;
  silent?: boolean;
  /** Never ack commands (like a printer without Developer Mode). */
  ignoreCommands?: boolean;
  /** Ack commands with result: fail. */
  rejectCommands?: boolean;
};

export function fakeMqtt(opts: FakeMqttOptions = {}) {
  const published: { topic: string; payload: unknown }[] = [];
  const connects: { url: string; username?: string; password?: string }[] = [];
  let pushalls = 0;
  const clients: EventEmitter[] = [];

  const connect: MqttConnect = (url, o) => {
    connects.push({ url, username: o.username, password: o.password as string | undefined });
    const c = new EventEmitter() as EventEmitter & MqttLike;
    clients.push(c);
    let subscribed = "";
    const send = (msg: unknown) =>
      queueMicrotask(() => c.emit("message", subscribed, Buffer.from(JSON.stringify(msg))));
    Object.assign(c, {
      subscribe: (topic: string, _o: unknown, cb: (err: Error | null) => void) => {
        subscribed = topic;
        queueMicrotask(() => cb(null));
        return c;
      },
      publish: (topic: string, payload: string) => {
        const msg = JSON.parse(payload) as Record<
          string,
          { command?: string; sequence_id?: string }
        > & {
          pushing?: { command?: string };
        };
        published.push({ topic, payload: msg });
        for (const [section, raw] of Object.entries(msg)) {
          const body = raw as { command?: string; sequence_id?: string };
          if (section === "pushing" || opts.ignoreCommands) continue;
          send({
            [section]: {
              command: body.command,
              sequence_id: body.sequence_id,
              result: opts.rejectCommands ? "fail" : "success",
              ...(opts.rejectCommands ? { reason: "not allowed" } : {}),
            },
          });
        }
        if (msg.pushing?.command === "pushall" && !opts.silent) {
          pushalls++;
          if (opts.sparseFirst && pushalls === 1) {
            send({ info: { command: "get_version", module: [{ name: "ota" }] } });
          } else if (opts.deltas) {
            const { ams, ...rest } = REPORT_PRINTING.print;
            send({ print: { gcode_state: rest.gcode_state, mc_percent: 41 } });
            send({ print: { ...rest, mc_percent: 42 } });
            send({ print: { ams } });
          } else send(REPORT_PRINTING);
        }
        return c;
      },
      end: (_force?: boolean, _o?: unknown, cb?: () => void) => {
        queueMicrotask(() => {
          c.emit("close");
          cb?.();
        });
        return c;
      },
    });
    queueMicrotask(() => {
      if (opts.unreachable)
        c.emit("error", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
      else if (opts.rejectAuth)
        c.emit(
          "error",
          Object.assign(new Error("Connection refused: Not authorized"), { code: 5 }),
        );
      else c.emit("connect");
    });
    return c;
  };
  return { connect, published, connects, clients, pushalls: () => pushalls };
}

export function fakeFtp(opts: { rejectAuth?: boolean } = {}) {
  const calls: string[] = [];
  const uploaded: { src: string; to: string }[] = [];
  const at = new Date("2026-11-27T20:00:00Z");
  const fi = (name: string, size: number, dir = false) =>
    Object.assign(Object.create(null), {
      name,
      size,
      type: dir ? FileType.Directory : FileType.File,
      modifiedAt: at,
      rawModifiedAt: "",
    }) as FileInfo;
  const tree: Record<string, FileInfo[]> = {
    "/": [
      fi("cache", 0, true),
      fi("timelapse", 0, true),
      fi("model.gcode.3mf", 1234567),
      fi("verify_job", 0, true),
    ],
    "/cache/": [fi("Bracket_v2.gcode.3mf", 456789)],
    "/timelapse/": [fi("video_2026-11-27.mp4", 98765432)],
  };
  const factory = () => ({
    access: async (o: { password?: string; secure?: unknown; port?: number }) => {
      calls.push(`access:${o.port}:${String(o.secure)}`);
      if (opts.rejectAuth) throw Object.assign(new Error("530 Login incorrect."), { code: 530 });
      return {} as never;
    },
    list: async (dir?: string) => {
      calls.push(`list:${dir}`);
      const entries = tree[dir ?? "/"];
      if (!entries) throw Object.assign(new Error("550 No such directory"), { code: 550 });
      return entries;
    },
    cd: async (dir: string) => {
      calls.push(`cd:${dir}`);
      return {} as never;
    },
    ensureDir: async (dir: string) => {
      calls.push(`ensureDir:${dir}`);
    },
    uploadFrom: async (src: unknown, to: string) => {
      calls.push(`upload:${to}`);
      uploaded.push({ src: String(src), to });
      return {} as never;
    },
    remove: async (path: string) => {
      calls.push(`remove:${path}`);
      return {} as never;
    },
    downloadTo: async (dest: unknown, from: string) => {
      calls.push(`download:${from}`);
      const { writeFile } = await import("node:fs/promises");
      await writeFile(String(dest), "video");
      return {} as never;
    },
    close: () => calls.push("close"),
  });
  return { factory, calls, uploaded };
}
