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

export const VINPLUS_API = "https://inventory-search-api-581547763015.us-central1.run.app";
export const VINPLUS_SEARCH_URL = `${VINPLUS_API}/searchVehicleHttp`;
export const VINPLUS_APP_ORIGIN = "https://vinplus.texnrewards.com";

const YEAR_SCHEMA = Schema.Int.check(Schema.isBetween({ minimum: 1886, maximum: 2100 }));
const OPTIONAL_JSON = Schema.optionalKey(Schema.Json);
const MAX_SEARCH_MATCHES = 10_000;
const LITERAL_MAX_LEN = 200;

export type VinplusPair = {
  readonly make: string;
  readonly model: string;
};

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

export interface VinplusTwoListYardConfig {
  readonly yard: YardDefinition;
  readonly operatorId?: string | undefined;
  readonly locationId: string | null;
  readonly vendorName: string;
  readonly stockPattern?: RegExp | undefined;
  readonly appUrl?: string | undefined;
  readonly configUrl?: string | undefined;
  readonly inventoryUrl: string;
  readonly hiddenSearch?: boolean | undefined;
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

interface ResolvedVinplusYard extends VinplusTwoListYardConfig {
  readonly operatorId: string;
  readonly stockPattern: RegExp;
  readonly appUrl: string;
  readonly configUrl: string;
  readonly verifyNativePhone: boolean;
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

export interface VinplusJoinedRow {
  readonly native: VinplusNativeRow;
  readonly api: VinplusStoredApiRecord;
}

type VinplusYardState = {
  readonly pendingRosterPages: number;
  readonly roster: readonly VinplusNativeRow[];
  readonly pairs: readonly VinplusPair[];
  readonly completedQueries: number;
  readonly apiByStock: Readonly<Record<string, VinplusStoredApiRecord>>;
  readonly lastBookendPriorStocks: readonly string[];
  readonly pruned: boolean;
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

  return year >= 1886 &&
    year <= 2100 &&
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
  if (hiddenSearch === true) return undefined;

  return {
    Origin: VINPLUS_APP_ORIGIN,
    Referer: appUrl,
  };
}

function stablePhotoUrl(value: JsonValue | undefined, sourceSystem: string | null) {
  if (sourceSystem !== "yardsmart" || !Schema.is(Schema.String)(value)) return value ?? null;

  return value.replace(
    /^(https:\/\/api\.yardsmartapp\.com\/rails\/active_storage\/blobs\/redirect\/)[^/?#]+\/([^/?#]+)$/u,
    "$1$2",
  );
}

function pairKey(pair: VinplusPair): string {
  return JSON.stringify([pair.make, pair.model]);
}

function buildSortedPairs(rows: readonly VinplusNativeRow[]): readonly VinplusPair[] {
  const pairs = new Map<string, VinplusPair>();

  for (const row of rows) {
    if (row.make.length === 0 || row.model.length === 0) continue;

    if (row.make.length > LITERAL_MAX_LEN || row.model.length > LITERAL_MAX_LEN) {
      throw new Error(`VinPlus make/model exceeds ${LITERAL_MAX_LEN} characters.`);
    }

    const pair: VinplusPair = { make: row.make, model: row.model };
    pairs.set(pairKey(pair), pair);
  }

  return [...pairs.values()].sort((left, right) => {
    const lk = pairKey(left);
    const rk = pairKey(right);

    return lk < rk ? -1 : lk > rk ? 1 : 0;
  });
}

function buildSearchPayload(yard: ResolvedVinplusYard, pair: VinplusPair): string {
  return JSON.stringify({
    yard_id: yard.operatorId,
    year_min: null,
    year_max: null,
    make: pair.make,
    model: pair.model,
    language: "en",
    location_id: yard.locationId,
  });
}

function makeSearchPage(
  yard: ResolvedVinplusYard,
  pair: VinplusPair,
  index: number,
  total: number,
): PageRequest {
  return {
    key: `search::${yard.yard.code}::${index}`,
    kind: "listing",
    url: VINPLUS_SEARCH_URL,
    method: "POST",
    contentType: "application/json",
    body: buildSearchPayload(yard, pair),
    extraHeaders: vinplusApiHeaders(yard.appUrl, yard.hiddenSearch),
    expectedMime: "application/json",
    yardCode: yard.yard.code,
    secondRead: index === 0 || index === total - 1 ? "bookend" : "skip",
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
  yard: ResolvedVinplusYard,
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

interface ParsedVinplusSearch {
  readonly records: readonly VinplusStoredApiRecord[];
  readonly demoRejected: readonly RejectedRowObservation[];
}

function parseVinplusSearchMatches(raw: string, yard: ResolvedVinplusYard): ParsedVinplusSearch {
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
    }),
  });

  const response = Schema.decodeUnknownSync(Schema.fromJsonString(responseSchema))(raw);

  if (response.match_count !== response.matches.length) {
    throw new Error(
      `VinPlus search reported match_count ${response.match_count} but returned ${response.matches.length} matches.`,
    );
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

  const out: VinplusStoredApiRecord[] = [];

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

    out.push({
      stock,
      year: first.year,
      vin: rawVin.length > 0 ? rawVin : null,
      make: vinplusOptionalText(first.make),
      model: vinplusOptionalText(first.model),
      stableSignature: firstSig,
      hasConflict: signatures.size > 1,
      conflictDetail:
        signatures.size > 1 ? `VinPlus returned conflicting duplicate records for ${stock}.` : null,
    });
  }

  return { records: out, demoRejected };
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
  if (enrichment.hasConflict) return null;

  if (roster.year !== null && roster.year !== enrichment.year) return null;

  return { native: roster, api: enrichment };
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

  const joined = AuthoritativeRosterJoin.join({
    yardCode,
    authoritativeRoster: roster.map(toAuthoritativeEntry),
    enrichmentList,
    merge: mergeRosterAndEnrichment,
  });

  return joined.discrepancies;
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

  const vehicle: CensusVehicle = {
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
  };

  return VehicleResult.accepted(vehicle);
}

interface PartitionedNativeRows {
  readonly valid: readonly VinplusNativeRow[];
  readonly rejected: readonly RejectedRowObservation[];
}

function partitionNativeRows(
  yardCode: string,
  inputs: readonly VinplusNativeRowInput[],
): PartitionedNativeRows {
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
    pairs: [],
    completedQueries: 0,
    apiByStock: {},
    lastBookendPriorStocks: [],
    pruned: false,
  };
}

function updateYardState(
  state: VinplusPlatformState,
  yardCode: string,
  nextYard: VinplusYardState,
): VinplusPlatformState {
  return {
    yards: {
      ...state.yards,
      [yardCode]: nextYard,
    },
  };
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

function pruneRosterForBookends(
  roster: readonly VinplusNativeRow[],
  pairs: readonly VinplusPair[],
): readonly VinplusNativeRow[] {
  const first = pairs[0];
  const last = pairs[pairs.length - 1];
  const bookendMakes = new Set<string>();

  if (first !== undefined) bookendMakes.add(first.make.trim().toUpperCase());

  if (last !== undefined) bookendMakes.add(last.make.trim().toUpperCase());

  return roster.filter((r) => bookendMakes.has(r.make.trim().toUpperCase()));
}

function assertNativePhoneIdentity(html: string, yard: ResolvedVinplusYard): void {
  if (!yard.verifyNativePhone) return;
  const digits = (yard.yard.phone ?? "").replace(/\D/gu, "");

  if (digits.length === 0) return;

  if (!readHtmlText(html).replace(/\D/gu, "").includes(digits)) {
    throw new Error(`Native yard phone identity missing for ${yard.yard.code}.`);
  }
}

/**
 * Shared VinPlus two-list platform module: the yard's native roster is ALWAYS
 * authoritative and VinPlus `POST /searchVehicleHttp` is ALWAYS enrichment.
 * Never enforces a per-source 5% threshold; discrepancies flow through the
 * engine's asymmetric two-list join rule (`AuthoritativeRosterJoin` + 30%
 * unsettled hold).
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
      ...entry,
      operatorId,
      stockPattern,
      appUrl: entry.appUrl ?? `${VINPLUS_APP_ORIGIN}/parts/${entry.yard.code}`,
      configUrl:
        entry.configUrl ?? `${VINPLUS_API}/api/yard-info/${entry.locationId ?? operatorId}`,
      verifyNativePhone: entry.verifyNativePhone ?? config.verifyNativePhone ?? false,
    };
  });

  const yardByCode = new Map<string, ResolvedVinplusYard>(
    resolvedYards.map((entry) => [entry.yard.code, entry] as const),
  );

  return {
    source: config.source,
    yards: {
      kind: "static",
      yards: resolvedYards.map((entry) => entry.yard),
    },
    site: {
      baseUrl: config.baseUrl,
      platform: "vinplus",
      sharedOriginGroup: "vinplus",
      transport: "proxy",
      limits: {
        spacingMs: documentedOverride(
          1_600,
          "VinPlus shared API host slot requires 1.6s spacing between requests.",
        ),
      },
    },
    pagination: { kind: "paged-list", closingScope: "bookends" },

    start: () => {
      const pages: PageRequest[] = [];
      const yards: Record<string, VinplusYardState> = {};

      for (const y of resolvedYards) {
        const code = y.yard.code;
        yards[code] = emptyYardState();
        pages.push(
          {
            key: `config::${code}`,
            kind: "config-guard",
            url: y.configUrl,
            extraHeaders: vinplusApiHeaders(y.appUrl, y.hiddenSearch),
            expectedMime: "application/json",
            yardCode: code,
          },
          {
            key: `inventory::${code}`,
            kind: "directory",
            url: y.inventoryUrl,
            expectedMime: "text/html",
            yardCode: code,
          },
        );
      }

      return { pages, initialState: { yards } };
    },

    read: async (page, body, ctx): Promise<ReadOutcome<VinplusJoinedRow, VinplusPlatformState>> => {
      const yardCode = page.yardCode;
      const yardCfg = yardCode !== undefined ? yardByCode.get(yardCode) : undefined;

      if (yardCode === undefined || yardCfg === undefined) {
        throw new Error(`VinPlus page "${page.key}" is missing a valid yardCode.`);
      }

      const raw = await PageBody.readText(body);
      const currentYard = ctx.state.yards[yardCode] ?? emptyYardState();

      const baseKey = page.key.startsWith("closing::")
        ? page.key.slice("closing::".length)
        : page.key;

      if (baseKey === `config::${yardCode}`) {
        const verdict = checkVinplusYardConfig(raw, yardCfg);

        return verdict.ok
          ? {}
          : { yardGuardFailure: { yardCode, reason: verdict.reason, detail: verdict.detail } };
      }

      if (baseKey === `inventory::${yardCode}`) {
        assertNativePhoneIdentity(raw, yardCfg);
        const parsed = yardCfg.parseInventoryEntry(raw);

        if (parsed.kind === "rows") {
          const { valid, rejected } = partitionNativeRows(yardCode, parsed.rows);
          const pairs = buildSortedPairs(valid);
          const next = pairs.map((pair, idx) => makeSearchPage(yardCfg, pair, idx, pairs.length));

          return {
            next,
            rejected: rejected.length > 0 ? rejected : undefined,
            state: updateYardState(ctx.state, yardCode, {
              ...currentYard,
              pendingRosterPages: 0,
              roster: valid,
              pairs,
            }),
          };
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

      if (baseKey.startsWith(rosterPrefix)) {
        if (yardCfg.parseRosterPage === undefined) {
          throw new Error(`Yard ${yardCode} enqueued roster page without parseRosterPage.`);
        }

        assertNativePhoneIdentity(raw, yardCfg);
        const keySuffix = baseKey.slice(rosterPrefix.length);

        const { valid, rejected } = partitionNativeRows(
          yardCode,
          yardCfg.parseRosterPage(raw, keySuffix),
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

        const pairs = buildSortedPairs(nextRoster);
        const next = pairs.map((pair, idx) => makeSearchPage(yardCfg, pair, idx, pairs.length));

        return {
          next,
          rejected: rejected.length > 0 ? rejected : undefined,
          state: updateYardState(ctx.state, yardCode, {
            ...currentYard,
            pendingRosterPages: 0,
            roster: nextRoster,
            pairs,
          }),
        };
      }

      const searchPrefix = `search::${yardCode}::`;

      if (!baseKey.startsWith(searchPrefix)) {
        throw new Error(`Unexpected VinPlus page key "${page.key}".`);
      }

      const index = Number(baseKey.slice(searchPrefix.length));
      const pair = currentYard.pairs[index];

      if (!Number.isInteger(index) || pair === undefined) {
        throw new Error(`VinPlus search page "${page.key}" has out-of-range pair index.`);
      }

      const { records: matches, demoRejected } = parseVinplusSearchMatches(raw, yardCfg);
      const uniqueRoster = uniqueRosterByStock(currentYard.roster);
      const isLastPair = index === currentYard.pairs.length - 1;

      if (ctx.isSecondRead) {
        const priorSkipped = new Set(
          isLastPair ? currentYard.lastBookendPriorStocks.map((s) => s.toUpperCase()) : [],
        );

        const cars: RawRowObservation<VinplusJoinedRow>[] = [];

        for (const record of matches) {
          const stockKey = record.stock.trim().toUpperCase();

          if (priorSkipped.has(stockKey)) continue;

          const nativeRow = uniqueRoster.get(stockKey);

          if (nativeRow === undefined || record.hasConflict || record.vin === null) continue;

          const agreed = tryAgreeRow(nativeRow, record);

          if (agreed !== null) {
            cars.push({ yardCode, identityKey: nativeRow.stock, row: agreed });
          }
        }

        return cars.length === 0 ? { cars, empty: { kind: "confirmed-empty" } } : { cars };
      }

      const nextApiMap = new Map<string, VinplusStoredApiRecord>(
        Object.entries(currentYard.apiByStock),
      );

      const lastBookendPriorStocks = [...currentYard.lastBookendPriorStocks];
      const cars: RawRowObservation<VinplusJoinedRow>[] = [];

      for (const record of matches) {
        const prev = nextApiMap.get(record.stock);

        if (prev !== undefined) {
          if (prev.stableSignature !== record.stableSignature && !prev.hasConflict) {
            nextApiMap.set(record.stock, {
              ...prev,
              hasConflict: true,
              conflictDetail: `Conflicting VinPlus API records across queries for stock ${record.stock}.`,
            });
          }

          if (isLastPair && !lastBookendPriorStocks.includes(record.stock)) {
            lastBookendPriorStocks.push(record.stock);
          }

          continue;
        }

        nextApiMap.set(record.stock, record);

        const nativeRow = uniqueRoster.get(record.stock.trim().toUpperCase());

        if (nativeRow === undefined || record.hasConflict || record.vin === null) continue;

        const agreed = tryAgreeRow(nativeRow, record);

        if (agreed !== null) {
          cars.push({ yardCode, identityKey: nativeRow.stock, row: agreed });
        }
      }

      const nextApiByStock = Object.fromEntries(nextApiMap);
      const completedQueries = currentYard.completedQueries + 1;
      const finishedOpening = completedQueries >= currentYard.pairs.length;

      const discrepancies = finishedOpening
        ? runYardTwoListJoin(yardCode, currentYard.roster, nextApiByStock)
        : undefined;

      const nextYardState: VinplusYardState = finishedOpening
        ? {
            pendingRosterPages: 0,
            roster: pruneRosterForBookends(currentYard.roster, currentYard.pairs),
            pairs: currentYard.pairs,
            completedQueries,
            apiByStock: {},
            lastBookendPriorStocks,
            pruned: true,
          }
        : {
            ...currentYard,
            completedQueries,
            apiByStock: nextApiByStock,
            lastBookendPriorStocks,
          };

      return {
        cars,
        rejected: demoRejected.length > 0 ? demoRejected : undefined,
        empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
        enrichmentDiscrepancies: discrepancies,
        state: updateYardState(ctx.state, yardCode, nextYardState),
      };
    },

    toVehicle: (row, yard) =>
      config.toVehicle !== undefined
        ? config.toVehicle(row, yard)
        : defaultVinplusToVehicle(config.source, row, yard),
  };
}
