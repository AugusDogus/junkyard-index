import { Data, Schema } from "effect";
import { IngestionSource } from "@junkyard-index/inventory/source";
import type { AcceptedYard, KeptYard, YardOutcome } from "./brand.ts";
import type { ContactObservation } from "./contacts.ts";

export {
  matchCanonicalMakePrefix,
  normalizeCanonicalMake,
} from "@junkyard-index/inventory/canonical-make";

export { Region } from "@junkyard-index/inventory/region";

export { VehicleEngine } from "@junkyard-index/inventory/vehicle-engine";

export { YardService } from "@junkyard-index/inventory/yard-service";

export { YardName } from "@junkyard-index/inventory/yard-name";

export {
  AUTORECYCLER_BUBBLE_APP_NAME,
  encryptBubbleObfuscatedBody,
  type BubbleObfuscatedBody,
} from "./bubble-obfuscate.ts";

export { pageContacts, type ContactField, type ContactObservation } from "./contacts.ts";

export { normalizeCanonicalColor } from "../inventory-color.ts";

export { inventoryVin } from "../inventory-vin.ts";

export { inventoryVinWithCheckDigit } from "../inventory-vin-check-digit.ts";

export { IngestionSource, Schema };

export {
  detachHtmlString,
  parseHtmlStream,
  type HtmlStreamHandlers,
  type ParseHtmlStreamOptions,
} from "./html-stream.ts";

export {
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
  readBoundedPdfPages,
  type BoundedPdfOptions,
  type BoundedPdfPage,
  type PdfFontWidths,
} from "./pdf.ts";

export type { AcceptedYard, KeptYard, YardOutcome };

export type IngestionDay = `${number}-${number}-${number}`;

export type TransportKind = "http" | "curl" | "proxy" | "browser";

export type JsonValue = Schema.Json;

export interface DocumentedOverride<T> {
  readonly value: T;
  readonly reason: string;
}

export function documentedOverride<T>(value: T, reason: string): DocumentedOverride<T> {
  return { value, reason };
}

export type UserAgentProfile =
  | "browser"
  | "bot"
  | "mozilla-minimal"
  | "weller-bot"
  | "bot-compatible";

export type ChallengePolicy = "defer";

export type RealVinConflictPolicy =
  | "first-wins"
  | "quarantine-on-identity-mismatch"
  | "quarantine-on-ymm-mismatch";

export interface SourceLimitOverrides {
  readonly requestTimeoutMs?: DocumentedOverride<number> | undefined;
  readonly maxBodyBytes?: DocumentedOverride<number> | undefined;
  readonly spacingMs?: DocumentedOverride<number> | undefined;
  readonly censusLifetimeMs?: DocumentedOverride<number> | undefined;
  readonly maxPagesPerChunk?: DocumentedOverride<number> | undefined;
  readonly maxAttemptsPerPage?: DocumentedOverride<number> | undefined;
  readonly notReadMaxRatio?: DocumentedOverride<number> | undefined;
}

const nonEmpty = Schema.NonEmptyString;
const natural = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const nullStr = Schema.NullOr(Schema.String);
const opt = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.UndefinedOr(schema));

export const CensusVehicle = Schema.Struct({
  source: IngestionSource,
  vin: nonEmpty,
  year: Schema.Int,
  make: nonEmpty,
  model: nonEmpty,
  sourceMake: opt(nullStr),
  sourceModel: opt(nullStr),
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
  readonly detailsUrl?: string | null | undefined;
  readonly extraVins?: readonly string[] | undefined;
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
  accepted: (vehicle: CensusVehicle) => VehicleResultEnum.Accepted({ vehicle }),
  rejected: (reason: string, vin?: string, context?: RejectedVehicleContext) =>
    VehicleResultEnum.Rejected({ reason, vin, context }),
  $is: VehicleResultEnum.$is,
  $match: VehicleResultEnum.$match,
} as const;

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
  /** Our map link or `lat,lng` pin for the yard. Only compared, never saved. */
  mapUrl: Schema.optionalKey(nullStr),
  service: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("self_service") }),
    Schema.Struct({ kind: Schema.Literal("full_service") }),
    Schema.Struct({ kind: Schema.Literal("both") }),
    Schema.Struct({ kind: Schema.Literal("unknown"), reason: Schema.String }),
  ]),
  initialMinimumCount: natural,
});

export type YardDefinition = typeof YardDefinition.Type;

export type YardRoster =
  | { readonly kind: "static"; readonly yards: readonly YardDefinition[] }
  | { readonly kind: "discovered" };

export interface OriginRateBudget {
  readonly key: string;
  readonly origins: readonly string[];
  readonly maxRequests: number;
  readonly windowMs: number;
  readonly fallbackCooldownMs: number;
  readonly maxConsecutiveDeferrals: number;
}

export interface SiteConfig {
  readonly baseUrl: string;
  readonly platform: string;
  readonly sharedOriginGroup?: string | undefined;
  readonly transport: TransportKind;
  readonly pacing?: "end-to-start" | undefined;
  readonly challengePolicy?: ChallengePolicy | undefined;
  readonly userAgentProfile?: UserAgentProfile | undefined;
  readonly cacheBustQueryParam?: string | undefined;
  readonly rejectCachedProxyResponse?: boolean | undefined;
  readonly sessionBootstrap?:
    | {
        readonly url: string;
        readonly acceptStatuses: readonly number[];
        readonly formTokenField?: string | undefined;
      }
    | undefined;
  readonly deferDelayMsByStatus?: Readonly<Record<number, number>> | undefined;
  readonly limits?: SourceLimitOverrides | undefined;
  readonly originRateBudgets?: readonly OriginRateBudget[] | undefined;
}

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
  make: opt(Schema.String),
  model: opt(Schema.String),
  advertisedCount: opt(natural),
});

export type PageSlice = typeof PageSlice.Type;

export const PageRequest = Schema.Struct({
  key: nonEmpty,
  kind: PageKind,
  url: nonEmpty,
  method: opt(Schema.Literals(["GET", "POST", "HEAD"])),
  contentType: opt(Schema.Literals(["application/json", "application/x-www-form-urlencoded"])),
  body: opt(Schema.String),
  extraHeaders: opt(Schema.Record(Schema.String, Schema.String)),
  expectedMime: Schema.Literals([
    "text/html",
    "text/csv",
    "application/json",
    "application/xml",
    "application/pdf",
    "image/*",
  ]),
  userAgentProfile: opt(
    Schema.Literals(["browser", "bot", "mozilla-minimal", "weller-bot", "bot-compatible"]),
  ),
  allowedStatuses: opt(Schema.Array(Schema.Int)),
  retryableStatuses: opt(Schema.Array(Schema.Int)),
  deferrableStatuses: opt(Schema.Array(Schema.Int)),
  deferBackoffMs: opt(Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000)))),
  timeoutMs: opt(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1_000))),
  followRedirects: opt(Schema.Boolean),
  allowCrossHostRedirect: opt(Schema.Boolean),
  allowedContentTypes: opt(Schema.Array(Schema.String)),
  streamBody: opt(Schema.Boolean),
  cacheBustParam: opt(nonEmpty),
  yardCode: opt(Schema.String),
  slice: opt(PageSlice),
});

export type PageRequest = typeof PageRequest.Type;

export interface PageCacheMetadata {
  readonly cfCacheStatus: string | null;
  readonly ageSeconds: number | null;
  readonly proxyCacheStatus?: string | null | undefined;
  readonly xCache?: string | null | undefined;
}

export interface PageBodyStream {
  readonly forEachTextChunk: (onChunk: (chunk: string) => void) => Promise<number>;
  readonly bytesRead: () => number;
  readonly cancel: () => Promise<void>;
}

export interface PageBody {
  readonly finalUrl: string;
  readonly status: number;
  readonly fetchedAt: number;
  readonly cache: PageCacheMetadata;
  readonly contentType: string | null;
  readonly bytes: number;
  readonly body: string;
  readonly rawBytes?: Uint8Array | undefined;
  readonly stream?: PageBodyStream | undefined;
  readonly sentCookieNames?: readonly string[] | undefined;
}

const CACHED_STATUS = new Set(["HIT", "STALE", "UPDATING", "REVALIDATED"]);
const STALE_STATUS = new Set(["STALE", "UPDATING"]);

export const PageBody = {
  isServedFromCache(cache: PageCacheMetadata): boolean {
    const cf = cache.cfCacheStatus?.trim().toUpperCase() ?? null;

    return (
      (cf !== null && CACHED_STATUS.has(cf)) || (cache.ageSeconds !== null && cache.ageSeconds > 0)
    );
  },

  isCacheHitWithoutAge(cache: PageCacheMetadata): boolean {
    const cf = cache.cfCacheStatus?.trim().toUpperCase() ?? null;

    return cf === "HIT" && cache.ageSeconds === null;
  },

  isStaleOrOverAged(cache: PageCacheMetadata, maxAgeSec: number): boolean {
    const cf = cache.cfCacheStatus?.trim().toUpperCase() ?? null;

    return (
      (cf !== null && STALE_STATUS.has(cf)) ||
      (cache.ageSeconds !== null && cache.ageSeconds > maxAgeSec)
    );
  },

  readText: (page: PageBody): string => page.body,

  readBytes: (page: PageBody): Uint8Array => page.rawBytes ?? new TextEncoder().encode(page.body),
} as const;

export interface UnreadableSlice {
  readonly yardCode: string;
  readonly sliceKey: string;
  readonly make?: string | undefined;
  readonly model?: string | undefined;
  readonly reason: string;
  readonly advertisedCount?: number | undefined;
}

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

interface StockRow {
  readonly stockNumber: string;
  readonly vin?: string | null | undefined;
  readonly year: number | null;
  readonly make: string | null;
  readonly model: string | null;
}

export interface AuthoritativeRosterEntry<TRow> extends StockRow {
  readonly make: string;
  readonly model: string;
  readonly row: TRow;
}

export interface EnrichmentListEntry<TEnrichment> extends StockRow {
  readonly vin: string | null;
  readonly enrichment: TEnrichment;
}

export type RosterEnrichmentMergeResult<TJoined> =
  | { readonly kind: "agreed"; readonly row: TJoined }
  | {
      readonly kind: "conflict";
      readonly detail: string;
      readonly vin?: string | null | undefined;
    };

export const rosterEnrichmentAgreed = <TJoined>(
  row: TJoined,
): RosterEnrichmentMergeResult<TJoined> => ({
  kind: "agreed",
  row,
});

export const rosterEnrichmentConflict = <TJoined = never>(input: {
  readonly detail: string;
  readonly vin?: string | null | undefined;
}): RosterEnrichmentMergeResult<TJoined> => ({ kind: "conflict", ...input });

const normTok = (v: string | null | undefined): string => (v ?? "").trim().toUpperCase();
const normAlnum = (v: string | null | undefined): string => normTok(v).replace(/[^A-Z0-9]/gu, "");

export const AuthoritativeRosterJoin = {
  ymmAgrees(
    roster: Pick<StockRow, "year" | "make" | "model">,
    prior: { readonly year: number; readonly make: string; readonly model: string },
  ): boolean {
    const rModel = normAlnum(roster.model);
    const pModel = normAlnum(prior.model);

    return (
      (roster.year === null || roster.year === prior.year) &&
      (rModel.length === 0 || pModel.length === 0 || rModel === pModel)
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
  }) {
    const counts = new Map<string, number>();

    for (const i of input.authoritativeRoster) {
      const k = `r:${normTok(i.stockNumber)}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }

    for (const i of input.enrichmentList) {
      const k = `e:${normTok(i.stockNumber)}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }

    const agreed: RawRowObservation<TJoined>[] = [];
    const discrepancies: RosterEnrichmentDiscrepancy[] = [];

    const badStock = (k: string) =>
      k.length === 0 || (counts.get(`r:${k}`) ?? 0) > 1 || (counts.get(`e:${k}`) ?? 0) > 1;

    const push = (row: StockRow, kind: RosterEnrichmentDiscrepancy["kind"], detail: string) =>
      discrepancies.push({
        yardCode: input.yardCode,
        stockNumber: row.stockNumber,
        vin: row.vin ?? null,
        year: row.year,
        make: row.make,
        model: row.model,
        kind,
        detail,
      });

    const collect = <T extends StockRow>(items: readonly T[], label: string) => {
      const map = new Map<string, T>();

      for (const item of items) {
        const k = normTok(item.stockNumber);

        if (badStock(k))
          push(
            item,
            "conflict",
            k.length === 0 ? `Blank stock on ${label}.` : `Duplicate stock "${item.stockNumber}".`,
          );
        else map.set(k, item);
      }

      return map;
    };

    const rosterMap = collect(input.authoritativeRoster, "roster");
    const enrichMap = collect(input.enrichmentList, "enrichment");

    for (const [k, r] of rosterMap) {
      const e = enrichMap.get(k);

      if (e === undefined) {
        push(r, "roster-only", `Stock ${r.stockNumber} missing from enrichment.`);
        continue;
      }

      const merged = input.merge(r.row, e.enrichment);

      if (merged.kind === "agreed")
        agreed.push({ yardCode: input.yardCode, identityKey: r.stockNumber, row: merged.row });
      else push({ ...r, vin: merged.vin ?? e.vin }, "conflict", merged.detail);
    }

    for (const [k, e] of enrichMap)
      if (!rosterMap.has(k))
        push(e, "enrichment-only", `Stock ${e.stockNumber} absent from roster.`);

    return { agreed, discrepancies };
  },
} as const;

export type EmptyPageSignal =
  | { readonly kind: "confirmed-empty" }
  | { readonly kind: "transient-empty"; readonly reason: string };

export interface SoftBlockSignal {
  readonly reason: string;
  readonly retryAfterMs?: number | undefined;
}

export interface PhotoMirrorRequest {
  readonly sourceUrl: string;
}

export type PhotoMirrorResult =
  | { readonly kind: "preserved"; readonly imageUrl: string }
  | { readonly kind: "missing" }
  | { readonly kind: "oversized"; readonly detail: string };

export interface RawRowObservation<TRow> {
  readonly yardCode: string;
  readonly identityKey: string;
  readonly row: TRow;
  readonly photoMirror?: PhotoMirrorRequest | undefined;
}

export interface RejectedRowObservation {
  readonly yardCode: string;
  readonly vin: string | null;
  readonly reason: string;
  readonly detail?: string | undefined;
  readonly context?: RejectedVehicleContext | undefined;
}

export type RetryableReadSignal =
  | { readonly kind: "soft-blocked"; readonly reason: string }
  | { readonly kind: "census-drift"; readonly reason: string };

export interface YardGuardFailure {
  readonly yardCode: string;
  readonly reason:
    | "owner-or-config-changed"
    | "yard-disabled"
    | "below-minimum-floor"
    | "claimed-total-mismatch";
  readonly detail: string;
}

export interface ClaimedTotal {
  readonly scope: "page" | "yard" | "slice";
  readonly count: number;
}

/**
 * Prior live inventory passed into a crawl run. Production DB loaders MUST
 * select `inventory.vehicle.source_make` and `inventory.vehicle.source_model`
 * and populate `CensusVehicle.sourceMake` and `CensusVehicle.sourceModel` on
 * prior vehicles so real-VIN loss checks and warm incremental carry checks
 * match when decoded `make` or `model` differs from raw yard text (for example
 * `RAM` vs `Dodge` or `LF687` vs `PROSTAR`).
 */
export interface PriorRunSnapshot {
  readonly priorCountsByYard: ReadonlyMap<string, number>;
  readonly priorVehiclesByYardSlice?: ReadonlyMap<string, readonly CensusVehicle[]> | undefined;
  readonly priorVehiclesByYard?: ReadonlyMap<string, readonly CensusVehicle[]> | undefined;
}

export interface ReadOutcome<TRow, TState extends JsonValue | undefined = undefined> {
  readonly cars?: readonly RawRowObservation<TRow>[] | undefined;
  readonly bufferedCount?: number | undefined;
  readonly rejected?: readonly RejectedRowObservation[] | undefined;
  readonly discoveredYards?: readonly YardDefinition[] | undefined;
  /** Contact details this page shows. A difference is reported and never stops the cars. */
  readonly contacts?: readonly ContactObservation[] | undefined;
  readonly next?: readonly PageRequest[] | undefined;
  readonly nextPlacement?: "front" | "back" | undefined;
  readonly claimedTotal?: ClaimedTotal | undefined;
  readonly yardClaimedTotals?: Readonly<Record<string, number>> | undefined;
  readonly unreadable?: UnreadableSlice | undefined;
  readonly enrichmentDiscrepancies?: readonly RosterEnrichmentDiscrepancy[] | undefined;
  readonly empty?: EmptyPageSignal | undefined;
  readonly softBlocked?: SoftBlockSignal | undefined;
  readonly warnings?: readonly string[] | undefined;
  readonly yardGuardFailure?: YardGuardFailure | undefined;
  readonly retryable?: RetryableReadSignal | undefined;
  readonly yardGuardFailures?: readonly YardGuardFailure[] | undefined;
  readonly state?: TState | undefined;
  /** Transient chunk-local origin cookies injected into the transport jar (never serialized in cursor). */
  readonly sessionCookies?: Readonly<Record<string, string>> | undefined;
  /** Clears chunk-local origin cookies from the transport jar (never serialized in cursor). */
  readonly clearSessionCookies?: boolean | undefined;
}

export interface ReadContext<TState extends JsonValue | undefined> {
  readonly state: TState;
  readonly priorRun?: PriorRunSnapshot | undefined;
  readonly seenCountByYard?: ReadonlyMap<string, number> | undefined;
}

export interface PageTransportErrorInfo {
  readonly kind: "transport";
  readonly detail: string;
  readonly status?: number | undefined;
  readonly rateLimited?: boolean | undefined;
  readonly challenge?: boolean | undefined;
}

export interface SourceDefinition<TRow, TState extends JsonValue | undefined = undefined> {
  readonly source: IngestionSource;
  readonly identityMode?: "vin-only" | "vin-or-yard-id" | undefined;
  readonly realVinConflictPolicy?: RealVinConflictPolicy | undefined;
  readonly yards: YardRoster;
  readonly site: SiteConfig;
  readonly start: (priorRun?: PriorRunSnapshot) => {
    readonly pages: readonly PageRequest[];
    readonly initialState: TState;
  };
  readonly read: (
    page: PageRequest,
    body: PageBody,
    ctx: ReadContext<TState>,
  ) => ReadOutcome<TRow, TState> | Promise<ReadOutcome<TRow, TState>>;
  readonly onPageFailure?:
    | ((
        page: PageRequest,
        error: PageTransportErrorInfo,
        ctx: ReadContext<TState>,
      ) => ReadOutcome<TRow, TState> | null)
    | undefined;
  readonly toVehicle: (row: TRow, yard: YardDefinition) => VehicleResult;
}

export interface KeptVehicleRef {
  readonly vin: string;
  readonly reason: string;
  readonly source: "unreadable-slice" | "two-list-conflict";
}

export type KeptYardReason =
  | "claimed-total-mismatch"
  | "unreadable-opening"
  | "unreadable-slice-cap-exceeded"
  | "unreadable-slice-unmatched-prior"
  | "unsettled-share-cap-exceeded"
  | "below-minimum-floor"
  | "id-scheme-churn"
  | "no-pages-visited"
  | "owner-or-config-changed"
  | "transport-blocked";
