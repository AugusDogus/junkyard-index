import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { Effect, Schema } from "effect";
import { adoptModelIdentities } from "./arrival-identity.ts";
import { quarantineIisClaims } from "./quarantine.ts";
import {
  assessRecord,
  type UrgiisRecord,
  type UrgiisModelPage,
  type UrgiisContext,
} from "./record.ts";
import { urgiisModelRoute, type UrgiisTenant } from "./tenant.ts";

class UrgiisSnapshotRejected extends Schema.TaggedError<UrgiisSnapshotRejected>()(
  "UrgiisSnapshotRejected",
  { yard: Schema.String, message: Schema.String },
) {}

function metadata(record: UrgiisRecord) {
  const image = record.image === null ? null : URL.parse(record.image);

  const imageUrl =
    image &&
    image.origin === "https://da8h1v3w8q6n5.cloudfront.net" &&
    !image.search &&
    !image.hash &&
    !image.username &&
    !image.password &&
    /\.(?:jpe?g|png|webp)$/i.test(image.pathname)
      ? image.href
      : null;

  const raw = record.date;
  const date = raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(raw + "T00:00:00Z") : null;

  const availableDate =
    date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === raw ? raw : null;

  return { stockNumber: record.stock, imageUrl, availableDate };
}

function vehicle(
  tenant: UrgiisTenant,
  vin: string,
  year: number,
  make: string,
  model: string,
  destination: string,
  record: UrgiisRecord,
) {
  const { yard } = tenant;

  return {
    source: yard.source,
    vin,
    year,
    make: normalizeCanonicalMake(make),
    model,
    ...metadata(record),
    color: null,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: tenant.stateName,
    stateAbbr: yard.state,
    lat: yard.lat,
    lng: yard.lng,
    detailsUrl: destination,
    partsUrl: null,
    pricesUrl: null,
    section: null,
    row: null,
    space: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}

export const urgiisSnapshot = Effect.fnUntraced(function* (
  tenant: UrgiisTenant,
  pages: readonly UrgiisModelPage[],
  arrivals: readonly UrgiisRecord[],
  previousAcceptedCount: number | null,
) {
  const reject = (message: string) => new UrgiisSnapshotRejected({ yard: tenant.code, message });

  if (
    previousAcceptedCount !== null &&
    (!Number.isSafeInteger(previousAcceptedCount) || previousAcceptedCount < 0)
  )
    return yield* reject("Invalid previous accepted count; verify the yard baseline.");

  const modelsByPath = new Map<string, Pick<UrgiisModelPage, "make" | "model">>();
  const makeLabels = new Set<string>();

  const all = pages.flatMap(({ make, model, records }) => {
    const { donorPath } = urgiisModelRoute(model.path, tenant);
    const context = { kind: "model" as const, make, model: { ...model, path: donorPath } };
    const key = donorPath.replace(/\/$/, "");

    if (!modelsByPath.has(key)) modelsByPath.set(key, context);
    makeLabels.add(make.label);

    return records.map((record) => ({ record, context }));
  });

  const arrivalsContext: UrgiisContext = {
    kind: "arrivals",
    modelsByPath,
    makeLabels: [...makeLabels].sort((a, b) => b.length - a.length),
  };

  const rows = [...all, ...arrivals.map((record) => ({ record, context: arrivalsContext }))];
  const originals = [];
  const modeled = new Set<number>();
  const bins = new Set<string>(tenant.placeholderStocks);

  for (const { record, context } of rows) {
    if (
      record.stock !== null &&
      bins.has(record.stock) &&
      !record.vins.some((v) => v.trim()) &&
      !record.inquiries.some((q) => /\bVIN\b[\s:]*[A-Z0-9]/i.test(q)) &&
      !record.image?.includes("cloudfront.net/")
    )
      continue;

    const code = record.image?.match(
      /^https:\/\/da8h1v3w8q6n5\.cloudfront\.net\/([^/]+)\/images\//,
    )?.[1];

    if (code !== undefined && !tenant.photoCodes.some((value) => value === code))
      return yield* reject(
        "Unexpected supplier photo " + code + "; verify ownership before publishing.",
      );

    if (context.kind === "model") modeled.add(originals.length);
    originals.push(assessRecord(record, context, tenant));
  }

  const assessments = adoptModelIdentities(originals, modeled);
  const quarantined = quarantineIisClaims(assessments);

  const accounting = {
    recordsProcessed: rows.length,
    recordsExcluded: rows.length - assessments.length,
    recordsRejected: 0,
    duplicateVehicles: 0,
  };

  const vehicles = new Map<string, ReturnType<typeof vehicle>>();
  const observedVins = new Set<string>();
  const modeledVins = new Set<string>();

  const metadataByVin = new Map<
    string,
    { stockNumber: Set<string>; imageUrl: Set<string>; availableDate: Set<string> }
  >();

  for (const [i, a] of assessments.entries()) {
    if (
      a.reasons.length ||
      quarantined.has(i) ||
      a.vin === null ||
      a.year === null ||
      a.nativeIdentity === null ||
      a.destination === null
    ) {
      accounting.recordsRejected++;

      for (const claim of a.validVinClaims) observedVins.add(claim);
      continue;
    }

    if (modeled.has(i)) modeledVins.add(a.vin);

    const donor = vehicle(
      tenant,
      a.vin,
      a.year,
      a.nativeIdentity.make,
      a.nativeIdentity.model,
      a.destination,
      a.record,
    );

    const values = metadataByVin.get(a.vin) ?? {
      stockNumber: new Set<string>(),
      imageUrl: new Set<string>(),
      availableDate: new Set<string>(),
    };

    for (const key of ["stockNumber", "imageUrl", "availableDate"] as const) {
      const value = donor[key];

      if (value !== null) values[key].add(value);
    }

    metadataByVin.set(a.vin, values);

    if (vehicles.has(a.vin)) accounting.duplicateVehicles++;
    else vehicles.set(a.vin, donor);
  }

  for (const [vin, donor] of vehicles) {
    if (!modeledVins.has(vin)) donor.detailsUrl = tenant.origin + tenant.arrivalsPath;
    const values = metadataByVin.get(vin);

    if (!values) throw new Error("Missing URG IIS metadata for accepted VIN.");

    for (const key of ["stockNumber", "imageUrl", "availableDate"] as const)
      donor[key] = values[key].size === 1 ? ([...values[key]][0] ?? null) : null;
  }

  const eligible = assessments.length;

  if (
    !modeledVins.size ||
    vehicles.size < tenant.minimumInventory ||
    accounting.recordsRejected > eligible * 0.1 ||
    accounting.duplicateVehicles > eligible * 0.25 ||
    vehicles.size + accounting.duplicateVehicles + accounting.recordsRejected !== eligible
  )
    return yield* reject(
      `Failed yard acceptance with ${vehicles.size} vehicles (floor ${tenant.minimumInventory}), ${modeledVins.size} modeled, ${accounting.recordsRejected}/${eligible} rejected and ${accounting.duplicateVehicles} duplicates.`,
    );

  if (previousAcceptedCount !== null && vehicles.size < previousAcceptedCount * 0.5)
    return yield* reject(
      `Yard inventory fell from ${previousAcceptedCount} to ${vehicles.size}; verify the census before cleanup.`,
    );

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observedVins],
    modeledVehicles: modeledVins.size,
    accounting,
    yard: tenant.yard,
  };
});
