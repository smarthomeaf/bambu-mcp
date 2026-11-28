import type { PrinterConfig } from "../config/schema.js";

/**
 * Map ha-bambulab devices/entities to configured printers.
 *
 * Entity ids are user-renamable and already differ between the owner's two printers
 * (e.g. `..._enclosure_door` vs `..._door`), so we key on registry unique_ids:
 *   printer entities: `<serial>_<key>`                         e.g. `<serial>_bed_temp`
 *   AMS entities:     `<MODEL>_<serial>_AMS_<amsSerial>_<key>` e.g. `..._tray_1`, `..._humidity`
 * See docs/SPEC.md §8.
 */

export const HA_PLATFORM = "bambu_lab";

export type HaDevice = {
  id: string;
  identifiers: [string, string][];
  manufacturer?: string | null;
  model?: string | null;
  name?: string | null;
  name_by_user?: string | null;
  sw_version?: string | null;
  via_device_id?: string | null;
  disabled_by?: string | null;
};

export type HaEntityEntry = {
  entity_id: string;
  unique_id: string;
  platform: string;
  device_id?: string | null;
  translation_key?: string | null;
  disabled_by?: string | null;
};

export type AmsEntityMap = {
  unit: number; // 1-based, from the device name suffix `_AMS_<n>`
  model: string | null;
  deviceId: string;
  entities: Record<string, string>; // key -> entity_id (humidity, humidity_index, temperature, drying, ...)
  trays: Record<number, string>; // slot (1-4) -> entity_id
};

export type PrinterEntityMap = {
  printerId: string;
  deviceId: string;
  model: string | null;
  firmware: string | null;
  entities: Record<string, string>; // key -> entity_id
  ams: AmsEntityMap[];
  externalSpool: string | null;
};

export type DiscoveryResult = {
  maps: Map<string, PrinterEntityMap>;
  /** Configured printers with no matching HA device, with the reason. */
  unmatched: { printerId: string; reason: string }[];
};

export function discoverPrinters(
  printers: readonly PrinterConfig[],
  devices: readonly HaDevice[],
  entities: readonly HaEntityEntry[],
): DiscoveryResult {
  const bambuDevices = devices.filter(
    (d) => !d.disabled_by && d.identifiers.some(([domain]) => domain === HA_PLATFORM),
  );
  const byVia = new Map<string, HaDevice[]>();
  for (const d of bambuDevices) {
    if (d.via_device_id) byVia.set(d.via_device_id, [...(byVia.get(d.via_device_id) ?? []), d]);
  }
  const entitiesByDevice = new Map<string, HaEntityEntry[]>();
  for (const e of entities) {
    if (e.platform !== HA_PLATFORM || e.disabled_by || !e.device_id) continue;
    entitiesByDevice.set(e.device_id, [...(entitiesByDevice.get(e.device_id) ?? []), e]);
  }

  const maps = new Map<string, PrinterEntityMap>();
  const unmatched: DiscoveryResult["unmatched"] = [];

  for (const p of printers) {
    const device =
      p.haDeviceId !== "auto"
        ? bambuDevices.find((d) => d.id === p.haDeviceId)
        : bambuDevices.find(
            (d) =>
              !d.via_device_id &&
              d.identifiers.some(([dom, id]) => dom === HA_PLATFORM && id === p.serial),
          );
    if (!device) {
      unmatched.push({
        printerId: p.id,
        reason:
          p.haDeviceId !== "auto"
            ? `No ha-bambulab device with id ${p.haDeviceId}`
            : "No ha-bambulab printer device has this printer's serial. Check `serial` in the config.",
      });
      continue;
    }

    const entitiesMap: Record<string, string> = {};
    const prefix = `${p.serial}_`;
    for (const e of entitiesByDevice.get(device.id) ?? []) {
      const key = e.unique_id.startsWith(prefix)
        ? e.unique_id.slice(prefix.length)
        : e.translation_key;
      if (!key) continue;
      // camera exists as both camera.* and switch.* with the same unique_id suffix
      const domain = e.entity_id.split(".")[0];
      const k = key === "camera" && domain === "switch" ? "camera_enabled" : key;
      entitiesMap[k] = e.entity_id;
    }

    const ams: AmsEntityMap[] = [];
    let externalSpool: string | null = null;
    for (const child of byVia.get(device.id) ?? []) {
      const childEntities = entitiesByDevice.get(child.id) ?? [];
      if (/external spool/i.test(child.model ?? "")) {
        externalSpool =
          childEntities.find((e) => e.entity_id.startsWith("sensor."))?.entity_id ?? null;
        continue;
      }
      if (!/\bAMS\b/i.test(child.model ?? "")) continue;
      const unit = Number(/_AMS_(\d+)$/.exec(child.name ?? "")?.[1] ?? ams.length + 1);
      const amsEntities: Record<string, string> = {};
      const trays: Record<number, string> = {};
      for (const e of childEntities) {
        const key = /_AMS_[^_]+_(.+)$/.exec(e.unique_id)?.[1] ?? e.translation_key;
        if (!key) continue;
        const tray = /^tray_(\d)$/.exec(key);
        if (tray) trays[Number(tray[1])] = e.entity_id;
        else amsEntities[key] = e.entity_id;
      }
      ams.push({
        unit,
        model: child.model ?? null,
        deviceId: child.id,
        entities: amsEntities,
        trays,
      });
    }
    ams.sort((a, b) => a.unit - b.unit);

    maps.set(p.id, {
      printerId: p.id,
      deviceId: device.id,
      model: device.model ?? null,
      firmware: device.sw_version ?? null,
      entities: entitiesMap,
      ams,
      externalSpool,
    });
  }
  return { maps, unmatched };
}

/** Every entity id we read, for a filtered HA state subscription. */
export function watchedEntityIds(maps: Iterable<PrinterEntityMap>): string[] {
  const ids = new Set<string>();
  for (const m of maps) {
    Object.values(m.entities).forEach((id) => ids.add(id));
    for (const a of m.ams) {
      Object.values(a.entities).forEach((id) => ids.add(id));
      Object.values(a.trays).forEach((id) => ids.add(id));
    }
    if (m.externalSpool) ids.add(m.externalSpool);
  }
  return [...ids].sort();
}
