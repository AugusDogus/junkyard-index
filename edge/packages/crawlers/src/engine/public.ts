import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { YardService } from "@junkyard-index/inventory/yard-service";
import { Data, Schema } from "effect";
import { normalizeCanonicalColor } from "../inventory-color.ts";
import { inventoryVin } from "../inventory-vin.ts";
import type { AcceptedYard, KeptYard, YardOutcome } from "./brand.ts";
import {
  readHtmlTable,
  readHtmlText,
  readSelectOptions,
  type HtmlTableCell,
  type HtmlTableMalformedRow,
  type HtmlTableResult,
  type HtmlTableRow,
  type ReadHtmlTableOptions,
  type SelectOptionsResult,
} from "./html-table.ts";

export {
  IngestionSource,
  Schema,
  YardService,
  inventoryVin,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  readHtmlTable,
  readHtmlText,
  readSelectOptions,
  type AcceptedYard,
  type HtmlTableCell,
  type HtmlTableMalformedRow,
  type HtmlTableResult,
  type HtmlTableRow,
  type KeptYard,
  type ReadHtmlTableOptions,
  type SelectOptionsResult,
  type YardOutcome,
};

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

const nonEmpty = Schema.NonEmptyString;
const natural = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const nullStr = Schema.NullOr(Schema.String);
const optStr = Schema.optionalKey(Schema.UndefinedOr(Schema.String));
const optNat = Schema.optionalKey(Schema.UndefinedOr(natural));

export const CensusVehicle = Schema.Struct({
  source: IngestionSource,
  vin: nonEmpty,
  year: Schema.Int,
  make: nonEmpty,
  model: nonEmpty,
  sourceMake: Schema.optionalKey(nullStr),
  sourceModel: Schema.optionalKey(nullStr),
  color: nullStr,
  stockNumber: nullStr,
  imageUrl: nullStr,
  availableDate: nullStr,
  locationCode: nonEmpty,
  locationName: Schema.String,
  locationCity: Schema.String,
  state: Schema.String,
  stateAbbr: Schema.String,
  lat: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
  lng: Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
  section: nullStr,
  row: nullStr,
  space: nullStr,
  detailsUrl: nullStr,
  partsUrl: nullStr,
  pricesUrl: nullStr,
  engine: nullStr,
  trim: nullStr,
  transmission: nullStr,
});

export type CensusVehicle = typeof CensusVehicle.Type;

export interface RejectedVehicleContext {
  readonly stockNumber?: string | null | undefined;
  readonly partialVin?: string | null | undefined;
  readonly year?: number | null | undefined;
  readonly make?: string | null | undefined;
  readonly model?: string | null | undefined;
}

export type VehicleResult = Data.TaggedEnum<{
  readonly Accepted: { readonly vehicle: CensusVehicle };
  readonly Rejected: {
    readonly reason: string;
    readonly vin?: string | undefined;
    readonly context?: RejectedVehicleContext | undefined;
  };
}>;

const VehicleResultEnum = Data.taggedEnum<VehicleResult>();

export const VehicleResult = {
  Accepted: VehicleResultEnum.Accepted,
  Rejected: VehicleResultEnum.Rejected,
  $is: VehicleResultEnum.$is,
  $match: VehicleResultEnum.$match,
  accepted: (vehicle: CensusVehicle) => VehicleResultEnum.Accepted({ vehicle }),
  rejected: (reason: string, vin?: string, context?: RejectedVehicleContext) =>
    VehicleResultEnum.Rejected({ reason, vin, context }),
} as const;

const YardServiceSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("self_service") }),
  Schema.Struct({ kind: Schema.Literal("full_service") }),
  Schema.Struct({ kind: Schema.Literal("both") }),
  Schema.Struct({ kind: Schema.Literal("unknown"), reason: Schema.String }),
]);

export const YardDefinition = Schema.Struct({
  code: nonEmpty,
  name: nonEmpty,
  operator: nullStr,
  address: nullStr,
  city: Schema.String,
  state: Schema.String,
  stateName: Schema.String,
  postalCode: nullStr,
  lat: Schema.NullOr(Schema.Finite),
  lng: Schema.NullOr(Schema.Finite),
  websiteUrl: nullStr,
  phone: nullStr,
  email: nullStr,
  service: YardServiceSchema,
  initialMinimumCount: natural,
});

export type YardDefinition = typeof YardDefinition.Type;

export type YardRoster =
  | { readonly kind: "static"; readonly yards: readonly YardDefinition[] }
  | { readonly kind: "discovered" };

export interface SiteConfig {
  readonly baseUrl: string;
  readonly platform: string;
  readonly sharedOriginGroup?: string | undefined;
  readonly transport: TransportKind;
  readonly yardTransports?: Readonly<Record<string, TransportKind>> | undefined;
  readonly sessionBootstrap?:
    | { readonly url: string; readonly acceptStatuses: readonly number[] }
    | undefined;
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
  key: nonEmpty,
  make: optStr,
  model: optStr,
  advertisedCount: optNat,
});

export type PageSlice = typeof PageSlice.Type;

export const PageRequest = Schema.Struct({
  key: nonEmpty,
  kind: PageKind,
  url: nonEmpty,
  method: Schema.optionalKey(Schema.UndefinedOr(Schema.Literals(["GET", "POST"]))),
  contentType: Schema.optionalKey(
    Schema.UndefinedOr(Schema.Literals(["application/json", "application/x-www-form-urlencoded"])),
  ),
  body: optStr,
  extraHeaders: Schema.optionalKey(Schema.UndefinedOr(Schema.Record(Schema.String, Schema.String))),
  expectedMime: Schema.Literals(["text/html", "application/json", "application/xml"]),
  allowedStatuses: Schema.optionalKey(Schema.UndefinedOr(Schema.Array(Schema.Int))),
  allowCrossHostRedirect: Schema.optionalKey(Schema.UndefinedOr(Schema.Boolean)),
  allowedContentTypes: Schema.optionalKey(Schema.UndefinedOr(Schema.Array(Schema.String))),
  bodyMode: Schema.optionalKey(Schema.UndefinedOr(Schema.Literals(["text", "stream"]))),
  yardCode: optStr,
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

const STALE_CACHE = new Set(["STALE", "UPDATING", "REVALIDATED"]);
const CACHED_STATUS = new Set(["HIT", "STALE", "UPDATING", "REVALIDATED"]);

export const PageBody = {
  isServedFromCache(cache: PageCacheMetadata): boolean {
    const cf = cache.cfCacheStatus?.trim().toUpperCase() ?? null;

    return (
      (cf !== null && CACHED_STATUS.has(cf)) || (cache.ageSeconds !== null && cache.ageSeconds > 0)
    );
  },

  isStaleOrOverAged(cache: PageCacheMetadata, maxAgeSec: number): boolean {
    const cf = cache.cfCacheStatus?.trim().toUpperCase() ?? null;

    return (
      (cf !== null && STALE_CACHE.has(cf)) ||
      (cache.ageSeconds !== null && cache.ageSeconds > maxAgeSec)
    );
  },

  isStream(page: PageBody): boolean {
    return page.body instanceof ReadableStream;
  },

  async readText(page: PageBody): Promise<string> {
    if (!(page.body instanceof ReadableStream)) return page.body;
    const reader = page.body.getReader();
    const decoder = new TextDecoder();
    let out = "";

    for (;;) {
      const chunk = await reader.read();

      if (chunk.done) break;
      out += decoder.decode(chunk.value, { stream: true });
    }

    return out + decoder.decode();
  },
} as const;

export const UnreadableSlice = Schema.Struct({
  yardCode: nonEmpty,
  sliceKey: nonEmpty,
  make: optStr,
  model: optStr,
  reason: Schema.String,
  advertisedCount: optNat,
});

export type UnreadableSlice = typeof UnreadableSlice.Type;

export const RosterEnrichmentDiscrepancy = Schema.Struct({
  yardCode: nonEmpty,
  stockNumber: Schema.String,
  vin: nullStr,
  year: Schema.NullOr(Schema.Int),
  make: nullStr,
  model: nullStr,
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

export const rosterEnrichmentAgreed = <TJoined>(
  row: TJoined,
): RosterEnrichmentMergeResult<TJoined> =>
  Data.taggedEnum<RosterEnrichmentMergeResult<TJoined>>().Agreed({ row });

export const rosterEnrichmentConflict = <TJoined = never>(input: {
  readonly detail: string;
  readonly vin?: string | null | undefined;
}): RosterEnrichmentMergeResult<TJoined> =>
  Data.taggedEnum<RosterEnrichmentMergeResult<TJoined>>().Conflict(input);

const normToken = (v: string | null | undefined): string => (v ?? "").trim().toUpperCase();

export interface AuthoritativeRosterJoinResult<TJoined> {
  readonly agreed: readonly RawRowObservation<TJoined>[];
  readonly discrepancies: readonly RosterEnrichmentDiscrepancy[];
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
      normToken(roster.make) === normToken(prior.make) &&
      normToken(roster.model) === normToken(prior.model)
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
    const countMap = (items: readonly { readonly stockNumber: string }[]) => {
      const m = new Map<string, number>();

      for (const i of items) {
        const k = normToken(i.stockNumber);
        m.set(k, (m.get(k) ?? 0) + 1);
      }

      return m;
    };

    const rCounts = countMap(input.authoritativeRoster);
    const eCounts = countMap(input.enrichmentList);
    const agreed: RawRowObservation<TJoined>[] = [];
    const discrepancies: RosterEnrichmentDiscrepancy[] = [];

    const push = (
      item: {
        readonly stockNumber: string;
        readonly vin?: string | null | undefined;
        readonly year: number | null;
        readonly make: string | null;
        readonly model: string | null;
      },
      kind: RosterEnrichmentDiscrepancy["kind"],
      detail: string,
    ) =>
      discrepancies.push({
        yardCode: input.yardCode,
        stockNumber: item.stockNumber,
        vin: item.vin ?? null,
        year: item.year,
        make: item.make,
        model: item.model,
        kind,
        detail,
      });

    const uniqueByStock = <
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
    ) => {
      const map = new Map<string, T>();

      for (const item of items) {
        const k = normToken(item.stockNumber);

        if (k.length === 0 || (rCounts.get(k) ?? 0) > 1 || (eCounts.get(k) ?? 0) > 1) {
          push(
            item,
            "conflict",
            k.length === 0 ? `Blank stock on ${label}.` : `Duplicate stock "${item.stockNumber}".`,
          );
        } else {
          map.set(k, item);
        }
      }

      return map;
    };

    const rosterMap = uniqueByStock(input.authoritativeRoster, "roster");
    const enrichMap = uniqueByStock(input.enrichmentList, "enrichment list");

    for (const [k, r] of rosterMap) {
      const e = enrichMap.get(k);

      if (e === undefined) {
        push(r, "roster-only", `Stock ${r.stockNumber} on roster, missing from enrichment.`);
        continue;
      }

      Data.taggedEnum<RosterEnrichmentMergeResult<TJoined>>().$match(
        input.merge(r.row, e.enrichment),
        {
          Agreed: ({ row }) =>
            agreed.push({ yardCode: input.yardCode, identityKey: r.stockNumber, row }),
          Conflict: ({ detail, vin }) => push({ ...r, vin: vin ?? e.vin }, "conflict", detail),
        },
      );
    }

    for (const [k, e] of enrichMap) {
      if (!rosterMap.has(k))
        push(e, "enrichment-only", `Stock ${e.stockNumber} absent from roster.`);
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
  readonly context?: RejectedVehicleContext | undefined;
}

export const YardGuardFailure = Schema.Struct({
  yardCode: nonEmpty,
  reason: Schema.Literals(["owner-or-config-changed", "yard-disabled"]),
  detail: Schema.String,
});

export type YardGuardFailure = typeof YardGuardFailure.Type;

export interface ClaimedTotal {
  readonly scope: "page" | "yard" | "slice";
  readonly count: number;
}

export interface PriorRunSnapshot {
  readonly priorCountsByYard: ReadonlyMap<string, number>;
  readonly priorVehiclesByYardSlice?: ReadonlyMap<string, readonly CensusVehicle[]> | undefined;
  readonly priorVehiclesByYard?: ReadonlyMap<string, readonly CensusVehicle[]> | undefined;
}

export interface ReadOutcome<TRow, TState extends JsonValue | undefined = undefined> {
  readonly cars?: readonly RawRowObservation<TRow>[] | undefined;
  readonly rejected?: readonly RejectedRowObservation[] | undefined;
  readonly discoveredYards?: readonly YardDefinition[] | undefined;
  readonly next?: readonly PageRequest[] | undefined;
  readonly claimedTotal?: ClaimedTotal | undefined;
  readonly yardClaimedTotals?: Readonly<Record<string, number>> | undefined;
  readonly unreadable?: UnreadableSlice | undefined;
  readonly enrichmentDiscrepancies?: readonly RosterEnrichmentDiscrepancy[] | undefined;
  readonly empty?: EmptyPageSignal | undefined;
  readonly yardGuardFailure?: YardGuardFailure | undefined;
  readonly state?: TState | undefined;
}

export interface ReadContext<TState extends JsonValue | undefined> {
  readonly state: TState;
  readonly isSecondRead: boolean;
  readonly priorRun?: PriorRunSnapshot | undefined;
}

export interface SourceDefinition<TRow, TState extends JsonValue | undefined = undefined> {
  readonly source: IngestionSource;
  readonly yards: YardRoster;
  readonly site: SiteConfig;
  readonly pagination: PaginationStructure;
  readonly start: (priorRun?: PriorRunSnapshot) => {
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

export interface PreservedSliceSummary {
  readonly sliceKey: string;
  readonly reason: string;
  readonly keptVehicleCount: number;
  readonly advertisedCount: number | null;
  readonly unsettledRatioOfPrior: number;
}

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
  readonly NotApplicable: { readonly reason: string };
}>;

export const SecondReadPassedVerdict = Data.taggedEnum<SecondReadPassedVerdict>();
