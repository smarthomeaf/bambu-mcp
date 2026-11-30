import { z } from "zod";

export const PRINTER_MODELS = ["x1c", "x1", "x1e", "p1s", "p1p", "a1", "a1mini", "h2d"] as const;
export const CONTROL_MODES = ["auto", "direct", "ha", "readonly"] as const;
export const BED_TYPES = [
  "auto",
  "textured_plate",
  "cool_plate",
  "engineering_plate",
  "hot_plate",
] as const;

const nonEmpty = z.string().trim().min(1);
// `${VAR:-}` expands to "", which means "not set" rather than "invalid".
const optionalString = z.preprocess((v) => (v === "" ? undefined : v), nonEmpty.optional());

const printerSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/, "use lowercase letters, digits and dashes (e.g. x1c-main)"),
  name: nonEmpty,
  aliases: z.array(nonEmpty).default([]),
  model: z.enum(PRINTER_MODELS),
  // Optional so an HA-only setup works; direct LAN features gate on these.
  host: optionalString,
  serial: nonEmpty,
  accessCode: optionalString,
  haDeviceId: nonEmpty.default("auto"),
  control: z.enum(CONTROL_MODES).default("auto"),
  defaults: z
    .object({
      bedType: z.enum(BED_TYPES).optional(),
      nozzleDiameter: z.number().positive().max(2).optional(),
    })
    .default({}),
});

export const configSchema = z
  .object({
    homeAssistant: z
      .object({
        url: z.url(),
        token: nonEmpty,
      })
      .optional(),
    printers: z.array(printerSchema).min(1, "configure at least one printer"),
    // KEY=value file loaded before `${VAR}` expansion; its values win over the
    // environment. The web UI stores secrets here. Relative to the config file.
    secretsFile: nonEmpty.optional(),
    direct: z
      .object({
        idleTimeoutSec: z.number().int().positive().default(60),
        persistent: z.boolean().default(false),
      })
      .default({ idleTimeoutSec: 60, persistent: false }),
    slicer: z
      .object({
        enabled: z.boolean().default(false),
        type: z.literal("bambustudio").default("bambustudio"),
        // Binary; auto-detected on macOS (/Applications) and Linux (/opt/bambustudio, PATH).
        path: nonEmpty.optional(),
        // Profile folders; auto-detected next to the binary and in the slicer's data dir.
        profilesDir: nonEmpty.optional(),
        userPresetsDir: nonEmpty.optional(),
        // CLI mode drops inherited settings (start gcode!), so this stays on.
        flattenProfiles: z.literal(true).default(true),
        timeoutSec: z.number().int().positive().max(3600).default(600),
      })
      .default({ enabled: false, type: "bambustudio", flattenProfiles: true, timeoutSec: 600 }),
    workspace: z
      .object({
        // Relative paths resolve against the config file's directory.
        dir: nonEmpty.default("./workspace"),
        templatesDir: nonEmpty.default("./templates"),
        maxFileMB: z.number().positive().default(200),
        // Extra folders the server may READ input files from (e.g. ~/Downloads). Never written to.
        readDirs: z.array(nonEmpty).default([]),
      })
      .default({
        dir: "./workspace",
        templatesDir: "./templates",
        maxFileMB: 200,
        readDirs: [],
      }),
    safety: z
      .object({
        maxNozzleC: z.number().int().min(0).max(350).default(300),
        maxBedC: z.number().int().min(0).max(120).default(110),
        requireConfirm: z.boolean().default(true),
      })
      .default({ maxNozzleC: 300, maxBedC: 110, requireConfirm: true }),
    http: z
      .object({
        host: nonEmpty.default("127.0.0.1"),
        port: z.coerce.number().int().min(0).max(65535).default(3000),
        path: z.string().startsWith("/").default("/mcp"),
        token: optionalString,
        // Browser Origins allowed to call the endpoint. Requests with no Origin
        // header (CLI/desktop clients) are allowed; the bearer token still applies.
        allowedOrigins: z.array(nonEmpty).default([]),
        // Optional Host-header allowlist (DNS-rebinding defence). Empty = not checked.
        allowedHosts: z.array(nonEmpty).default([]),
      })
      .default({
        host: "127.0.0.1",
        port: 3000,
        path: "/mcp",
        allowedOrigins: [],
        allowedHosts: [],
      }),
    // Web UI at /ui on the HTTP transport (status + settings). Same token as MCP.
    ui: z
      .object({
        enabled: z.boolean().default(false),
        // Restart = exit and let the supervisor (pm2, Docker, systemd) start it again.
        allowRestart: z.boolean().default(true),
      })
      .default({ enabled: false, allowRestart: true }),
  })
  .superRefine((cfg, ctx) => {
    // Every id, name and alias must resolve to exactly one printer (case-insensitive).
    const seen = new Map<string, string>();
    cfg.printers.forEach((p, i) => {
      for (const key of new Set([p.id, p.name, ...p.aliases].map((s) => s.toLowerCase()))) {
        if (key === "auto" || key === "all") {
          ctx.addIssue({
            code: "custom",
            path: ["printers", i],
            message: `"${key}" is reserved and can't be used as a printer id, name or alias`,
          });
          continue;
        }
        const owner = seen.get(key);
        if (owner && owner !== p.id) {
          ctx.addIssue({
            code: "custom",
            path: ["printers", i],
            message: `"${key}" is used by both ${owner} and ${p.id}; ids, names and aliases must be unique`,
          });
        }
        seen.set(key, p.id);
      }
    });
  });

export type Config = z.infer<typeof configSchema>;
export type PrinterConfig = Config["printers"][number];
