import { inventoryVin } from "../inventory-vin.ts";
import type { SandwInventory } from "./report.ts";
import { optionalText, transformSandwRecord, type SandwVehicle } from "./vehicle.ts";
import { SANDW_MINIMUM_UNIQUE_INVENTORY } from "./yard.ts";

export const optionalKeys = ["color", "stockNumber", "imageUrl", "availableDate", "row"] as const;

export function sandwSnapshot(report: SandwInventory) {
  const accounting = {
    recordsProcessed: report.vehicles.length,
    recordsRejected: 0,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  };

  const vehicles = new Map<string, SandwVehicle>();

  const observed = new Set<string>(),
    identities = new Map<string, string>();

  const stocks = new Map<string, Set<string>>();
  const metadata = new Map<string, Record<(typeof optionalKeys)[number], Set<string>>>();

  for (const record of report.vehicles) {
    const vin = inventoryVin(record.vin ?? "", String(record.year ?? ""));
    const stock = optionalText(record.stockNumber);

    if (vin) {
      // Compare native YMM before display normalization. Even incomplete rows
      // must not let a conflicting copy of a supplied identity be emitted.
      const identity = JSON.stringify([record.year, record.make, record.model]);
      const previous = identities.get(vin);

      if (previous !== undefined && previous !== identity)
        throw new Error("S&W repeated VIN has conflicting native YMM; no inventory was emitted");
      identities.set(vin, identity);

      if (stock) {
        const claims = stocks.get(stock) ?? new Set<string>();
        claims.add(vin);
        stocks.set(stock, claims);

        if (claims.size > 1)
          throw new Error(
            "S&W native stock control is bound to multiple VINs; no inventory was emitted",
          );
      }
    }

    const result = transformSandwRecord(record);

    if (result.status === "rejected") {
      accounting.recordsRejected++;

      for (const value of result.observedVins) observed.add(value);
      continue;
    }

    const vehicle = result.vehicle;

    const values = metadata.get(vehicle.vin) ?? {
      color: new Set<string>(),
      stockNumber: new Set<string>(),
      imageUrl: new Set<string>(),
      availableDate: new Set<string>(),
      row: new Set<string>(),
    };

    for (const key of optionalKeys) if (vehicle[key] !== null) values[key].add(vehicle[key]);
    metadata.set(vehicle.vin, values);

    if (vehicles.has(vehicle.vin)) accounting.duplicateVehicles++;
    else vehicles.set(vehicle.vin, vehicle);
  }

  for (const [vin, vehicle] of vehicles) {
    const values = metadata.get(vin);

    if (!values) throw new Error("S&W accepted donor lost optional metadata accounting");

    for (const key of optionalKeys)
      vehicle[key] = values[key].size === 1 ? ([...values[key]][0] ?? null) : null;
  }

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observed],
    accounting,
  };
}

export function validateSandwSnapshot(
  snapshot: ReturnType<typeof sandwSnapshot>,
  previous: number | null,
): void {
  const { accounting: a, vehicles } = snapshot;

  if (
    a.recordsProcessed !== vehicles.length + a.recordsRejected + a.duplicateVehicles ||
    vehicles.length < SANDW_MINIMUM_UNIQUE_INVENTORY ||
    a.recordsRejected / a.recordsProcessed > 0.1 ||
    a.duplicateVehicles / a.recordsProcessed > 0.25 ||
    (previous !== null && vehicles.length < previous * 0.5)
  )
    throw new Error(
      "S&W complete census failed reconciliation, the 208-donor floor, 10% rejection, 25% duplicate or 50% previous-count guard; prior inventory is preserved",
    );
}
