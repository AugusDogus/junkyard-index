import {
  Schema,
  VehicleResult,
  documentedOverride,
  inventoryVin,
  inventoryVinWithCheckDigit,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  type HtmlTableMalformedRow,
  type IngestionSource,
  type JsonValue,
  type PageRequest,
  type PhotoMirrorRequest,
  type RejectedRowObservation,
  type YardDefinition,
} from "../engine/public.ts";
import {
  VINPLUS_MAX_YEAR,
  VINPLUS_MIN_YEAR,
  VINPLUS_SILENT_CAP,
  sortVinplusStrings,
  vinplusQuerySignature,
  type VinplusSearchQuery,
} from "./vinplus-planner.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "./transient-statuses.ts";

export const VINPLUS_API = "https://inventory-search-api-581547763015.us-central1.run.app";
export const VINPLUS_SEARCH_URL = `${VINPLUS_API}/searchVehicleHttp`;
export const VINPLUS_APP_ORIGIN = "https://vinplus.texnrewards.com";

const YEAR_SCHEMA = Schema.Int.check(
  Schema.isBetween({ minimum: VINPLUS_MIN_YEAR, maximum: VINPLUS_MAX_YEAR }),
);

const OPTIONAL_JSON = Schema.optionalKey(Schema.Json);
const MAX_SEARCH_MATCHES = 10_000;

export type VinplusNativeRow = {
  readonly stock: string;
  readonly year: number | null;
  readonly make: string;
  readonly model: string;
  readonly color: string | null;
  readonly row: string | null;
  readonly section: string | null;
  readonly space: string | null;
  readonly availableDate: string | null;
  readonly imageUrl: string | null;
  readonly detailsUrl: string | null;
  readonly partsUrl: string | null;
  readonly pricesUrl: string | null;
  readonly engine: string | null;
  readonly trim: string | null;
  readonly transmission: string | null;
};

export interface VinplusNativeRowInput {
  readonly stock: string | null;
  readonly year: number | null;
  readonly make: string;
  readonly model: string;
  readonly color?: string | null | undefined;
  readonly row?: string | null | undefined;
  readonly section?: string | null | undefined;
  readonly space?: string | null | undefined;
  readonly availableDate?: string | null | undefined;
  readonly imageUrl?: string | null | undefined;
  readonly detailsUrl?: string | null | undefined;
  readonly partsUrl?: string | null | undefined;
  readonly pricesUrl?: string | null | undefined;
  readonly engine?: string | null | undefined;
  readonly trim?: string | null | undefined;
  readonly transmission?: string | null | undefined;
  readonly invalidReason?: string | undefined;
}

export function vinplusMalformedRows(
  rows: readonly HtmlTableMalformedRow[],
): readonly VinplusNativeRowInput[] {
  return rows.map((row) => ({
    stock: null,
    year: null,
    make: "",
    model: "",
    invalidReason: `Malformed table row (${row.cells.length} cells vs ${row.expectedColumns} headers).`,
  }));
}

export interface VinplusRosterPageRequest {
  readonly keySuffix: string;
  readonly url: string;
  readonly method?: "GET" | "POST" | undefined;
  readonly contentType?: "application/json" | "application/x-www-form-urlencoded" | undefined;
  readonly body?: string | undefined;
}

export type VinplusInventoryEntryResult =
  | { readonly kind: "rows"; readonly rows: readonly VinplusNativeRowInput[] }
  | { readonly kind: "pages"; readonly pages: readonly VinplusRosterPageRequest[] };

export interface VinplusYardCommonConfig {
  readonly yard: YardDefinition;
  readonly vendorName: string;
  readonly appUrl?: string | undefined;
  readonly configUrl?: string | undefined;
  readonly hiddenSearch?: boolean | undefined;
}

export type VinplusApiPhotoPolicy =
  | { readonly kind: "none" }
  | {
      readonly kind: "head-check";
      readonly validateUrl: (raw: string | null, stock: string) => string | null;
    }
  | {
      readonly kind: "mirror";
      readonly resolveMirror: (raw: string | null, stock: string) => PhotoMirrorRequest | null;
    };

export interface ResolvedVinplusBaseYard {
  readonly yard: YardDefinition;
  readonly operatorId: string;
  readonly locationId: string | null;
  readonly vendorName: string;
  readonly stockPattern: RegExp;
  readonly appUrl: string;
  readonly configUrl: string;
  readonly hiddenSearch?: boolean | undefined;
}

export type VinplusStoredApiRecord = {
  readonly stock: string;
  readonly year: number;
  readonly vin: string | null;
  readonly make: string | null;
  readonly model: string | null;
  readonly stableSignature: string;
  readonly hasConflict: boolean;
  readonly conflictDetail: string | null;
};

export type VinplusApiMatch = {
  readonly record: VinplusStoredApiRecord;
  readonly color: string | null;
  readonly row: string | null;
  readonly availableDate: string | null;
  readonly imageUrl: string | null;
  readonly engine: string | null;
  readonly transmission: string | null;
};

export interface VinplusJoinedRow {
  readonly native: VinplusNativeRow;
  readonly api: VinplusStoredApiRecord;
  readonly apiMatch?: VinplusApiMatch | undefined;
}

export type VinplusYardState = {
  readonly pendingRosterPages: number;
  readonly roster: readonly VinplusNativeRow[];
  readonly queries: Readonly<Record<string, VinplusSearchQuery>>;
  readonly pendingQueries: number;
  readonly nextQueryId: number;
  readonly seenQueryKeys: readonly string[];
  readonly apiByStock: Readonly<Record<string, VinplusApiMatch>>;
  readonly pendingPhotoChecks: Readonly<Record<string, VinplusApiMatch>>;
};

export type VinplusPlatformState = {
  readonly yards: Readonly<Record<string, VinplusYardState>>;
};

export type ParsedVinplusSearch =
  | {
      readonly kind: "capped";
      readonly matchCount: number;
      readonly literalMakes: readonly string[];
      readonly literalModels: readonly string[];
    }
  | {
      readonly kind: "complete";
      readonly matchCount: number;
      readonly records: readonly VinplusApiMatch[];
      readonly demoRejected: readonly RejectedRowObservation[];
    };

export function vinplusOptionalText(value: JsonValue | undefined): string | null {
  if (!Schema.is(Schema.String)(value)) return null;
  const text = value.trim();

  if (
    text.length === 0 ||
    text.length > 100 ||
    /[<>]/u.test(text) ||
    [...text].some((ch) => ch.charCodeAt(0) < 32) ||
    /^(?:other|unknown|n\/?a|none|null|undefined|[-?]+)$/iu.test(text)
  ) {
    return null;
  }

  return text;
}

export function vinplusCalendarDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));

  return year >= VINPLUS_MIN_YEAR &&
    year <= VINPLUS_MAX_YEAR &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? date.toISOString().slice(0, 10)
    : null;
}

export function vinplusUsSlashDate(raw: string | null): string | null {
  if (raw === null) return null;
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(raw.trim());

  return match !== null
    ? vinplusCalendarDate(Number(match[3]), Number(match[1]), Number(match[2]))
    : null;
}

export function vinplusApiHeaders(
  appUrl: string,
  hiddenSearch?: boolean,
): Readonly<Record<string, string>> | undefined {
  return hiddenSearch === true ? undefined : { Origin: VINPLUS_APP_ORIGIN, Referer: appUrl };
}

export function stableYardSmartPhotoUrl(raw: string): string | null {
  const match =
    /^(https:\/\/api\.yardsmartapp\.com\/rails\/active_storage\/blobs\/redirect\/)[^/?#]+\/([^/?#]+)$/u.exec(
      raw,
    );

  return match !== null ? `${match[1]}${match[2]}` : null;
}

function stablePhotoUrl(value: JsonValue | undefined, sourceSystem: string | null) {
  if (sourceSystem !== "yardsmart" || !Schema.is(Schema.String)(value)) return value ?? null;

  return stableYardSmartPhotoUrl(value) ?? value;
}

export function parseVinplusDate(value: JsonValue | undefined): string | null {
  const text = vinplusOptionalText(value);

  if (text === null) return null;

  const iso =
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|[+-]\d{2}:\d{2})?)?$/u.exec(
      text,
    );

  if (iso !== null) {
    const day = vinplusCalendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));

    if (day === null) return null;

    if (
      iso[4] !== undefined &&
      (Number(iso[4]) > 23 || Number(iso[5]) > 59 || Number(iso[6]) > 59)
    ) {
      return null;
    }

    const offset = iso[7];

    if (offset === undefined) return day;

    if (
      offset === "-00:00" ||
      (offset !== "Z" && (Number(offset.slice(1, 3)) > 23 || Number(offset.slice(4)) > 59))
    ) {
      return null;
    }

    return text;
  }

  return vinplusUsSlashDate(text);
}

export function emptyYardState(): VinplusYardState {
  return {
    pendingRosterPages: 0,
    roster: [],
    queries: {},
    pendingQueries: 0,
    nextQueryId: 0,
    seenQueryKeys: [],
    apiByStock: {},
    pendingPhotoChecks: {},
  };
}

export function updateYardState(
  state: VinplusPlatformState,
  yardCode: string,
  nextYard: VinplusYardState,
): VinplusPlatformState {
  return { yards: { ...state.yards, [yardCode]: nextYard } };
}

export function resolveBaseYard(
  entry: VinplusYardCommonConfig,
  operatorId: string,
  locationId: string | null,
  stockPattern: RegExp,
): ResolvedVinplusBaseYard {
  return {
    yard: entry.yard,
    operatorId,
    locationId,
    vendorName: entry.vendorName,
    stockPattern,
    appUrl: entry.appUrl ?? `${VINPLUS_APP_ORIGIN}/parts/${entry.yard.code}`,
    configUrl: entry.configUrl ?? `${VINPLUS_API}/api/yard-info/${locationId ?? operatorId}`,
    hiddenSearch: entry.hiddenSearch,
  };
}

export function vinplusSiteConfig(baseUrl: string) {
  return {
    baseUrl,
    platform: "vinplus",
    sharedOriginGroup: "vinplus",
    transport: "proxy" as const,
    limits: {
      spacingMs: documentedOverride(
        1_600,
        "VinPlus shared API host slot requires 1.6s spacing between requests.",
      ),
    },
  };
}

export function vinplusConfigGuardPage(yard: ResolvedVinplusBaseYard): PageRequest {
  return {
    key: `config::${yard.yard.code}`,
    kind: "config-guard",
    url: yard.configUrl,
    extraHeaders: vinplusApiHeaders(yard.appUrl, yard.hiddenSearch),
    expectedMime: "application/json",
    deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
    yardCode: yard.yard.code,
  };
}

export function enqueueSearchQueries(
  yard: ResolvedVinplusBaseYard,
  current: VinplusYardState,
  incoming: readonly VinplusSearchQuery[],
) {
  const seen = new Set(current.seenQueryKeys);
  const queries = new Map<string, VinplusSearchQuery>(Object.entries(current.queries));
  const pages: PageRequest[] = [];
  let nextQueryId = current.nextQueryId;

  for (const query of incoming) {
    if (
      query.yearMin === null &&
      query.yearMax === null &&
      query.make === null &&
      query.model === null
    ) {
      throw new Error(
        `VinPlus search query for ${yard.yard.code} requires at least one criterion.`,
      );
    }

    const sig = vinplusQuerySignature(query);

    if (seen.has(sig)) continue;
    seen.add(sig);

    const id = nextQueryId;
    nextQueryId += 1;
    queries.set(String(id), query);
    pages.push({
      key: `search::${yard.yard.code}::${id}`,
      kind: "listing",
      url: VINPLUS_SEARCH_URL,
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({
        yard_id: yard.operatorId,
        year_min: query.yearMin,
        year_max: query.yearMax,
        make: query.make,
        model: query.model,
        language: "en",
        location_id: yard.locationId,
      }),
      extraHeaders: vinplusApiHeaders(yard.appUrl, yard.hiddenSearch),
      expectedMime: "application/json",
      deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
      yardCode: yard.yard.code,
    });
  }

  return {
    pages,
    state: {
      ...current,
      queries: Object.fromEntries(queries),
      pendingQueries: current.pendingQueries + pages.length,
      nextQueryId,
      seenQueryKeys: [...seen],
    },
  };
}

const YardConfigSchema = Schema.Struct({
  success: Schema.Literal(true),
  yard_info: Schema.Struct({
    yard_id: Schema.String,
    resolved_location_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
    status: Schema.optionalKey(Schema.String),
    features: Schema.optionalKey(
      Schema.Struct({
        demo_freshness_enabled: Schema.optionalKey(Schema.Boolean),
        demo_synthesize_alert_matches: Schema.optionalKey(Schema.Boolean),
      }),
    ),
    locations: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          location_id: Schema.String,
          location_name: Schema.String,
        }),
      ),
    ),
  }),
});

const decodeYardConfig = Schema.decodeUnknownSync(Schema.fromJsonString(YardConfigSchema));

export function checkVinplusYardConfig(
  raw: string,
  yard: ResolvedVinplusBaseYard,
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "owner-or-config-changed" | "yard-disabled";
      readonly detail: string;
    } {
  let decoded: typeof YardConfigSchema.Type;

  try {
    decoded = decodeYardConfig(raw);
  } catch (cause) {
    return {
      ok: false,
      reason: "owner-or-config-changed",
      detail: `VinPlus yard-info decode failed for ${yard.yard.code}: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }

  const info = decoded.yard_info;

  if (info.status !== undefined && /^(?:archived|inactive|disabled)$/iu.test(info.status)) {
    return {
      ok: false,
      reason: "yard-disabled",
      detail: `VinPlus yard ${yard.yard.code} status is "${info.status}".`,
    };
  }

  if (info.yard_id !== yard.operatorId) {
    return {
      ok: false,
      reason: "owner-or-config-changed",
      detail: `VinPlus yard_id "${info.yard_id}" != "${yard.operatorId}" for ${yard.yard.code}.`,
    };
  }

  if (
    info.features?.demo_freshness_enabled === true ||
    info.features?.demo_synthesize_alert_matches === true
  ) {
    return {
      ok: false,
      reason: "owner-or-config-changed",
      detail: `VinPlus synthetic demo mode enabled for ${yard.yard.code}.`,
    };
  }

  if (yard.locationId !== null) {
    if (info.resolved_location_id !== yard.locationId) {
      return {
        ok: false,
        reason: "owner-or-config-changed",
        detail: `VinPlus resolved_location_id mismatch for ${yard.yard.code}.`,
      };
    }

    const matches = (info.locations ?? []).filter((loc) => loc.location_id === yard.locationId);
    const location = matches[0];

    if (
      matches.length !== 1 ||
      location === undefined ||
      location.location_name !== yard.vendorName
    ) {
      return {
        ok: false,
        reason: "owner-or-config-changed",
        detail: `VinPlus resolved location identity changed for ${yard.yard.code}.`,
      };
    }
  }

  return { ok: true };
}

export function parseVinplusSearchMatches(
  raw: string,
  yard: ResolvedVinplusBaseYard,
  query: VinplusSearchQuery,
): ParsedVinplusSearch {
  const recordSchema = Schema.Struct({
    stock: Schema.String.check(Schema.isPattern(yard.stockPattern)),
    year: YEAR_SCHEMA,
    yardLocation: Schema.Literal(yard.vendorName),
    sourceSystem: Schema.optionalKey(Schema.NullOr(Schema.String)),
    demo_offset_seconds: OPTIONAL_JSON,
    recencyAnchor: OPTIONAL_JSON,
    vin: OPTIONAL_JSON,
    make: OPTIONAL_JSON,
    model: OPTIONAL_JSON,
    color: OPTIONAL_JSON,
    vehicleRow: OPTIONAL_JSON,
    dateAdded: OPTIONAL_JSON,
    damage_condition: OPTIONAL_JSON,
    daysInYard: OPTIONAL_JSON,
    engine: OPTIONAL_JSON,
    fuel_type: OPTIONAL_JSON,
    imageUrl: OPTIONAL_JSON,
    imageUrls: OPTIONAL_JSON,
    transmission: OPTIONAL_JSON,
  });

  const responseSchema = Schema.Struct({
    success: Schema.Literal(true),
    match_count: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(MAX_SEARCH_MATCHES),
    ),
    matches: Schema.Array(recordSchema).check(Schema.isMaxLength(MAX_SEARCH_MATCHES)),
    search_criteria: Schema.Struct({
      yard_id: Schema.Literal(yard.operatorId),
      year_min: query.yearMin === null ? Schema.Null : Schema.Literal(query.yearMin),
      year_max: query.yearMax === null ? Schema.Null : Schema.Literal(query.yearMax),
      make: query.make === null ? Schema.Null : Schema.Literal(query.make),
      model: query.model === null ? Schema.Null : Schema.Literal(query.model),
    }),
  });

  const response = Schema.decodeUnknownSync(Schema.fromJsonString(responseSchema))(raw);

  if (response.match_count !== response.matches.length) {
    throw new Error(
      `VinPlus search reported match_count ${response.match_count} but returned ${response.matches.length} matches.`,
    );
  }

  if (query.yearMin !== null && query.yearMax !== null) {
    for (const record of response.matches) {
      if (record.year < query.yearMin || record.year > query.yearMax) {
        throw new Error(
          `VinPlus search returned year ${record.year} outside requested range [${query.yearMin}..${query.yearMax}].`,
        );
      }
    }
  }

  if (response.match_count >= VINPLUS_SILENT_CAP) {
    const literalMakes = new Set<string>();
    const literalModels = new Set<string>();

    for (const record of response.matches) {
      const make = vinplusOptionalText(record.make);

      if (make !== null) literalMakes.add(make);
      const model = vinplusOptionalText(record.model);

      if (model !== null) literalModels.add(model);
    }

    return {
      kind: "capped",
      matchCount: response.match_count,
      literalMakes: sortVinplusStrings(literalMakes),
      literalModels: sortVinplusStrings(literalModels),
    };
  }

  const grouped = new Map<string, (typeof recordSchema.Type)[]>();
  const demoRejected: RejectedRowObservation[] = [];

  for (const record of response.matches) {
    if (record.demo_offset_seconds !== undefined && record.demo_offset_seconds !== null) {
      const rawVin = Schema.is(Schema.String)(record.vin) ? record.vin.trim() : "";
      const canonicalVin = rawVin.length > 0 ? inventoryVin(rawVin, String(record.year)) : null;

      demoRejected.push({
        yardCode: yard.yard.code,
        vin: canonicalVin,
        reason: "quarantined",
        detail: `Synthetic VinPlus demo record (non-null demo_offset_seconds) for stock ${record.stock}.`,
        context: {
          stockNumber: record.stock,
          partialVin: rawVin.length > 0 ? rawVin : null,
          year: record.year,
          make: vinplusOptionalText(record.make),
          model: vinplusOptionalText(record.model),
        },
      });
      continue;
    }

    const list = grouped.get(record.stock);

    if (list === undefined) grouped.set(record.stock, [record]);
    else list.push(record);
  }

  const out: VinplusApiMatch[] = [];

  for (const [stock, records] of grouped) {
    const first = records[0];

    if (first === undefined) continue;
    const signatures = new Set<string>();

    for (const r of records) {
      const sourceSystem = r.sourceSystem ?? null;

      const stableImages = Array.isArray(r.imageUrls)
        ? r.imageUrls.map((u) => stablePhotoUrl(u, sourceSystem))
        : (r.imageUrls ?? null);

      signatures.add(
        JSON.stringify([
          r.stock,
          r.year,
          r.yardLocation,
          sourceSystem,
          r.vin ?? null,
          r.make ?? null,
          r.model ?? null,
          r.color ?? null,
          r.vehicleRow ?? null,
          r.dateAdded ?? null,
          r.damage_condition ?? null,
          r.engine ?? null,
          r.fuel_type ?? null,
          stablePhotoUrl(r.imageUrl, sourceSystem),
          stableImages,
          r.transmission ?? null,
          r.recencyAnchor ?? null,
        ]),
      );
    }

    const firstSig = [...signatures][0] ?? "";
    const rawVin = Schema.is(Schema.String)(first.vin) ? first.vin.trim() : "";
    const rawImg = Schema.is(Schema.String)(first.imageUrl) ? first.imageUrl.trim() : "";

    out.push({
      record: {
        stock,
        year: first.year,
        vin: rawVin.length > 0 ? rawVin : null,
        make: vinplusOptionalText(first.make),
        model: vinplusOptionalText(first.model),
        stableSignature: firstSig,
        hasConflict: signatures.size > 1,
        conflictDetail:
          signatures.size > 1
            ? `VinPlus returned conflicting duplicate records for ${stock}.`
            : null,
      },
      color: vinplusOptionalText(first.color),
      row: vinplusOptionalText(first.vehicleRow),
      availableDate: parseVinplusDate(first.dateAdded),
      imageUrl: rawImg.length > 0 ? rawImg : null,
      engine: vinplusOptionalText(first.engine),
      transmission: vinplusOptionalText(first.transmission),
    });
  }

  return { kind: "complete", matchCount: response.match_count, records: out, demoRejected };
}

export function defaultVinplusToVehicle(
  source: IngestionSource,
  row: VinplusJoinedRow,
  yard: YardDefinition,
  options?: { readonly requireVinCheckDigit?: boolean | undefined },
): VehicleResult {
  const { native, api } = row;
  const year = native.year;

  const vin =
    api.vin !== null && year !== null
      ? options?.requireVinCheckDigit === true
        ? inventoryVinWithCheckDigit(api.vin, String(year))
        : inventoryVin(api.vin, String(year))
      : null;

  const make = normalizeCanonicalMake(native.make);
  const model = vinplusOptionalText(native.model);

  if (
    vin === null ||
    year === null ||
    vinplusOptionalText(native.make) === null ||
    model === null ||
    /^(?:other|unknown)$/iu.test(make) ||
    yard.lat === null ||
    yard.lng === null
  ) {
    return VehicleResult.rejected("invalid-required-fields", vin ?? undefined, {
      stockNumber: native.stock,
      partialVin: api.vin,
      year: year ?? api.year,
      make: vinplusOptionalText(native.make) !== null ? make : api.make,
      model: model ?? api.model,
    });
  }

  return VehicleResult.accepted({
    source,
    vin,
    year,
    make,
    model,
    color: normalizeCanonicalColor(vinplusOptionalText(native.color ?? null)),
    stockNumber: native.stock,
    imageUrl: native.imageUrl ?? null,
    availableDate: native.availableDate ?? null,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.stateName,
    stateAbbr: yard.state,
    lat: yard.lat,
    lng: yard.lng,
    section: native.section ?? null,
    row: vinplusOptionalText(native.row ?? null),
    space: native.space ?? null,
    detailsUrl: native.detailsUrl ?? yard.websiteUrl,
    partsUrl: native.partsUrl ?? null,
    pricesUrl: native.pricesUrl ?? null,
    engine: vinplusOptionalText(native.engine ?? null),
    trim: native.trim ?? null,
    transmission: native.transmission ?? null,
  });
}

export function defaultVinplusApiOnlyToVehicle(
  source: IngestionSource,
  row: VinplusApiMatch,
  yard: YardDefinition,
  options?: { readonly requireVinCheckDigit?: boolean | undefined },
): VehicleResult {
  return defaultVinplusToVehicle(
    source,
    {
      native: {
        stock: row.record.stock,
        year: row.record.year,
        make: row.record.make ?? "",
        model: row.record.model ?? "",
        color: row.color,
        row: row.row,
        section: null,
        space: null,
        availableDate: row.availableDate,
        imageUrl: row.imageUrl,
        detailsUrl: null,
        partsUrl: null,
        pricesUrl: null,
        engine: row.engine,
        trim: null,
        transmission: row.transmission,
      },
      api: row.record,
    },
    yard,
    options,
  );
}
