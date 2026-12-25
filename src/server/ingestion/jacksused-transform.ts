import { inventoryVinWithCheckDigit } from "./inventory-vin-check-digit";
import type { JacksusedRecord } from "./jacksused-parser";
import { JACKSUSED_MINIMUM, JACKSUSED_YARD } from "./jacksused-yard-metadata";
import { normalizeCanonicalMake } from "./normalization";
import { SourceValidationPolicy } from "./source-validation";
import type { CanonicalVehicle } from "./types";

export type JacksusedCanonicalVehicle = Omit<CanonicalVehicle, "source"> & {
  source: "jacksused";
};

const usable = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 200 ||
    !/[A-Z0-9]/i.test(trimmed) ||
    /^(?:unknown|other|n\/?a|null|none|undefined|not\s+available|[-?]+)$/i.test(
      trimmed,
    )
  ) {
    return null;
  }
  return trimmed;
};

function formatColor(raw: string | null): string | null {
  const value = usable(raw);
  if (!value) return null;
  return value.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

export function jacksusedSnapshot(records: readonly JacksusedRecord[]) {
  const vehicles = new Map<string, JacksusedCanonicalVehicle>();
  const observedVins = new Set<string>();
  const claims = new Map<string, Set<string>>();
  const accounting = {
    recordsProcessed: 0,
    recordsRejected: 0,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  };

  for (const record of records) {
    accounting.recordsProcessed++;
    const rawYear = record.year !== null ? String(record.year) : "";
    const vin =
      record.vin && rawYear
        ? inventoryVinWithCheckDigit(record.vin, rawYear)
        : null;
    const rawMake = usable(record.make);
    const model = usable(record.model);
    if (vin && rawMake && model) {
      const claimSet = claims.get(vin) ?? new Set<string>();
      claimSet.add(
        JSON.stringify([
          rawYear,
          normalizeCanonicalMake(rawMake),
          model.toUpperCase(),
        ]),
      );
      claims.set(vin, claimSet);
    }
  }

  // Deterministic ordering across identical VINs: newest date_received first, then id.
  const ordered = [...records].sort((a, b) => {
    const dateCmp = (b.availableDate ?? "").localeCompare(
      a.availableDate ?? "",
    );
    if (dateCmp !== 0) return dateCmp;
    return b.id.localeCompare(a.id);
  });

  const maxYear = new Date().getUTCFullYear() + 1;

  for (const record of ordered) {
    const rawYear = record.year !== null ? String(record.year) : "";
    const vin =
      record.vin && rawYear
        ? inventoryVinWithCheckDigit(record.vin, rawYear)
        : null;
    const rawMake = usable(record.make);
    const make = rawMake ? normalizeCanonicalMake(rawMake) : "";
    const model = usable(record.model);

    if (
      !vin ||
      /^([A-Z0-9])\1+$/.test(vin) ||
      record.year === null ||
      !Number.isInteger(record.year) ||
      record.year < 1886 ||
      record.year > maxYear ||
      !make ||
      !model ||
      (claims.get(vin)?.size ?? 0) > 1
    ) {
      accounting.recordsRejected++;
      if (vin) observedVins.add(vin);
      continue;
    }

    observedVins.add(vin);
    if (vehicles.has(vin)) {
      accounting.duplicateVehicles++;
      continue;
    }

    // CloudFront media URLs are signed with ~21h expiration (unsigned returns HTTP 403),
    // so imageUrl stays null to avoid serving expired 403 thumbnails on vehicle cards.
    vehicles.set(vin, {
      source: "jacksused",
      vin,
      year: record.year,
      make,
      model,
      sourceMake: rawMake,
      sourceModel: model,
      color: formatColor(record.color),
      stockNumber: usable(record.stockNumber),
      imageUrl: null,
      availableDate: record.availableDate,
      locationCode: JACKSUSED_YARD.code,
      locationName: JACKSUSED_YARD.name,
      locationCity: JACKSUSED_YARD.city,
      state: "Ohio",
      stateAbbr: JACKSUSED_YARD.state,
      lat: JACKSUSED_YARD.lat,
      lng: JACKSUSED_YARD.lng,
      row: usable(record.row),
      section: null,
      space: null,
      detailsUrl: record.url,
      partsUrl: null,
      pricesUrl: null,
      engine: usable(record.engine),
      trim: null,
      transmission: usable(record.transmission),
    });
  }

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observedVins].sort(),
    accounting,
  };
}

export function validateJacksusedSnapshot(
  snapshot: ReturnType<typeof jacksusedSnapshot>,
): void {
  const a = snapshot.accounting;
  if (
    a.recordsProcessed === 0 ||
    snapshot.vehicles.length < JACKSUSED_MINIMUM ||
    a.recordsRejected / a.recordsProcessed >
      SourceValidationPolicy.maximumRejectionRatio ||
    a.duplicateVehicles / a.recordsProcessed >
      SourceValidationPolicy.maximumDuplicateRatio
  ) {
    throw new Error(
      `Jack's Used Auto Parts complete inventory failed its ${JACKSUSED_MINIMUM}-donor floor, 10% rejection or 25% duplicate guard (accepted=${snapshot.vehicles.length}, processed=${a.recordsProcessed}, rejected=${a.recordsRejected}, duplicates=${a.duplicateVehicles})`,
    );
  }
}
