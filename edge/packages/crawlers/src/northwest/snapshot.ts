import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { quarantineIisClaims } from "../urgiis/quarantine.ts";
import {
  assessNorthwestRecord,
  type NorthwestNativeIdentity,
  type NorthwestRecord,
} from "./record.ts";
import { NORTHWEST_MINIMUM_INVENTORY, NORTHWEST_YARD } from "./yard.ts";

const optionalFields = [
  ["stockNumber", "stockNumbers"],
  ["imageUrl", "imageUrls"],
  ["availableDate", "availableDates"],
  ["color", "colors"],
  ["section", "sections"],
  ["row", "rows"],
  ["space", "spaces"],
] as const;

type OptionalField = (typeof optionalFields)[number][0];

function optionalValue(field: OptionalField, raw: string, source: string): string | null {
  const value = raw.trim();

  if (
    !value ||
    value.length > 2000 ||
    [...value].some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    /^(?:unknown|n\/?a|none|null|undefined|[-?]+)$/i.test(value)
  )
    return null;

  if (field === "imageUrl") {
    const url = URL.parse(value, source);

    return url &&
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /\.(?:jpe?g|png|webp)$/i.test(url.pathname)
      ? url.href
      : null;
  }

  if (field === "availableDate") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const time = Date.parse(value + "T00:00:00Z");

    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
      ? value
      : null;
  }

  return value.length <= 100 ? value : null;
}

function photo(value: string | null) {
  const url = value === null ? null : URL.parse(value);

  return url &&
    url.host === "da8h1v3w8q6n5.cloudfront.net" &&
    /^\/ak01\/images\/[^/]+\/[^/]+\.jpe?g$/i.test(url.pathname) &&
    !/(?:placeholder|no[-_ ]?(?:image|photo)|coming[-_ ]?soon|logo)/i.test(url.pathname)
    ? url.href
    : null;
}

function vehicle(identity: NorthwestNativeIdentity, records: readonly NorthwestRecord[]) {
  const fields: Record<OptionalField, string | null> = {
    stockNumber: null,
    imageUrl: null,
    availableDate: null,
    color: null,
    section: null,
    row: null,
    space: null,
  };

  for (const [field, key] of optionalFields) {
    const claims = new Set(
      records.flatMap((record) =>
        record[key]
          .filter((raw) => raw.trim())
          .map((raw) =>
            field === "imageUrl" ? (optionalValue(field, raw, record.sourceUrl) ?? raw) : raw,
          ),
      ),
    );

    const [claim] = claims;
    const [record] = records;

    if (claims.size === 1 && claim && record)
      fields[field] = optionalValue(field, claim, record.sourceUrl);
  }

  fields.imageUrl = photo(fields.imageUrl);

  return {
    source: NORTHWEST_YARD.source,
    vin: identity.vin,
    year: identity.year,
    make: normalizeCanonicalMake(identity.make),
    model: identity.model,
    ...fields,
    locationCode: NORTHWEST_YARD.code,
    locationName: NORTHWEST_YARD.name,
    locationCity: NORTHWEST_YARD.city,
    state: "Alaska",
    stateAbbr: NORTHWEST_YARD.state,
    lat: NORTHWEST_YARD.lat,
    lng: NORTHWEST_YARD.lng,
    detailsUrl: identity.destination,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}

export function northwestSnapshot(records: readonly NorthwestRecord[]) {
  if (new Set(records.map((record) => record.occurrenceId)).size !== records.length)
    throw new Error("Northwest repeated a native occurrence ID");

  const assessments = records.map(assessNorthwestRecord);

  const quarantine = quarantineIisClaims(
    assessments.map((row) => ({
      ...row,
      nativeClaims: {
        ...row.nativeClaims,
        destinations: [...new Set(row.nativeClaims.destinations.filter((value) => value.trim()))],
      },
    })),
  );

  const observedVins = [...new Set(assessments.flatMap((row) => row.validVinClaims))].sort();

  const donors = new Map<
    string,
    { identity: NorthwestNativeIdentity; records: NorthwestRecord[] }
  >();

  let recordsRejected = 0;
  let duplicateVehicles = 0;

  for (const [index, row] of assessments.entries()) {
    if (row.status !== "required-pass" || quarantine.has(index)) {
      recordsRejected++;
      continue;
    }

    const before = donors.get(row.identity.vin);

    if (before) {
      duplicateVehicles++;
      before.records.push(row.record);
    } else donors.set(row.identity.vin, { identity: row.identity, records: [row.record] });
  }

  const recordsProcessed = records.length;

  if (
    donors.size < NORTHWEST_MINIMUM_INVENTORY ||
    recordsRejected > recordsProcessed * 0.1 ||
    duplicateVehicles > recordsProcessed * 0.25 ||
    donors.size + recordsRejected + duplicateVehicles !== recordsProcessed
  )
    throw new Error(
      "Northwest donor floors or occurrence accounting failed. Preserve prior inventory.",
    );

  return {
    vehicles: [...donors.values()].map(({ identity, records }) => vehicle(identity, records)),
    observedVins,
    accounting: { recordsProcessed, recordsRejected, duplicateVehicles },
  };
}
