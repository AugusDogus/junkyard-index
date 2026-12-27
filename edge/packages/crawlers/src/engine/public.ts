import { IngestionSource } from "@junkyard-index/inventory/source";
import { YardService } from "@junkyard-index/inventory/yard-service";
import { Data, Schema } from "effect";
import type { EngineVerifiedBrand } from "./brand.ts";

export { IngestionSource, YardService };

// ============================================================================
// 1. Core Domain Primitives & Documented Overrides
// ============================================================================

export type IngestionDay = `${number}-${number}-${number}`;

export type TransportKind = "http" | "proxy" | "browser";

export type BodyMode = "text" | "stream";

export type JsonValue = Schema.Json;

/** Every limit override requires an explicit written justification enforced by type and CI. */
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
  readonly concurrency?: DocumentedOverride<number> | undefined;
}

// ============================================================================
// 2. Census Yard & Vehicle Contracts
// ============================================================================

const nonEmptyText = Schema.NonEmptyString;
const nullableText = Schema.NullOr(Schema.String);
const latSchema = Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 }));
const lngSchema = Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 }));

export const CensusYard = Schema.Struct({
  source: IngestionSource,
  code: nonEmptyText,
  name: nonEmptyText,
  operator: nullableText,
  address: nullableText,
  city: Schema.String,
  state: Schema.String,
  postalCode: nullableText,
  lat: Schema.NullOr(latSchema),
  lng: Schema.NullOr(lngSchema),
  websiteUrl: nullableText,
  phone: nullableText,
  email: nullableText,
});

export type CensusYard = typeof CensusYard.Type;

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

/**
 * Explicit vehicle mapping outcome returned by `toVehicle`. Returning `null` is
 * forbidden so a dropped car is never hidden from rejection accounting or VIN
 * preservation.
 */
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

// ============================================================================
// 3. Yard Roster, Site Config, and Pagination Structure
// ============================================================================

export interface YardDefinition {
  readonly code: string;
  readonly name: string;
  readonly operator: string | null;
  readonly address: string | null;
  readonly city: string;
  readonly state: string;
  readonly stateName: string;
  readonly postalCode: string | null;
  readonly lat: number | null;
  readonly lng: number | null;
  readonly websiteUrl: string | null;
  readonly phone: string | null;
  readonly email: string | null;
  /** Exact site service classification from `@junkyard-index/inventory/yard-service`. */
  readonly service: YardService;
  /** Parity floor retained during migration; retired once drop guard owns live yards. */
  readonly initialMinimumCount: number;
}

export type YardRoster =
  | {
      readonly kind: "static";
      readonly yards: readonly YardDefinition[];
      readonly initialSourceMinimum?: number | undefined;
    }
  | {
      readonly kind: "discovered";
      readonly minimumYards: number;
      readonly initialSourceMinimum: number;
      readonly initialPerYardMinimum?: number | undefined;
    };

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

// ============================================================================
// 4. Page Requests, Cache-Aware PageBody, and Read Outcomes
// ============================================================================

export type PageKind =
  | "owner-guard"
  | "config-guard"
  | "directory"
  | "listing"
  | "detail"
  | "enrichment"
  | "closing-check";

export interface PageSlice {
  readonly key: string;
  readonly make?: string | undefined;
  readonly model?: string | undefined;
  readonly advertisedCount?: number | undefined;
}

export interface PageRequest {
  readonly key: string;
  readonly kind: PageKind;
  readonly url: string;
  readonly method?: "GET" | "POST" | undefined;
  readonly contentType?: "application/json" | "application/x-www-form-urlencoded" | undefined;
  readonly body?: string | undefined;
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
  readonly expectedMime: "text/html" | "application/json" | "application/xml";
  /** Explicit non-2xx statuses accepted for this request (default: only 2xx). */
  readonly allowedStatuses?: readonly number[] | undefined;
  /** Explicit opt-in for cross-host redirects (default: fail closed). */
  readonly allowCrossHostRedirect?: boolean | undefined;
  /** Explicit alternate MIME prefixes accepted alongside `expectedMime`. */
  readonly allowedContentTypes?: readonly string[] | undefined;
  readonly bodyMode?: BodyMode | undefined;
  readonly yardCode?: string | undefined;
  readonly slice?: PageSlice | undefined;
  readonly secondRead?: "required" | "bookend" | "skip" | undefined;
}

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

export const PageBody = {
  /**
   * Returns true when response metadata indicates the page was served from a
   * cache (`cf-cache-status: HIT` or `age > 0`). An empty page served from a
   * cache is never proof that cars are gone.
   */
  isServedFromCache(cache: PageCacheMetadata): boolean {
    const cfStatus = cache.cfCacheStatus?.trim().toUpperCase() ?? null;

    if (cfStatus === "HIT") return true;

    return cache.ageSeconds !== null && cache.ageSeconds > 0;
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

    result += decoder.decode();

    return result;
  },
} as const;

export interface UnreadableSlice {
  readonly yardCode: string;
  readonly sliceKey: string;
  readonly make?: string | undefined;
  readonly model?: string | undefined;
  readonly reason: string;
  readonly advertisedCount?: number | undefined;
}

export type RosterEnrichmentDiscrepancyKind = "roster-only" | "enrichment-only" | "conflict";

/**
 * Platform-declared asymmetric authoritative-roster vs enrichment-list discrepancy:
 * 1. `roster-only` + prior stock & YMM match: present, seen today (prior VIN, fresh last_seen_at).
 * 2. `roster-only` + new (no VIN): left out, reported in `waitingForVinCount`, counted in 30% cap.
 * 3. `enrichment-only`: yard no longer lists it; goes missing normally (NOT kept, NOT in 30% cap).
 * 4. `conflict`: emitted in `keptVehicles` (publisher keeps existing row without stamping today), counted in 30% cap.
 */
export interface RosterEnrichmentDiscrepancy {
  readonly yardCode: string;
  readonly stockNumber: string;
  readonly vin: string | null;
  readonly year: number | null;
  readonly make: string | null;
  readonly model: string | null;
  readonly kind: RosterEnrichmentDiscrepancyKind;
  readonly detail: string;
}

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

function normalizeYmmToken(value: string | null | undefined): string {
  return (value ?? "").trim().toUpperCase();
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
    if (roster.year === null || roster.year !== prior.year) return false;

    return (
      normalizeYmmToken(roster.make) === normalizeYmmToken(prior.make) &&
      normalizeYmmToken(roster.model) === normalizeYmmToken(prior.model)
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
    const rosterByStock = new Map<string, AuthoritativeRosterEntry<TRoster>>();

    for (const item of input.authoritativeRoster) {
      rosterByStock.set(item.stockNumber.trim().toUpperCase(), item);
    }

    const enrichmentByStock = new Map<string, EnrichmentListEntry<TEnrichment>>();

    for (const item of input.enrichmentList) {
      enrichmentByStock.set(item.stockNumber.trim().toUpperCase(), item);
    }

    const agreed: RawRowObservation<TJoined>[] = [];
    const discrepancies: RosterEnrichmentDiscrepancy[] = [];

    for (const [stockKey, rosterItem] of rosterByStock) {
      const enrichItem = enrichmentByStock.get(stockKey);

      if (enrichItem === undefined) {
        discrepancies.push({
          yardCode: input.yardCode,
          stockNumber: rosterItem.stockNumber,
          vin: null,
          year: rosterItem.year,
          make: rosterItem.make,
          model: rosterItem.model,
          kind: "roster-only",
          detail: `Stock ${rosterItem.stockNumber} is on the yard's authoritative roster but absent from enrichment API.`,
        });
        continue;
      }

      const merged = input.merge(rosterItem.row, enrichItem.enrichment);

      Data.taggedEnum<RosterEnrichmentMergeResult<TJoined>>().$match(merged, {
        Agreed: ({ row }) => {
          agreed.push({ yardCode: input.yardCode, identityKey: rosterItem.stockNumber, row });
        },
        Conflict: ({ detail, vin }) => {
          discrepancies.push({
            yardCode: input.yardCode,
            stockNumber: rosterItem.stockNumber,
            vin: vin ?? enrichItem.vin,
            year: rosterItem.year,
            make: rosterItem.make,
            model: rosterItem.model,
            kind: "conflict",
            detail,
          });
        },
      });
    }

    for (const [stockKey, enrichItem] of enrichmentByStock) {
      if (rosterByStock.has(stockKey)) continue;

      discrepancies.push({
        yardCode: input.yardCode,
        stockNumber: enrichItem.stockNumber,
        vin: enrichItem.vin,
        year: enrichItem.year,
        make: enrichItem.make,
        model: enrichItem.model,
        kind: "enrichment-only",
        detail: `Stock ${enrichItem.stockNumber} appears only in enrichment API and is no longer on the yard's authoritative roster.`,
      });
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

export interface YardGuardFailure {
  readonly yardCode: string;
  readonly reason: "owner-or-config-changed" | "yard-disabled";
  readonly detail: string;
}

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

// ============================================================================
// 5. SourceDefinition, PlatformModule, and Existential Registration
// ============================================================================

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

// ============================================================================
// 6. Yard Outcomes ADT (Only Engine Verifier Can Mint AcceptedYard)
// ============================================================================

export interface PreservedSliceSummary {
  readonly sliceKey: string;
  readonly reason: string;
  readonly keptVehicleCount: number;
  readonly advertisedCount: number | null;
  readonly unsettledRatioOfPrior: number;
}

/**
 * Unified kept-vehicle contract between the engine and publisher:
 * emitted per accepted yard for unreadable slices and two-list conflicts.
 * Never counted as observed, never added to `vehicleParts`, never stamped with
 * today's `last_seen_at`, and never triggers new-arrival alerts; the publisher
 * keeps each live VIN while its existing `last_seen_at` stays inside the yard's
 * age limit (14d self-service / 30d full-service).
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

export interface AcceptedYard {
  readonly _tag: "AcceptedYard";
  readonly [EngineVerifiedBrand]: "accepted";
  readonly yard: YardDefinition;
  readonly observedCount: number;
  readonly keptVehicles: readonly KeptVehicleRef[];
  readonly preservedSlices: readonly PreservedSliceSummary[];
  readonly confirmedFromPriorRoster: number;
  readonly waitingForVinCount: number;
  readonly enrichmentOnlyDroppedCount: number;
  readonly unsettledShareRatio: number;
  readonly secondRead: SecondReadPassedVerdict;
}

export interface KeptYard {
  readonly _tag: "KeptYard";
  readonly [EngineVerifiedBrand]: "kept";
  readonly code: string;
  readonly reason: KeptYardReason;
  readonly detail: string;
  readonly priorCount: number;
  readonly observedCount: number | null;
}

export type YardOutcome = AcceptedYard | KeptYard;
