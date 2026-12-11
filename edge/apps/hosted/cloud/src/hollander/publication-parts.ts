import type { runHollanderSource } from "@junkyard-index/crawlers/hollander-source";
import type { CensusPart, CensusYard } from "../publication/contracts.ts";

type Stage = Parameters<Parameters<typeof runHollanderSource>[0]["stageYard"]>[0];

export const hollanderPartBytes = 4 * 1024 * 1024;
const rowsPerPart = 1000;

const jsonBytes = (
  value: CensusPart | CensusPart["vehicles"][number] | CensusPart["observed"][number],
) => Buffer.byteLength(JSON.stringify(value));

export function* hollanderYardParts(batch: Stage, yard: CensusYard, firstOrdinal: number) {
  const rows = Math.max(batch.vehicles.length, batch.observedVins.length);

  let offset = 0,
    ordinal = firstOrdinal;

  while (offset < rows) {
    const yards = offset === 0 ? [yard] : [];
    const vehicles: Stage["vehicles"] = [];
    const observed: { vin: string; locationCode: string }[] = [];

    // Reserve both four-digit counters plus the fixed envelope and yard metadata.
    let bytes = jsonBytes({
      ordinal,
      yards,
      vehicles,
      observed,
      raw: rowsPerPart,
      processed: rowsPerPart,
      rejected: 0,
    });

    const first = offset;

    while (offset < rows && offset - first < rowsPerPart) {
      const vehicle = batch.vehicles[offset];
      const protectedVin = batch.observedVins[offset];
      const next = [];
      let added = 0;

      if (vehicle) {
        // URLs are the only unbounded source fields. Avoid materializing giant
        // JSON strings merely to discover that one listing cannot fit.
        if (
          vehicle.detailsUrl.length + vehicle.partsUrl.length + (vehicle.imageUrl?.length ?? 0) >
          hollanderPartBytes
        )
          throw new Error("A single Hollander listing exceeds the 4 MiB publication part bound.");
        added += jsonBytes(vehicle) + 1;
        next.push({ vin: vehicle.vin, locationCode: yard.code });
      }

      if (protectedVin !== undefined) next.push({ vin: protectedVin, locationCode: yard.code });

      for (const observation of next) added += jsonBytes(observation) + 1;

      if (bytes + added > hollanderPartBytes) break;
      bytes += added;

      if (vehicle) vehicles.push(vehicle);
      observed.push(...next);
      offset++;
    }

    if (offset === first)
      throw new Error(
        "A single Hollander listing and its observations exceed the 4 MiB publication part bound.",
      );

    yield {
      ordinal,
      yards,
      vehicles,
      observed,
      raw: vehicles.length,
      processed: vehicles.length,
      rejected: 0,
    } satisfies CensusPart;
    ordinal++;
  }
}
