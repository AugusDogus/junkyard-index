import { IngestionSource } from "@junkyard-index/inventory/source";
import { YardService } from "@junkyard-index/inventory/yard-service";
import { Data, Schema } from "effect";
import type { AcceptedYard, KeptYard, YardOutcome } from "./brand.ts";

export { IngestionSource, YardService, type AcceptedYard, type KeptYard, type YardOutcome };

export type IngestionDay = `${number}-${number}-${number}`;

export type TransportKind = "http" | "proxy" | "browser";

export type BodyMode = "text" | "stream";

export type JsonValue = Schema.Json;

export interface DocumentedOverride<T> {
  readonly value: T;
  readonly reason: string;
}

export function documentedOverride<T>(value: T, reason: string): DocumentedOverride<T> {
  return { value, reason };
}

export interface SourceLimitOverrides {
  readonly requestTimeoutMs?: DocumentedOverride<number> | undefined;
  readonly maxBodyBytes?: DocumentedOverride<number> | undefined;
  readonly spacingMs?: DocumentedOverride<number> | undefined;
  readonly censusLifetimeMs?: DocumentedOverride<number> | undefined;
  readonly maxPagesPerChunk?: DocumentedOverride<number> | undefined;
}

const nonEmptyText = Schema.NonEmptyString;
const natural = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const nullableText = Schema.NullOr(Schema.String);
const optText = Schema.optionalKey(Schema.UndefinedOr(Schema.String));
const optNat = Schema.optionalKey(Schema.UndefinedOr(natural));
const latSchema = Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 }));
const lngSchema = Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 }));

export const CensusVehicle = Schema.Struct({
  source: IngestionSource,
  vin: nonEmptyText,
  year: Schema.Int,
  make: nonEmptyText,
  model: nonEmptyText,
  sourceMake: Schema.optionalKey(nullableText),
  sourceModel: Schema.optionalKey(nullableText),
  color: nullableText,
  stockNumber: nullableText,
  imageUrl: nullableText,
  availableDate: nullableText,
  locationCode: nonEmptyText,
  locationName: Schema.String,
  locationCity: Schema.String,
  state: Schema.String,
  stateAbbr: Schema.String,
  lat: latSchema,
  lng: lngSchema,
  section: nullableText,
  row: nullableText,
  space: nullableText,
  detailsUrl: nullableText,
  partsUrl: nullableText,
  pricesUrl: nullableText,
  engine: nullableText,
  trim: nullableText,
  transmission: nullableText,
});

export type CensusVehicle = typeof CensusVehicle.Type;

export type VehicleResult = Data.TaggedEnum<{
  readonly Accepted: { readonly vehicle: CensusVehicle };
  readonly Rejected: { readonly reason: string; readonly vin?: string | undefined };
}>;

const VehicleResultEnum = Data.taggedEnum<VehicleResult>();

export const VehicleResult = {
  Accepted: VehicleResultEnum.Accepted,
  Rejected: VehicleResultEnum.Rejected,
  $is: VehicleResultEnum.$is,
  $match: VehicleResultEnum.$match,
  accepted(vehicle: CensusVehicle): Extract<VehicleResult, { readonly _tag: "Accepted" }> {
    return VehicleResultEnum.Accepted({ vehicle });
  },
  rejected(reason: string, vin?: string): Extract<VehicleResult, { readonly _tag: "Rejected" }> {
    return VehicleResultEnum.Rejected({ reason, vin });
  },
} as const;

const YardServiceSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("self_service") }),
  Schema.Struct({ kind: Schema.Literal("full_service") }),
  Schema.Struct({ kind: Schema.Literal("both") }),
  Schema.Struct({ kind: Schema.Literal("unknown"), reason: Schema.String }),
]);

export const YardDefinition = Schema.Struct({
  code: nonEmptyText,
  name: nonEmptyText,
  operator: nullableText,
  address: nullableText,
  city: Schema.String,
  state: Schema.String,
  stateName: Schema.String,
  postalCode: nullableText,
  lat: Schema.NullOr(Schema.Finite),
  lng: Schema.NullOr(Schema.Finite),
  websiteUrl: nullableText,
  phone: nullableText,
  email: nullableText,
  service: YardServiceSchema,
  initialMinimumCount: natural,
});

export type YardDefinition = typeof YardDefinition.Type;

export type YardRoster =
  | { readonly kind: "static"; readonly yards: readonly YardDefinition[] }
  | { readonly kind: "discovered" };

export interface SessionBootstrapConfig {
  readonly url: string;
  readonly acceptStatuses: readonly number[];
}

export interface SiteConfig {
  readonly baseUrl: string;
  readonly platform: string;
  readonly sharedOriginGroup?: string | undefined;
  readonly transport: TransportKind;
  readonly yardTransports?: Readonly<Record<string, TransportKind>> | undefined;
  readonly sessionBootstrap?: SessionBootstrapConfig | undefined;
  readonly limits?: SourceLimitOverrides | undefined;
}

export type PaginationStructure =
  | { readonly kind: "single-response"; readonly verifiesCompleteTotal: boolean }
  | { readonly kind: "paged-list"; readonly closingScope: "full-yard" | "bookends" }
  | { readonly kind: "none"; readonly reason: string };

export const PageKind = Schema.Literals([
  "owner-guard",
  "config-guard",
  "directory",
  "listing",
  "detail",
  "enrichment",
]);

export type PageKind = typeof PageKind.Type;

export const PageSlice = Schema.Struct({
  key: nonEmptyText,
  make: optText,
  model: optText,
  advertisedCount: optNat,
});

export type PageSlice = typeof PageSlice.Type;

export const PageRequest = Schema.Struct({
  key: nonEmptyText,
  kind: PageKind,
  url: nonEmptyText,
  method: Schema.optionalKey(Schema.UndefinedOr(Schema.Literals(["GET", "POST"]))),
  contentType: Schema.optionalKey(
    Schema.UndefinedOr(Schema.Literals(["application/json", "application/x-www-form-urlencoded"])),
  ),
  body: optText,
  extraHeaders: Schema.optionalKey(Schema.UndefinedOr(Schema.Record(Schema.String, Schema.String))),
  expectedMime: Schema.Literals(["text/html", "application/json", "application/xml"]),
  allowedStatuses: Schema.optionalKey(Schema.UndefinedOr(Schema.Array(Schema.Int))),
  allowCrossHostRedirect: Schema.optionalKey(Schema.UndefinedOr(Schema.Boolean)),
  allowedContentTypes: Schema.optionalKey(Schema.UndefinedOr(Schema.Array(Schema.String))),
  bodyMode: Schema.optionalKey(Schema.UndefinedOr(Schema.Literals(["text", "stream"]))),
  yardCode: optText,
  slice: Schema.optionalKey(Schema.UndefinedOr(PageSlice)),
  secondRead: Schema.optionalKey(
    Schema.UndefinedOr(Schema.Literals(["required", "bookend", "skip"])),
  ),
});

export type PageRequest = typeof PageRequest.Type;

export interface PageCacheMetadata {
  readonly cfCacheStatus: string | null;
  readonly ageSeconds: number | null;
}

export interface PageBody {
  readonly finalUrl: string;
  readonly status: number;
  readonly fetchedAt: number;
  readonly cache: PageCacheMetadata;
  readonly contentType: string | null;
  readonly bytes: number;
  readonly sha256: string;
  readonly body: string | ReadableStream<Uint8Array>;
}

const STALE_CACHE_STATUSES = new Set(["STALE", "UPDATING", "REVALIDATED"]);
const CACHED_STATUSES = new Set(["HIT", "STALE", "UPDATING", "REVALIDATED"]);

export const PageBody = {
  isServedFromCache(cache: PageCacheMetadata): boolean {
    const cfStatus = cache.cfCacheStatus?.trim().toUpperCase() ?? null;

    return (
      (cfStatus !== null && CACHED_STATUSES.has(cfStatus)) ||
      (cache.ageSeconds !== null && cache.ageSeconds > 0)
    );
  },

  isStaleOrOverAged(cache: PageCacheMetadata, maxCacheAgeSeconds: number): boolean {
    const cfStatus = cache.cfCacheStatus?.trim().toUpperCase() ?? null;

    return (
      (cfStatus !== null && STALE_CACHE_STATUSES.has(cfStatus)) ||
      (cache.ageSeconds !== null && cache.ageSeconds > maxCacheAgeSeconds)
    );
  },

  isStream(page: PageBody): boolean {
    return page.body instanceof ReadableStream;
  },

  async readText(page: PageBody): Promise<string> {
    if (!(page.body instanceof ReadableStream)) return page.body;

    const reader = page.body.getReader();
    const decoder = new TextDecoder();
    let result = "";

    for (;;) {
      const chunk = await reader.read();

      if (chunk.done) break;
      result += decoder.decode(chunk.value, { stream: true });
    }

    return result + decoder.decode();
  },
} as const;

export const UnreadableSlice = Schema.Struct({
  yardCode: nonEmptyText,
  sliceKey: nonEmptyText,
  make: optText,
  model: optText,
  reason: Schema.String,
  advertisedCount: optNat,
});

export type UnreadableSlice = typeof UnreadableSlice.Type;

export type RosterEnrichmentDiscrepancyKind = "roster-only" | "enrichment-only" | "conflict";

export const RosterEnrichmentDiscrepancy = Schema.Struct({
  yardCode: nonEmptyText,
  stockNumber: Schema.String,
  vin: nullableText,
  year: Schema.NullOr(Schema.Int),
  make: nullableText,
  model: nullableText,
  kind: Schema.Literals(["roster-only", "enrichment-only", "conflict"]),
  detail: Schema.String,
});

export type RosterEnrichmentDiscrepancy = typeof RosterEnrichmentDiscrepancy.Type;

export interface AuthoritativeRosterEntry<TRow> {
  readonly stockNumber: string;
  readonly year: number | null;
  readonly make: string;
  readonly model: string;
  readonly row: TRow;
}

export interface EnrichmentListEntry<TEnrichment> {
  readonly stockNumber: string;
  readonly vin: string | null;
  readonly year: number | null;
  readonly make: string | null;
  readonly model: string | null;
  readonly enrichment: TEnrichment;
}

export type RosterEnrichmentMergeResult<TJoined> = Data.TaggedEnum<{
  readonly Agreed: { readonly row: TJoined };
  readonly Conflict: { readonly detail: string; readonly vin?: string | null | undefined };
}>;

export function rosterEnrichmentAgreed<TJoined>(
  row: TJoined,
): RosterEnrichmentMergeResult<TJoined> {
  return Data.taggedEnum<RosterEnrichmentMergeResult<TJoined>>().Agreed({ row });
}

export function rosterEnrichmentConflict<TJoined = never>(input: {
  readonly detail: string;
  readonly vin?: string | null | undefined;
}): RosterEnrichmentMergeResult<TJoined> {
  return Data.taggedEnum<RosterEnrichmentMergeResult<TJoined>>().Conflict(input);
}

export interface AuthoritativeRosterJoinResult<TJoined> {
  readonly agreed: readonly RawRowObservation<TJoined>[];
  readonly discrepancies: readonly RosterEnrichmentDiscrepancy[];
}

function normalizeToken(value: string | null | undefined): string {
  return (value ?? "").trim().toUpperCase();
}

function countStocks(items: readonly { readonly stockNumber: string }[]): Map<string, number> {
  const counts = new Map<string, number>();

  for (const item of items) {
    const key = normalizeToken(item.stockNumber);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return counts;
}

function makeDiscrepancy(
  yardCode: string,
  item: {
    readonly stockNumber: string;
    readonly vin?: string | null | undefined;
    readonly year: number | null;
    readonly make: string | null;
    readonly model: string | null;
  },
  kind: RosterEnrichmentDiscrepancyKind,
  detail: string,
): RosterEnrichmentDiscrepancy {
  return {
    yardCode,
    stockNumber: item.stockNumber,
    vin: item.vin ?? null,
    year: item.year,
    make: item.make,
    model: item.model,
    kind,
    detail,
  };
}

export const AuthoritativeRosterJoin = {
  ymmAgrees(
    roster: {
      readonly year: number | null;
      readonly make: string | null;
      readonly model: string | null;
    },
    prior: { readonly year: number; readonly make: string; readonly model: string },
  ): boolean {
    return (
      roster.year !== null &&
      roster.year === prior.year &&
      normalizeToken(roster.make) === normalizeToken(prior.make) &&
      normalizeToken(roster.model) === normalizeToken(prior.model)
    );
  },

  join<TRoster, TEnrichment, TJoined>(input: {
    readonly yardCode: string;
    readonly authoritativeRoster: readonly AuthoritativeRosterEntry<TRoster>[];
    readonly enrichmentList: readonly EnrichmentListEntry<TEnrichment>[];
    readonly merge: (
      roster: TRoster,
      enrichment: TEnrichment,
    ) => RosterEnrichmentMergeResult<TJoined>;
  }): AuthoritativeRosterJoinResult<TJoined> {
    const rosterCounts = countStocks(input.authoritativeRoster);
    const enrichCounts = countStocks(input.enrichmentList);
    const agreed: RawRowObservation<TJoined>[] = [];
    const discrepancies: RosterEnrichmentDiscrepancy[] = [];

    const indexUnique = <
      T extends {
        readonly stockNumber: string;
        readonly vin?: string | null | undefined;
        readonly year: number | null;
        readonly make: string | null;
        readonly model: string | null;
      },
    >(
      items: readonly T[],
      label: string,
    ): Map<string, T> => {
      const map = new Map<string, T>();

      for (const item of items) {
        const key = normalizeToken(item.stockNumber);

        if (
          key.length === 0 ||
          (rosterCounts.get(key) ?? 0) > 1 ||
          (enrichCounts.get(key) ?? 0) > 1
        ) {
          discrepancies.push(
            makeDiscrepancy(
              input.yardCode,
              item,
              "conflict",
              key.length === 0
                ? `Blank stock on ${label}.`
                : `Duplicate stock "${item.stockNumber}".`,
            ),
          );
          continue;
        }

        map.set(key, item);
      }

      return map;
    };

    const rosterByStock = indexUnique(input.authoritativeRoster, "roster");
    const enrichmentByStock = indexUnique(input.enrichmentList, "enrichment list");

    for (const [stockKey, rosterItem] of rosterByStock) {
      const enrichItem = enrichmentByStock.get(stockKey);

      if (enrichItem === undefined) {
        discrepancies.push(
          makeDiscrepancy(
            input.yardCode,
            rosterItem,
            "roster-only",
            `Stock ${rosterItem.stockNumber} on roster, missing from enrichment.`,
          ),
        );
        continue;
      }

      Data.taggedEnum<RosterEnrichmentMergeResult<TJoined>>().$match(
        input.merge(rosterItem.row, enrichItem.enrichment),
        {
          Agreed: ({ row }) => {
            agreed.push({ yardCode: input.yardCode, identityKey: rosterItem.stockNumber, row });
          },
          Conflict: ({ detail, vin }) => {
            discrepancies.push(
              makeDiscrepancy(
                input.yardCode,
                { ...rosterItem, vin: vin ?? enrichItem.vin },
                "conflict",
                detail,
              ),
            );
          },
        },
      );
    }

    for (const [stockKey, enrichItem] of enrichmentByStock) {
      if (rosterByStock.has(stockKey)) continue;

      discrepancies.push(
        makeDiscrepancy(
          input.yardCode,
          enrichItem,
          "enrichment-only",
          `Stock ${enrichItem.stockNumber} absent from authoritative roster.`,
        ),
      );
    }

    return { agreed, discrepancies };
  },
} as const;

export type EmptyPageSignal =
  | { readonly kind: "confirmed-empty" }
  | { readonly kind: "transient-empty"; readonly reason: string };

export interface RawRowObservation<TRow> {
  readonly yardCode: string;
  readonly identityKey: string;
  readonly row: TRow;
}

export interface RejectedRowObservation {
  readonly yardCode: string;
  readonly vin: string | null;
  readonly reason:
    | "missing-enrichment"
    | "invalid-required-fields"
    | "quarantined"
    | "duplicate-stock";
  readonly detail?: string | undefined;
}

export const YardGuardFailure = Schema.Struct({
  yardCode: nonEmptyText,
  reason: Schema.Literals(["owner-or-config-changed", "yard-disabled"]),
  detail: Schema.String,
});

export type YardGuardFailure = typeof YardGuardFailure.Type;

export interface ClaimedTotal {
  readonly scope: "page" | "yard" | "slice";
  readonly count: number;
}

export interface ReadOutcome<TRow, TState extends JsonValue | undefined = undefined> {
  readonly cars?: readonly RawRowObservation<TRow>[] | undefined;
  readonly rejected?: readonly RejectedRowObservation[] | undefined;
  readonly discoveredYards?: readonly YardDefinition[] | undefined;
  readonly next?: readonly PageRequest[] | undefined;
  readonly claimedTotal?: ClaimedTotal | undefined;
  readonly unreadable?: UnreadableSlice | undefined;
  readonly enrichmentDiscrepancies?: readonly RosterEnrichmentDiscrepancy[] | undefined;
  readonly empty?: EmptyPageSignal | undefined;
  readonly yardGuardFailure?: YardGuardFailure | undefined;
  readonly state?: TState | undefined;
}

export interface ReadContext<TState extends JsonValue | undefined> {
  readonly state: TState;
  readonly isSecondRead: boolean;
}

export interface SourceDefinition<TRow, TState extends JsonValue | undefined = undefined> {
  readonly source: IngestionSource;
  readonly yards: YardRoster;
  readonly site: SiteConfig;
  readonly pagination: PaginationStructure;
  readonly start: () => {
    readonly pages: readonly PageRequest[];
    readonly initialState: TState;
  };
  readonly read: (
    page: PageRequest,
    body: PageBody,
    ctx: ReadContext<TState>,
  ) => ReadOutcome<TRow, TState> | Promise<ReadOutcome<TRow, TState>>;
  readonly toVehicle: (row: TRow, yard: YardDefinition) => VehicleResult;
}

export interface PlatformModule<TConfig, TRow, TState extends JsonValue | undefined = undefined> {
  readonly platform: string;
  readonly createSource: (config: TConfig) => SourceDefinition<TRow, TState>;
  readonly defaultToVehicle: (row: TRow, yard: YardDefinition) => VehicleResult;
}

export interface SourceVisitor<R> {
  readonly visit: <TRow, TState extends JsonValue | undefined>(
    definition: SourceDefinition<TRow, TState>,
  ) => R;
}

export interface RegisteredSource {
  readonly source: IngestionSource;
  readonly yards: YardRoster;
  readonly site: SiteConfig;
  readonly pagination: PaginationStructure;
  readonly accept: <R>(visitor: SourceVisitor<R>) => R;
}

export function registerSource<TRow, TState extends JsonValue | undefined>(
  definition: SourceDefinition<TRow, TState>,
): RegisteredSource {
  return {
    source: definition.source,
    yards: definition.yards,
    site: definition.site,
    pagination: definition.pagination,
    accept: (visitor) => visitor.visit(definition),
  };
}

export interface PreservedSliceSummary {
  readonly sliceKey: string;
  readonly reason: string;
  readonly keptVehicleCount: number;
  readonly advertisedCount: number | null;
  readonly unsettledRatioOfPrior: number;
}

/**
 * Unified kept-vehicle contract between engine and publisher (per accepted yard).
 * Kept vehicles are never in `vehicleParts`, never counted as observed, and never
 * stamped with today's `last_seen_at`.
 */
export interface KeptVehicleRef {
  readonly vin: string;
  readonly reason: string;
  readonly source: "unreadable-slice" | "two-list-conflict";
}

export type KeptYardReason =
  | "second-read-drift"
  | "claimed-total-mismatch"
  | "unreadable-opening"
  | "unreadable-slice-cap-exceeded"
  | "unreadable-slice-unmatched-prior"
  | "unsettled-share-cap-exceeded"
  | "cross-yard-vin-conflict"
  | "below-minimum-floor"
  | "no-pages-visited"
  | "empty-closing-unconfirmed"
  | "owner-or-config-changed"
  | "transport-blocked";

export type SecondReadPassedVerdict = Data.TaggedEnum<{
  readonly Passed: {
    readonly removed: number;
    readonly added: number;
    readonly changed: number;
    readonly tolerance: number;
  };
  readonly NotApplicable: {
    readonly reason: string;
  };
}>;

export const SecondReadPassedVerdict = Data.taggedEnum<SecondReadPassedVerdict>();
