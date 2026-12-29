import * as Engine from "../engine/public.ts";

const API_ORIGIN = "https://app.pullnsaveapp.com";
const SEARCH_URL = `${API_ORIGIN}/v1/Vehicles/Search`;
const INVENTORY_PAGE_URL = "https://www.pullnsave.com/inventory/";
const DIRECTORY_AJAX_URL = "https://www.pullnsave.com/wp-admin/admin-ajax.php";
const ZIP_GEO_BASE_URL = "https://api.zippopotam.us/us/";
const PAGE_SIZE = 100;
const MAX_CATALOG_PAGES = 1_000;
const CHALLENGE_ATTEMPTS = 3;

interface KnownPullNSaveYard {
  readonly yardNumber: number;
  readonly code: string;
  readonly name: string;
  readonly city: string;
  readonly state: string;
  readonly stateName: string;
  readonly postalCode: string;
  readonly address: string;
  readonly lat: number;
  readonly lng: number;
}

// Verified metadata cache for known locations; eligibility still comes from #pns_yard.
const KNOWN_YARDS: readonly KnownPullNSaveYard[] = [
  {
    yardNumber: 1,
    code: "PNS-SLC",
    name: "Pull N Save - Salt Lake City",
    city: "Salt Lake City",
    state: "UT",
    stateName: "Utah",
    postalCode: "84128",
    address: "6980 W 2100 S",
    lat: 40.72602,
    lng: -112.03428,
  },
  {
    yardNumber: 2,
    code: "PNS-PHX-SOUTH",
    name: "Pull N Save - Phoenix South",
    city: "Phoenix",
    state: "AZ",
    stateName: "Arizona",
    postalCode: "85009",
    address: "504 S 27th Ave",
    lat: 33.4432201,
    lng: -112.1194517,
  },
  {
    yardNumber: 3,
    code: "PNS-GLENDALE",
    name: "Pull N Save - Glendale",
    city: "Glendale",
    state: "AZ",
    stateName: "Arizona",
    postalCode: "85303",
    address: "6841 W Northern Ave",
    lat: 33.5520903,
    lng: -112.2064802,
  },
  {
    yardNumber: 4,
    code: "PNS-PHX-NORTH",
    name: "Pull N Save - Phoenix North",
    city: "Phoenix",
    state: "AZ",
    stateName: "Arizona",
    postalCode: "85009",
    address: "320 S 27th Ave",
    lat: 33.4451272,
    lng: -112.1206582,
  },
  {
    yardNumber: 5,
    code: "PNS-GILBERT",
    name: "Pull N Save - Gilbert",
    city: "Gilbert",
    state: "AZ",
    stateName: "Arizona",
    postalCode: "85233",
    address: "623 N Cooper Rd",
    lat: 33.3612596,
    lng: -111.8052413,
  },
  {
    yardNumber: 6,
    code: "PNS-SPRINGVILLE",
    name: "Pull N Save - Springville",
    city: "Springville",
    state: "UT",
    stateName: "Utah",
    postalCode: "84663",
    address: "615 W 1600 South",
    lat: 40.1446158,
    lng: -111.6448188,
  },
  {
    yardNumber: 7,
    code: "PNS-TUCSON",
    name: "Pull N Save - Tucson",
    city: "Tucson",
    state: "AZ",
    stateName: "Arizona",
    postalCode: "85756",
    address: "6671 E Littletown Rd",
    lat: 32.1341406,
    lng: -110.8529162,
  },
  {
    yardNumber: 9,
    code: "PNS-RIVERSIDE",
    name: "Pull N Save - Riverside",
    city: "Riverside",
    state: "CA",
    stateName: "California",
    postalCode: "92507",
    address: "1944 Spruce St",
    lat: 33.9902029,
    lng: -117.3533075,
  },
];

function toYardDefinition(yard: Omit<KnownPullNSaveYard, "yardNumber">): Engine.YardDefinition {
  return {
    code: yard.code,
    name: yard.name,
    operator: "Pull-N-Save",
    address: yard.address,
    city: yard.city,
    state: yard.state,
    stateName: yard.stateName,
    postalCode: yard.postalCode,
    lat: yard.lat,
    lng: yard.lng,
    websiteUrl: null,
    phone: null,
    email: null,
    service: Engine.YardService.resolve("pullnsave", yard.code),
    initialMinimumCount: 1,
  };
}

const KNOWN_YARDS_BY_NUMBER = new Map<number, Engine.YardDefinition>(
  KNOWN_YARDS.map((yard) => [yard.yardNumber, toYardDefinition(yard)]),
);

const optNullStr = Engine.Schema.optionalKey(Engine.Schema.NullOr(Engine.Schema.String));
const optNullNum = Engine.Schema.optionalKey(Engine.Schema.NullOr(Engine.Schema.Number));

const PullNSaveVehicleSchema = Engine.Schema.Struct({
  astStoreNumber: Engine.Schema.Number,
  stockId: Engine.Schema.String,
  rcvdDtTm: optNullStr,
  vin: optNullStr,
  year: optNullNum,
  make: optNullStr,
  model: optNullStr,
  color: optNullStr,
  transmissionDesc: optNullStr,
  engineDesc: optNullStr,
  yardRow: optNullNum,
});

type PullNSaveVehicle = typeof PullNSaveVehicleSchema.Type;

const decodeSearchPage = Engine.Schema.decodeUnknownSync(
  Engine.Schema.fromJsonString(Engine.Schema.Array(PullNSaveVehicleSchema)),
);

const decodeBootstrap = Engine.Schema.decodeUnknownSync(
  Engine.Schema.fromJsonString(Engine.Schema.Struct({ nonce: Engine.Schema.NonEmptyString })),
);

const DirectoryRowSchema = Engine.Schema.Struct({
  astStoreNumber: Engine.Schema.Number,
  yardName: optNullStr,
  yardAddress: optNullStr,
  yardZip: optNullStr,
});

const decodeDirectoryResponse = Engine.Schema.decodeUnknownSync(
  Engine.Schema.fromJsonString(
    Engine.Schema.Struct({
      success: Engine.Schema.Boolean,
      data: Engine.Schema.Array(Engine.Schema.NullOr(DirectoryRowSchema)),
    }),
  ),
);

const decodeZipGeo = Engine.Schema.decodeUnknownSync(
  Engine.Schema.fromJsonString(
    Engine.Schema.Struct({
      places: Engine.Schema.Array(
        Engine.Schema.Struct({
          latitude: Engine.Schema.String,
          longitude: Engine.Schema.String,
        }),
      ),
    }),
  ),
);

type PendingYardGeo = {
  readonly yardNumber: number;
  readonly code: string;
  readonly name: string;
  readonly address: string;
  readonly city: string;
  readonly state: string;
  readonly stateName: string;
  readonly postalCode: string;
};

type PullNSaveState = {
  readonly yardCodesByNumber: Readonly<Record<string, string>>;
  readonly pendingGeoByKey: Readonly<Record<string, PendingYardGeo>>;
};

function optionalText(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";

  return trimmed.length > 0 ? trimmed : null;
}

function parseReceivedDate(value: string | null | undefined): string | null {
  const raw = value?.trim() ?? "";

  if (raw.length === 0) return null;

  const parsed = new Date(raw);

  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function buildImageUrl(stockId: string, order: number): string {
  return `${API_ORIGIN}/v1/Vehicles/Images/StockId/${encodeURIComponent(stockId)}/OrderId/${order}`;
}

function isSiteGroundChallenge(html: string): boolean {
  return /\/\.well-known\/(?:sg)?captcha\//u.test(html);
}

function readTagAttribute(attributes: string, name: string): string | undefined {
  const matches = [
    ...attributes.matchAll(/([^\s=<>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gu),
  ].filter((match) => match[1]?.toLowerCase() === name);

  if (matches.length > 1) throw new Error(`Duplicate ${name} attribute in the yard selector.`);

  const match = matches[0];

  return match?.[2] ?? match?.[3] ?? match?.[4];
}

function parseYardList(html: string) {
  const clean = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "");

  if (/<!--|<(?:script|style)\b/iu.test(clean)) {
    throw new Error("Unclosed comment or script in the yard directory.");
  }

  const openings = [...clean.matchAll(/<select\b((?:[^>"']|"[^"]*"|'[^']*')*)>/giu)].filter(
    (match) => readTagAttribute(match[1] ?? "", "id") === "pns_yard",
  );

  const opening = openings[0];

  if (openings.length !== 1 || opening?.index === undefined) {
    throw new Error("Expected exactly one public #pns_yard selector.");
  }

  const remainder = clean.slice(opening.index + opening[0].length);
  const end = remainder.search(/<\/select\s*>/iu);

  if (end < 0) throw new Error("Unclosed public yard selector.");

  const body = remainder.slice(0, end);

  if (/<select\b/iu.test(body)) throw new Error("Nested public yard selector.");

  const options = [
    ...body.matchAll(/<option\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/option\s*>/giu),
  ];

  if (options.length * 2 !== [...body.matchAll(/<\/?option\b/giu)].length) {
    throw new Error("Incomplete public yard options.");
  }

  const ids = options.map((option) => {
    const value = readTagAttribute(option[1] ?? "", "value");

    if (!value || !/^(0|[1-9]\d*)$/u.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new Error("Invalid public yard ID.");
    }

    return Number(value);
  });

  const positiveIds = ids.filter((id) => id > 0);

  if (new Set(ids).size !== ids.length || positiveIds.length === 0) {
    throw new Error("Public yard list is empty or contains duplicate IDs.");
  }

  const payload = /var\s+pns_inventory_sf_ajax\s*=\s*(\{[^;]+\})/u.exec(html)?.[1];

  if (!payload) throw new Error("Public inventory directory bootstrap is missing.");

  const { nonce } = decodeBootstrap(payload);

  return { nonce, yardNumbers: positiveIds };
}

const directoryPage = (attempt: number): Engine.PageRequest => ({
  key: `pullnsave:directory:${attempt}`,
  kind: "directory",
  url: INVENTORY_PAGE_URL,
  expectedMime: "text/html",
});

const yardMetaPage = (yardNumber: number, nonce: string): Engine.PageRequest => ({
  key: `pullnsave:yard-meta:${yardNumber}`,
  kind: "directory",
  url: DIRECTORY_AJAX_URL,
  method: "POST",
  contentType: "application/x-www-form-urlencoded",
  extraHeaders: { Referer: INVENTORY_PAGE_URL },
  body: new URLSearchParams({
    action: "pns_get_inventory_assets",
    security: nonce,
    search_type: "0",
    yearStart: "0",
    yearEnd: "0",
    make: "",
    model: "0",
    "yard[]": String(yardNumber),
    zip: "",
    radius: "0",
  }).toString(),
  expectedMime: "application/json",
});

const yardGeoPage = (yardNumber: number, zip5: string): Engine.PageRequest => ({
  key: `pullnsave:yard-geo:${yardNumber}`,
  kind: "directory",
  url: `${ZIP_GEO_BASE_URL}${zip5}`,
  expectedMime: "application/json",
});

const searchPage = (pageNumber: number): Engine.PageRequest => ({
  key: `pullnsave:search:${pageNumber}`,
  kind: "listing",
  url: SEARCH_URL,
  method: "POST",
  contentType: "application/json",
  body: JSON.stringify({ pageNumber, pageSize: PAGE_SIZE }),
  expectedMime: "application/json",
});

function parseKeySuffixNumber(key: string, prefix: string): number {
  const raw = key.slice(prefix.length);

  if (!/^\d+$/u.test(raw)) throw new Error(`Invalid Pull-N-Save page key "${key}".`);

  return Number(raw);
}

function readDirectory(
  attempt: number,
  body: Engine.PageBody,
): Engine.ReadOutcome<PullNSaveVehicle, PullNSaveState> {
  if (body.status === 206) {
    throw new Error("Partial public yard list; eligibility cannot be verified.");
  }

  if (isSiteGroundChallenge(body.body)) {
    if (attempt + 1 < CHALLENGE_ATTEMPTS) {
      return { next: [directoryPage(attempt + 1)] };
    }

    throw new Error(
      `Pull-N-Save public inventory page returned a SiteGround bot challenge instead of the yard selector on all ${CHALLENGE_ATTEMPTS} attempts. This is a transient block on the request, not a site or parser change; no catalog was accepted and prior inventory is unchanged.`,
    );
  }

  let parsed: ReturnType<typeof parseYardList>;

  try {
    parsed = parseYardList(body.body);
  } catch (cause) {
    throw new Error(
      `Pull-N-Save yard eligibility could not be verified: ${cause instanceof Error ? cause.message : String(cause)}. Inspect the public inventory selector before retrying; no catalog was accepted.`,
    );
  }

  const discoveredYards: Engine.YardDefinition[] = [];
  const yardCodesByNumber: Record<string, string> = {};
  const metaRequests: Engine.PageRequest[] = [];

  for (const yardNumber of parsed.yardNumbers) {
    const known = KNOWN_YARDS_BY_NUMBER.get(yardNumber);

    if (known !== undefined) {
      discoveredYards.push(known);
      yardCodesByNumber[String(yardNumber)] = known.code;
    } else {
      metaRequests.push(yardMetaPage(yardNumber, parsed.nonce));
    }
  }

  return {
    discoveredYards,
    next: [...metaRequests, searchPage(1)],
    state: {
      yardCodesByNumber,
      pendingGeoByKey: {},
    },
  };
}

function readYardMeta(
  yardNumber: number,
  body: Engine.PageBody,
  state: PullNSaveState,
): Engine.ReadOutcome<PullNSaveVehicle, PullNSaveState> {
  let response: ReturnType<typeof decodeDirectoryResponse>;

  try {
    response = decodeDirectoryResponse(body.body);
  } catch {
    return {};
  }

  if (!response.success) return {};

  const entry = response.data.find(
    (row) =>
      row !== null &&
      row.astStoreNumber === yardNumber &&
      Boolean(row.yardName?.trim()) &&
      Boolean(row.yardAddress?.trim()) &&
      Boolean(row.yardZip?.trim()),
  );

  const name = entry?.yardName?.trim();
  const rawAddress = entry?.yardAddress?.trim();
  const postalCode = entry?.yardZip?.trim();
  const parts = rawAddress ? /^(.*),\s*([^,]+),\s*([A-Za-z]{2})\s*$/u.exec(rawAddress) : null;
  const street = parts?.[1]?.trim();
  const city = parts?.[2]?.trim();
  const stateAbbr = parts?.[3]?.toUpperCase();

  if (
    !name ||
    !street ||
    !city ||
    !stateAbbr ||
    !postalCode ||
    !/^\d{5}(?:-\d{4})?$/u.test(postalCode)
  ) {
    return {};
  }

  const region = Engine.Region.fromAbbr(stateAbbr);

  if (region === null) return {};

  const geoReq = yardGeoPage(yardNumber, postalCode.slice(0, 5));

  return {
    next: [geoReq],
    nextPlacement: "front",
    state: {
      ...state,
      pendingGeoByKey: {
        ...state.pendingGeoByKey,
        [geoReq.key]: {
          yardNumber,
          code: `PNS-${yardNumber}`,
          name,
          address: street,
          city,
          state: region.abbr,
          stateName: region.name,
          postalCode,
        },
      },
    },
  };
}

function readYardGeo(
  pageKey: string,
  body: Engine.PageBody,
  state: PullNSaveState,
): Engine.ReadOutcome<PullNSaveVehicle, PullNSaveState> {
  const pending = state.pendingGeoByKey[pageKey];

  if (pending === undefined) return {};

  let parsed: ReturnType<typeof decodeZipGeo>;

  try {
    parsed = decodeZipGeo(body.body);
  } catch {
    return {};
  }

  const place = parsed.places[0];

  if (place === undefined) return {};

  const lat = Number.parseFloat(place.latitude);
  const lng = Number.parseFloat(place.longitude);

  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return {};
  }

  const yard = toYardDefinition({
    code: pending.code,
    name: pending.name,
    address: pending.address,
    city: pending.city,
    state: pending.state,
    stateName: pending.stateName,
    postalCode: pending.postalCode,
    lat,
    lng,
  });

  const { [pageKey]: _removed, ...restPending } = state.pendingGeoByKey;

  return {
    discoveredYards: [yard],
    state: {
      ...state,
      yardCodesByNumber: {
        ...state.yardCodesByNumber,
        [String(pending.yardNumber)]: yard.code,
      },
      pendingGeoByKey: restPending,
    },
  };
}

function readSearchPage(
  pageNumber: number,
  body: Engine.PageBody,
  state: PullNSaveState,
): Engine.ReadOutcome<PullNSaveVehicle, PullNSaveState> {
  const records = decodeSearchPage(body.body);

  if (records.length > PAGE_SIZE) {
    throw new Error(
      `Pull-N-Save page ${pageNumber} exceeded the expected ${PAGE_SIZE}-record page size (${records.length}).`,
    );
  }

  if (records.length === 0) {
    if (pageNumber === 1) {
      throw new Error("Pull-N-Save returned an empty inventory catalog.");
    }

    return { empty: { kind: "confirmed-empty" } };
  }

  let next: readonly Engine.PageRequest[] | undefined;

  if (records.length === PAGE_SIZE) {
    if (pageNumber >= MAX_CATALOG_PAGES) {
      throw new Error(
        `Pull-N-Save exceeded the maximum catalog size of ${MAX_CATALOG_PAGES} pages.`,
      );
    }

    next = [searchPage(pageNumber + 1)];
  }

  const cars: Engine.RawRowObservation<PullNSaveVehicle>[] = [];

  for (const [index, record] of records.entries()) {
    const yardCode = state.yardCodesByNumber[String(record.astStoreNumber)];

    if (yardCode === undefined) continue;

    const vin = record.vin?.trim().toUpperCase() ?? "";
    const stock = record.stockId.trim();
    const identityKey = vin || stock || `p${pageNumber}-r${index}`;
    cars.push({ yardCode, identityKey, row: record });
  }

  if (cars.length === 0) {
    return next !== undefined
      ? { empty: { kind: "confirmed-empty" }, next }
      : { empty: { kind: "confirmed-empty" } };
  }

  return next !== undefined ? { cars, next } : { cars };
}

export const PULLNSAVE_SOURCE: Engine.SourceDefinition<PullNSaveVehicle, PullNSaveState> = {
  source: "pullnsave",
  yards: { kind: "discovered" },
  site: {
    baseUrl: API_ORIGIN,
    platform: "pullnsave",
    transport: "http",
  },
  start: () => ({
    pages: [directoryPage(0)],
    initialState: {
      yardCodesByNumber: {},
      pendingGeoByKey: {},
    },
  }),
  read(page, body, ctx) {
    if (page.key.startsWith("pullnsave:directory:")) {
      return readDirectory(parseKeySuffixNumber(page.key, "pullnsave:directory:"), body);
    }

    if (page.key.startsWith("pullnsave:yard-meta:")) {
      return readYardMeta(parseKeySuffixNumber(page.key, "pullnsave:yard-meta:"), body, ctx.state);
    }

    if (page.key.startsWith("pullnsave:yard-geo:")) {
      return readYardGeo(page.key, body, ctx.state);
    }

    if (page.key.startsWith("pullnsave:search:")) {
      return readSearchPage(parseKeySuffixNumber(page.key, "pullnsave:search:"), body, ctx.state);
    }

    throw new Error(`Unexpected Pull-N-Save page key "${page.key}".`);
  },
  onPageFailure(page, _error, ctx) {
    if (page.key.startsWith("pullnsave:yard-meta:")) return {};

    if (page.key.startsWith("pullnsave:yard-geo:")) {
      const { [page.key]: _removed, ...restPending } = ctx.state.pendingGeoByKey;

      return { state: { ...ctx.state, pendingGeoByKey: restPending } };
    }

    return null;
  },
  toVehicle(record, yard) {
    const rawVin = record.vin?.trim().toUpperCase() ?? "";
    const year = record.year;

    const validYear =
      year !== null && year !== undefined && Number.isInteger(year) && year > 0 ? year : null;

    const vin =
      rawVin.length > 0
        ? Engine.inventoryVin(rawVin, validYear !== null ? String(validYear) : "")
        : null;

    const make = Engine.normalizeCanonicalMake(record.make ?? "");
    const model = optionalText(record.model);
    const stockNumber = optionalText(record.stockId);

    const ctx: Engine.RejectedVehicleContext = {
      stockNumber,
      partialVin: rawVin.length > 0 ? rawVin : null,
      year: validYear,
      make: make.length > 0 ? make : null,
      model,
    };

    if (vin === null) {
      return Engine.VehicleResult.rejected(
        rawVin.length > 0 ? `Invalid VIN "${rawVin}".` : "Missing VIN.",
        undefined,
        ctx,
      );
    }

    if (validYear === null || make.length === 0 || model === null) {
      return Engine.VehicleResult.rejected(
        validYear === null
          ? "Missing or invalid year."
          : model === null
            ? "Missing model."
            : "Missing make.",
        vin,
        ctx,
      );
    }

    return Engine.VehicleResult.accepted({
      source: "pullnsave",
      vin,
      year: validYear,
      make,
      model,
      color: Engine.normalizeCanonicalColor(record.color ?? null),
      stockNumber,
      imageUrl: stockNumber !== null ? buildImageUrl(stockNumber, 1) : null,
      availableDate: parseReceivedDate(record.rcvdDtTm),
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? 0,
      lng: yard.lng ?? 0,
      section: null,
      row: record.yardRow !== null && record.yardRow !== undefined ? String(record.yardRow) : null,
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: optionalText(record.engineDesc),
      trim: null,
      transmission: optionalText(record.transmissionDesc),
    });
  },
};
