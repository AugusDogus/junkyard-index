import { IngestionSource } from "@junkyard-index/inventory/source";
import { YardService } from "@junkyard-index/inventory/yard-service";
import { Data, Schema } from "effect";
import type { EngineVerifiedBrand } from "./brand.ts";

export { IngestionSource, YardService };

// ============================================================================
// 1. Core Domain Primitives & Typed JSON Values
// ============================================================================

export type IngestionDay = `${number}-${number}-${number}`;

export type TransportKind = "http" | "proxy" | "browser";

export type BodyMode = "text" | "stream";

export type JsonPrimitive = string | number | boolean | null;

export type JsonValue = Schema.Json;

export type JsonRecord = Readonly<Record<string, JsonPrimitive>>;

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
  readonly maxInventoryAgeDays?: DocumentedOverride<number> | undefined;
}

// ============================================================================
// 2. Census Yard & Vehicle Contracts (Compatible with Cloud Publication Schema)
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
  /**
   * Parity floor retained during migration so engine parity matches legacy
   * acceptance floors. Post-first-publish floors will be retired in a separate
   * follow-up PR once drop guard + last accepted count owns live yards.
   */
  readonly initialMinimumCount: number;
}

export type YardRoster =
  | {
      readonly kind: "static";
      readonly yards: readonly YardDefinition[];
      /** Parity floor for source-wide vehicle count during migration. */
      readonly initialSourceMinimum?: number | undefined;
    }
  | {
      readonly kind: "discovered";
      readonly minimumYards: number;
      /** Parity floor for source-wide vehicle count during migration. */
      readonly initialSourceMinimum: number;
      /** Parity floor per discovered yard during migration. */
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
  /** Optional per-yard transport override (e.g. `tilghmans` in `urgiis` uses proxy). */
  readonly yardTransports?: Readonly<Record<string, TransportKind>> | undefined;
  /** Optional cookie/session warmup executed once per chunk before reading pages. */
  readonly sessionBootstrap?: SessionBootstrapConfig | undefined;
  readonly limits?: SourceLimitOverrides | undefined;
}

/**
 * Declares how a site paginates its inventory so the engine derives whether a
 * closing second read is needed instead of relying on arbitrary per-source flags.
 * - `single-response`: a yard arriving whole in one complete response with a
 *   verified claimed total needs no second read (e.g. `strickerauto` 50 MiB HTML).
 * - `paged-list`: a paginated list always receives a closing pass (`bookends` or `full-yard`).
 * - `none`: reserved for 20k+ dynamic APIs (`row52`, `pyp`, `pullapart`, `autorecycler`)
 *   with a mandatory written reason.
 */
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
  /** Stable deterministic key within a run (dedupe, receipt tracking, closing pairing). */
  readonly key: string;
  readonly kind: PageKind;
  readonly url: string;
  readonly method?: "GET" | "POST" | undefined;
  readonly contentType?: "application/json" | "application/x-www-form-urlencoded" | undefined;
  readonly body?: string | undefined;
  /** Narrow per-request headers for site APIs; User-Agent is owned by the engine. */
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
  readonly expectedMime: "text/html" | "application/json" | "application/xml";
  readonly bodyMode?: BodyMode | undefined;
  /** Associates this page with a specific yard for per-yard isolation and KeptYard handling. */
  readonly yardCode?: string | undefined;
  /** Identifies a slice/model within a yard for partial unreadable-slice preservation. */
  readonly slice?: PageSlice | undefined;
  /** Optional persistent KV cache key (e.g. detail pages, org geo, enrichment). */
  readonly kvCacheKey?: string | undefined;
  /** Optional carry fingerprint key from the previous accepted run. */
  readonly carryKey?: string | undefined;
  /** Optional hint for bookend closing selection. */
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
 * Engine-level asymmetric roster-vs-enrichment discrepancy record declared by a
 * platform module (never a per-source switch or per-source threshold):
 *
 * The yard's own complete roster decides what is on the lot; the secondary
 * enrichment list only adds details such as the VIN:
 * 1. `roster-only` + already in prior inventory (matched by stock AND matching
 *    year, make, and model): present, seen today (updates `last_seen_at`) using
 *    its prior VIN.
 * 2. `roster-only` + new (no VIN yet): left out until it has a VIN; reported in
 *    run summary/diagnostics (`waitingForVinCount`) and counted in the 30% cap.
 * 3. `enrichment-only` (not on yard's roster): yard no longer lists it, so it
 *    goes missing via the normal 72h rule (NOT kept, NOT counted in 30% cap).
 * 4. `conflict` (year/make/model or identity conflict): keep existing prior car
 *    with its own `last_seen_at` unchanged; counted in the 30% cap.
 * 5. Combined 30% hold threshold counts ONLY unsettled items: unreadable slices
 *    + conflicts + new cars waiting for a VIN.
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
  readonly Conflict: {
    readonly detail: string;
    readonly vin?: string | null | undefined;
  };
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
  /**
   * Checks whether year, make, and model agree between a yard's authoritative
   * roster row and an existing inventory vehicle (required before carrying a
   * prior VIN forward on a stock match).
   */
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

  /**
   * Reconciles a yard's authoritative lot roster against a secondary enrichment
   * API list (e.g. VinPlus) by stock number. Declared by the platform module.
   */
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
          agreed.push({
            yardCode: input.yardCode,
            identityKey: rosterItem.stockNumber,
            row,
          });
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
  /** Stable record identity for second-read comparison even when VIN is enriched later. */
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

export interface KvCacheWrite {
  readonly key: string;
  readonly value: JsonRecord;
  readonly ttlSeconds: number;
}

export interface CarryFingerprint {
  readonly key: string;
  readonly hash: string;
  readonly count: number;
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
  /** Discrepancies from platform-declared authoritative-roster + enrichment-list joins. */
  readonly enrichmentDiscrepancies?: readonly RosterEnrichmentDiscrepancy[] | undefined;
  readonly empty?: EmptyPageSignal | undefined;
  readonly yardGuardFailure?: YardGuardFailure | undefined;
  readonly state?: TState | undefined;
  readonly kvWrites?: readonly KvCacheWrite[] | undefined;
  readonly carryFingerprint?: CarryFingerprint | undefined;
}

export interface ReadContext<TState extends JsonValue | undefined> {
  readonly state: TState;
  readonly kvHits: ReadonlyMap<string, JsonRecord>;
  readonly previousBaseline: ReadonlyMap<string, { readonly hash: string; readonly count: number }>;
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
  /** Maps a parsed row into an explicit Accepted or Rejected `VehicleResult` (never null). */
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
  readonly preservedVehicleCount: number;
  readonly preservedRatioOfPrior: number;
}

export interface PreservedPriorVehicle {
  readonly vehicle: CensusVehicle;
  /** Preserved verbatim from prior inventory; unchanged when kept on a conflict. */
  readonly lastSeenAt: number;
}

export interface KeptConflictSummary {
  readonly stockNumber: string;
  readonly vin: string;
  readonly detail: string;
  readonly preservedLastSeenAt: number;
}

export type KeptYardReason =
  | "second-read-drift"
  | "unreadable-opening"
  | "unreadable-slice-cap-exceeded"
  | "unsettled-share-cap-exceeded"
  | "drop-guard-pending-confirmation"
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

export interface DropGuardProgress {
  readonly flaggedDays: readonly IngestionDay[];
  readonly requiredDays: 2 | 3;
}

export interface AcceptedYard {
  readonly _tag: "AcceptedYard";
  readonly [EngineVerifiedBrand]: "accepted";
  readonly yard: YardDefinition;
  readonly vehicleCount: number;
  readonly observedCount: number;
  readonly preservedSlices: readonly PreservedSliceSummary[];
  readonly confirmedFromPriorRoster: number;
  readonly waitingForVinCount: number;
  readonly enrichmentOnlyDroppedCount: number;
  readonly keptConflicts: readonly KeptConflictSummary[];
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
  readonly dropGuardProgress?: DropGuardProgress | undefined;
}

export interface ConfirmedClosedYard {
  readonly _tag: "ConfirmedClosedYard";
  readonly [EngineVerifiedBrand]: "confirmed-closed";
  readonly code: string;
  readonly priorCount: number;
  readonly observedCount: number;
  readonly confirmedDays: readonly IngestionDay[];
  readonly requiredDays: 2 | 3;
}

export type YardOutcome = AcceptedYard | KeptYard | ConfirmedClosedYard;
