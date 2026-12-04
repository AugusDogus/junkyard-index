import type { CentralControl, CentralRecord } from "./records.ts";
import { assessCentralRecord, type CentralCanonicalVehicle } from "./vehicle.ts";

export interface ModelListing {
  make: CentralControl;
  model: CentralControl;
  page: { records: readonly CentralRecord[] };
}

function assess({ make, model, page }: ModelListing) {
  const context = { make: make.label, model: model.label, makePath: make.path };

  return page.records.map((record) => assessCentralRecord(record, context));
}

type Appearance = ReturnType<typeof assess>[number];

function groups(rows: readonly Appearance[], key: (row: Appearance) => string | null) {
  const result = new Map<string, Appearance[]>();

  for (const row of rows) {
    const id = key(row);

    if (!id) continue;
    const group = result.get(id);

    if (group) group.push(row);
    else result.set(id, [row]);
  }

  return result;
}

/** The ordinary census checks all claims before emitting any vehicle. Native
 * make/model text and the literal donor destination participate in identity. */
export function centralSnapshot(entries: readonly ModelListing[]) {
  const rows = entries.flatMap(assess);
  const conflicts = new Set<string>();

  for (const [vin, group] of groups(rows, (r) => r.vin)) {
    const identities = new Set(
      group.map(({ record, native }) =>
        JSON.stringify([record[1], native.make, native.model, record[4]]),
      ),
    );

    if (identities.size > 1 || group.some((r) => r.result.status === "incomplete"))
      conflicts.add(vin);
  }

  for (const group of groups(rows, (r) => r.record[4]).values()) {
    const identities = new Set(
      group.map(({ record, vin }) => JSON.stringify([vin ?? record[0], record[1], record[2]])),
    );

    if (identities.size > 1 || group.some((r) => r.result.status === "incomplete")) {
      for (const { vin } of group) if (vin) conflicts.add(vin);
    }
  }

  const accepted = new Map<
    string,
    { vehicle: CentralCanonicalVehicle; stock: Set<string>; photos: Set<string> }
  >();

  const observed = new Set<string>();
  let recordsRejected = 0;
  let duplicateVehicles = 0;

  for (const { result, vin } of rows) {
    if (result.status === "incomplete" || conflicts.has(result.vehicle.vin)) {
      recordsRejected++;

      if (vin) observed.add(vin);
      continue;
    }

    const vehicle = result.vehicle;
    const previous = accepted.get(vehicle.vin);
    const entry = previous ?? { vehicle, stock: new Set<string>(), photos: new Set<string>() };

    if (vehicle.stockNumber !== null) entry.stock.add(vehicle.stockNumber);

    if (vehicle.imageUrl !== null) entry.photos.add(vehicle.imageUrl);

    if (previous) duplicateVehicles++;
    else accepted.set(vehicle.vin, entry);
  }

  const vehicles = Array.from(accepted.values(), ({ vehicle, stock, photos }) => ({
    ...vehicle,
    stockNumber: stock.size === 1 ? ([...stock][0] ?? null) : null,
    imageUrl: photos.size === 1 ? ([...photos][0] ?? null) : null,
  }));

  return {
    vehicles,
    observedVins: [...observed].sort(),
    conflictingVins: [...conflicts].sort(),
    accounting: {
      recordsProcessed: rows.length,
      recordsExcluded: 0,
      recordsRejected,
      duplicateVehicles,
    },
  };
}
