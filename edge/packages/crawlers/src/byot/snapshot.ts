import { Option, Schema } from "effect";
import { inventoryVin } from "../inventory-vin.ts";
import { hashJson } from "../multi-yard/read.ts";
import { byotRecord, transformByotRecord } from "./record.ts";
import { BYOT_PUBLIC_YARDS, BYOT_YARDS } from "./yard.ts";

const isText = Schema.is(Schema.String);
const isNumber = Schema.is(Schema.Finite);

const claims = Schema.decodeUnknownOption(
  Schema.Struct({
    StockId: Schema.optionalKey(Schema.String),
    VIN: Schema.optionalKey(Schema.Json),
    Year: Schema.optionalKey(Schema.Json),
    images: Schema.optionalKey(Schema.Json),
  }),
);

export const ByotBucket = Schema.Struct({
  query: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  checkedAt: Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  records: Schema.Array(Schema.Json).check(Schema.isMaxLength(4999)),
});

type ByotBucket = typeof ByotBucket.Type;

type ByotRecord = NonNullable<ReturnType<typeof byotRecord>>;

type Vehicle = ReturnType<typeof transformByotRecord>;

const identity = (row: ByotRecord) =>
  hashJson([row.VehicleRno, row.VIN, row.Year, row.Make.toUpperCase(), row.Model.toUpperCase()]);

export function byotSnapshot(
  feeds: readonly (readonly Schema.Json[])[],
  cache: readonly (readonly ByotBucket[])[],
  previousCounts: readonly number[] = [],
) {
  const accounting = {
    recordsProcessed: 0,
    recordsRejected: 0,
    duplicateVehicles: 0,
  };

  const candidates: { vehicle: Vehicle; duplicates: number }[] = [],
    observedVins = new Map<string, string>();

  for (const [yardIndex, yard] of BYOT_YARDS.entries()) {
    const groups = new Map<
      string,
      {
        checkedAt: number;
        photographed: boolean;
        records: ByotRecord[];
        rejected: boolean;
        vins: Set<string>;
        duplicates: number;
      }
    >();

    const batches = [
      { records: feeds[yardIndex] ?? [], checkedAt: Infinity },
      ...(cache[yardIndex] ?? []).slice().sort((a, b) => b.checkedAt - a.checkedAt),
    ];

    for (const batch of batches) {
      const batchStocks = new Set<string>();

      for (const raw of batch.records) {
        const native = Option.getOrUndefined(claims(raw));
        const key = native?.StockId?.trim() || hashJson(raw);
        const existing = groups.get(key);

        const group = existing ?? {
          checkedAt: batch.checkedAt,
          photographed: false,
          records: [],
          rejected: false,
          duplicates: 0,
          vins: new Set<string>(),
        };

        if (Array.isArray(native?.images) && native.images.length) group.photographed = true;
        // The feed owns photographed stock; otherwise use the latest refresh.

        if (existing && existing.checkedAt > batch.checkedAt) continue;
        const record = byotRecord(raw, yard);

        if (isText(native?.VIN) && native.VIN) {
          const vin = inventoryVin(native.VIN, isNumber(native.Year) ? String(native.Year) : "");

          if (vin) group.vins.add(vin);
        }

        if (record) group.records.push(record);
        else group.rejected = true;

        if (batchStocks.has(key)) group.duplicates++;
        batchStocks.add(key);
        groups.set(key, group);
      }
    }

    for (const group of groups.values()) {
      // The complete feed would include a photographed stock if it were still present.
      if (group.checkedAt !== Infinity && group.photographed) continue;
      accounting.recordsProcessed += 1 + group.duplicates;
      const row = group.records.at(-1);

      if (group.rejected || !row || new Set(group.records.map(identity)).size !== 1) {
        accounting.recordsRejected += 1 + group.duplicates;

        for (const vin of group.vins) observedVins.set(vin, yard.code);
      } else
        candidates.push({
          vehicle: transformByotRecord(row, yard),
          duplicates: group.duplicates,
        });
    }
  }

  const byVin = new Map<string, typeof candidates>();

  for (const candidate of candidates)
    byVin.set(candidate.vehicle.vin, [...(byVin.get(candidate.vehicle.vin) ?? []), candidate]);
  const vehicles: Vehicle[] = [];

  for (const [vin, rows] of byVin) {
    const first = rows[0]?.vehicle;

    if (!first) continue;

    if (
      new Set(
        rows.map(({ vehicle: row }) => hashJson([row.year, row.make, row.model, row.locationCode])),
      ).size > 1
    ) {
      accounting.recordsRejected += rows.reduce((total, row) => total + 1 + row.duplicates, 0);
      observedVins.set(vin, first.locationCode);
    } else {
      vehicles.push(first);
      accounting.duplicateVehicles +=
        rows.length - 1 + rows.reduce((total, row) => total + row.duplicates, 0);
    }
  }

  const yardCounts = BYOT_YARDS.map(
    (yard) => vehicles.filter((vehicle) => vehicle.locationCode === yard.code).length,
  );

  const errors: string[] = [];

  for (const [index, yard] of BYOT_YARDS.entries()) {
    const count = yardCounts[index] ?? 0,
      previous = previousCounts[index];

    if (count < yard.minimumInventory)
      errors.push(
        `${yard.code} inventory ${count} is below qualified floor ${yard.minimumInventory}`,
      );

    if (previous !== undefined && count < previous * 0.5)
      errors.push(
        `${yard.code} inventory ${count} fell below 50% of its previous published count ${previous}`,
      );
  }

  const total = accounting.recordsProcessed;

  if (total !== vehicles.length + accounting.recordsRejected + accounting.duplicateVehicles)
    errors.push("native union accounting does not reconcile");

  if (!total || accounting.recordsRejected / total > 0.1)
    errors.push(`required rejection ${accounting.recordsRejected}/${total} exceeds 10%`);

  if (total && accounting.duplicateVehicles / total > 0.25)
    errors.push(`duplicates ${accounting.duplicateVehicles}/${total} exceed 25%`);

  if (errors.length) throw Error("BYOT native union failed. " + errors.join(". "));

  return {
    vehicles,
    observedVins: [...observedVins.keys()].sort(),
    observedYards: [...observedVins].map(([vin, locationCode]) => ({ vin, locationCode })),
    yardCounts,
    accounting: {
      raw: accounting.recordsProcessed,
      excluded: 0,
      rejected: accounting.recordsRejected,
      duplicates: accounting.duplicateVehicles,
    },
    yards: BYOT_PUBLIC_YARDS,
  };
}
