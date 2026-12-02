import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { visibleText } from "../inventory-html.ts";
import { caltonOwnedUrl } from "./html.ts";
import { assessCaltonRecord, type CaltonCandidate, type CaltonRecord } from "./record.ts";
import { CALTON_YARD } from "./yard.ts";

function vehicle(candidate: CaltonCandidate) {
  return {
    source: CALTON_YARD.source,
    vin: candidate.vin,
    year: candidate.year,
    make: normalizeCanonicalMake(candidate.make),
    model: candidate.model,
    stockNumber: candidate.stockNumber,
    imageUrl: candidate.imageUrl,
    availableDate: candidate.availableDate,
    color: null,
    row: null,
    locationCode: CALTON_YARD.code,
    locationName: CALTON_YARD.name,
    locationCity: CALTON_YARD.city,
    state: "Maryland",
    stateAbbr: CALTON_YARD.state,
    lat: CALTON_YARD.lat,
    lng: CALTON_YARD.lng,
    detailsUrl: candidate.detailsUrl,
    partsUrl: null,
    pricesUrl: null,
    section: null,
    space: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}

type Conflict = {
  domain: "vin" | "destination";
  value: string;
  recordIndices: number[];
};

type Groups = Map<string, Set<number>>;

function add(groups: Groups, value: string, index: number) {
  const group = groups.get(value) ?? new Set<number>();
  group.add(index);
  groups.set(value, group);
}

// Discard parsed page evidence after producing compact whole-census claims.
export function caltonObservation(
  record: CaltonRecord,
  makes: readonly string[],
  latestModelYear: number,
) {
  return {
    assessment: assessCaltonRecord(record, makes, latestModelYear),
    claims: {
      years: record.years,
      titles: record.titles,
      vins: record.vins.map((vin) => vin.trim().toUpperCase()),
      destinations: record.destinations.flatMap(({ literal }) => {
        const url =
          literal === null ? null : caltonOwnedUrl(visibleText(literal), record.sourceUrl);

        return url ? [url.href] : [];
      }),
    },
  };
}

/** Compare the whole native union before display normalization or deduplication.
 * A contradictory appearance contaminates every connected VIN/destination. */
export function caltonSnapshot(rows: readonly ReturnType<typeof caltonObservation>[]) {
  const vins: Groups = new Map(),
    destinations: Groups = new Map();

  const quarantine = new Set<number>();
  rows.forEach(({ assessment, claims }, index) => {
    for (const vin of assessment.validVinClaims) add(vins, vin, index);

    for (const destination of claims.destinations) add(destinations, destination, index);

    if (assessment.reasons.some((reason) => reason.includes("conflict"))) quarantine.add(index);
  });
  const conflicts: Conflict[] = [];

  for (const [domain, groups] of [
    ["vin", vins],
    ["destination", destinations],
  ] as const) {
    for (const [value, indices] of groups) {
      const claims = {
        years: new Set<string>(),
        titles: new Set<string>(),
        vins: new Set<string>(),
        destinations: new Set<string>(),
      };

      for (const index of indices) {
        const row = rows[index];

        if (!row) throw new Error("Calton native conflict group lost its assessed appearance");

        for (const key of ["years", "titles", "vins", "destinations"] as const)
          for (const claim of row.claims[key]) if (claim.trim()) claims[key].add(claim.trim());
      }

      if (Object.values(claims).some((values) => values.size > 1)) {
        conflicts.push({ domain, value, recordIndices: [...indices] });

        for (const index of indices) quarantine.add(index);
      }
    }
  }

  const pending = [...quarantine];

  const visitedVins = new Set<string>(),
    visitedDestinations = new Set<string>();

  for (let position = 0; position < pending.length; position++) {
    const index = pending[position];
    const row = index === undefined ? undefined : rows[index];

    if (!row) throw new Error("Calton native quarantine lost its assessed appearance");

    for (const [values, groups, visited] of [
      [row.assessment.validVinClaims, vins, visitedVins],
      [row.claims.destinations, destinations, visitedDestinations],
    ] as const) {
      for (const value of values) {
        if (visited.has(value)) continue;
        visited.add(value);

        for (const member of groups.get(value) ?? []) {
          if (quarantine.has(member)) continue;
          quarantine.add(member);
          pending.push(member);
        }
      }
    }
  }

  const vehicles = new Map<string, ReturnType<typeof vehicle>>();
  const observed = new Set<string>();
  const optionalKeys = ["stockNumber", "imageUrl", "availableDate"] as const;
  const metadata = new Map<string, Record<(typeof optionalKeys)[number], Set<string>>>();

  const accounting = {
    recordsProcessed: rows.length,
    recordsRejected: 0,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  };

  rows.forEach(({ assessment }, index) => {
    if (assessment.status !== "required-pass" || quarantine.has(index)) {
      accounting.recordsRejected++;

      for (const vin of assessment.validVinClaims) observed.add(vin);

      return;
    }

    const candidate = vehicle(assessment.candidate);

    const values = metadata.get(candidate.vin) ?? {
      stockNumber: new Set<string>(),
      imageUrl: new Set<string>(),
      availableDate: new Set<string>(),
    };

    for (const key of optionalKeys) if (candidate[key] !== null) values[key].add(candidate[key]);
    metadata.set(candidate.vin, values);

    if (vehicles.has(candidate.vin)) accounting.duplicateVehicles++;
    else vehicles.set(candidate.vin, candidate);
  });

  for (const [vin, vehicle] of vehicles) {
    const values = metadata.get(vin);

    if (!values) throw new Error("Calton accepted VIN lost its optional metadata group");

    for (const key of optionalKeys)
      vehicle[key] = values[key].size === 1 ? ([...values[key]][0] ?? null) : null;
  }

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observed].sort(),
    accounting,
    conflicts,
    quarantinedRecordIndices: [...quarantine].sort((left, right) => left - right),
  };
}
