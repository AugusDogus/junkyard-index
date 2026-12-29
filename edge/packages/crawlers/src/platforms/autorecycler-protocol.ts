import {
  AUTORECYCLER_BUBBLE_APP_NAME,
  Schema,
  VehicleEngine,
  VehicleResult,
  YardService,
  encryptBubbleObfuscatedBody,
  inventoryVin,
  inventoryVinWithCheckDigit,
  matchCanonicalMakePrefix,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  type JsonValue,
  type PageRequest,
  type YardDefinition,
} from "../engine/public.ts";
import {
  ARIO_CUSTOMER_YARDS,
  ARIO_ORIGIN,
  ARIO_YARD_BY_SLUG,
  AUTORECYCLER_BUBBLE_ORIGIN,
  AUTORECYCLER_FRESHNESS_WINDOW_MS,
  AUTORECYCLER_LOOKUP_PREFIX,
  BAUGHMANS_PHOTO_HOST,
  DIRECT_PROVIDER_ORGANIZATIONS,
  arioLocationCode,
  buildArioDetailsUrl,
  buildBubbleDetailsUrl,
  normalizeAutorecyclerRegion,
  requiresArioCheckDigit,
  type ArioCustomerYard,
} from "./autorecycler-yards.ts";

export const ARIO_API_ORIGIN = "https://zqfzqcyteuemzbnwtmcr.supabase.co";
export const ARIO_PUBLISHABLE_KEY = "sb_publishable_njLlN9YEWSrEvkZ4ZS2fdQ_l7vkJI-C";
export const ARIO_HOURLY_REQUEST_BUDGET = 48;
export const ARIO_ROLLING_WINDOW_MS = 3_601_000;
export const ARIO_RATE_LIMIT_FALLBACK_MS = 3_600_000;
export const ARIO_MAX_CONSECUTIVE_RATE_LIMITS = 24;
export const ARIO_PER_YARD_LIMIT = 100;
export const ARIO_RANK_CEILING = 100_000;
export const ARIO_REJECTION_RATIO_LIMIT = 0.1;
export const ARIO_DUPLICATE_RATIO_LIMIT = 0.25;

export const MAX_QUARANTINED_ARIO_YARDS = Math.floor(
  ARIO_CUSTOMER_YARDS.length * ARIO_REJECTION_RATIO_LIMIT,
);

export const AUTORECYCLER_PAGE_SIZE = 400;
export const AUTORECYCLER_MAX_PAGES = 1_000;

const RECORD_ID_RE = /^\d+x\d+$/u;
const RECORD_REF_RE = /^(?:\d+__LOOKUP__)?(\d+x\d+)$/u;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SLUG_RE = /^[a-zA-Z0-9_-]+$/u;
const STOCK_FILE_RE = /^[A-Za-z0-9_-]+$/u;
const PLACEHOLDER_PHOTO_RE = /(?:placeholder|no[-_ ]?(?:image|photo)|coming[-_ ]?soon|logo)/iu;
const PHOTO_EXT_RE = /\.(?:jpe?g|png|webp)$/iu;

const BUBBLE_SEARCH_PATH =
  '{"constructor_name":"DataSource","args":[{"type":"json","value":"%p3.cmPMV0.%el.cmPDS.%el.cmVXt0.%el.cmVXv0.%el.cmPMe0.%s.0.%p.%ds"},{"type":"node","value":{"constructor_name":"State","args":[{"type":"json","value":"%p3.cmPMV0.%el.cmPDS.%el.cmVXt0.%el.cmVXv0.%el.cmPMe0.%s.0"}]}},{"type":"raw","value":"Search"}]}';

export const BUBBLE_HEADERS = {
  Origin: AUTORECYCLER_BUBBLE_ORIGIN,
  Referer: `${AUTORECYCLER_BUBBLE_ORIGIN}/buy`,
} as const;

export const ARIO_SITE_HEADERS = {
  Origin: ARIO_ORIGIN,
  Referer: `${ARIO_ORIGIN}/`,
} as const;

export function arioApiHeaders(apiKey: string) {
  return {
    Origin: ARIO_ORIGIN,
    Referer: `${ARIO_ORIGIN}/`,
    apikey: apiKey,
  } as const;
}

const optNullStr = Schema.optionalKey(Schema.NullOr(Schema.String));
const optNullNum = Schema.optionalKey(Schema.NullOr(Schema.Finite));
const optNullJson = Schema.optionalKey(Schema.NullOr(Schema.Json));
const optAnyJson = Schema.optionalKey(Schema.Json);
const nonNegInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const posInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const recordIdSchema = Schema.String.check(Schema.isPattern(RECORD_ID_RE));
const uuidSchema = Schema.String.check(Schema.isPattern(UUID_RE));

const isJsonString = Schema.is(Schema.String);
const isJsonFinite = Schema.is(Schema.Finite);

function defensiveString(value: JsonValue | undefined): string | null {
  return value !== undefined && isJsonString(value) ? value : null;
}

function defensiveFinite(value: JsonValue | undefined): number | null {
  return value !== undefined && isJsonFinite(value) ? value : null;
}

const BubbleGeoComponentsSchema = Schema.Struct({
  city: optNullStr,
  state: optNullStr,
  "state code": optNullStr,
});

const BubbleGeographicAddressSchema = Schema.Struct({
  lat: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
  lng: Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
  address: optNullStr,
  components: Schema.optionalKey(Schema.NullOr(BubbleGeoComponentsSchema)),
});

const RawBubbleInventorySourceSchema = Schema.Struct({
  vin_text: optAnyJson,
  inventory_id_text: optAnyJson,
  organization_custom_organization: optAnyJson,
  name_text: optAnyJson,
  vehicle_year_number: optAnyJson,
  exterior_color_text: optAnyJson,
  stock_number_text: optAnyJson,
  engine_size_text: optAnyJson,
  row_text: optAnyJson,
  preview_image_image: optAnyJson,
  added_date_date: optAnyJson,
});

export type BubbleInventorySource = {
  readonly vin_text: string | null;
  readonly inventory_id_text: string | null;
  readonly organization_custom_organization: string | null;
  readonly name_text: string | null;
  readonly vehicle_year_number: number | null;
  readonly exterior_color_text: string | null;
  readonly stock_number_text: string | null;
  readonly engine_size_text: string | null;
  readonly row_text: string | null;
  readonly preview_image_image: string | null;
  readonly added_date_date: number | null;
};

const isRawBubbleSource = Schema.is(RawBubbleInventorySourceSchema);

function normalizeBubbleSource(raw: JsonValue | null | undefined): BubbleInventorySource | null {
  if (raw === undefined || raw === null || !isRawBubbleSource(raw)) return null;
  const src = raw;

  return {
    vin_text: defensiveString(src.vin_text),
    inventory_id_text: defensiveString(src.inventory_id_text),
    organization_custom_organization: defensiveString(src.organization_custom_organization),
    name_text: defensiveString(src.name_text),
    vehicle_year_number: defensiveFinite(src.vehicle_year_number),
    exterior_color_text: defensiveString(src.exterior_color_text),
    stock_number_text: defensiveString(src.stock_number_text),
    engine_size_text: defensiveString(src.engine_size_text),
    row_text: defensiveString(src.row_text),
    preview_image_image: defensiveString(src.preview_image_image),
    added_date_date: defensiveFinite(src.added_date_date),
  };
}

const BubbleInventoryHitSchema = Schema.Struct({
  _id: recordIdSchema,
  _source: optAnyJson,
});

const BubbleInventoryResponseSchema = Schema.Struct({
  error: Schema.optionalKey(Schema.Undefined),
  errors: Schema.optionalKey(Schema.Undefined),
  responses: Schema.Array(
    Schema.Struct({
      error: Schema.optionalKey(Schema.Undefined),
      errors: Schema.optionalKey(Schema.Undefined),
      hits: Schema.Struct({
        hits: Schema.Array(BubbleInventoryHitSchema),
      }),
    }),
  ),
});

const BubbleOrgSourceSchema = Schema.Struct({
  _id: optNullStr,
  _type: optNullStr,
  name_text: optNullStr,
  address_city_text: optNullStr,
  address1_geographic_address: Schema.optionalKey(Schema.NullOr(BubbleGeographicAddressSchema)),
  parent_organization_custom_organization: optNullStr,
  website_custom_website: optNullStr,
});

const BubbleOrgMgetDocSchema = Schema.Struct({
  _id: Schema.String,
  _type: optNullStr,
  found: Schema.Boolean,
  error: Schema.optionalKey(Schema.Undefined),
  errors: Schema.optionalKey(Schema.Undefined),
  _source: Schema.optionalKey(BubbleOrgSourceSchema),
});

const BubbleOrgMgetResponseSchema = Schema.Struct({
  error: Schema.optionalKey(Schema.Undefined),
  errors: Schema.optionalKey(Schema.Undefined),
  docs: Schema.Array(BubbleOrgMgetDocSchema),
});

const BubbleWebsiteMgetDocSchema = Schema.Struct({
  _id: Schema.String,
  _type: optNullStr,
  found: Schema.Boolean,
  error: Schema.optionalKey(Schema.Undefined),
  errors: Schema.optionalKey(Schema.Undefined),
  _source: Schema.optionalKey(
    Schema.Struct({
      Slug: optNullStr,
    }),
  ),
});

const BubbleWebsiteMgetResponseSchema = Schema.Struct({
  error: Schema.optionalKey(Schema.Undefined),
  errors: Schema.optionalKey(Schema.Undefined),
  docs: Schema.Array(BubbleWebsiteMgetDocSchema),
});

const BubbleWebsiteGeoSourceSchema = Schema.Struct({
  _type: optNullStr,
  organization_custom_organization: optNullStr,
  name_text: optNullStr,
  address_geographic_address: Schema.optionalKey(Schema.NullOr(BubbleGeographicAddressSchema)),
});

const BubbleWebsiteGeoResponseSchema = Schema.Struct({
  error: Schema.optionalKey(Schema.Undefined),
  responses: Schema.Array(
    Schema.Struct({
      error: Schema.optionalKey(Schema.Undefined),
      hits: Schema.Struct({
        hits: Schema.Array(Schema.Struct({ _source: BubbleWebsiteGeoSourceSchema })),
      }),
    }),
  ),
});

const BubbleInitDataResponseSchema = Schema.Array(
  Schema.Struct({
    type: optNullStr,
    data: BubbleOrgSourceSchema,
    error: Schema.optionalKey(Schema.Undefined),
    errors: Schema.optionalKey(Schema.Undefined),
  }),
);

const ArioDirectoryEntrySchema = Schema.Struct({
  id: uuidSchema,
  slug: Schema.NullOr(Schema.String),
  display_name: Schema.NullOr(Schema.String),
  organization_id: Schema.NullOr(uuidSchema),
  address: optNullStr,
  website_url: optNullStr,
  phone: optNullStr,
  data: Schema.Struct({
    source: optNullStr,
    crush_client_id: optNullStr,
    latitude: optNullNum,
    longitude: optNullNum,
    mapCenter: Schema.optionalKey(Schema.NullOr(Schema.Tuple([Schema.Finite, Schema.Finite]))),
  }),
});

const ArioDirectoryResponseSchema = Schema.Array(ArioDirectoryEntrySchema);

const ArioItemRawSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  yard: Schema.String,
  yard_id: uuidSchema,
  item_rank: posInt,
  total_yard_inventory: nonNegInt,
  vin: optNullStr,
  year: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  make: optNullStr,
  model: optNullStr,
  ario_make: optNullStr,
  ario_model: optNullStr,
  color: optNullStr,
  stock: optNullStr,
  row: optNullStr,
  image_url: optNullStr,
  date_placed: optNullStr,
  ario_date_placed: optNullStr,
  ario_date_removed: optNullStr,
});

const ArioYardMetaRawSchema = Schema.Struct({
  yard: Schema.String,
  returned: nonNegInt,
  total_matching: nonNegInt,
  truncated: Schema.Boolean,
  next_offset: nonNegInt,
});

const ArioGroupedPageResponseSchema = Schema.Struct({
  error: Schema.optionalKey(Schema.Undefined),
  items: Schema.Array(ArioItemRawSchema),
  total: nonNegInt,
  yards_meta: Schema.Array(ArioYardMetaRawSchema),
  extra: optNullJson,
});

const decodeBubbleInventory = Schema.decodeUnknownSync(
  Schema.fromJsonString(BubbleInventoryResponseSchema),
);

const decodeBubbleOrgMget = Schema.decodeUnknownSync(
  Schema.fromJsonString(BubbleOrgMgetResponseSchema),
);

const decodeBubbleWebsiteMget = Schema.decodeUnknownSync(
  Schema.fromJsonString(BubbleWebsiteMgetResponseSchema),
);

const decodeBubbleWebsiteGeo = Schema.decodeUnknownSync(
  Schema.fromJsonString(BubbleWebsiteGeoResponseSchema),
);

const decodeBubbleInitData = Schema.decodeUnknownSync(
  Schema.fromJsonString(BubbleInitDataResponseSchema),
);

const decodeArioDirectory = Schema.decodeUnknownSync(
  Schema.fromJsonString(ArioDirectoryResponseSchema),
);

const decodeArioGroupedPage = Schema.decodeUnknownSync(
  Schema.fromJsonString(ArioGroupedPageResponseSchema),
);

export type BubbleOrgGeo = {
  readonly orgLookup: string;
  readonly lat: number;
  readonly lng: number;
  readonly locationName: string;
  readonly locationCity: string;
  readonly state: string;
  readonly stateAbbr: string;
  readonly address: string | null;
};

export interface BubbleHit {
  readonly id: string;
  readonly source: BubbleInventorySource | null;
}

export type ArioItemRecord = {
  readonly id: string;
  readonly yard: string;
  readonly yardId: string;
  readonly itemRank: number;
  readonly totalYardInventory: number;
  readonly vin: string | null;
  readonly year: string | number | null;
  readonly make: string | null;
  readonly model: string | null;
  readonly arioMake: string | null;
  readonly arioModel: string | null;
  readonly color: string | null;
  readonly stock: string | null;
  readonly row: string | null;
  readonly imageUrl: string | null;
  readonly datePlaced: string | null;
  readonly arioDatePlaced: string | null;
  readonly arioDateRemoved: string | null;
};

export interface ArioYardMeta {
  readonly yard: string;
  readonly returned: number;
  readonly totalMatching: number;
  readonly truncated: boolean;
  readonly nextOffset: number;
}

export interface ArioParsedGroupPage {
  readonly total: number;
  readonly metaBySlug: ReadonlyMap<string, ArioYardMeta>;
  readonly itemsBySlug: ReadonlyMap<string, readonly ArioItemRecord[]>;
}

export type BubbleOrgDecision = "independent" | "direct-provider" | "unresolved";

export interface ParsedBubbleOrgRecord {
  readonly id: string;
  readonly orgLookup: string;
  readonly decision: BubbleOrgDecision;
  readonly geo: BubbleOrgGeo | null;
  readonly websiteId: string | null;
}

export function extractOrgRecordId(reference: string): string | null {
  const match = RECORD_REF_RE.exec(reference.trim());

  return match?.[1] ?? null;
}

export function hasKnownCity(city: string): boolean {
  const trimmed = city.trim();

  return trimmed.length > 0 && trimmed.toLowerCase() !== "unknown";
}

function buildBubbleSearchEnvelope(input: {
  readonly type: string;
  readonly constraints: readonly JsonValue[];
  readonly sortsList: readonly JsonValue[];
  readonly n: number;
}): JsonValue {
  return {
    appname: AUTORECYCLER_BUBBLE_APP_NAME,
    app_version: "live",
    searches: [
      {
        appname: AUTORECYCLER_BUBBLE_APP_NAME,
        app_version: "live",
        type: input.type,
        constraints: [...input.constraints],
        sorts_list: [...input.sortsList],
        from: 0,
        search_path: BUBBLE_SEARCH_PATH,
        situation: "initial search",
        n: input.n,
      },
    ],
  };
}

function baseInventoryConstraints(beforeId: string | null): JsonValue[] {
  const constraints: JsonValue[] = [
    { key: "deleted_boolean", value: true, constraint_type: "not equal" },
    { key: "visible_boolean", value: true, constraint_type: "equals" },
  ];

  if (beforeId !== null) {
    constraints.push({ key: "_id", value: beforeId, constraint_type: "less than" });
  }

  return constraints;
}

export function buildBubbleFreshnessPageRequest(
  beforeId: string | null,
  asOf: number,
  pageIndex: number,
): PageRequest {
  const constraints = baseInventoryConstraints(beforeId);

  constraints.push({
    key: "added_date_date",
    constraint_type: "greater than",
    value: asOf - AUTORECYCLER_FRESHNESS_WINDOW_MS - 1,
  });
  constraints.push({
    key: "added_date_date",
    constraint_type: "less than",
    value: asOf + 1,
  });

  const payload = buildBubbleSearchEnvelope({
    type: "custom.inventorysearch",
    constraints,
    sortsList: [{ sort_field: "_id", descending: true }],
    n: AUTORECYCLER_PAGE_SIZE,
  });

  return {
    key: `bubble:freshness:${pageIndex}:${beforeId ?? "start"}`,
    kind: "directory",
    url: `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`,
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify(encryptBubbleObfuscatedBody(payload, AUTORECYCLER_BUBBLE_APP_NAME)),
    extraHeaders: BUBBLE_HEADERS,
    expectedMime: "application/json",
  };
}

export function buildBubbleGlobalPageRequest(
  beforeId: string | null,
  pageIndex: number,
): PageRequest {
  const payload = buildBubbleSearchEnvelope({
    type: "custom.inventorysearch",
    constraints: baseInventoryConstraints(beforeId),
    sortsList: [{ sort_field: "_id", descending: true }],
    n: AUTORECYCLER_PAGE_SIZE,
  });

  return {
    key: `bubble:global:${pageIndex}:${beforeId ?? "start"}`,
    kind: "listing",
    url: `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`,
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify(encryptBubbleObfuscatedBody(payload, AUTORECYCLER_BUBBLE_APP_NAME)),
    extraHeaders: BUBBLE_HEADERS,
    expectedMime: "application/json",
  };
}

export function buildBubbleMgetRequest(key: string, ids: readonly string[]): PageRequest {
  const payload: JsonValue = {
    appname: AUTORECYCLER_BUBBLE_APP_NAME,
    app_version: "live",
    ids: [...ids],
  };

  return {
    key,
    kind: "directory",
    url: `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/mget`,
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify(encryptBubbleObfuscatedBody(payload, AUTORECYCLER_BUBBLE_APP_NAME)),
    extraHeaders: BUBBLE_HEADERS,
    expectedMime: "application/json",
  };
}

export function buildBubbleWebsiteGeoSearchRequest(orgLookup: string): PageRequest {
  const payload = buildBubbleSearchEnvelope({
    type: "custom.website",
    constraints: [
      {
        key: "organization_custom_organization",
        value: [orgLookup],
        constraint_type: "in",
      },
    ],
    sortsList: [],
    n: 1,
  });

  return {
    key: `bubble:geo-website:${orgLookup}`,
    kind: "directory",
    url: `${AUTORECYCLER_BUBBLE_ORIGIN}/elasticsearch/msearch`,
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify(encryptBubbleObfuscatedBody(payload, AUTORECYCLER_BUBBLE_APP_NAME)),
    extraHeaders: BUBBLE_HEADERS,
    expectedMime: "application/json",
  };
}

export function buildBubbleDetailsInitRequest(
  orgLookup: string,
  inventoryIdSeed: string,
): PageRequest {
  const location = encodeURIComponent(`${AUTORECYCLER_BUBBLE_ORIGIN}/details/${inventoryIdSeed}`);

  return {
    key: `bubble:geo-init:${orgLookup}`,
    kind: "directory",
    url: `${AUTORECYCLER_BUBBLE_ORIGIN}/api/1.1/init/data?location=${location}`,
    method: "GET",
    expectedMime: "application/json",
  };
}

export interface ParsedBubbleInventoryPage {
  readonly hits: readonly BubbleHit[];
  readonly lastId: string | null;
}

export function parseBubbleInventoryPage(
  raw: string,
  beforeId: string | null,
): ParsedBubbleInventoryPage {
  const parsed = decodeBubbleInventory(raw);

  if (parsed.responses.length !== 1 || parsed.responses[0] === undefined) {
    throw new Error("Bubble inventory search did not return exactly 1 response entry.");
  }

  const rawHits = parsed.responses[0].hits.hits;

  if (rawHits.length > AUTORECYCLER_PAGE_SIZE) {
    throw new Error(
      `Bubble inventory search returned ${rawHits.length} hits (exceeds page size ${AUTORECYCLER_PAGE_SIZE}).`,
    );
  }

  const hits: BubbleHit[] = [];
  let previous = beforeId;

  for (const item of rawHits) {
    if (previous !== null && item._id >= previous) {
      throw new Error(
        `Bubble inventory search returned record ${item._id} before ${previous}; expected strictly decreasing record IDs.`,
      );
    }

    previous = item._id;
    hits.push({ id: item._id, source: normalizeBubbleSource(item._source) });
  }

  const last = hits.at(-1);

  return { hits, lastId: last?.id ?? null };
}

function ownsOrganization(value: string | null | undefined, expectedOrg: string): boolean {
  if (value === undefined || value === null) return false;
  const actual = value.trim();
  const recordId = extractOrgRecordId(expectedOrg);

  return recordId !== null && (actual === expectedOrg || actual === recordId);
}

type GeoBlockInput = typeof BubbleGeographicAddressSchema.Type;

function parseGeoBlock(
  geo: GeoBlockInput | null | undefined,
  orgLookup: string,
  nameText: string | null | undefined,
  fallbackCity: string | null | undefined,
): BubbleOrgGeo | null {
  if (geo === undefined || geo === null) return null;

  const components = geo.components ?? undefined;
  const state = components?.state ?? "";
  const stateAbbr = components?.["state code"] ?? "";
  const compCity = components?.city ?? "";

  const city = hasKnownCity(compCity) ? compCity : (fallbackCity ?? "");
  const trimmedName = nameText?.trim() ?? "";
  const trimmedCity = city.trim();
  const region = normalizeAutorecyclerRegion(state, stateAbbr);

  return {
    orgLookup,
    lat: geo.lat,
    lng: geo.lng,
    locationName: trimmedName.length > 0 ? trimmedName : "AutoRecycler",
    locationCity: trimmedCity.length > 0 ? trimmedCity : "Unknown",
    state: region.state || "Unknown",
    stateAbbr: region.stateAbbr,
    address: geo.address ?? null,
  };
}

type OrgSourceInput = typeof BubbleOrgSourceSchema.Type;

function parseOrgGeoFromSource(
  docId: string | undefined,
  docType: string | null | undefined,
  src: OrgSourceInput,
  expectedOrg: string,
): BubbleOrgGeo | null {
  const want = expectedOrg.trim();

  if (want.length === 0) return null;

  const ids = [docId, src._id ?? undefined].filter((v): v is string => v !== undefined);

  const types = [docType ?? undefined, src._type ?? undefined].filter(
    (v): v is string => v !== undefined,
  );

  if (
    ids.length === 0 ||
    !ids.every((id) => ownsOrganization(id, want)) ||
    types.length === 0 ||
    !types.every((t) => t === "custom.organization")
  ) {
    return null;
  }

  const parsed = parseGeoBlock(
    src.address1_geographic_address,
    want,
    src.name_text,
    src.address_city_text,
  );

  return parsed !== null && hasKnownCity(parsed.locationCity) ? parsed : null;
}

export function parseBubbleOrgMget(
  raw: string,
  expectedIds: readonly string[],
): readonly ParsedBubbleOrgRecord[] {
  const parsed = decodeBubbleOrgMget(raw);
  const expectedSet = new Set(expectedIds);
  const seen = new Set<string>();
  const out: ParsedBubbleOrgRecord[] = [];

  for (const doc of parsed.docs) {
    const id = extractOrgRecordId(doc._id);

    if (id === null || !expectedSet.has(id) || seen.has(id)) {
      throw new Error(`Unexpected or duplicate organization record "${doc._id}".`);
    }

    seen.add(id);
    const orgLookup = `${AUTORECYCLER_LOOKUP_PREFIX}${id}`;

    if (!doc.found) {
      if (
        (doc._type !== undefined && doc._type !== null && doc._type !== "custom.organization") ||
        doc._source !== undefined
      ) {
        throw new Error(`Malformed missing organization record "${id}".`);
      }

      out.push({
        id,
        orgLookup,
        decision: DIRECT_PROVIDER_ORGANIZATIONS.has(id) ? "direct-provider" : "unresolved",
        geo: null,
        websiteId: null,
      });
      continue;
    }

    if (doc._type !== "custom.organization" || doc._source === undefined) {
      throw new Error(`Malformed found organization record "${id}".`);
    }

    const src = doc._source;

    if (src._id !== undefined && src._id !== null && extractOrgRecordId(src._id) !== id) {
      throw new Error(`Contradictory organization source _id on "${id}".`);
    }

    if (src._type !== undefined && src._type !== null && src._type !== "custom.organization") {
      throw new Error(`Wrong organization source _type on "${id}".`);
    }

    const parentRef = src.parent_organization_custom_organization;
    let parentId: string | null = null;

    if (parentRef !== undefined && parentRef !== null) {
      parentId = extractOrgRecordId(parentRef);

      if (parentId === null) {
        throw new Error(`Invalid parent organization reference "${parentRef}" on "${id}".`);
      }
    }

    const isDirect =
      DIRECT_PROVIDER_ORGANIZATIONS.has(id) ||
      (parentId !== null && DIRECT_PROVIDER_ORGANIZATIONS.has(parentId));

    const websiteId =
      src.website_custom_website !== undefined && src.website_custom_website !== null
        ? extractOrgRecordId(src.website_custom_website)
        : null;

    const geo = isDirect ? null : parseOrgGeoFromSource(id, "custom.organization", src, orgLookup);

    out.push({
      id,
      orgLookup,
      decision: isDirect ? "direct-provider" : "independent",
      geo,
      websiteId,
    });
  }

  if (seen.size !== expectedSet.size) {
    throw new Error(
      `Incomplete Bubble organization mget response: received ${seen.size} of ${expectedSet.size}.`,
    );
  }

  return out;
}

export function parseBubbleWebsiteMget(
  raw: string,
  expectedIds: readonly string[],
): ReadonlyMap<string, string | null> {
  const parsed = decodeBubbleWebsiteMget(raw);
  const expectedSet = new Set(expectedIds);
  const result = new Map<string, string | null>();

  for (const doc of parsed.docs) {
    const id = extractOrgRecordId(doc._id);

    if (id === null || !expectedSet.has(id) || result.has(id)) {
      throw new Error(`Unexpected or duplicate website record "${doc._id}".`);
    }

    if (!doc.found) {
      result.set(id, null);
      continue;
    }

    if (doc._type !== "custom.website" || doc._source === undefined) {
      throw new Error(`Malformed found website record "${id}".`);
    }

    const rawSlug = doc._source.Slug;

    if (rawSlug !== undefined && rawSlug !== null && !SLUG_RE.test(rawSlug)) {
      throw new Error(`Invalid website Slug "${rawSlug}" on "${id}".`);
    }

    result.set(id, `${AUTORECYCLER_BUBBLE_ORIGIN}/inventory/${rawSlug ?? id}`);
  }

  if (result.size !== expectedSet.size) {
    throw new Error(
      `Incomplete Bubble website mget response: received ${result.size} of ${expectedSet.size}.`,
    );
  }

  return result;
}

export function parseBubbleWebsiteGeoSearch(raw: string, expectedOrg: string): BubbleOrgGeo | null {
  const parsed = decodeBubbleWebsiteGeo(raw);

  if (parsed.responses.length !== 1 || parsed.responses[0] === undefined) {
    throw new Error(`Malformed Bubble website geo search for ${expectedOrg}.`);
  }

  const hits = parsed.responses[0].hits.hits;

  if (hits.length > 1) {
    throw new Error(`Too many website geo hits for ${expectedOrg}.`);
  }

  const hit = hits[0];

  if (hit === undefined) return null;

  const src = hit._source;

  if (
    !ownsOrganization(src.organization_custom_organization, expectedOrg) ||
    (src._type !== undefined && src._type !== null && src._type !== "custom.website")
  ) {
    throw new Error(`Website geo record does not belong to organization ${expectedOrg}.`);
  }

  const geo = parseGeoBlock(src.address_geographic_address, expectedOrg, src.name_text, null);

  return geo !== null && hasKnownCity(geo.locationCity) ? geo : null;
}

export function parseBubbleDetailsInitData(raw: string, expectedOrg: string): BubbleOrgGeo | null {
  const rows = decodeBubbleInitData(raw);

  for (const row of rows) {
    if (
      row.type === "custom.organization" ||
      row.data._type === "custom.organization" ||
      ownsOrganization(row.data._id, expectedOrg)
    ) {
      const id = row.data._id;

      if (id === undefined || id === null || extractOrgRecordId(id) === null) {
        throw new Error(`Details init/data organization row missing valid _id for ${expectedOrg}.`);
      }

      const geo = parseOrgGeoFromSource(undefined, row.type, row.data, expectedOrg);

      if (geo !== null) return geo;
    }
  }

  return null;
}

export function isVinlessBubbleCatalogRecord(src: BubbleInventorySource): boolean {
  const vinText = src.vin_text ?? "";
  const invId = src.inventory_id_text?.trim() ?? "";
  const org = src.organization_custom_organization?.trim() ?? "";

  return vinText.trim().length === 0 && RECORD_REF_RE.test(invId) && RECORD_REF_RE.test(org);
}

export interface ParsedMakeModel {
  readonly make: string;
  readonly model: string;
}

export function parseAutorecyclerMakeModel(rest: string): ParsedMakeModel {
  const trimmed = rest.trim();
  const canonicalPrefix = matchCanonicalMakePrefix(trimmed);

  if (canonicalPrefix !== null) {
    return {
      make: canonicalPrefix.make,
      model: trimmed.slice(canonicalPrefix.end).trim(),
    };
  }

  const space = trimmed.indexOf(" ");

  if (space === -1) {
    return { make: normalizeCanonicalMake(trimmed), model: "" };
  }

  return {
    make: normalizeCanonicalMake(trimmed.slice(0, space)),
    model: trimmed.slice(space + 1).trim(),
  };
}

export function parseAutorecyclerNameText(
  nameText: string | null | undefined,
  vehicleYearNumber: number | null | undefined,
): { readonly year: number; readonly make: string; readonly model: string } | null {
  const fallbackYear =
    vehicleYearNumber !== undefined &&
    vehicleYearNumber !== null &&
    Number.isFinite(vehicleYearNumber)
      ? vehicleYearNumber
      : 0;

  const trimmed = nameText?.trim() ?? "";

  if (trimmed.length > 0) {
    const match = /^(\d{4})\s+(.+)$/u.exec(trimmed);

    if (match?.[1] !== undefined && match[2] !== undefined) {
      const parsedYear = Number.parseInt(match[1], 10);
      const year = Number.isFinite(parsedYear) ? parsedYear : fallbackYear;
      const { make, model } = parseAutorecyclerMakeModel(match[2].trim());

      return { year: year || fallbackYear, make, model };
    }
  }

  if (fallbackYear <= 0 || trimmed.length === 0) return null;

  const { make, model } = parseAutorecyclerMakeModel(trimmed);

  return { year: fallbackYear, make, model };
}

function normalizeBubbleImageUrl(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null || raw.length === 0) return null;

  return raw.startsWith("//") ? `https:${raw}` : raw;
}

function addedDateToIso(ms: number | null | undefined): string | null {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return null;
  const date = new Date(ms);

  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function transformBubbleHitToVehicle(
  src: BubbleInventorySource,
  yard: YardDefinition,
): VehicleResult {
  const rawVin = src.vin_text?.trim() ?? "";
  const inventoryId = src.inventory_id_text?.trim() ?? "";
  const parts = parseAutorecyclerNameText(src.name_text, src.vehicle_year_number);
  const identityYear = parts?.year ?? src.vehicle_year_number ?? null;

  const vin =
    rawVin.length > 0
      ? inventoryVin(
          rawVin,
          identityYear !== null && Number.isFinite(identityYear) ? String(identityYear) : "",
        )
      : null;

  const stock = src.stock_number_text?.trim() || null;

  const ctx = {
    stockNumber: stock,
    partialVin: rawVin || null,
    year: parts?.year ?? null,
    make: parts?.make ?? null,
    model: parts?.model || null,
  };

  if (vin === null) {
    return VehicleResult.rejected("Invalid or missing Bubble VIN.", undefined, ctx);
  }

  if (
    inventoryId.length === 0 ||
    parts === null ||
    parts.model.length === 0 ||
    !Number.isInteger(parts.year)
  ) {
    return VehicleResult.rejected("Invalid Bubble vehicle metadata.", vin, ctx);
  }

  const org = src.organization_custom_organization?.trim() ?? "";

  if (org !== yard.code) {
    return VehicleResult.rejected("Bubble organization mismatch.", vin, ctx);
  }

  if (yard.lat === null || yard.lng === null) {
    return VehicleResult.rejected("Yard missing coordinates.", vin, ctx);
  }

  const color =
    src.exterior_color_text !== undefined && src.exterior_color_text !== null
      ? normalizeCanonicalColor(src.exterior_color_text)
      : null;

  const engine = VehicleEngine.normalize(src.engine_size_text ?? null);
  const row = src.row_text?.trim() || null;

  return VehicleResult.accepted({
    source: "autorecycler",
    vin,
    year: parts.year,
    make: parts.make,
    model: parts.model,
    color,
    stockNumber: stock,
    imageUrl: normalizeBubbleImageUrl(src.preview_image_image),
    availableDate: addedDateToIso(src.added_date_date),
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.stateName,
    stateAbbr: yard.state,
    lat: yard.lat,
    lng: yard.lng,
    section: null,
    row,
    space: null,
    detailsUrl: buildBubbleDetailsUrl(yard.code, parts.make, parts.model),
    partsUrl: null,
    pricesUrl: null,
    engine,
    trim: null,
    transmission: null,
  });
}

export function buildBubbleYardDefinition(
  geo: BubbleOrgGeo,
  websiteUrl: string | null,
): YardDefinition {
  return {
    code: geo.orgLookup,
    name: geo.locationName,
    operator: null,
    address: geo.address,
    city: geo.locationCity,
    state: geo.stateAbbr,
    stateName: geo.state,
    postalCode: null,
    lat: geo.lat,
    lng: geo.lng,
    websiteUrl,
    phone: null,
    email: null,
    service: YardService.resolve("autorecycler", geo.orgLookup),
    initialMinimumCount: 0,
  };
}

export function extractArioBundlePath(html: string): string {
  const match = /<script\b[^>]*\bsrc="(\/assets\/index-[\w-]+\.js)"/u.exec(html);

  if (match?.[1] === undefined) {
    throw new Error("Ario public inventory bundle script tag was not found.");
  }

  return match[1];
}

export function extractArioPublishableKey(js: string): string {
  const match = /"(sb_publishable_[A-Za-z0-9_-]+)"/u.exec(js);

  if (match?.[1] === undefined) {
    throw new Error("Ario publishable key was not found in its public bundle.");
  }

  return match[1];
}

export function buildArioDirectoryRequest(apiKey: string): PageRequest {
  return {
    key: "ario:directory",
    kind: "directory",
    url: `${ARIO_API_ORIGIN}/rest/v1/yards?select=id,slug,display_name,organization_id,address,city,state,website_url,phone,data&customer_facing_visible=eq.true`,
    method: "GET",
    extraHeaders: arioApiHeaders(apiKey),
    expectedMime: "application/json",
    allowedStatuses: [200],
  };
}

const ArioSearchBodySchema = Schema.Struct({
  yard_list: Schema.Array(Schema.String),
});

const decodeArioSearchBody = Schema.decodeUnknownSync(Schema.fromJsonString(ArioSearchBodySchema));

export function parseArioSearchRequestSlugs(rawBody: string | undefined): readonly string[] | null {
  if (rawBody === undefined || rawBody.length === 0) return null;

  return decodeArioSearchBody(rawBody).yard_list;
}

export function buildArioSearchPageRequest(input: {
  readonly key: string;
  readonly apiKey: string;
  readonly slugs: readonly string[];
  readonly offset: number;
  readonly yardCode?: string | undefined;
}): PageRequest {
  return {
    key: input.key,
    kind: "listing",
    url: `${ARIO_API_ORIGIN}/functions/v1/search-inventory`,
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({
      yard_list: [...input.slugs],
      per_yard_limit: ARIO_PER_YARD_LIMIT,
      item_rank_offset: input.offset,
      start_year: null,
      end_year: null,
      input_make: null,
      input_model: null,
    }),
    extraHeaders: arioApiHeaders(input.apiKey),
    expectedMime: "application/json",
    yardCode: input.yardCode,
  };
}

export function parseArioDirectory(raw: string): ReadonlyMap<string, YardDefinition> {
  const rows = decodeArioDirectory(raw);
  const bySlug = new Map<string, (typeof ArioDirectoryEntrySchema.Type)[]>();

  for (const row of rows) {
    if (row.slug === null) continue;
    const list = bySlug.get(row.slug) ?? [];
    list.push(row);
    bySlug.set(row.slug, list);
  }

  const resolved = new Map<string, YardDefinition>();

  for (const config of ARIO_CUSTOMER_YARDS) {
    const matches = bySlug.get(config.slug) ?? [];
    const entry = matches[0];
    const displayName = entry?.display_name?.trim() ?? "";

    if (
      matches.length !== 1 ||
      entry === undefined ||
      displayName.length === 0 ||
      entry.id !== config.id ||
      entry.organization_id !== config.organizationId
    ) {
      throw new Error(
        `Ario customer ${config.slug} is missing or changed ownership in public directory.`,
      );
    }

    if (
      config.nativeFeed !== undefined &&
      (entry.data.source !== config.nativeFeed.source ||
        entry.data.crush_client_id !== config.nativeFeed.clientId)
    ) {
      throw new Error(
        `Ario customer ${config.slug} changed native feed authority (expected ${config.nativeFeed.source}/${config.nativeFeed.clientId}).`,
      );
    }

    const lat =
      config.locationOverride?.lat ?? entry.data.latitude ?? entry.data.mapCenter?.[1] ?? null;

    const lng =
      config.locationOverride?.lng ?? entry.data.longitude ?? entry.data.mapCenter?.[0] ?? null;

    if (
      lat === null ||
      lng === null ||
      Math.abs(lat) > 90 ||
      Math.abs(lng) > 180 ||
      (lat === 0 && lng === 0)
    ) {
      throw new Error(`Ario customer ${config.slug} has no valid yard coordinates.`);
    }

    const rawAddress = config.locationOverride?.address ?? entry.address ?? null;
    const address = rawAddress !== null && rawAddress.length > 0 ? rawAddress : null;
    const code = arioLocationCode(config);
    const region = normalizeAutorecyclerRegion("", config.state);

    resolved.set(config.slug, {
      code,
      name: displayName,
      operator: null,
      address,
      city: config.city,
      state: region.stateAbbr,
      stateName: region.state,
      postalCode: null,
      lat,
      lng,
      websiteUrl: `${ARIO_ORIGIN}/yard/${config.slug}`,
      phone: null,
      email: null,
      service: YardService.resolve("autorecycler", code),
      initialMinimumCount: config.minimumInventory ?? 0,
    });
  }

  return resolved;
}

export function parseArioGroupedPage(
  raw: string,
  expectedSlugs: readonly string[],
  offset: number,
): ArioParsedGroupPage {
  const parsed = decodeArioGroupedPage(raw);

  if (
    parsed.items.length > expectedSlugs.length * ARIO_PER_YARD_LIMIT ||
    parsed.yards_meta.length !== expectedSlugs.length
  ) {
    throw new Error("Ario grouped search returned missing or unexpected envelope counts.");
  }

  const expectedSet = new Set(expectedSlugs);
  const metaBySlug = new Map<string, ArioYardMeta>();

  for (const rawMeta of parsed.yards_meta) {
    if (
      !expectedSet.has(rawMeta.yard) ||
      metaBySlug.has(rawMeta.yard) ||
      rawMeta.total_matching > ARIO_RANK_CEILING
    ) {
      throw new Error(`Ario yards_meta failed validation for "${rawMeta.yard}".`);
    }

    metaBySlug.set(rawMeta.yard, {
      yard: rawMeta.yard,
      returned: rawMeta.returned,
      totalMatching: rawMeta.total_matching,
      truncated: rawMeta.truncated,
      nextOffset: rawMeta.next_offset,
    });
  }

  if (metaBySlug.size !== expectedSlugs.length) {
    throw new Error("Ario grouped search omitted expected yards.");
  }

  const itemsBySlug = new Map<string, ArioItemRecord[]>(
    expectedSlugs.map((slug) => [slug, []] as const),
  );

  for (const rawItem of parsed.items) {
    const bucket = itemsBySlug.get(rawItem.yard);

    if (bucket === undefined) {
      throw new Error(`Ario grouped search returned unexpected yard "${rawItem.yard}".`);
    }

    bucket.push({
      id: rawItem.id,
      yard: rawItem.yard,
      yardId: rawItem.yard_id,
      itemRank: rawItem.item_rank,
      totalYardInventory: rawItem.total_yard_inventory,
      vin: rawItem.vin ?? null,
      year: rawItem.year ?? null,
      make: rawItem.make ?? null,
      model: rawItem.model ?? null,
      arioMake: rawItem.ario_make ?? null,
      arioModel: rawItem.ario_model ?? null,
      color: rawItem.color ?? null,
      stock: rawItem.stock ?? null,
      row: rawItem.row ?? null,
      imageUrl: rawItem.image_url ?? null,
      datePlaced: rawItem.date_placed ?? null,
      arioDatePlaced: rawItem.ario_date_placed ?? null,
      arioDateRemoved: rawItem.ario_date_removed ?? null,
    });
  }

  for (const slug of expectedSlugs) {
    const config = ARIO_YARD_BY_SLUG.get(slug);
    const meta = metaBySlug.get(slug);
    const items = itemsBySlug.get(slug);

    if (config === undefined || meta === undefined || items === undefined) {
      throw new Error(`Ario internal yard lookup failed for "${slug}".`);
    }

    if (meta.returned !== items.length || items.length > ARIO_PER_YARD_LIMIT) {
      throw new Error(
        `Ario ${slug} returned ${items.length} items against yards_meta.returned=${meta.returned}.`,
      );
    }

    let previousRank = offset;
    const seenIds = new Set<string>();

    for (const item of items) {
      if (
        item.yardId !== config.id ||
        item.itemRank <= previousRank ||
        item.itemRank > offset + ARIO_PER_YARD_LIMIT ||
        item.totalYardInventory !== meta.totalMatching ||
        seenIds.has(item.id)
      ) {
        throw new Error(
          `Ario ${slug} returned contradictory ownership, rank, or duplicate item ${item.id}.`,
        );
      }

      previousRank = item.itemRank;
      seenIds.add(item.id);
    }
  }

  return { total: parsed.total, metaBySlug, itemsBySlug };
}

export function arioDateIso(
  item: Pick<ArioItemRecord, "arioDatePlaced" | "datePlaced">,
): string | null {
  const date = item.arioDatePlaced || item.datePlaced;

  if (!date || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) return null;
  const ms = Date.parse(`${date}T00:00:00.000Z`);

  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date
    ? new Date(ms).toISOString()
    : null;
}

export function httpsVehiclePhoto(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const url = URL.parse(raw);

  if (
    url === null ||
    url.protocol !== "https:" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    PLACEHOLDER_PHOTO_RE.test(url.pathname)
  ) {
    return null;
  }

  const name = url.pathname.split("/").at(-1) ?? "";

  if (name.length === 0) return null;

  return !name.includes(".") || PHOTO_EXT_RE.test(name) ? url.href : null;
}

/** Ario lists photos comma-separated, sometimes led by bare filenames or "null". */
export function arioPhotoUrl(raw: string | null | undefined): string | null {
  for (const part of raw?.split(",") ?? []) {
    const value = part.trim();
    const photo = httpsVehiclePhoto(value.startsWith("//") ? `https:${value}` : value);

    if (photo !== null) return photo;
  }

  return null;
}

export function baughmansPhotoCandidate(stock: string | null | undefined): string | null {
  const trimmed = stock?.trim() ?? "";

  if (trimmed.length === 0 || !STOCK_FILE_RE.test(trimmed)) return null;

  return `${BAUGHMANS_PHOTO_HOST}/${trimmed}.JPG`;
}

export function transformArioItemToVehicle(
  item: ArioItemRecord,
  yard: YardDefinition,
  config: ArioCustomerYard,
  resolvedImageUrl: string | null,
): VehicleResult {
  const year = Number(item.year);
  const parseVin = requiresArioCheckDigit(config) ? inventoryVinWithCheckDigit : inventoryVin;
  const vin = parseVin(item.vin ?? "", String(item.year ?? ""));
  const make = normalizeCanonicalMake(item.arioMake || item.make || "");
  const model = (item.arioModel || item.model || "").trim();
  const stock = item.stock || null;

  const ctx = {
    stockNumber: stock,
    partialVin: item.vin || null,
    year: Number.isInteger(year) ? year : null,
    make: make || null,
    model: model || null,
  };

  if (
    vin === null ||
    !Number.isInteger(year) ||
    year < 1886 ||
    year > 2100 ||
    make.length === 0 ||
    model.length === 0
  ) {
    return VehicleResult.rejected(
      vin === null ? "Invalid Ario VIN." : "Invalid Ario YMM.",
      vin ?? undefined,
      ctx,
    );
  }

  if (yard.lat === null || yard.lng === null) {
    return VehicleResult.rejected("Ario yard missing coordinates.", vin, ctx);
  }

  return VehicleResult.accepted({
    source: "autorecycler",
    vin,
    year,
    make,
    model,
    color: normalizeCanonicalColor(item.color ?? ""),
    stockNumber: stock,
    imageUrl: resolvedImageUrl,
    availableDate: arioDateIso(item),
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.stateName,
    stateAbbr: yard.state,
    lat: yard.lat,
    lng: yard.lng,
    section: null,
    row: item.row || null,
    space: null,
    detailsUrl: buildArioDetailsUrl(item.yard, item.id),
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  });
}
