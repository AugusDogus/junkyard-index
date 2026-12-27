import {
  AuthoritativeRosterJoin,
  PageBody,
  Schema,
  VehicleResult,
  documentedOverride,
  inventoryVin,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  readHtmlText,
  rosterEnrichmentAgreed,
  rosterEnrichmentConflict,
  type AuthoritativeRosterEntry,
  type CensusVehicle,
  type EnrichmentListEntry,
  type HtmlTableMalformedRow,
  type IngestionSource,
  type JsonValue,
  type PageRequest,
  type RawRowObservation,
  type ReadOutcome,
  type RejectedRowObservation,
  type RosterEnrichmentDiscrepancy,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";
import {
  VINPLUS_MAX_YEAR,
  VINPLUS_MIN_YEAR,
  VINPLUS_SILENT_CAP,
  formatVinplusQuery,
  planVinplusTwoListQueries,
  planVinplusYearBinsFromPrior,
  sortVinplusStrings,
  splitCappedVinplusQuery,
  vinplusQuerySignature,
  type VinplusSearchQuery,
} from "./vinplus-planner.ts";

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

interface VinplusYardCommonConfig {
  readonly yard: YardDefinition;
  readonly vendorName: string;
  readonly appUrl?: string | undefined;
  readonly configUrl?: string | undefined;
  readonly hiddenSearch?: boolean | undefined;
}

export interface VinplusTwoListYardConfig extends VinplusYardCommonConfig {
  readonly operatorId?: string | undefined;
  readonly locationId: string | null;
  readonly stockPattern?: RegExp | undefined;
  readonly inventoryUrl: string;
  readonly verifyNativePhone?: boolean | undefined;
  readonly parseInventoryEntry: (html: string) => VinplusInventoryEntryResult;
  readonly parseRosterPage?:
    | ((html: string, keySuffix: string) => readonly VinplusNativeRowInput[])
    | undefined;
}

export interface VinplusTwoListSourceConfig {
  readonly source: IngestionSource;
  readonly baseUrl: string;
  readonly operatorId?: string | undefined;
  readonly stockPattern?: RegExp | undefined;
  readonly verifyNativePhone?: boolean | undefined;
  readonly yards: readonly VinplusTwoListYardConfig[];
  readonly toVehicle?: ((row: VinplusJoinedRow, yard: YardDefinition) => VehicleResult) | undefined;
}

export interface VinplusApiOnlyYardConfig extends VinplusYardCommonConfig {
  readonly operatorId: string;
  readonly locationId?: string | null | undefined;
  readonly stockPattern: RegExp;
}

export interface VinplusApiOnlySourceConfig {
  readonly source: IngestionSource;
  readonly baseUrl: string;
  readonly yards: readonly VinplusApiOnlyYardConfig[];
  readonly toVehicle?: ((row: VinplusApiMatch, yard: YardDefinition) => VehicleResult) | undefined;
}

interface ResolvedVinplusBaseYard {
  readonly yard: YardDefinition;
  readonly operatorId: string;
  readonly locationId: string | null;
  readonly vendorName: string;
  readonly stockPattern: RegExp;
  readonly appUrl: string;
  readonly configUrl: string;
  readonly hiddenSearch?: boolean | undefined;
}

interface ResolvedVinplusYard extends ResolvedVinplusBaseYard {
  readonly inventoryUrl: string;
  readonly verifyNativePhone: boolean;
  readonly parseInventoryEntry: (html: string) => VinplusInventoryEntryResult;
  readonly parseRosterPage?:
    | ((html: string, keySuffix: string) => readonly VinplusNativeRowInput[])
    | undefined;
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

export interface VinplusApiMatch {
  readonly record: VinplusStoredApiRecord;
  readonly color: string | null;
  readonly row: string | null;
  readonly availableDate: string | null;
  readonly imageUrl: string | null;
  readonly engine: string | null;
  readonly transmission: string | null;
}

export interface VinplusJoinedRow {
  readonly native: VinplusNativeRow;
  readonly api: VinplusStoredApiRecord;
}

type VinplusYardState = {
  readonly pendingRosterPages: number;
  readonly roster: readonly VinplusNativeRow[];
  readonly queries: Readonly<Record<string, VinplusSearchQuery>>;
  readonly pendingQueries: number;
  readonly nextQueryId: number;
  readonly seenQueryKeys: readonly string[];
  readonly apiByStock: Readonly<Record<string, VinplusStoredApiRecord>>;
};

export type VinplusPlatformState = {
  readonly yards: Readonly<Record<string, VinplusYardState>>;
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

function stablePhotoUrl(value: JsonValue | undefined, sourceSystem: string | null) {
  if (sourceSystem !== "yardsmart" || !Schema.is(Schema.String)(value)) return value ?? null;

  return value.replace(
    /^(https:\/\/api\.yardsmartapp\.com\/rails\/active_storage\/blobs\/redirect\/)[^/?#]+\/([^/?#]+)$/u,
    "$1$2",
  );
}

function enqueueSearchQueries(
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

function checkVinplusYardConfig(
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

type ParsedVinplusSearch =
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

function parseVinplusDate(value: JsonValue | undefined): string | null {
  const text = vinplusOptionalText(value);

  if (text === null) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:$|T|\s)/u.exec(text);

  return iso !== null
    ? vinplusCalendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]))
    : vinplusUsSlashDate(text);
}

function parseVinplusSearchMatches(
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

function mergeRosterAndEnrichment(roster: VinplusNativeRow, enrichment: VinplusStoredApiRecord) {
  if (enrichment.hasConflict) {
    return rosterEnrichmentConflict<VinplusJoinedRow>({
      detail:
        enrichment.conflictDetail ?? `Conflicting VinPlus enrichment records for ${roster.stock}.`,
      vin: enrichment.vin,
    });
  }

  if (roster.year !== null && roster.year !== enrichment.year) {
    return rosterEnrichmentConflict<VinplusJoinedRow>({
      detail: `Native year ${roster.year} conflicts with VinPlus API year ${enrichment.year} for stock ${roster.stock}.`,
      vin: enrichment.vin,
    });
  }

  return rosterEnrichmentAgreed<VinplusJoinedRow>({ native: roster, api: enrichment });
}

function tryAgreeRow(
  roster: VinplusNativeRow,
  enrichment: VinplusStoredApiRecord,
): VinplusJoinedRow | null {
  return enrichment.hasConflict || (roster.year !== null && roster.year !== enrichment.year)
    ? null
    : { native: roster, api: enrichment };
}

function toAuthoritativeEntry(row: VinplusNativeRow): AuthoritativeRosterEntry<VinplusNativeRow> {
  return {
    stockNumber: row.stock,
    year: row.year,
    make: normalizeCanonicalMake(row.make),
    model: vinplusOptionalText(row.model) ?? row.model.trim(),
    row,
  };
}

function runYardTwoListJoin(
  yardCode: string,
  roster: readonly VinplusNativeRow[],
  apiByStock: Readonly<Record<string, VinplusStoredApiRecord>>,
): readonly RosterEnrichmentDiscrepancy[] {
  const rosterStocks = new Set(roster.map((r) => r.stock.trim().toUpperCase()));
  const enrichmentList: EnrichmentListEntry<VinplusStoredApiRecord>[] = [];

  for (const record of Object.values(apiByStock)) {
    const onRoster = rosterStocks.has(record.stock.trim().toUpperCase());

    // A roster car whose API row lacks a VIN is treated as roster-only so the
    // engine confirms it from priorRun (if YMM agrees) or reports waitingForVin.
    if (onRoster && !record.hasConflict && record.vin === null) continue;

    enrichmentList.push({
      stockNumber: record.stock,
      vin: record.vin,
      year: record.year,
      make: record.make,
      model: record.model,
      enrichment: record,
    });
  }

  return AuthoritativeRosterJoin.join({
    yardCode,
    authoritativeRoster: roster.map(toAuthoritativeEntry),
    enrichmentList,
    merge: mergeRosterAndEnrichment,
  }).discrepancies;
}

export function defaultVinplusToVehicle(
  source: IngestionSource,
  row: VinplusJoinedRow,
  yard: YardDefinition,
): VehicleResult {
  const { native, api } = row;
  const year = native.year;

  const vin = api.vin !== null && year !== null ? inventoryVin(api.vin, String(year)) : null;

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
  );
}

function partitionNativeRows(yardCode: string, inputs: readonly VinplusNativeRowInput[]) {
  const valid: VinplusNativeRow[] = [];
  const rejected: RejectedRowObservation[] = [];

  for (const r of inputs) {
    const stock = r.stock?.trim() ?? "";

    if (stock.length === 0 || r.invalidReason !== undefined) {
      const makeText = vinplusOptionalText(r.make);

      rejected.push({
        yardCode,
        vin: null,
        reason: "invalid-required-fields",
        detail: r.invalidReason ?? "Missing native stock number.",
        context: {
          stockNumber: stock.length > 0 ? stock : null,
          partialVin: null,
          year: r.year,
          make: makeText !== null ? normalizeCanonicalMake(makeText) : null,
          model: vinplusOptionalText(r.model),
        },
      });
      continue;
    }

    valid.push({
      stock,
      year: r.year,
      make: r.make,
      model: r.model,
      color: r.color ?? null,
      row: r.row ?? null,
      section: r.section ?? null,
      space: r.space ?? null,
      availableDate: r.availableDate ?? null,
      imageUrl: r.imageUrl ?? null,
      detailsUrl: r.detailsUrl ?? null,
      partsUrl: r.partsUrl ?? null,
      pricesUrl: r.pricesUrl ?? null,
      engine: r.engine ?? null,
      trim: r.trim ?? null,
      transmission: r.transmission ?? null,
    });
  }

  return { valid, rejected };
}

function emptyYardState(): VinplusYardState {
  return {
    pendingRosterPages: 0,
    roster: [],
    queries: {},
    pendingQueries: 0,
    nextQueryId: 0,
    seenQueryKeys: [],
    apiByStock: {},
  };
}

function updateYardState(
  state: VinplusPlatformState,
  yardCode: string,
  nextYard: VinplusYardState,
): VinplusPlatformState {
  return { yards: { ...state.yards, [yardCode]: nextYard } };
}

function uniqueRosterByStock(roster: readonly VinplusNativeRow[]) {
  const counts = new Map<string, number>();

  for (const r of roster) {
    const k = r.stock.trim().toUpperCase();
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }

  const unique = new Map<string, VinplusNativeRow>();

  for (const r of roster) {
    const k = r.stock.trim().toUpperCase();

    if (k.length > 0 && counts.get(k) === 1) unique.set(k, r);
  }

  return unique;
}

function assertNativePhoneIdentity(html: string, yard: ResolvedVinplusYard): void {
  if (!yard.verifyNativePhone) return;
  const digits = (yard.yard.phone ?? "").replace(/\D/gu, "");

  if (digits.length > 0 && !readHtmlText(html).replace(/\D/gu, "").includes(digits)) {
    throw new Error(`Native yard phone identity missing for ${yard.yard.code}.`);
  }
}

/** Shared search-page handler used by both two-list and API-only VinPlus sources. */
function handleVinplusSearchPage<TRow>(input: {
  readonly yard: ResolvedVinplusBaseYard;
  readonly pageKey: string;
  readonly raw: string;
  readonly currentYard: VinplusYardState;
  readonly state: VinplusPlatformState;
  readonly priorVehicles: readonly CensusVehicle[] | undefined;
  readonly onFreshMatch: (
    match: VinplusApiMatch,
    cars: RawRowObservation<TRow>[],
    rejected: RejectedRowObservation[],
  ) => void;
  readonly onFinished?: (
    apiByStock: Readonly<Record<string, VinplusStoredApiRecord>>,
  ) => readonly RosterEnrichmentDiscrepancy[];
}): ReadOutcome<TRow, VinplusPlatformState> {
  const yardCode = input.yard.yard.code;
  const searchPrefix = `search::${yardCode}::`;

  if (!input.pageKey.startsWith(searchPrefix)) {
    throw new Error(`Unexpected VinPlus page key "${input.pageKey}".`);
  }

  const queryId = input.pageKey.slice(searchPrefix.length);
  const query = input.currentYard.queries[queryId];

  if (query === undefined) {
    throw new Error(`VinPlus search page "${input.pageKey}" has unknown query id "${queryId}".`);
  }

  const parsedSearch = parseVinplusSearchMatches(input.raw, input.yard, query);

  const nextQueries = new Map<string, VinplusSearchQuery>(
    Object.entries(input.currentYard.queries),
  );

  nextQueries.delete(queryId);

  const baseAfterPop: VinplusYardState = {
    ...input.currentYard,
    queries: Object.fromEntries(nextQueries),
    pendingQueries: Math.max(0, input.currentYard.pendingQueries - 1),
  };

  if (parsedSearch.kind === "capped") {
    const children = splitCappedVinplusQuery(
      query,
      input.currentYard.roster,
      parsedSearch,
      input.priorVehicles,
    );

    const enqueued =
      children !== null ? enqueueSearchQueries(input.yard, baseAfterPop, children) : null;

    if (enqueued === null || enqueued.pages.length === 0) {
      return {
        yardGuardFailure: {
          yardCode,
          reason: "owner-or-config-changed",
          detail:
            children === null
              ? `VinPlus leaf query (${formatVinplusQuery(query)}) for ${yardCode} returned match_count=${parsedSearch.matchCount} (>= ${VINPLUS_SILENT_CAP} silent cap) and cannot be split further.`
              : `VinPlus capped query (${formatVinplusQuery(query)}) for ${yardCode} produced no new split queries.`,
        },
        state: updateYardState(input.state, yardCode, emptyYardState()),
      };
    }

    return {
      next: enqueued.pages,
      empty: { kind: "confirmed-empty" },
      state: updateYardState(input.state, yardCode, enqueued.state),
    };
  }

  const nextApiMap = new Map<string, VinplusStoredApiRecord>(
    Object.entries(input.currentYard.apiByStock),
  );

  const cars: RawRowObservation<TRow>[] = [];
  const rejected: RejectedRowObservation[] = [...parsedSearch.demoRejected];

  for (const match of parsedSearch.records) {
    const { record } = match;
    const prev = nextApiMap.get(record.stock);

    if (prev !== undefined) {
      if (prev.stableSignature !== record.stableSignature && !prev.hasConflict) {
        nextApiMap.set(record.stock, {
          ...prev,
          hasConflict: true,
          conflictDetail: `Conflicting VinPlus API records across queries for stock ${record.stock}.`,
        });
      }

      continue;
    }

    nextApiMap.set(record.stock, record);
    input.onFreshMatch(match, cars, rejected);
  }

  const nextApiByStock = Object.fromEntries(nextApiMap);
  const finished = baseAfterPop.pendingQueries === 0;
  const discrepancies = finished && input.onFinished ? input.onFinished(nextApiByStock) : undefined;

  const nextYardState: VinplusYardState = finished
    ? emptyYardState()
    : { ...baseAfterPop, apiByStock: nextApiByStock };

  return {
    cars,
    rejected: rejected.length > 0 ? rejected : undefined,
    empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
    enrichmentDiscrepancies: discrepancies,
    state: updateYardState(input.state, yardCode, nextYardState),
  };
}

function resolveBaseYard(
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

function vinplusSiteConfig(baseUrl: string) {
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

function makeConfigGuardPage(yard: ResolvedVinplusBaseYard): PageRequest {
  return {
    key: `config::${yard.yard.code}`,
    kind: "config-guard",
    url: yard.configUrl,
    extraHeaders: vinplusApiHeaders(yard.appUrl, yard.hiddenSearch),
    expectedMime: "application/json",
    yardCode: yard.yard.code,
  };
}

/**
 * Shared VinPlus two-list platform module: the yard's native roster is ALWAYS
 * authoritative and VinPlus `POST /searchVehicleHttp` is ALWAYS enrichment.
 * Discrepancies flow through the engine's asymmetric two-list join rule.
 */
export function createVinplusTwoListSource(
  config: VinplusTwoListSourceConfig,
): SourceDefinition<VinplusJoinedRow, VinplusPlatformState> {
  const resolvedYards: readonly ResolvedVinplusYard[] = config.yards.map((entry) => {
    const operatorId = entry.operatorId ?? config.operatorId;
    const stockPattern = entry.stockPattern ?? config.stockPattern;

    if (operatorId === undefined || stockPattern === undefined) {
      throw new Error(`VinPlus yard ${entry.yard.code} requires operatorId and stockPattern.`);
    }

    return {
      ...resolveBaseYard(entry, operatorId, entry.locationId, stockPattern),
      inventoryUrl: entry.inventoryUrl,
      verifyNativePhone: entry.verifyNativePhone ?? config.verifyNativePhone ?? false,
      parseInventoryEntry: entry.parseInventoryEntry,
      parseRosterPage: entry.parseRosterPage,
    };
  });

  const yardByCode = new Map(resolvedYards.map((entry) => [entry.yard.code, entry] as const));

  return {
    source: config.source,
    yards: { kind: "static", yards: resolvedYards.map((entry) => entry.yard) },
    site: vinplusSiteConfig(config.baseUrl),

    start: () => {
      const pages: PageRequest[] = [];
      const yards: Record<string, VinplusYardState> = {};

      for (const y of resolvedYards) {
        yards[y.yard.code] = emptyYardState();
        pages.push(makeConfigGuardPage(y), {
          key: `inventory::${y.yard.code}`,
          kind: "directory",
          url: y.inventoryUrl,
          expectedMime: "text/html",
          yardCode: y.yard.code,
        });
      }

      return { pages, initialState: { yards } };
    },

    read: async (page, body, ctx): Promise<ReadOutcome<VinplusJoinedRow, VinplusPlatformState>> => {
      const yardCode = page.yardCode;
      const yard = yardCode !== undefined ? yardByCode.get(yardCode) : undefined;

      if (yardCode === undefined || yard === undefined) {
        throw new Error(`VinPlus page "${page.key}" is missing a valid yardCode.`);
      }

      const raw = PageBody.readText(body);
      const currentYard = ctx.state.yards[yardCode] ?? emptyYardState();

      if (page.key === `config::${yardCode}`) {
        const verdict = checkVinplusYardConfig(raw, yard);

        return verdict.ok
          ? {}
          : { yardGuardFailure: { yardCode, reason: verdict.reason, detail: verdict.detail } };
      }

      const startRosterSearch = (
        roster: readonly VinplusNativeRow[],
        rejected: readonly RejectedRowObservation[],
      ): ReadOutcome<VinplusJoinedRow, VinplusPlatformState> => {
        const enqueued = enqueueSearchQueries(
          yard,
          { ...currentYard, pendingRosterPages: 0, roster },
          planVinplusTwoListQueries(roster),
        );

        return {
          next: enqueued.pages,
          rejected: rejected.length > 0 ? rejected : undefined,
          state: updateYardState(ctx.state, yardCode, enqueued.state),
        };
      };

      if (page.key === `inventory::${yardCode}`) {
        assertNativePhoneIdentity(raw, yard);
        const parsed = yard.parseInventoryEntry(raw);

        if (parsed.kind === "rows") {
          const { valid, rejected } = partitionNativeRows(yardCode, parsed.rows);

          return startRosterSearch(valid, rejected);
        }

        const nextPages: PageRequest[] = parsed.pages.map((req) => ({
          key: `roster::${yardCode}::${req.keySuffix}`,
          kind: "directory",
          url: req.url,
          method: req.method,
          contentType: req.contentType,
          body: req.body,
          expectedMime: "text/html",
          yardCode,
        }));

        return {
          next: nextPages,
          state: updateYardState(ctx.state, yardCode, {
            ...currentYard,
            pendingRosterPages: nextPages.length,
          }),
        };
      }

      const rosterPrefix = `roster::${yardCode}::`;

      if (page.key.startsWith(rosterPrefix)) {
        if (yard.parseRosterPage === undefined) {
          throw new Error(`Yard ${yardCode} enqueued roster page without parseRosterPage.`);
        }

        assertNativePhoneIdentity(raw, yard);

        const { valid, rejected } = partitionNativeRows(
          yardCode,
          yard.parseRosterPage(raw, page.key.slice(rosterPrefix.length)),
        );

        const nextRoster = [...currentYard.roster, ...valid];
        const remaining = Math.max(0, currentYard.pendingRosterPages - 1);

        if (remaining > 0) {
          return {
            rejected: rejected.length > 0 ? rejected : undefined,
            state: updateYardState(ctx.state, yardCode, {
              ...currentYard,
              pendingRosterPages: remaining,
              roster: nextRoster,
            }),
          };
        }

        return startRosterSearch(nextRoster, rejected);
      }

      const uniqueRoster = uniqueRosterByStock(currentYard.roster);

      return handleVinplusSearchPage<VinplusJoinedRow>({
        yard,
        pageKey: page.key,
        raw,
        currentYard,
        state: ctx.state,
        priorVehicles: ctx.priorRun?.priorVehiclesByYard?.get(yardCode),
        onFreshMatch: ({ record }, cars) => {
          const nativeRow = uniqueRoster.get(record.stock.trim().toUpperCase());

          if (nativeRow === undefined || record.hasConflict || record.vin === null) return;
          const agreed = tryAgreeRow(nativeRow, record);

          if (agreed !== null) cars.push({ yardCode, identityKey: nativeRow.stock, row: agreed });
        },
        onFinished: (apiByStock) => runYardTwoListJoin(yardCode, currentYard.roster, apiByStock),
      });
    },

    toVehicle: (row, yard) =>
      config.toVehicle !== undefined
        ? config.toVehicle(row, yard)
        : defaultVinplusToVehicle(config.source, row, yard),
  };
}

/**
 * Shared VinPlus API-only platform module: plans contiguous [1886..2100] year-range bins
 * from priorRun's per-year counts (or starts wide [1886..2100] on cold start) and
 * enforces the same fail-closed >= 100 adaptive split ladder.
 */
export function createVinplusApiOnlySource(
  config: VinplusApiOnlySourceConfig,
): SourceDefinition<VinplusApiMatch, VinplusPlatformState> {
  const resolvedYards = config.yards.map((entry) =>
    resolveBaseYard(entry, entry.operatorId, entry.locationId ?? null, entry.stockPattern),
  );

  const yardByCode = new Map(resolvedYards.map((entry) => [entry.yard.code, entry] as const));

  return {
    source: config.source,
    yards: { kind: "static", yards: resolvedYards.map((entry) => entry.yard) },
    site: vinplusSiteConfig(config.baseUrl),

    start: () => ({
      pages: resolvedYards.map(makeConfigGuardPage),
      initialState: {
        yards: Object.fromEntries(resolvedYards.map((y) => [y.yard.code, emptyYardState()])),
      },
    }),

    read: async (page, body, ctx): Promise<ReadOutcome<VinplusApiMatch, VinplusPlatformState>> => {
      const yardCode = page.yardCode;
      const yard = yardCode !== undefined ? yardByCode.get(yardCode) : undefined;

      if (yardCode === undefined || yard === undefined) {
        throw new Error(`VinPlus page "${page.key}" is missing a valid yardCode.`);
      }

      const raw = PageBody.readText(body);
      const currentYard = ctx.state.yards[yardCode] ?? emptyYardState();

      if (page.key === `config::${yardCode}`) {
        const verdict = checkVinplusYardConfig(raw, yard);

        if (!verdict.ok) {
          return { yardGuardFailure: { yardCode, reason: verdict.reason, detail: verdict.detail } };
        }

        const enqueued = enqueueSearchQueries(
          yard,
          currentYard,
          planVinplusYearBinsFromPrior(yardCode, ctx.priorRun),
        );

        return {
          next: enqueued.pages,
          state: updateYardState(ctx.state, yardCode, enqueued.state),
        };
      }

      return handleVinplusSearchPage<VinplusApiMatch>({
        yard,
        pageKey: page.key,
        raw,
        currentYard,
        state: ctx.state,
        priorVehicles: ctx.priorRun?.priorVehiclesByYard?.get(yardCode),
        onFreshMatch: (match, cars, rejected) => {
          const { record } = match;

          if (record.hasConflict) {
            rejected.push({
              yardCode,
              vin: record.vin,
              reason: "conflict",
              detail: record.conflictDetail ?? `Conflicting VinPlus records for ${record.stock}.`,
              context: {
                stockNumber: record.stock,
                partialVin: record.vin,
                year: record.year,
                make: record.make,
                model: record.model,
              },
            });

            return;
          }

          cars.push({ yardCode, identityKey: record.stock, row: match });
        },
      });
    },

    toVehicle: (row, yard) =>
      config.toVehicle !== undefined
        ? config.toVehicle(row, yard)
        : defaultVinplusApiOnlyToVehicle(config.source, row, yard),
  };
}
