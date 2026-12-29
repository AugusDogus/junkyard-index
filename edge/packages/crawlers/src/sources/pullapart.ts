import * as Engine from "../engine/public.ts";

const PULLAPART_WEB = "https://www.pullapart.com";
const UPULLANDPAY_WEB = "https://www.upullandpay.com";
const PULLAPART_INVENTORY_BASE = "https://inventoryservice.pullapart.com";
const PULLAPART_EXTERNAL_INTERCHANGE_BASE = "https://externalinterchangeservice.pullapart.com";
const PULLAPART_IMAGE_BASE = "https://imageservice.pullapart.com";
const ZIPPOPOTAM_BASE = "https://api.zippopotam.us";

const ENRICHMENT_REFRESH_DAYS = 7;
const ENRICHMENT_HOST_FAILURE_LIMIT = 5;
const MS_PER_DAY = 86_400_000;
const ERROR_RETRIEVING_IMAGE = "Error retrieving image";

const PullapartLocationSchema = Engine.Schema.Struct({
  idNumber: Engine.Schema.Number,
  nameItem: Engine.Schema.String,
  locationID: Engine.Schema.Number,
  locationName: Engine.Schema.String,
  address1: Engine.Schema.String,
  address2: Engine.Schema.String,
  cityName: Engine.Schema.String,
  stateName: Engine.Schema.String,
  zipCode: Engine.Schema.String,
  siteTypeID: Engine.Schema.Number,
  phone: Engine.Schema.String,
  phoneCarBuying: Engine.Schema.String,
  phoneUsedCar: Engine.Schema.NullOr(Engine.Schema.String),
  distanceInMiles: Engine.Schema.Number,
  taxRate: Engine.Schema.Number,
  warrantyDays: Engine.Schema.Number,
  coreDays: Engine.Schema.Number,
  allowsCashReturns: Engine.Schema.Number,
  email: Engine.Schema.String,
  passcodeForMiscItems: Engine.Schema.Union([Engine.Schema.Boolean, Engine.Schema.String]),
  retailEmail: Engine.Schema.String,
  environmentalFeeRate: Engine.Schema.Number,
  environmentalFeeCap: Engine.Schema.Number,
  locationShortName: Engine.Schema.String,
});

const PullapartMakeSchema = Engine.Schema.Struct({
  makeID: Engine.Schema.Number,
  makeName: Engine.Schema.String,
  rareFind: Engine.Schema.Boolean,
  dateModified: Engine.Schema.String,
  dateCreated: Engine.Schema.String,
});

const PullapartVehicleSchema = Engine.Schema.Struct({
  vinID: Engine.Schema.Number,
  ticketID: Engine.Schema.Number,
  lineID: Engine.Schema.Number,
  locID: Engine.Schema.Number,
  locName: Engine.Schema.String,
  makeID: Engine.Schema.Number,
  makeName: Engine.Schema.String,
  modelID: Engine.Schema.Number,
  modelName: Engine.Schema.String,
  modelYear: Engine.Schema.Number,
  row: Engine.Schema.Union([Engine.Schema.Number, Engine.Schema.String]),
  vin: Engine.Schema.String,
  dateYardOn: Engine.Schema.NullOr(Engine.Schema.String),
  vinDecodedId: Engine.Schema.NullOr(Engine.Schema.Number),
  extendedInfo: Engine.Schema.optionalKey(Engine.Schema.Unknown),
});

const PullapartVehicleSearchGroupSchema = Engine.Schema.Struct({
  locationID: Engine.Schema.Number,
  exact: Engine.Schema.Array(PullapartVehicleSchema),
  other: Engine.Schema.Array(PullapartVehicleSchema),
  inventory: Engine.Schema.NullOr(Engine.Schema.Unknown),
});

const PullapartVehicleExtendedInfoSchema = Engine.Schema.Struct({
  trim: Engine.Schema.optionalKey(Engine.Schema.NullOr(Engine.Schema.String)),
  driveType: Engine.Schema.optionalKey(Engine.Schema.NullOr(Engine.Schema.String)),
  fuelType: Engine.Schema.optionalKey(Engine.Schema.NullOr(Engine.Schema.String)),
  engineBlock: Engine.Schema.optionalKey(Engine.Schema.NullOr(Engine.Schema.String)),
  engineCylinders: Engine.Schema.optionalKey(
    Engine.Schema.NullOr(Engine.Schema.Union([Engine.Schema.Number, Engine.Schema.String])),
  ),
  engineSize: Engine.Schema.optionalKey(
    Engine.Schema.NullOr(Engine.Schema.Union([Engine.Schema.Number, Engine.Schema.String])),
  ),
  engineAspiration: Engine.Schema.optionalKey(Engine.Schema.NullOr(Engine.Schema.String)),
  transType: Engine.Schema.optionalKey(Engine.Schema.NullOr(Engine.Schema.String)),
  transSpeeds: Engine.Schema.optionalKey(
    Engine.Schema.NullOr(Engine.Schema.Union([Engine.Schema.Number, Engine.Schema.String])),
  ),
  style: Engine.Schema.optionalKey(Engine.Schema.NullOr(Engine.Schema.String)),
  color: Engine.Schema.optionalKey(Engine.Schema.NullOr(Engine.Schema.String)),
});

const PullapartImageResponseSchema = Engine.Schema.Struct({
  webPath: Engine.Schema.String,
  filePath: Engine.Schema.String,
});

const PullapartZipGeoSchema = Engine.Schema.Struct({
  places: Engine.Schema.Array(
    Engine.Schema.Struct({
      latitude: Engine.Schema.String,
      longitude: Engine.Schema.String,
      "place name": Engine.Schema.String,
      state: Engine.Schema.String,
      "state abbreviation": Engine.Schema.String,
    }),
  ),
});

type PullapartLocation = typeof PullapartLocationSchema.Type;

type PullapartVehicle = typeof PullapartVehicleSchema.Type;

type PullapartVehicleExtendedInfo = typeof PullapartVehicleExtendedInfoSchema.Type;

const decodeLocations = Engine.Schema.decodeUnknownSync(
  Engine.Schema.fromJsonString(Engine.Schema.Array(PullapartLocationSchema)),
);

const decodeMakes = Engine.Schema.decodeUnknownSync(
  Engine.Schema.fromJsonString(Engine.Schema.Array(PullapartMakeSchema)),
);

const decodeSearchGroups = Engine.Schema.decodeUnknownSync(
  Engine.Schema.fromJsonString(Engine.Schema.Array(PullapartVehicleSearchGroupSchema)),
);

const decodeExtendedInfo = Engine.Schema.decodeUnknownSync(
  Engine.Schema.fromJsonString(PullapartVehicleExtendedInfoSchema),
);

const decodeImageResponse = Engine.Schema.decodeUnknownSync(
  Engine.Schema.fromJsonString(PullapartImageResponseSchema),
);

const decodeZipGeo = Engine.Schema.decodeUnknownSync(
  Engine.Schema.fromJsonString(PullapartZipGeoSchema),
);

type StoredLocation = {
  readonly locationID: number;
  readonly locationName: string;
  readonly cityName: string;
  readonly stateName: string;
  readonly zip5: string;
  readonly siteTypeID: number;
};

type StoredGeo = {
  readonly lat: number;
  readonly lng: number;
};

type StoredExtendedInfo = {
  readonly trim: string | null;
  readonly engineBlock: string | null;
  readonly engineCylinders: number | string | null;
  readonly engineSize: number | string | null;
  readonly engineAspiration: string | null;
  readonly transType: string | null;
  readonly transSpeeds: number | string | null;
  readonly color: string | null;
};

type FallbackFields = {
  readonly color: string | null;
  readonly engine: string | null;
  readonly trim: string | null;
  readonly transmission: string | null;
};

type VehicleBaseFields = {
  readonly locID: number;
  readonly ticketID: number;
  readonly locName: string;
  readonly makeID: number;
  readonly makeName: string;
  readonly modelID: number;
  readonly modelName: string;
  readonly modelYear: number;
  readonly row: number | string;
  readonly vin: string;
  readonly dateYardOn: string | null;
};

type PendingEnrichment = VehicleBaseFields & {
  readonly locationID: number;
  readonly searchMakeCode: string;
  readonly lineID: number;
  readonly fallback: FallbackFields;
  readonly detail: StoredExtendedInfo | null;
  readonly detailFailed: boolean;
};

type PullapartState = {
  readonly refreshEpochDay: number | null;
  readonly locations: Readonly<Record<string, StoredLocation>>;
  readonly geoByZip: Readonly<Record<string, StoredGeo>>;
  readonly active: PendingEnrichment | null;
  readonly queue: readonly PendingEnrichment[];
  readonly detailFailures: number;
  readonly imageFailures: number;
};

type CachedEnrichment = {
  readonly color: string | null;
  readonly imageUrl: string | null;
  readonly engine: string | null;
  readonly trim: string | null;
  readonly transmission: string | null;
};

type PullapartRow = {
  readonly location: StoredLocation;
  readonly geo: StoredGeo;
  readonly locID: number;
  readonly ticketID: number;
  readonly locName: string;
  readonly makeID: number;
  readonly makeName: string;
  readonly modelID: number;
  readonly modelName: string;
  readonly modelYear: number;
  readonly row: number | string;
  readonly vin: string;
  readonly dateYardOn: string | null;
  readonly fallback: FallbackFields;
  readonly detail: StoredExtendedInfo | null;
  readonly imageUrl: string | null;
  readonly cached: CachedEnrichment | null;
};

function stableVinHash(vin: string): number {
  let hash = 2_166_136_261;

  for (let index = 0; index < vin.length; index += 1) {
    hash ^= vin.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }

  return hash >>> 0;
}

export function shouldRefreshPullapartEnrichment(vin: string, epochDay: number): boolean {
  if (!Number.isFinite(epochDay)) {
    throw new RangeError("Pull-A-Part enrichment refresh epoch day is invalid.");
  }

  const refreshCohort = stableVinHash(vin) % ENRICHMENT_REFRESH_DAYS;

  return Math.floor(epochDay) % ENRICHMENT_REFRESH_DAYS === refreshCohort;
}

function resolveRegion(rawState: string) {
  const trimmed = rawState.trim();
  const byAbbr = Engine.Region.fromAbbr(trimmed);

  if (byAbbr !== null) return { state: byAbbr.name, stateAbbr: byAbbr.abbr };

  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");

  const bySlug = Engine.Region.fromSlug(slug);

  if (bySlug !== null) return { state: bySlug.name, stateAbbr: bySlug.abbr };

  return { state: trimmed, stateAbbr: trimmed.toUpperCase().slice(0, 2) };
}

function operatorFor(siteTypeID: number): "Pull-A-Part" | "U-Pull-&-Pay" {
  return siteTypeID === 5 ? "U-Pull-&-Pay" : "Pull-A-Part";
}

function toYardDefinition(location: PullapartLocation): Engine.YardDefinition {
  const code = String(location.locationID);
  const operator = operatorFor(location.siteTypeID);
  const region = resolveRegion(location.stateName);
  const address = [location.address1, location.address2].filter(Boolean).join(", ");

  return {
    code,
    name: Engine.YardName.resolve({
      source: "pullapart",
      name: location.locationName,
      city: location.cityName,
      operator,
    }),
    operator,
    address: address.length > 0 ? address : null,
    city: location.cityName,
    state: region.stateAbbr,
    stateName: region.state,
    postalCode: location.zipCode.length > 0 ? location.zipCode : null,
    // The inventory API only resolves ZIP centroids. These are not yard coordinates.
    lat: null,
    lng: null,
    websiteUrl: null,
    phone: location.phone.length > 0 ? location.phone : null,
    // The API's email/retailEmail fields are not documented public contacts.
    email: null,
    service: Engine.YardService.resolve("pullapart", code),
    initialMinimumCount: 0,
  };
}

function toStoredExtendedInfo(detail: PullapartVehicleExtendedInfo): StoredExtendedInfo {
  return {
    trim: detail.trim ?? null,
    engineBlock: detail.engineBlock ?? null,
    engineCylinders: detail.engineCylinders ?? null,
    engineSize: detail.engineSize ?? null,
    engineAspiration: detail.engineAspiration ?? null,
    transType: detail.transType ?? null,
    transSpeeds: detail.transSpeeds ?? null,
    color: detail.color ?? null,
  };
}

function readDetailString(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";

  return trimmed.length > 0 ? trimmed : null;
}

function readDetailNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();

  if (trimmed.length === 0) return null;
  const parsed = Number(trimmed);

  return Number.isFinite(parsed) ? parsed : null;
}

const ExtendedInfoRecordSchema = Engine.Schema.Record(Engine.Schema.String, Engine.Schema.Unknown);

type ExtendedInfoRecord = typeof ExtendedInfoRecordSchema.Type;

const isExtendedInfoRecord = Engine.Schema.is(ExtendedInfoRecordSchema);

const isStringValue = Engine.Schema.is(Engine.Schema.String);

function readExtendedInfoString(
  record: ExtendedInfoRecord,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = record[key];

    if (isStringValue(value)) {
      const trimmed = value.trim();

      if (trimmed.length > 0) return trimmed;
    }
  }

  return null;
}

function extractFallbackFields(vehicle: PullapartVehicle): FallbackFields {
  const raw = vehicle.extendedInfo;

  if (!isExtendedInfoRecord(raw)) {
    return { color: null, engine: null, trim: null, transmission: null };
  }

  return {
    color: readExtendedInfoString(raw, ["color", "exteriorColor"]),
    engine: readExtendedInfoString(raw, ["engine", "engineDescription"]),
    trim: readExtendedInfoString(raw, ["trim"]),
    transmission: readExtendedInfoString(raw, ["transmission", "transmissionDescription"]),
  };
}

function formatPullapartEngine(
  detail: StoredExtendedInfo | null,
  fallback: FallbackFields,
): string | null {
  if (detail !== null) {
    const size = readDetailNumber(detail.engineSize);
    const block = readDetailString(detail.engineBlock);
    const cylinders = readDetailNumber(detail.engineCylinders);
    const aspiration = readDetailString(detail.engineAspiration);

    const family =
      block !== null && cylinders !== null
        ? `${block}${Math.trunc(cylinders)}`
        : (block ?? (cylinders !== null ? String(Math.trunc(cylinders)) : null));

    const parts = [
      size !== null ? `${size}L` : null,
      family,
      aspiration !== null && aspiration !== "N/A" ? aspiration : null,
    ].filter((part): part is string => part !== null);

    if (parts.length > 0) return parts.join(" ");
  }

  return fallback.engine;
}

const TRANS_TYPE_LABELS = new Map([
  ["A", "Automatic"],
  ["M", "Manual"],
  ["CVT", "CVT"],
]);

function formatPullapartTransmission(
  detail: StoredExtendedInfo | null,
  fallback: FallbackFields,
): string | null {
  if (detail !== null) {
    const speeds = readDetailNumber(detail.transSpeeds);
    const transType = readDetailString(detail.transType);

    const transTypeLabel =
      transType !== null ? (TRANS_TYPE_LABELS.get(transType) ?? transType) : null;

    if (speeds !== null && transTypeLabel !== null) {
      return `${Math.trunc(speeds)}-Speed ${transTypeLabel}`;
    }

    if (transTypeLabel !== null) return transTypeLabel;
  }

  return fallback.transmission;
}

function normalizePullapartAvailableDate(value: string | null): string | null {
  const trimmed = value?.trim();

  if (!trimmed) return null;

  const dateOnlyMatch = /^(\d{4}-\d{2}-\d{2})/u.exec(trimmed);

  if (dateOnlyMatch?.[1]) {
    const isoCandidate = `${dateOnlyMatch[1]}T00:00:00.000Z`;
    const parsed = new Date(isoCandidate);

    return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== dateOnlyMatch[1]
      ? null
      : parsed.toISOString();
  }

  const parsed = new Date(trimmed);

  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function buildDetailsUrl(row: PullapartRow): string {
  const baseHost = row.location.siteTypeID === 5 ? UPULLANDPAY_WEB : PULLAPART_WEB;

  const query = new URLSearchParams({
    LocationID: String(row.locID),
    LocationPage: "True",
    Locations: String(row.locID),
    MakeID: String(row.makeID),
    Models: String(row.modelID),
    Years: String(row.modelYear),
  });

  return `${baseHost}/inventory/search/?${query.toString()}#results`;
}

const locationsRequest = (): Engine.PageRequest => ({
  key: "loc",
  kind: "directory",
  url: `${PULLAPART_EXTERNAL_INTERCHANGE_BASE}/interchange/GetLocations`,
  expectedMime: "application/json",
  followRedirects: false,
  retryableStatuses: [500],
});

const makesRequest = (locationID: number): Engine.PageRequest => ({
  key: `m:${locationID}`,
  kind: "directory",
  url: `${PULLAPART_INVENTORY_BASE}/Make/OnYard?locations=${locationID}`,
  expectedMime: "application/json",
  followRedirects: false,
  retryableStatuses: [500],
  yardCode: String(locationID),
});

const zipGeoRequest = (locationID: number, zip5: string): Engine.PageRequest => ({
  key: `z:${locationID}:${zip5}`,
  kind: "directory",
  url: `${ZIPPOPOTAM_BASE}/us/${zip5}`,
  expectedMime: "application/json",
  followRedirects: false,
  retryableStatuses: [500],
  yardCode: String(locationID),
});

const searchRequest = (locationID: number, makeID: number): Engine.PageRequest => ({
  key: `s:${locationID}:${makeID}`,
  kind: "listing",
  url: `${PULLAPART_INVENTORY_BASE}/Vehicle/Search`,
  method: "POST",
  contentType: "application/json",
  body: JSON.stringify({
    Locations: [locationID],
    MakeID: makeID,
    Models: [],
    Years: [],
  }),
  expectedMime: "application/json",
  followRedirects: false,
  retryableStatuses: [500],
  yardCode: String(locationID),
});

const pendingKeyOf = (
  locationID: number,
  searchMakeCode: string,
  locID: number,
  ticketID: number,
  lineID: number,
): string => `${locationID}:${searchMakeCode}:${locID}:${ticketID}:${lineID}`;

const detailRequest = (
  entry: Pick<PendingEnrichment, "locationID" | "searchMakeCode" | "locID" | "ticketID" | "lineID">,
): Engine.PageRequest => ({
  key: `d:${pendingKeyOf(entry.locationID, entry.searchMakeCode, entry.locID, entry.ticketID, entry.lineID)}`,
  kind: "detail",
  url: `${PULLAPART_INVENTORY_BASE}/VehicleExtendedInfo/${entry.locID}/${entry.ticketID}/${entry.lineID}`,
  expectedMime: "application/json",
  allowedStatuses: [404],
  followRedirects: false,
  retryableStatuses: [500],
  yardCode: String(entry.locationID),
});

const imageRequest = (
  entry: Pick<PendingEnrichment, "locationID" | "searchMakeCode" | "locID" | "ticketID" | "lineID">,
): Engine.PageRequest => ({
  key: `i:${pendingKeyOf(entry.locationID, entry.searchMakeCode, entry.locID, entry.ticketID, entry.lineID)}`,
  kind: "enrichment",
  url: `${PULLAPART_IMAGE_BASE}/img/retrieveimage/?locID=${entry.locID}&ticketID=${entry.ticketID}&lineID=${entry.lineID}&programID=35&imageIndex=1`,
  expectedMime: "application/json",
  allowedStatuses: [404],
  followRedirects: false,
  retryableStatuses: [500],
  yardCode: String(entry.locationID),
});

function indexPriorByYardVin(
  priorRun: Engine.PriorRunSnapshot | undefined,
  yardCode: string,
): ReadonlyMap<string, Engine.CensusVehicle> {
  const map = new Map<string, Engine.CensusVehicle>();
  const priorList = priorRun?.priorVehiclesByYard?.get(yardCode);

  if (priorList === undefined) return map;

  for (const existing of priorList) {
    const key = existing.vin.trim().toUpperCase();

    if (key.length > 0 && !map.has(key)) map.set(key, existing);
  }

  return map;
}

function findPriorEnrichment(
  vin: string,
  locID: number,
  ticketID: number,
  priorByVin: ReadonlyMap<string, Engine.CensusVehicle>,
): CachedEnrichment | null {
  const rawVin = vin.trim();

  if (rawVin.length === 0) return null;

  const existing = priorByVin.get(rawVin.toUpperCase());

  if (
    existing === undefined ||
    existing.stockNumber !== String(ticketID) ||
    existing.locationCode !== String(locID)
  ) {
    return null;
  }

  return {
    color: existing.color,
    imageUrl: existing.imageUrl,
    engine: existing.engine,
    trim: existing.trim,
    transmission: existing.transmission,
  };
}

function resolveCachedEnrichment(
  row: PullapartVehicle,
  priorByVin: ReadonlyMap<string, Engine.CensusVehicle>,
  epochDay: number,
): CachedEnrichment | null {
  const rawVin = row.vin.trim();

  if (rawVin.length === 0 || shouldRefreshPullapartEnrichment(rawVin, epochDay)) return null;

  return findPriorEnrichment(rawVin, row.locID, row.ticketID, priorByVin);
}

function toRow(
  source: VehicleBaseFields,
  location: StoredLocation,
  geo: StoredGeo,
  enrichment: {
    readonly fallback: FallbackFields;
    readonly detail: StoredExtendedInfo | null;
    readonly imageUrl: string | null;
    readonly cached: CachedEnrichment | null;
  },
): PullapartRow {
  return {
    location,
    geo,
    locID: source.locID,
    ticketID: source.ticketID,
    locName: source.locName,
    makeID: source.makeID,
    makeName: source.makeName,
    modelID: source.modelID,
    modelName: source.modelName,
    modelYear: source.modelYear,
    row: source.row,
    vin: source.vin.trim(),
    dateYardOn: source.dateYardOn,
    fallback: enrichment.fallback,
    detail: enrichment.detail,
    imageUrl: enrichment.imageUrl,
    cached: enrichment.cached,
  };
}

const isDetailCircuitOpen = (detailFailures: number): boolean =>
  detailFailures >= ENRICHMENT_HOST_FAILURE_LIMIT;

const isImageCircuitOpen = (imageFailures: number): boolean =>
  imageFailures >= ENRICHMENT_HOST_FAILURE_LIMIT;

function resolveEntryLocationGeo(
  state: PullapartState,
  entry: PendingEnrichment,
): {
  readonly locationCode: string;
  readonly location: StoredLocation;
  readonly geo: StoredGeo;
} | null {
  const locationCode = String(entry.locationID);
  const location = state.locations[locationCode];
  const geo = location !== undefined ? state.geoByZip[location.zip5] : undefined;

  if (location === undefined || geo === undefined) return null;

  return { locationCode, location, geo };
}

function buildEntryObservation(
  entry: PendingEnrichment,
  location: StoredLocation,
  geo: StoredGeo,
  enrichment: {
    readonly detail: StoredExtendedInfo | null;
    readonly imageUrl: string | null;
    readonly cached: CachedEnrichment | null;
  },
): Engine.RawRowObservation<PullapartRow> {
  const canonicalVin = Engine.inventoryVin(entry.vin, String(entry.modelYear));

  return {
    yardCode: String(entry.locationID),
    identityKey: canonicalVin ?? entry.vin,
    row: toRow(entry, location, geo, {
      fallback: entry.fallback,
      detail: enrichment.detail,
      imageUrl: enrichment.imageUrl,
      cached: enrichment.cached,
    }),
  };
}

type EnrichmentQueueStep = {
  readonly cars: readonly Engine.RawRowObservation<PullapartRow>[];
  readonly next: readonly Engine.PageRequest[] | undefined;
  readonly active: PendingEnrichment | null;
  readonly queue: readonly PendingEnrichment[];
};

function advanceEnrichmentQueue(
  state: PullapartState,
  queue: readonly PendingEnrichment[],
  detailFailures: number,
  imageFailures: number,
  priorRun: Engine.PriorRunSnapshot | undefined,
): EnrichmentQueueStep {
  if (isDetailCircuitOpen(detailFailures) && isImageCircuitOpen(imageFailures)) {
    const cars: Engine.RawRowObservation<PullapartRow>[] = [];
    const priorByYard = new Map<string, ReadonlyMap<string, Engine.CensusVehicle>>();

    for (const entry of queue) {
      const resolved = resolveEntryLocationGeo(state, entry);

      if (resolved === null) {
        throw new Error(`Missing location or ZIP geocode for Pull-A-Part vehicle "${entry.vin}".`);
      }

      let priorByVin = priorByYard.get(resolved.locationCode);

      if (priorByVin === undefined) {
        priorByVin = indexPriorByYardVin(priorRun, resolved.locationCode);
        priorByYard.set(resolved.locationCode, priorByVin);
      }

      const prior = findPriorEnrichment(entry.vin, entry.locID, entry.ticketID, priorByVin);

      cars.push(
        buildEntryObservation(entry, resolved.location, resolved.geo, {
          detail: null,
          imageUrl: prior?.imageUrl ?? null,
          cached: prior,
        }),
      );
    }

    return { cars, next: undefined, active: null, queue: [] };
  }

  const head = queue[0];

  if (head === undefined) {
    return { cars: [], next: undefined, active: null, queue: [] };
  }

  const rest = queue.slice(1);

  if (!isDetailCircuitOpen(detailFailures)) {
    return { cars: [], next: [detailRequest(head)], active: head, queue: rest };
  }

  const nextActive: PendingEnrichment = { ...head, detailFailed: true };

  return { cars: [], next: [imageRequest(nextActive)], active: nextActive, queue: rest };
}

function completeActiveEntry(
  state: PullapartState,
  entry: PendingEnrichment,
  enrichment: {
    readonly detail: StoredExtendedInfo | null;
    readonly imageUrl: string | null;
    readonly cached: CachedEnrichment | null;
  },
  counts: { readonly detailFailures: number; readonly imageFailures: number },
  priorRun: Engine.PriorRunSnapshot | undefined,
): Engine.ReadOutcome<PullapartRow, PullapartState> | null {
  const resolved = resolveEntryLocationGeo(state, entry);

  if (resolved === null) return null;

  const car = buildEntryObservation(entry, resolved.location, resolved.geo, enrichment);

  const step = advanceEnrichmentQueue(
    state,
    state.queue,
    counts.detailFailures,
    counts.imageFailures,
    priorRun,
  );

  return {
    cars: [car, ...step.cars],
    next: step.next,
    nextPlacement: step.next !== undefined ? "front" : undefined,
    state: {
      ...state,
      active: step.active,
      queue: step.queue,
      detailFailures: counts.detailFailures,
      imageFailures: counts.imageFailures,
    },
  };
}

function publishFailedEnrichment(
  state: PullapartState,
  entry: PendingEnrichment,
  failedHost: "detail" | "image",
  priorRun: Engine.PriorRunSnapshot | undefined,
): Engine.ReadOutcome<PullapartRow, PullapartState> | null {
  const detailFailures = failedHost === "detail" ? state.detailFailures + 1 : state.detailFailures;
  const imageFailures = failedHost === "image" ? state.imageFailures + 1 : state.imageFailures;
  const priorByVin = indexPriorByYardVin(priorRun, String(entry.locationID));
  const prior = findPriorEnrichment(entry.vin, entry.locID, entry.ticketID, priorByVin);
  const detailMissing = failedHost === "detail" || entry.detailFailed;

  return completeActiveEntry(
    state,
    entry,
    {
      detail: detailMissing ? null : entry.detail,
      imageUrl: prior?.imageUrl ?? null,
      cached: detailMissing ? prior : null,
    },
    { detailFailures, imageFailures },
    priorRun,
  );
}

function readActiveEntry(state: PullapartState, pKey: string): PendingEnrichment | null {
  const entry = state.active;

  if (entry === null) return null;

  return pendingKeyOf(
    entry.locationID,
    entry.searchMakeCode,
    entry.locID,
    entry.ticketID,
    entry.lineID,
  ) === pKey
    ? entry
    : null;
}

export const PULLAPART_SOURCE: Engine.SourceDefinition<PullapartRow, PullapartState> = {
  source: "pullapart",
  yards: { kind: "discovered" },
  site: {
    baseUrl: PULLAPART_INVENTORY_BASE,
    platform: "pullapart",
    transport: "http",
    limits: {
      spacingMs: {
        value: 250,
        reason: "Pull-A-Part inventory API allows 4 req/s (250 ms per-origin gap).",
      },
      maxPagesPerChunk: {
        value: 500,
        reason:
          "Pull-A-Part runs ~13.4k small JSON requests across 35 yards; 500 interleaved pages/chunk fits within 180s.",
      },
    },
  },
  start: () => ({
    pages: [locationsRequest()],
    initialState: {
      refreshEpochDay: null,
      locations: {},
      geoByZip: {},
      active: null,
      queue: [],
      detailFailures: 0,
      imageFailures: 0,
    },
  }),
  read(page, body, ctx) {
    if (page.key === "loc") {
      const locations = [...decodeLocations(body.body)].sort(
        (left, right) => left.locationID - right.locationID,
      );

      if (locations.length === 0) {
        throw new Error("Pull-A-Part GetLocations returned zero locations.");
      }

      const stored: Record<string, StoredLocation> = {};

      for (const loc of locations) {
        const zip5 = loc.zipCode.trim().slice(0, 5);

        if (!/^\d{5}$/u.test(zip5)) {
          throw new Error(
            `Pull-A-Part location ${loc.locationID} has invalid ZIP code "${loc.zipCode}".`,
          );
        }

        stored[String(loc.locationID)] = {
          locationID: loc.locationID,
          locationName: loc.locationName,
          cityName: loc.cityName,
          stateName: loc.stateName,
          zip5,
          siteTypeID: loc.siteTypeID,
        };
      }

      return {
        discoveredYards: locations.map(toYardDefinition),
        next: locations.map((loc) => makesRequest(loc.locationID)),
        state: {
          ...ctx.state,
          refreshEpochDay: ctx.state.refreshEpochDay ?? Math.floor(body.fetchedAt / MS_PER_DAY),
          locations: stored,
        },
      };
    }

    if (page.key.startsWith("m:")) {
      const locationCode = page.key.slice(2);
      const location = ctx.state.locations[locationCode];

      if (location === undefined) {
        throw new Error(`Unknown Pull-A-Part location "${locationCode}" for Make/OnYard.`);
      }

      const makes = [...decodeMakes(body.body)].sort((left, right) => left.makeID - right.makeID);

      if (makes.length === 0) {
        const priorCount = ctx.priorRun?.priorCountsByYard.get(locationCode) ?? 0;

        return priorCount > 0
          ? {
              empty: {
                kind: "transient-empty",
                reason: `Make/OnYard returned zero makes for yard ${locationCode} with ${priorCount} prior cars.`,
              },
            }
          : { empty: { kind: "confirmed-empty" } };
      }

      const next: Engine.PageRequest[] = [];

      if (ctx.state.geoByZip[location.zip5] === undefined) {
        next.push(zipGeoRequest(location.locationID, location.zip5));
      }

      for (const make of makes) {
        next.push(searchRequest(location.locationID, make.makeID));
      }

      return { next, nextPlacement: "front" };
    }

    if (page.key.startsWith("z:")) {
      const zip5 = page.key.split(":")[2] ?? "";
      const geoResponse = decodeZipGeo(body.body);
      const place = geoResponse.places[0];

      if (place === undefined) {
        throw new Error(`ZIP geocode ${zip5} returned no places.`);
      }

      const lat = Number.parseFloat(place.latitude);
      const lng = Number.parseFloat(place.longitude);

      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        throw new Error(`ZIP geocode ${zip5} returned invalid coordinates.`);
      }

      return {
        state: {
          ...ctx.state,
          geoByZip: {
            ...ctx.state.geoByZip,
            [zip5]: { lat, lng },
          },
        },
      };
    }

    if (page.key.startsWith("s:")) {
      const parts = page.key.split(":");
      const locationCode = parts[1] ?? "";
      const makeCode = parts[2] ?? "";
      const location = ctx.state.locations[locationCode];

      if (location === undefined) {
        throw new Error(`Unknown Pull-A-Part location "${locationCode}" for Vehicle/Search.`);
      }

      const geo = ctx.state.geoByZip[location.zip5];

      if (geo === undefined) {
        throw new Error(
          `Missing ZIP geocode ${location.zip5} before Vehicle/Search for yard ${locationCode}.`,
        );
      }

      const groups = decodeSearchGroups(body.body);
      const grouped = groups.find((entry) => entry.locationID === location.locationID);

      if (grouped === undefined) {
        throw new Error(
          `Pull-A-Part Vehicle/Search for yard ${locationCode} make ${makeCode} omitted location group ${location.locationID}.`,
        );
      }

      const rows = [...grouped.exact, ...grouped.other];

      if (rows.length === 0) {
        return {
          empty: {
            kind: "transient-empty",
            reason: `Vehicle/Search for yard ${locationCode} make ${makeCode} returned zero rows for a listed make.`,
          },
        };
      }

      const uniqueByVin = new Map<string, PullapartVehicle>();

      for (const row of rows) {
        const vin = row.vin.trim();

        if (vin.length === 0 || uniqueByVin.has(vin)) continue;
        uniqueByVin.set(vin, row);
      }

      const epochDay = ctx.state.refreshEpochDay ?? Math.floor(body.fetchedAt / MS_PER_DAY);
      const priorByVin = indexPriorByYardVin(ctx.priorRun, locationCode);
      const immediateCars: Engine.RawRowObservation<PullapartRow>[] = [];
      const toEnrich: PendingEnrichment[] = [];
      const seenPendingKeys = new Set<string>();

      for (const row of uniqueByVin.values()) {
        const rawVin = row.vin.trim();
        const canonicalVin = Engine.inventoryVin(rawVin, String(row.modelYear));
        const hasMakeAndModel = row.makeName.trim().length > 0 && row.modelName.trim().length > 0;
        const fallback = extractFallbackFields(row);

        if (canonicalVin === null || !hasMakeAndModel) {
          immediateCars.push({
            yardCode: locationCode,
            identityKey: rawVin || `ticket-${row.ticketID}-${row.lineID}`,
            row: toRow(row, location, geo, {
              fallback,
              detail: null,
              imageUrl: null,
              cached: null,
            }),
          });
          continue;
        }

        const cached = resolveCachedEnrichment(row, priorByVin, epochDay);

        if (cached !== null) {
          immediateCars.push({
            yardCode: locationCode,
            identityKey: canonicalVin,
            row: toRow(row, location, geo, {
              fallback,
              detail: null,
              imageUrl: cached.imageUrl,
              cached,
            }),
          });
          continue;
        }

        const pKey = pendingKeyOf(
          location.locationID,
          makeCode,
          row.locID,
          row.ticketID,
          row.lineID,
        );

        if (seenPendingKeys.has(pKey)) continue;
        seenPendingKeys.add(pKey);

        toEnrich.push({
          locationID: location.locationID,
          searchMakeCode: makeCode,
          locID: row.locID,
          ticketID: row.ticketID,
          lineID: row.lineID,
          locName: row.locName,
          makeID: row.makeID,
          makeName: row.makeName,
          modelID: row.modelID,
          modelName: row.modelName,
          modelYear: row.modelYear,
          row: row.row,
          vin: rawVin,
          dateYardOn: row.dateYardOn,
          fallback,
          detail: null,
          detailFailed: false,
        });
      }

      if (toEnrich.length === 0) {
        const hasStalePending = ctx.state.active !== null || ctx.state.queue.length > 0;

        return {
          cars: immediateCars,
          empty: immediateCars.length === 0 ? { kind: "confirmed-empty" } : undefined,
          state: hasStalePending ? { ...ctx.state, active: null, queue: [] } : undefined,
        };
      }

      const step = advanceEnrichmentQueue(
        ctx.state,
        toEnrich,
        ctx.state.detailFailures,
        ctx.state.imageFailures,
        ctx.priorRun,
      );

      const allCars = [...immediateCars, ...step.cars];

      return {
        cars: allCars,
        next: step.next,
        nextPlacement: step.next !== undefined ? "front" : undefined,
        empty: allCars.length === 0 ? { kind: "confirmed-empty" } : undefined,
        state: {
          ...ctx.state,
          active: step.active,
          queue: step.queue,
        },
      };
    }

    if (page.key.startsWith("d:")) {
      const pKey = page.key.slice(2);
      const entry = readActiveEntry(ctx.state, pKey);

      if (entry === null) {
        throw new Error(`Missing pending Pull-A-Part vehicle for detail key "${pKey}".`);
      }

      let detail: StoredExtendedInfo | null = null;

      if (body.status !== 404) {
        try {
          detail = toStoredExtendedInfo(decodeExtendedInfo(body.body));
        } catch {
          const fallbackOutcome = publishFailedEnrichment(ctx.state, entry, "detail", ctx.priorRun);

          if (fallbackOutcome === null) {
            throw new Error(`Missing location or ZIP geocode for Pull-A-Part detail "${pKey}".`);
          }

          return fallbackOutcome;
        }
      }

      const detailFailures = isDetailCircuitOpen(ctx.state.detailFailures)
        ? ctx.state.detailFailures
        : 0;

      if (isImageCircuitOpen(ctx.state.imageFailures)) {
        const priorByVin = indexPriorByYardVin(ctx.priorRun, String(entry.locationID));
        const prior = findPriorEnrichment(entry.vin, entry.locID, entry.ticketID, priorByVin);

        const completed = completeActiveEntry(
          ctx.state,
          entry,
          { detail, imageUrl: prior?.imageUrl ?? null, cached: null },
          { detailFailures, imageFailures: ctx.state.imageFailures },
          ctx.priorRun,
        );

        if (completed === null) {
          throw new Error(`Missing location or ZIP geocode for Pull-A-Part detail "${pKey}".`);
        }

        return completed;
      }

      return {
        next: [imageRequest(entry)],
        nextPlacement: "front",
        empty: { kind: "confirmed-empty" },
        state: {
          ...ctx.state,
          active: { ...entry, detail, detailFailed: false },
          detailFailures,
        },
      };
    }

    if (page.key.startsWith("i:")) {
      const pKey = page.key.slice(2);
      const entry = readActiveEntry(ctx.state, pKey);

      if (entry === null) {
        throw new Error(`Missing pending Pull-A-Part vehicle for image key "${pKey}".`);
      }

      let imageUrl: string | null = null;

      if (body.status !== 404) {
        try {
          const imageResponse = decodeImageResponse(body.body);
          const webPath = imageResponse.webPath.trim();
          imageUrl = webPath.length > 0 && webPath !== ERROR_RETRIEVING_IMAGE ? webPath : null;
        } catch {
          const fallbackOutcome = publishFailedEnrichment(ctx.state, entry, "image", ctx.priorRun);

          if (fallbackOutcome === null) {
            throw new Error(`Missing location or ZIP geocode for Pull-A-Part image "${pKey}".`);
          }

          return fallbackOutcome;
        }
      }

      const imageFailures = isImageCircuitOpen(ctx.state.imageFailures)
        ? ctx.state.imageFailures
        : 0;

      const prior = entry.detailFailed
        ? findPriorEnrichment(
            entry.vin,
            entry.locID,
            entry.ticketID,
            indexPriorByYardVin(ctx.priorRun, String(entry.locationID)),
          )
        : null;

      const completed = completeActiveEntry(
        ctx.state,
        entry,
        {
          detail: entry.detailFailed ? null : entry.detail,
          imageUrl,
          cached: entry.detailFailed ? prior : null,
        },
        { detailFailures: ctx.state.detailFailures, imageFailures },
        ctx.priorRun,
      );

      if (completed === null) {
        throw new Error(`Missing location or ZIP geocode for Pull-A-Part image "${pKey}".`);
      }

      return completed;
    }

    throw new Error(`Unexpected Pull-A-Part page key "${page.key}".`);
  },
  onPageFailure(page, error, ctx) {
    if (error.rateLimited === true) return null;

    const failedHost = page.key.startsWith("d:")
      ? "detail"
      : page.key.startsWith("i:")
        ? "image"
        : null;

    if (failedHost === null) return null;

    const pKey = page.key.slice(2);
    const entry = readActiveEntry(ctx.state, pKey);

    if (entry === null) return null;

    return publishFailedEnrichment(ctx.state, entry, failedHost, ctx.priorRun);
  },
  toVehicle(row, yard) {
    const rawVin = row.vin.trim();
    const rawMake = row.makeName.trim();
    const model = row.modelName.trim();
    const make = rawMake.length > 0 ? Engine.normalizeCanonicalMake(rawMake) : "";

    const ctx = {
      stockNumber: String(row.ticketID),
      partialVin: rawVin || null,
      year: row.modelYear,
      make: make || null,
      model: model || null,
    };

    if (rawVin.length === 0) {
      return Engine.VehicleResult.rejected("Missing VIN.", undefined, ctx);
    }

    if (rawMake.length === 0 || model.length === 0) {
      return Engine.VehicleResult.rejected("Missing make or model.", rawVin, ctx);
    }

    const vin = Engine.inventoryVin(rawVin, String(row.modelYear));

    if (vin === null) {
      return Engine.VehicleResult.rejected("Invalid VIN.", undefined, ctx);
    }

    const region = resolveRegion(row.location.stateName);
    const locationName = row.location.locationName.trim() || row.locName.trim();
    const locationCity = row.location.cityName.trim() || "Unknown";

    const baseColor = Engine.normalizeCanonicalColor(
      readDetailString(row.detail?.color) ?? row.fallback.color,
    );

    const baseEngine = formatPullapartEngine(row.detail, row.fallback);

    const baseTrim = readDetailString(row.detail?.trim) ?? row.fallback.trim;

    const baseTransmission = formatPullapartTransmission(row.detail, row.fallback);

    const rowValue = String(row.row).trim() || null;

    return Engine.VehicleResult.accepted({
      source: "pullapart",
      vin,
      year: row.modelYear,
      make,
      model,
      color: row.cached ? (row.cached.color ?? baseColor) : baseColor,
      stockNumber: String(row.ticketID),
      imageUrl: row.imageUrl,
      availableDate: normalizePullapartAvailableDate(row.dateYardOn),
      locationCode: yard.code,
      locationName: Engine.YardName.resolve({
        source: "pullapart",
        name: locationName,
        city: locationCity,
        operator: operatorFor(row.location.siteTypeID),
      }),
      locationCity,
      state: region.state,
      stateAbbr: region.stateAbbr,
      lat: row.geo.lat,
      lng: row.geo.lng,
      section: null,
      row: rowValue,
      space: null,
      detailsUrl: buildDetailsUrl(row),
      partsUrl: null,
      pricesUrl: null,
      engine: row.cached ? (row.cached.engine ?? baseEngine) : baseEngine,
      trim: row.cached ? (row.cached.trim ?? baseTrim) : baseTrim,
      transmission: row.cached ? (row.cached.transmission ?? baseTransmission) : baseTransmission,
    });
  },
};
