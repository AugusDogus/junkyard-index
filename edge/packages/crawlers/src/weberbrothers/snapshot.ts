import type { WeberbrothersRecord } from "./page.ts";
import { transformWeberbrothersRecord, weberbrothersRecordVins } from "./vehicle.ts";

type WeberbrothersCanonicalVehicle = Extract<
  ReturnType<typeof transformWeberbrothersRecord>,
  { status: "available" }
>["vehicle"];

export function weberbrothersEvidence(record: WeberbrothersRecord) {
  const assessed = transformWeberbrothersRecord(record);

  return {
    heading: record.heading.toUpperCase(),
    stock: record.stock.toUpperCase(),
    vins: weberbrothersRecordVins(record),
    vehicle: assessed.status === "available" ? assessed.vehicle : null,
  };
}

export type WeberbrothersEvidence = ReturnType<typeof weberbrothersEvidence>;

function keys(record: WeberbrothersEvidence) {
  const vins = record.vins.map((vin) => "vin:" + vin);

  if (record.stock) vins.push("stock:" + record.stock);

  return vins;
}

export function inspectWeberbrothersSnapshot(records: readonly WeberbrothersEvidence[]) {
  const groups = new Map<string, Set<number>>();
  records.forEach((record, index) => {
    for (const key of keys(record)) {
      const group = groups.get(key) ?? new Set<number>();
      group.add(index);
      groups.set(key, group);
    }
  });
  const quarantine = new Set<number>();

  for (const indices of groups.values()) {
    const headings = new Set<string>(),
      vins = new Set<string>();

    for (const index of indices) {
      const record = records[index];

      if (!record) throw new Error("Weber conflict group lost its native record");
      headings.add(record.heading);

      for (const vin of record.vins) vins.add(vin);
    }

    if (headings.size > 1 || vins.size > 1) {
      for (const index of indices) quarantine.add(index);
    }
  }

  // A conflicting VIN/stock contaminates all connected appearances.
  const pending = [...quarantine],
    visited = new Set<string>();

  for (let position = 0; position < pending.length; position++) {
    const index = pending[position];
    const record = index === undefined ? undefined : records[index];

    if (!record) throw new Error("Weber quarantine lost its native record");

    for (const key of keys(record)) {
      if (visited.has(key)) continue;
      visited.add(key);

      for (const member of groups.get(key) ?? [])
        if (!quarantine.has(member)) {
          quarantine.add(member);
          pending.push(member);
        }
    }
  }

  const vehicles = new Map<string, WeberbrothersCanonicalVehicle>();
  const observedVins = new Set<string>();

  const accounting = {
    recordsProcessed: records.length,
    recordsRejected: 0,
    duplicateVehicles: 0,
  };

  const metadata = new Map<
    string,
    Map<"color" | "stockNumber" | "imageUrl" | "availableDate", Set<string>>
  >();

  records.forEach((record, index) => {
    if (!record.vehicle || quarantine.has(index)) {
      accounting.recordsRejected++;

      for (const vin of record.vins) observedVins.add(vin);

      return;
    }

    const vehicle = { ...record.vehicle };

    if (vehicles.has(vehicle.vin)) accounting.duplicateVehicles++;
    else vehicles.set(vehicle.vin, vehicle);

    const fields =
      metadata.get(vehicle.vin) ??
      new Map<"color" | "stockNumber" | "imageUrl" | "availableDate", Set<string>>();

    for (const key of ["color", "stockNumber", "imageUrl", "availableDate"] as const) {
      const values = fields.get(key) ?? new Set<string>();

      if (vehicle[key] !== null) values.add(vehicle[key]);
      fields.set(key, values);
    }

    metadata.set(vehicle.vin, fields);
  });

  for (const vehicle of vehicles.values()) {
    const fields = metadata.get(vehicle.vin);

    for (const key of ["color", "stockNumber", "imageUrl", "availableDate"] as const) {
      const values = fields?.get(key);
      vehicle[key] = values?.size === 1 ? ([...values][0] ?? null) : null;
    }
  }

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observedVins].sort(),
    accounting,
  };
}
