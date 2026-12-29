import * as Engine from "../engine/public.ts";

const API_ORIGIN = "https://app.pullnsaveapp.com";
const SEARCH_URL = `${API_ORIGIN}/v1/Vehicles/Search`;
const INVENTORY_PAGE_URL = "https://www.pullnsave.com/inventory/";
const DIRECTORY_AJAX_URL = "https://www.pullnsave.com/wp-admin/admin-ajax.php";
const ZIP_GEO_BASE_URL = "https://api.zippopotam.us/us/";
const PAGE_SIZE = 100;
const MAX_CATALOG_PAGES = 1_000;
const CHALLENGE_ATTEMPTS_PER_CHUNK = 3;
const SITEGROUND_DEFER_MS = 15 * 60_000;

// Reviewed physical locations; eligibility still comes from #pns_yard, never an API row alone.
const REVIEWED_YARDS = [
  [
    1,
    "PNS-SLC",
    "Salt Lake City",
    "Salt Lake City",
    "UT",
    "Utah",
    "84128",
    "6980 W 2100 S",
    40.72602,
    -112.03428,
  ],
  [
    2,
    "PNS-PHX-SOUTH",
    "Phoenix South",
    "Phoenix",
    "AZ",
    "Arizona",
    "85009",
    "504 S 27th Ave",
    33.4432201,
    -112.1194517,
  ],
  [
    3,
    "PNS-GLENDALE",
    "Glendale",
    "Glendale",
    "AZ",
    "Arizona",
    "85303",
    "6841 W Northern Ave",
    33.5520903,
    -112.2064802,
  ],
  [
    4,
    "PNS-PHX-NORTH",
    "Phoenix North",
    "Phoenix",
    "AZ",
    "Arizona",
    "85009",
    "320 S 27th Ave",
    33.4451272,
    -112.1206582,
  ],
  [
    5,
    "PNS-GILBERT",
    "Gilbert",
    "Gilbert",
    "AZ",
    "Arizona",
    "85233",
    "623 N Cooper Rd",
    33.3612596,
    -111.8052413,
  ],
  [
    6,
    "PNS-SPRINGVILLE",
    "Springville",
    "Springville",
    "UT",
    "Utah",
    "84663",
    "615 W 1600 South",
    40.1446158,
    -111.6448188,
  ],
  [
    7,
    "PNS-TUCSON",
    "Tucson",
    "Tucson",
    "AZ",
    "Arizona",
    "85756",
    "6671 E Littletown Rd",
    32.1341406,
    -110.8529162,
  ],
  [
    9,
    "PNS-RIVERSIDE",
    "Riverside",
    "Riverside",
    "CA",
    "California",
    "92507",
    "1944 Spruce St",
    33.9902029,
    -117.3533075,
  ],
] as const;

export const PULLNSAVE_KNOWN_YARDS = REVIEWED_YARDS.map(
  ([yardNumber, code, label, city, state, stateName, postalCode, address, lat, lng]) => ({
    yardNumber,
    stateName,
    yard: {
      source: "pullnsave" as const,
      code,
      name: `Pull N Save - ${label}`,
      operator: "Pull-N-Save" as const,
      city,
      state,
      postalCode,
      address,
      lat,
      lng,
      phone: null,
      email: null,
      websiteUrl: null,
    },
  }),
);

function toYardDefinition(input: {
  readonly code: string;
  readonly name: string;
  readonly address: string;
  readonly city: string;
  readonly state: string;
  readonly stateName: string;
  readonly postalCode: string;
  readonly lat: number | null;
  readonly lng: number | null;
}): Engine.YardDefinition {
  return {
    code: input.code,
    name: input.name,
    operator: "Pull-N-Save",
    address: input.address,
    city: input.city,
    state: input.state,
    stateName: input.stateName,
    postalCode: input.postalCode,
    lat: input.lat,
    lng: input.lng,
    websiteUrl: null,
    phone: null,
    email: null,
    service: Engine.YardService.resolve("pullnsave", input.code),
    initialMinimumCount: 1,
  };
}

const KNOWN_YARDS_BY_NUMBER = new Map<number, Engine.YardDefinition>(
  PULLNSAVE_KNOWN_YARDS.map(({ yardNumber, stateName, yard }) => [
    yardNumber,
    toYardDefinition({
      code: yard.code,
      name: yard.name,
      address: yard.address,
      city: yard.city,
      state: yard.state,
      stateName,
      postalCode: yard.postalCode,
      lat: yard.lat,
      lng: yard.lng,
    }),
  ]),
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

interface PullNSaveRow {
  readonly record: PullNSaveVehicle;
  readonly centroidLat: number | null;
  readonly centroidLng: number | null;
}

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

type CentroidCoords = {
  readonly lat: number;
  readonly lng: number;
};

type SearchTailCheck =
  | { readonly kind: "after-short"; readonly pageNumber: number; readonly count: number }
  | { readonly kind: "after-full-empty"; readonly pageNumber: number };

type PullNSaveState = {
  readonly challengeAttempts: number;
  readonly directorySeq: number;
  readonly yardCodesByNumber: Readonly<Record<string, string>>;
  readonly unresolvedYardNumbers: readonly number[];
  readonly pendingGeoByKey: Readonly<Record<string, PendingYardGeo>>;
  readonly discoveredCentroidByCode: Readonly<Record<string, CentroidCoords>>;
  readonly skippedByStore: Readonly<Record<string, number>>;
  readonly tailCheck: SearchTailCheck | null;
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

function resolveVin(rawVin: string, yearStr: string): string | null {
  const direct = Engine.inventoryVin(rawVin, yearStr);

  if (direct !== null && !/^(.)\1+$/u.test(direct)) return direct;

  // Repair 17-char O/Q->0 and I->1 staff typos strictly when the repaired VIN passes ISO 3779.
  if (rawVin.length === 17 && /[IOQ]/u.test(rawVin)) {
    const repaired = rawVin.replaceAll("O", "0").replaceAll("Q", "0").replaceAll("I", "1");

    return Engine.inventoryVinWithCheckDigit(repaired, yearStr);
  }

  return null;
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

const directoryPage = (seq: number): Engine.PageRequest => ({
  key: `pullnsave:directory:${seq}`,
  kind: "directory",
  url: INVENTORY_PAGE_URL,
  expectedMime: "text/html",
  userAgentProfile: "bot",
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
  allowedContentTypes: ["text/html", "text/plain"],
  userAgentProfile: "bot",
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

function addUnresolved(state: PullNSaveState, yardNumber: number): readonly number[] {
  return state.unresolvedYardNumbers.includes(yardNumber)
    ? state.unresolvedYardNumbers
    : [...state.unresolvedYardNumbers, yardNumber];
}

function readDirectory(
  body: Engine.PageBody,
  state: PullNSaveState,
): Engine.ReadOutcome<PullNSaveRow, PullNSaveState> {
  if (body.status === 206) {
    throw new Error("Partial public yard list; eligibility cannot be verified.");
  }

  if (isSiteGroundChallenge(body.body)) {
    const attempts = state.challengeAttempts + 1;

    if (attempts < CHALLENGE_ATTEMPTS_PER_CHUNK) {
      return {
        next: [directoryPage(state.directorySeq)],
        state: {
          ...state,
          challengeAttempts: attempts,
          directorySeq: state.directorySeq + 1,
        },
      };
    }

    return {
      softBlocked: {
        reason: `Pull-N-Save public inventory page returned a SiteGround bot challenge instead of the yard selector on all ${CHALLENGE_ATTEMPTS_PER_CHUNK} attempts; deferring chunk and preserving prior inventory.`,
        retryAfterMs: SITEGROUND_DEFER_MS,
      },
      state: {
        ...state,
        challengeAttempts: 0,
      },
    };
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
      ...state,
      challengeAttempts: 0,
      yardCodesByNumber,
      unresolvedYardNumbers: [],
      pendingGeoByKey: {},
      discoveredCentroidByCode: {},
      skippedByStore: {},
      tailCheck: null,
    },
  };
}

function readYardMeta(
  yardNumber: number,
  body: Engine.PageBody,
  state: PullNSaveState,
): Engine.ReadOutcome<PullNSaveRow, PullNSaveState> {
  const unresolvedOutcome = (reason: string): Engine.ReadOutcome<PullNSaveRow, PullNSaveState> => ({
    warnings: [
      `Pull-N-Save yard ${yardNumber}: could not resolve metadata (${reason}). Known yards continue.`,
    ],
    state: { ...state, unresolvedYardNumbers: addUnresolved(state, yardNumber) },
  });

  let response: ReturnType<typeof decodeDirectoryResponse>;

  try {
    response = decodeDirectoryResponse(body.body);
  } catch (cause) {
    return unresolvedOutcome(
      `invalid JSON payload: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  if (!response.success) {
    return unresolvedOutcome("admin-ajax returned success=false");
  }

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
    return unresolvedOutcome(
      "public inventory did not identify name, city/state, address, and ZIP",
    );
  }

  const region = Engine.Region.fromAbbr(stateAbbr);

  if (region === null) {
    return unresolvedOutcome(`unrecognized state "${stateAbbr}"`);
  }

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
): Engine.ReadOutcome<PullNSaveRow, PullNSaveState> {
  const pending = state.pendingGeoByKey[pageKey];

  if (pending === undefined) return {};

  const { [pageKey]: _removed, ...restPending } = state.pendingGeoByKey;

  const failGeo = (reason: string): Engine.ReadOutcome<PullNSaveRow, PullNSaveState> => ({
    warnings: [
      `Pull-N-Save yard ${pending.yardNumber}: ZIP geocode failed (${reason}). Known yards continue.`,
    ],
    state: {
      ...state,
      unresolvedYardNumbers: addUnresolved(state, pending.yardNumber),
      pendingGeoByKey: restPending,
    },
  });

  let parsed: ReturnType<typeof decodeZipGeo>;

  try {
    parsed = decodeZipGeo(body.body);
  } catch (cause) {
    return failGeo(`invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`);
  }

  const place = parsed.places[0];

  if (place === undefined) return failGeo("no places returned");

  const lat = Number.parseFloat(place.latitude);
  const lng = Number.parseFloat(place.longitude);

  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return failGeo("out-of-range coordinates");
  }

  // ZIP centroids support vehicle distance search, not precise yard entrances.
  const yard = toYardDefinition({
    code: pending.code,
    name: pending.name,
    address: pending.address,
    city: pending.city,
    state: pending.state,
    stateName: pending.stateName,
    postalCode: pending.postalCode,
    lat: null,
    lng: null,
  });

  return {
    discoveredYards: [yard],
    state: {
      ...state,
      yardCodesByNumber: {
        ...state.yardCodesByNumber,
        [String(pending.yardNumber)]: yard.code,
      },
      pendingGeoByKey: restPending,
      discoveredCentroidByCode: {
        ...state.discoveredCentroidByCode,
        [yard.code]: { lat, lng },
      },
    },
  };
}

function buildSkippedStoreWarnings(state: PullNSaveState): readonly string[] {
  const unresolvedSet = new Set(state.unresolvedYardNumbers);
  const warnings: string[] = [];

  for (const [storeKey, count] of Object.entries(state.skippedByStore).sort(
    ([a], [b]) => Number(a) - Number(b),
  )) {
    const storeNumber = Number(storeKey);

    if (unresolvedSet.has(storeNumber)) {
      warnings.push(
        `Pull-N-Save yard ${storeNumber}: skipped ${count} vehicles because the yard location could not be resolved. Known yards continue.`,
      );
    } else {
      warnings.push(
        `Pull-N-Save yard ${storeNumber}: skipped ${count} vehicles because it is not listed in the current public inventory selector.`,
      );
    }
  }

  return warnings;
}

function readSearchPage(
  pageNumber: number,
  body: Engine.PageBody,
  state: PullNSaveState,
): Engine.ReadOutcome<PullNSaveRow, PullNSaveState> {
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

    if (state.tailCheck === null) {
      // Probe one more page after a full-page -> empty transition so a transient
      // empty response mid-catalog cannot silently truncate trailing vehicles.
      return {
        empty: { kind: "confirmed-empty" },
        next: [searchPage(pageNumber + 1)],
        state: {
          ...state,
          tailCheck: { kind: "after-full-empty", pageNumber },
        },
      };
    }

    const warnings = buildSkippedStoreWarnings(state);

    return warnings.length > 0
      ? { empty: { kind: "confirmed-empty" }, warnings }
      : { empty: { kind: "confirmed-empty" } };
  }

  if (state.tailCheck !== null) {
    if (state.tailCheck.kind === "after-short") {
      throw new Error(
        `Pull-N-Save page ${pageNumber} returned ${records.length} records after short page ${state.tailCheck.pageNumber} (${state.tailCheck.count}/${PAGE_SIZE} records); refusing potentially truncated catalog.`,
      );
    }

    throw new Error(
      `Pull-N-Save page ${pageNumber} returned ${records.length} records after empty page ${state.tailCheck.pageNumber} following a full ${PAGE_SIZE}-record page; refusing potentially truncated catalog.`,
    );
  }

  if (pageNumber >= MAX_CATALOG_PAGES) {
    throw new Error(`Pull-N-Save exceeded the maximum catalog size of ${MAX_CATALOG_PAGES} pages.`);
  }

  // Always request one confirmation page after a short (<100) page so a mid-catalog
  // short response on the final yard cannot silently truncate inventory.
  const next = [searchPage(pageNumber + 1)];

  const tailCheck: SearchTailCheck | null =
    records.length < PAGE_SIZE ? { kind: "after-short", pageNumber, count: records.length } : null;

  const cars: Engine.RawRowObservation<PullNSaveRow>[] = [];
  let skippedUpdated = false;
  const skippedByStore = { ...state.skippedByStore };

  for (const [index, record] of records.entries()) {
    const storeKey = String(record.astStoreNumber);
    const yardCode = state.yardCodesByNumber[storeKey];

    if (yardCode === undefined) {
      skippedByStore[storeKey] = (skippedByStore[storeKey] ?? 0) + 1;
      skippedUpdated = true;
      continue;
    }

    const centroid = state.discoveredCentroidByCode[yardCode];
    const vin = record.vin?.trim().toUpperCase() ?? "";
    const stock = record.stockId.trim();
    const identityKey = vin || stock || `p${pageNumber}-r${index}`;

    cars.push({
      yardCode,
      identityKey,
      row: {
        record,
        centroidLat: centroid?.lat ?? null,
        centroidLng: centroid?.lng ?? null,
      },
    });
  }

  const nextState =
    skippedUpdated || tailCheck !== null ? { ...state, skippedByStore, tailCheck } : undefined;

  return cars.length === 0
    ? { empty: { kind: "confirmed-empty" }, next, state: nextState }
    : { cars, next, state: nextState };
}

export const PULLNSAVE_SOURCE: Engine.SourceDefinition<PullNSaveRow, PullNSaveState> = {
  source: "pullnsave",
  identityMode: "vin-or-yard-id",
  yards: { kind: "discovered" },
  site: {
    baseUrl: API_ORIGIN,
    platform: "pullnsave",
    transport: "http",
  },
  start: () => ({
    pages: [directoryPage(0)],
    initialState: {
      challengeAttempts: 0,
      directorySeq: 1,
      yardCodesByNumber: {},
      unresolvedYardNumbers: [],
      pendingGeoByKey: {},
      discoveredCentroidByCode: {},
      skippedByStore: {},
      tailCheck: null,
    },
  }),
  read(page, body, ctx) {
    if (page.key.startsWith("pullnsave:directory:")) {
      return readDirectory(body, ctx.state);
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
  onPageFailure(page, error, ctx) {
    if (page.key.startsWith("pullnsave:yard-meta:")) {
      const yardNumber = parseKeySuffixNumber(page.key, "pullnsave:yard-meta:");

      return {
        warnings: [
          `Pull-N-Save yard ${yardNumber}: metadata request failed (${error.detail}). Known yards continue.`,
        ],
        state: {
          ...ctx.state,
          unresolvedYardNumbers: addUnresolved(ctx.state, yardNumber),
        },
      };
    }

    if (page.key.startsWith("pullnsave:yard-geo:")) {
      const yardNumber = parseKeySuffixNumber(page.key, "pullnsave:yard-geo:");
      const { [page.key]: _removed, ...restPending } = ctx.state.pendingGeoByKey;

      return {
        warnings: [
          `Pull-N-Save yard ${yardNumber}: ZIP geocode request failed (${error.detail}). Known yards continue.`,
        ],
        state: {
          ...ctx.state,
          unresolvedYardNumbers: addUnresolved(ctx.state, yardNumber),
          pendingGeoByKey: restPending,
        },
      };
    }

    return null;
  },
  toVehicle(row, yard) {
    const { record, centroidLat, centroidLng } = row;
    const rawVin = record.vin?.trim().toUpperCase() ?? "";
    const year = record.year;

    const validYear =
      year !== null && year !== undefined && Number.isInteger(year) && year > 0 ? year : null;

    const vin =
      rawVin.length > 0 ? resolveVin(rawVin, validYear !== null ? String(validYear) : "") : null;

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

    if (validYear === null || make.length === 0 || model === null) {
      return Engine.VehicleResult.rejected(
        validYear === null
          ? "Missing or invalid year."
          : model === null
            ? "Missing model."
            : "Missing make.",
        vin ?? undefined,
        ctx,
      );
    }

    if (vin === null && stockNumber === null) {
      return Engine.VehicleResult.rejected(
        rawVin.length > 0
          ? `Invalid VIN "${rawVin}" and missing stock number.`
          : "Missing VIN and stock number.",
        undefined,
        ctx,
      );
    }

    const lat = yard.lat ?? centroidLat;
    const lng = yard.lng ?? centroidLng;

    if (lat === null || lng === null) {
      return Engine.VehicleResult.rejected("Missing yard coordinates.", vin ?? undefined, ctx);
    }

    return Engine.VehicleResult.accepted({
      source: "pullnsave",
      vin: vin ?? "",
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
      lat,
      lng,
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
