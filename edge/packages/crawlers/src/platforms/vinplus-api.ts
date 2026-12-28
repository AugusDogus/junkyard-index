import {
  PageBody,
  VehicleResult,
  inventoryVin,
  type CensusVehicle,
  type IngestionSource,
  type PageRequest,
  type PriorRunSnapshot,
  type RawRowObservation,
  type ReadOutcome,
  type RejectedRowObservation,
  type RosterEnrichmentDiscrepancy,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";
import {
  VINPLUS_SILENT_CAP,
  formatVinplusQuery,
  planVinplusYearBinsFromPrior,
  splitCappedVinplusQuery,
  type VinplusSearchQuery,
} from "./vinplus-planner.ts";
import {
  checkVinplusYardConfig,
  defaultVinplusApiOnlyToVehicle,
  emptyYardState,
  enqueueSearchQueries,
  vinplusConfigGuardPage,
  parseVinplusSearchMatches,
  resolveBaseYard,
  updateYardState,
  vinplusSiteConfig,
  type ResolvedVinplusBaseYard,
  type VinplusApiMatch,
  type VinplusApiPhotoPolicy,
  type VinplusPlatformState,
  type VinplusYardCommonConfig,
  type VinplusYardState,
} from "./vinplus-protocol.ts";

const PRESERVED_PHOTO_RE =
  /^https:\/\/[^/]+\/api\/inventory-photos\/(?:m\/\d{4}-(?:0[1-9]|1[0-2])\/)?[a-f0-9]{64}$/u;

export interface VinplusApiOnlyYardConfig extends VinplusYardCommonConfig {
  readonly operatorId: string;
  readonly locationId?: string | null | undefined;
  readonly stockPattern: RegExp;
  readonly photoPolicy?: VinplusApiPhotoPolicy | undefined;
  readonly requireVinCheckDigit?: boolean | undefined;
}

export interface VinplusApiOnlySourceConfig {
  readonly source: IngestionSource;
  readonly baseUrl: string;
  readonly yards: readonly VinplusApiOnlyYardConfig[];
  readonly toVehicle?: ((row: VinplusApiMatch, yard: YardDefinition) => VehicleResult) | undefined;
}

interface ResolvedVinplusApiOnlyYard extends ResolvedVinplusBaseYard {
  readonly photoPolicy: VinplusApiPhotoPolicy;
  readonly requireVinCheckDigit: boolean;
}

/** Shared search-page handler used by both two-list and API-only VinPlus sources. */
export function handleVinplusSearchPage<TRow>(input: {
  readonly yard: ResolvedVinplusBaseYard;
  readonly pageKey: string;
  readonly raw: string;
  readonly currentYard: VinplusYardState;
  readonly state: VinplusPlatformState;
  readonly priorVehicles: readonly CensusVehicle[] | undefined;
  readonly allSourcePriorVehicles?: readonly CensusVehicle[] | undefined;
  readonly onMatch: (
    match: VinplusApiMatch,
    cars: RawRowObservation<TRow>[],
    rejected: RejectedRowObservation[],
    nextPages: PageRequest[],
    pendingPhotoChecks: Map<string, VinplusApiMatch>,
  ) => void;
  readonly onFinished?: (
    apiByStock: Readonly<Record<string, VinplusApiMatch>>,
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
      input.allSourcePriorVehicles,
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

  const nextApiMap = new Map<string, VinplusApiMatch>(Object.entries(input.currentYard.apiByStock));

  const pendingPhotoChecks = new Map<string, VinplusApiMatch>(
    Object.entries(input.currentYard.pendingPhotoChecks),
  );

  const cars: RawRowObservation<TRow>[] = [];
  const rejected: RejectedRowObservation[] = [...parsedSearch.demoRejected];
  const nextPages: PageRequest[] = [];

  for (const match of parsedSearch.records) {
    const { record } = match;
    const prev = nextApiMap.get(record.stock);

    if (prev !== undefined) {
      if (
        (prev.record.stableSignature !== record.stableSignature || record.hasConflict) &&
        !prev.record.hasConflict
      ) {
        nextApiMap.set(record.stock, {
          ...prev,
          record: {
            ...prev.record,
            hasConflict: true,
            conflictDetail:
              record.conflictDetail ??
              `Conflicting VinPlus API records across queries for stock ${record.stock}.`,
          },
        });
      }

      continue;
    }

    nextApiMap.set(record.stock, match);
  }

  const nextApiByStock = Object.fromEntries(nextApiMap);
  const searchFinished = baseAfterPop.pendingQueries === 0;

  if (searchFinished) {
    for (const match of nextApiMap.values()) {
      input.onMatch(match, cars, rejected, nextPages, pendingPhotoChecks);
    }
  }

  const hasPhotoChecks = pendingPhotoChecks.size > 0;

  const discrepancies =
    searchFinished && input.onFinished ? input.onFinished(nextApiByStock) : undefined;

  const nextYardState: VinplusYardState =
    searchFinished && !hasPhotoChecks
      ? emptyYardState()
      : searchFinished
        ? { ...emptyYardState(), pendingPhotoChecks: Object.fromEntries(pendingPhotoChecks) }
        : {
            ...baseAfterPop,
            apiByStock: nextApiByStock,
            pendingPhotoChecks: Object.fromEntries(pendingPhotoChecks),
          };

  return {
    cars,
    next: nextPages.length > 0 ? nextPages : undefined,
    rejected: rejected.length > 0 ? rejected : undefined,
    empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
    enrichmentDiscrepancies: discrepancies,
    state: updateYardState(input.state, yardCode, nextYardState),
  };
}

function flattenPriorVehicles(
  priorRun: PriorRunSnapshot | undefined,
): readonly CensusVehicle[] | undefined {
  if (priorRun?.priorVehiclesByYard === undefined) return undefined;
  const out: CensusVehicle[] = [];

  for (const list of priorRun.priorVehiclesByYard.values()) out.push(...list);

  return out;
}

function priorPhotoByStock(
  vehicles: readonly CensusVehicle[] | undefined,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();

  for (const v of vehicles ?? []) {
    const stock = v.stockNumber?.trim().toUpperCase() ?? "";

    if (stock.length > 0 && v.imageUrl !== null && v.imageUrl.length > 0) {
      map.set(stock, v.imageUrl);
    }
  }

  return map;
}

/**
 * Shared VinPlus API-only platform module: plans contiguous [1886..2100] year-range bins
 * from priorRun's per-year counts (or starts wide [1886..2100] on cold start), enforces
 * the fail-closed >= 100 adaptive split ladder with broad VinPlus-group make/model union,
 * and supports per-yard photo policies (HEAD existence check or engine photo mirroring).
 */
export function createVinplusApiOnlySource(
  config: VinplusApiOnlySourceConfig,
): SourceDefinition<VinplusApiMatch, VinplusPlatformState> {
  const resolvedYards: readonly ResolvedVinplusApiOnlyYard[] = config.yards.map((entry) => ({
    ...resolveBaseYard(entry, entry.operatorId, entry.locationId ?? null, entry.stockPattern),
    photoPolicy: entry.photoPolicy ?? { kind: "none" },
    requireVinCheckDigit: entry.requireVinCheckDigit ?? false,
  }));

  const yardByCode = new Map(resolvedYards.map((entry) => [entry.yard.code, entry] as const));

  const convertToVehicle = (row: VinplusApiMatch, targetYard: YardDefinition): VehicleResult =>
    config.toVehicle !== undefined
      ? config.toVehicle(row, targetYard)
      : defaultVinplusApiOnlyToVehicle(config.source, row, targetYard, {
          requireVinCheckDigit: yardByCode.get(targetYard.code)?.requireVinCheckDigit,
        });

  return {
    source: config.source,
    yards: { kind: "static", yards: resolvedYards.map((entry) => entry.yard) },
    site: vinplusSiteConfig(config.baseUrl),

    start: () => ({
      pages: resolvedYards.map(vinplusConfigGuardPage),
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

      const photoPrefix = `photo-check::${yardCode}::`;

      if (page.key.startsWith(photoPrefix)) {
        const stock = page.key.slice(photoPrefix.length);
        const pendingMap = new Map(Object.entries(currentYard.pendingPhotoChecks));
        const match = pendingMap.get(stock);
        pendingMap.delete(stock);

        const nextYardState: VinplusYardState =
          currentYard.pendingQueries === 0 && pendingMap.size === 0
            ? emptyYardState()
            : {
                ...currentYard,
                pendingPhotoChecks: Object.fromEntries(pendingMap),
              };

        if (match === undefined) {
          return {
            empty: { kind: "confirmed-empty" },
            state: updateYardState(ctx.state, yardCode, nextYardState),
          };
        }

        const ct = body.contentType?.split(";")[0]?.trim().toLowerCase() ?? "";

        const exists =
          body.status >= 200 && body.status < 300 && (ct.length === 0 || ct.startsWith("image/"));

        return {
          cars: [
            {
              yardCode,
              identityKey: stock,
              row: { ...match, imageUrl: exists ? match.imageUrl : null },
            },
          ],
          state: updateYardState(ctx.state, yardCode, nextYardState),
        };
      }

      const priorYardVehicles = ctx.priorRun?.priorVehiclesByYard?.get(yardCode);
      const priorPhotos = priorPhotoByStock(priorYardVehicles);

      return handleVinplusSearchPage<VinplusApiMatch>({
        yard,
        pageKey: page.key,
        raw,
        currentYard,
        state: ctx.state,
        priorVehicles: priorYardVehicles,
        allSourcePriorVehicles: flattenPriorVehicles(ctx.priorRun),
        onMatch: (match, cars, rejected, nextPages, pendingPhotoChecks) => {
          const { record } = match;

          if (record.hasConflict) {
            rejected.push({
              yardCode,
              vin: null,
              reason: "conflict",
              detail: record.conflictDetail ?? `Conflicting VinPlus records for ${record.stock}.`,
              context: {
                stockNumber: record.stock,
                partialVin: null,
                year: null,
                make: null,
                model: null,
              },
            });

            return;
          }

          const stockKey = record.stock.trim().toUpperCase();
          const priorPhoto = priorPhotos.get(stockKey) ?? null;

          if (yard.photoPolicy.kind === "none") {
            cars.push({ yardCode, identityKey: record.stock, row: { ...match, imageUrl: null } });

            return;
          }

          if (yard.photoPolicy.kind === "head-check") {
            const candidate = yard.photoPolicy.validateUrl(match.imageUrl, record.stock);

            if (candidate === null) {
              cars.push({ yardCode, identityKey: record.stock, row: { ...match, imageUrl: null } });

              return;
            }

            if (priorPhoto === candidate) {
              cars.push({
                yardCode,
                identityKey: record.stock,
                row: { ...match, imageUrl: candidate },
              });

              return;
            }

            const probe = convertToVehicle({ ...match, imageUrl: null }, yard.yard);

            if (VehicleResult.$is("Rejected")(probe)) {
              cars.push({ yardCode, identityKey: record.stock, row: { ...match, imageUrl: null } });

              return;
            }

            const canonicalVin = inventoryVin(probe.vehicle.vin, String(probe.vehicle.year));

            if (canonicalVin === null || /^(.)\1+$/u.test(canonicalVin)) {
              cars.push({ yardCode, identityKey: record.stock, row: { ...match, imageUrl: null } });

              return;
            }

            pendingPhotoChecks.set(record.stock, { ...match, imageUrl: candidate });
            nextPages.push({
              key: `photo-check::${yardCode}::${record.stock}`,
              kind: "enrichment",
              url: candidate,
              method: "HEAD",
              expectedMime: "image/*",
              allowedStatuses: [404],
              yardCode,
            });

            return;
          }

          const mirrorReq = yard.photoPolicy.resolveMirror(match.imageUrl, record.stock);

          const fallbackPreserved =
            priorPhoto !== null && PRESERVED_PHOTO_RE.test(priorPhoto) ? priorPhoto : null;

          cars.push({
            yardCode,
            identityKey: record.stock,
            row: { ...match, imageUrl: fallbackPreserved },
            photoMirror: mirrorReq ?? undefined,
          });
        },
      });
    },

    toVehicle: convertToVehicle,
  };
}
