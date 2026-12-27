import { IisSupplierIdentityError } from "./iis-supplier-identity";
import { UrgiisTenant } from "./urgiis-tenant";
import type { CanonicalVehicle } from "./types";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import type { UrgiisControl, UrgiisRecord } from "./urgiis-schema";
import { assessIisRecord, type IisAssessment } from "./iis-record";
import { quarantineIisClaims } from "./iis-quarantine";
import { iisOwnedUrl } from "./urgiis-catalog";
import { normalizeCanonicalMake, normalizeRegion } from "./normalization";
import { SourceValidationPolicy } from "./source-validation";
import { urgiisModelRoute } from "./urgiis-model-route";

export interface UrgiisModelPage {
  make: UrgiisControl;
  model: UrgiisControl;
  records: UrgiisRecord[];
}
/** URG lists some arrivals under another spelling of the parts-catalog make.
 * The December 3, 2026 census had 26 such cards across seven tenants:
 * NISSAN.DATSUN for NISSAN, RAM for DODGE, MINI for BMW and MERCEDES~BENZ for
 * MERCEDES. An arrivals card is its model card's car when both cards are valid
 * alone, claim the same VIN, stock, year and model label, and their donor links
 * differ only in the make segment. The model card is canonical: the arrivals
 * card adopts its identity and destination, so quarantine sees one car and the
 * arrivals card counts as its duplicate, adding only its date and photo. Any
 * other disagreement, or a second matching model card, leaves both cards to
 * the usual quarantine. */
function adoptModelIdentities(
  rows: readonly { kind: "model" | "arrivals"; assessment: IisAssessment }[],
): IisAssessment[] {
  const valid = (a: IisAssessment) =>
    a.reasons.length === 0 &&
    a.vin !== null &&
    a.year !== null &&
    a.nativeIdentity !== null &&
    a.destination !== null &&
    a.record.stock !== null;
  // Donor links are /STYLE/MAKE/MODEL/STOCK/YEAR (checked by assessment).
  const segments = (destination: string | null) => {
    const url = destination === null ? null : URL.parse(destination);
    return url === null
      ? null
      : { origin: url.origin, path: url.pathname.split("/") };
  };
  const sameCarOtherMake = (arrival: IisAssessment, model: IisAssessment) => {
    const a = segments(arrival.destination);
    const m = segments(model.destination);
    return (
      a !== null &&
      m !== null &&
      a.origin === m.origin &&
      a.path.length === m.path.length &&
      a.path.every((part, i) =>
        i === 2 ? part !== m.path[2] : part === m.path[i],
      ) &&
      arrival.vin === model.vin &&
      arrival.year === model.year &&
      arrival.record.stock === model.record.stock &&
      arrival.nativeIdentity?.leaf === model.nativeIdentity?.leaf
    );
  };
  const models = new Map<string, IisAssessment[]>();
  for (const { kind, assessment } of rows)
    if (kind === "model" && assessment.vin !== null && valid(assessment))
      models.set(assessment.vin, [
        ...(models.get(assessment.vin) ?? []),
        assessment,
      ]);
  // Adopting drops the arrival's own link from quarantine's destination
  // groups, so every card claiming that link must claim only this VIN and
  // still meet the model card in its VIN group.
  const claimants = new Map<string, IisAssessment[]>();
  for (const { assessment } of rows)
    for (const destination of assessment.nativeClaims.destinations)
      claimants.set(destination, [
        ...(claimants.get(destination) ?? []),
        assessment,
      ]);
  const ownsLink = (arrival: IisAssessment) =>
    arrival.nativeClaims.destinations.every((destination) =>
      (claimants.get(destination) ?? []).every(
        (other) =>
          other.validVinClaims.length === 1 &&
          other.validVinClaims[0] === arrival.vin,
      ),
    );
  return rows.map(({ kind, assessment }) => {
    if (
      kind !== "arrivals" ||
      assessment.vin === null ||
      !valid(assessment) ||
      !ownsLink(assessment)
    )
      return assessment;
    const matches = (models.get(assessment.vin) ?? []).filter((model) =>
      sameCarOtherMake(assessment, model),
    );
    const [model] = matches;
    if (matches.length !== 1 || model === undefined) return assessment;
    return {
      ...assessment,
      nativeIdentity: model.nativeIdentity,
      nativeClaims: {
        ...assessment.nativeClaims,
        makeModels: model.nativeClaims.makeModels,
        destinations: model.nativeClaims.destinations,
      },
      destination: model.destination,
    };
  });
}
export function urgiisSnapshot(
  pages: readonly UrgiisModelPage[],
  tenant: UrgiisTenant,
  sellers: ReadonlyMap<string, string | null> = new Map(),
  arrivals: readonly UrgiisRecord[] = [],
) {
  const donorModel = (model: UrgiisControl) => ({
    ...model,
    path: urgiisModelRoute(model.path, tenant).donorPath,
  });
  const all = [
    ...pages.flatMap((p) =>
      p.records.map((record) => ({
        record,
        context: {
          kind: "model" as const,
          make: p.make,
          model: donorModel(p.model),
        },
      })),
    ),
    ...arrivals.map((record) => ({
      record,
      context: { kind: "arrivals" as const },
    })),
  ];
  const published = pages.map(({ make, model }) => ({
    make,
    model: donorModel(model),
  }));
  // Explicitly qualified generic part-bin stocks are not donor cars. A real
  // VIN or yard photograph overrides this exclusion and enters normal validation.
  const rows = all.filter(({ record }) => {
    if (
      record.stock !== null &&
      tenant.placeholderStocks.includes(record.stock) &&
      !record.vins.some((v) => v.trim()) &&
      !record.inquiries.some((q) => /\bVIN\b[\s:]*[A-Z0-9]/i.test(q)) &&
      !record.image?.includes("cloudfront.net/")
    )
      return false;
    if (tenant.skipBlankVin && !record.vins.some((v) => v.trim())) return false;
    const code = record.image?.match(
      /^https:\/\/da8h1v3w8q6n5\.cloudfront\.net\/([^/]+)\/images\//,
    )?.[1];
    if (tenant.attribution.kind === "photo")
      return code !== undefined && tenant.photoCodes.includes(code);
    if (code !== undefined && !tenant.photoCodes.includes(code))
      throw new IisSupplierIdentityError(
        `IIS ${tenant.code} contains unexpected supplier photo ${code}; yard attribution must be requalified before emission`,
      );
    return true;
  });
  const assessments = adoptModelIdentities(
    rows.map(({ record, context }) => ({
      kind: context.kind,
      assessment: assessIisRecord(
        record,
        context,
        {
          ownedUrl: (raw) => iisOwnedUrl(raw, tenant),
          pathStyle: tenant.pathStyle,
          requireInquiry: false,
        },
        published,
      ),
    })),
  );
  const { quarantine } = quarantineIisClaims(assessments);
  const accounting: ConnectorChunkAccounting = {
    recordsProcessed: all.length,
    recordsExcluded: all.length - rows.length,
    recordsRejected: 0,
    duplicateVehicles: 0,
  };
  const vehicles = new Map<string, CanonicalVehicle>();
  const observedVins = new Set<string>();
  const modeledVins = new Set<string>();
  const metadata = new Map<
    string,
    {
      stockNumber: Set<string>;
      imageUrl: Set<string>;
      availableDate: Set<string>;
    }
  >();
  assessments.forEach((a, index) => {
    if (
      a.reasons.length ||
      quarantine.has(index) ||
      a.vin === null ||
      a.year === null ||
      a.nativeIdentity === null ||
      a.destination === null
    ) {
      accounting.recordsRejected++;
      for (const vin of a.validVinClaims) observedVins.add(vin);
      return;
    }
    const yard = UrgiisTenant.yardForSeller(
      tenant,
      sellers.get(a.destination) ?? null,
    );
    if (yard === null) {
      accounting.recordsRejected++;
      observedVins.add(a.vin);
      return;
    }
    if (rows[index]?.context.kind === "model") modeledVins.add(a.vin);
    const record = a.record;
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
    const rawDate = record.date;
    const date =
      rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
        ? new Date(rawDate + "T00:00:00Z")
        : null;
    const availableDate =
      date &&
      Number.isFinite(date.getTime()) &&
      date.toISOString().slice(0, 10) === rawDate
        ? rawDate
        : null;
    const region = normalizeRegion(yard.state);
    const vehicle: CanonicalVehicle = {
      source: "urgiis",
      vin: a.vin,
      year: a.year,
      make: normalizeCanonicalMake(a.nativeIdentity.make),
      model: a.nativeIdentity.model,
      stockNumber: record.stock,
      imageUrl,
      availableDate,
      color: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: region.state,
      stateAbbr: region.stateAbbr,
      lat: yard.lat,
      lng: yard.lng,
      detailsUrl: a.destination,
      partsUrl: null,
      pricesUrl: null,
      section: null,
      row: null,
      space: null,
      engine: null,
      trim: null,
      transmission: null,
    };
    const values = metadata.get(a.vin) ?? {
      stockNumber: new Set<string>(),
      imageUrl: new Set<string>(),
      availableDate: new Set<string>(),
    };
    for (const k of ["stockNumber", "imageUrl", "availableDate"] as const)
      if (vehicle[k] !== null) values[k].add(vehicle[k]);
    metadata.set(a.vin, values);
    if (vehicles.has(a.vin)) accounting.duplicateVehicles++;
    else vehicles.set(a.vin, vehicle);
  });
  for (const [vin, vehicle] of vehicles) {
    // Arrivals can precede the parts catalog. Link these donors to the native
    // page that actually displays them, after identity/quarantine checks finish.
    if (!modeledVins.has(vin) && tenant.arrivalsPath)
      vehicle.detailsUrl = tenant.origin + tenant.arrivalsPath;
    const values = metadata.get(vin);
    if (!values) throw new Error("IIS accepted VIN lost metadata");
    for (const k of ["stockNumber", "imageUrl", "availableDate"] as const)
      vehicle[k] = values[k].size === 1 ? ([...values[k]][0] ?? null) : null;
  }
  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observedVins],
    modeledVehicles: modeledVins.size,
    accounting,
  };
}
export function validateUrgiisSnapshot(
  snapshot: ReturnType<typeof urgiisSnapshot>,
  tenant: UrgiisTenant,
  unreadableAdvertised = 0,
) {
  const { accounting: a, vehicles } = snapshot;
  const eligible = a.recordsProcessed - a.recordsExcluded;
  if (tenant.attribution.kind === "seller") {
    for (const yard of UrgiisTenant.yards(tenant)) {
      const minimum = tenant.attribution.minimumByYard[yard.code];
      const accepted = vehicles.filter(
        (v) => v.locationCode === yard.code,
      ).length;
      const effectiveFloor =
        unreadableAdvertised > 0 && minimum !== undefined
          ? Math.max(1, Math.floor(minimum * 0.7))
          : minimum;
      if (
        minimum === undefined ||
        minimum < 1 ||
        accepted + unreadableAdvertised < minimum ||
        (effectiveFloor !== undefined && accepted < effectiveFloor)
      )
        throw new Error(
          `IIS ${yard.code} has ${accepted} donors, below its qualified yard floor ${minimum}; preserve prior inventory`,
        );
    }
  }
  const effectiveTenantFloor =
    unreadableAdvertised > 0
      ? Math.max(1, Math.floor(tenant.minimumInventory * 0.7))
      : tenant.minimumInventory;
  const effectiveDenominator = eligible + unreadableAdvertised;
  if (
    snapshot.modeledVehicles === 0 ||
    vehicles.length + unreadableAdvertised < tenant.minimumInventory ||
    vehicles.length < effectiveTenantFloor ||
    a.recordsRejected >
      effectiveDenominator * SourceValidationPolicy.maximumRejectionRatio ||
    a.duplicateVehicles >
      effectiveDenominator * SourceValidationPolicy.maximumDuplicateRatio ||
    vehicles.length + a.recordsRejected + a.duplicateVehicles !== eligible
  )
    throw new Error(
      `IIS ${tenant.code} failed admission: ${vehicles.length} accepted (minimum ${tenant.minimumInventory}; ${snapshot.modeledVehicles} from model pages), ${a.recordsRejected}/${eligible} rejected, ${a.duplicateVehicles} duplicates. Prior inventory is preserved; inspect saved responses.`,
    );
}
