import {
  AuthoritativeRosterJoin,
  PageBody,
  VehicleResult,
  normalizeCanonicalMake,
  readHtmlText,
  rosterEnrichmentAgreed,
  rosterEnrichmentConflict,
  type AuthoritativeRosterEntry,
  type EnrichmentListEntry,
  type IngestionSource,
  type PageRequest,
  type ReadOutcome,
  type RejectedRowObservation,
  type RosterEnrichmentDiscrepancy,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";
import { planVinplusTwoListQueries } from "./vinplus-planner.ts";
import { handleVinplusSearchPage } from "./vinplus-api.ts";
import {
  checkVinplusYardConfig,
  defaultVinplusToVehicle,
  emptyYardState,
  enqueueSearchQueries,
  vinplusConfigGuardPage,
  resolveBaseYard,
  updateYardState,
  vinplusOptionalText,
  vinplusSiteConfig,
  type ResolvedVinplusBaseYard,
  type VinplusApiMatch,
  type VinplusInventoryEntryResult,
  type VinplusJoinedRow,
  type VinplusNativeRow,
  type VinplusNativeRowInput,
  type VinplusPlatformState,
  type VinplusStoredApiRecord,
  type VinplusYardCommonConfig,
} from "./vinplus-protocol.ts";

export {
  createVinplusApiOnlySource,
  type VinplusApiOnlySourceConfig,
  type VinplusApiOnlyYardConfig,
} from "./vinplus-api.ts";

export {
  VINPLUS_API,
  VINPLUS_APP_ORIGIN,
  VINPLUS_SEARCH_URL,
  defaultVinplusApiOnlyToVehicle,
  defaultVinplusToVehicle,
  parseVinplusDate,
  stableYardSmartPhotoUrl,
  vinplusApiHeaders,
  vinplusCalendarDate,
  vinplusMalformedRows,
  vinplusOptionalText,
  vinplusUsSlashDate,
  type VinplusApiMatch,
  type VinplusApiPhotoPolicy,
  type VinplusInventoryEntryResult,
  type VinplusJoinedRow,
  type VinplusNativeRow,
  type VinplusNativeRowInput,
  type VinplusPlatformState,
  type VinplusRosterPageRequest,
  type VinplusStoredApiRecord,
} from "./vinplus-protocol.ts";

export interface VinplusTwoListYardConfig extends VinplusYardCommonConfig {
  readonly operatorId?: string | undefined;
  readonly locationId: string | null;
  readonly stockPattern?: RegExp | undefined;
  readonly inventoryUrl: string;
  readonly inventoryRequest?:
    | {
        readonly method: "POST";
        readonly contentType: "application/json" | "application/x-www-form-urlencoded";
        readonly body: string;
      }
    | undefined;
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

interface ResolvedVinplusYard extends ResolvedVinplusBaseYard {
  readonly inventoryUrl: string;
  readonly inventoryRequest?:
    | {
        readonly method: "POST";
        readonly contentType: "application/json" | "application/x-www-form-urlencoded";
        readonly body: string;
      }
    | undefined;
  readonly verifyNativePhone: boolean;
  readonly parseInventoryEntry: (html: string) => VinplusInventoryEntryResult;
  readonly parseRosterPage?:
    | ((html: string, keySuffix: string) => readonly VinplusNativeRowInput[])
    | undefined;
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

function tryAgreeRow(roster: VinplusNativeRow, match: VinplusApiMatch): VinplusJoinedRow | null {
  const { record } = match;

  return record.hasConflict || (roster.year !== null && roster.year !== record.year)
    ? null
    : { native: roster, api: record, apiMatch: match };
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
      inventoryRequest: entry.inventoryRequest,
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
      const yards: Record<string, ReturnType<typeof emptyYardState>> = {};

      for (const y of resolvedYards) {
        yards[y.yard.code] = emptyYardState();

        const entryBase: PageRequest = {
          key: `inventory::${y.yard.code}`,
          kind: "directory",
          url: y.inventoryUrl,
          expectedMime: "text/html",
          yardCode: y.yard.code,
        };

        const entryPage: PageRequest =
          y.inventoryRequest !== undefined ? { ...entryBase, ...y.inventoryRequest } : entryBase;

        pages.push(vinplusConfigGuardPage(y), entryPage);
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
        onFreshMatch: (match, cars) => {
          const { record } = match;
          const nativeRow = uniqueRoster.get(record.stock.trim().toUpperCase());

          if (nativeRow === undefined || record.hasConflict || record.vin === null) return;
          const agreed = tryAgreeRow(nativeRow, match);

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
