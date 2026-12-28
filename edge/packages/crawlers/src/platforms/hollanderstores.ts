import {
  PageBody,
  Region,
  Schema,
  VehicleResult,
  YardService,
  documentedOverride,
  inventoryVin,
  inventoryVinWithCheckDigit,
  normalizeCanonicalMake,
  type CensusVehicle,
  type IngestionSource,
  type PageRequest,
  type PriorRunSnapshot,
  type RawRowObservation,
  type ReadOutcome,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";
import {
  parseHollanderCardStream,
  type HollanderDetailsUrlMode,
  type HollanderParseTarget,
  type HollanderParsedCard,
  type HollanderPhotoVariant,
} from "./hollanderstores-parser.ts";

export {
  hollanderDestinationUrl,
  hollanderPhoto,
  parseHollanderCardStream,
  type HollanderCardParseResult,
  type HollanderDetailsUrlMode,
  type HollanderParseTarget,
  type HollanderParsedCard,
  type HollanderPhotoVariant,
} from "./hollanderstores-parser.ts";

export const VPIC_DECODE_BATCH_URL =
  "https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVINValuesBatch/";

const VPIC_BATCH_SIZE = 50;
const PLACEHOLDER_VALUE_RE = /^(?:unknown|none|other|null|n\/?a|0+)$/iu;
const EMPTY_STRING_MAP: ReadonlyMap<string, string> = new Map();
const priorMakeCache = new WeakMap<PriorRunSnapshot, ReadonlyMap<string, string>>();

export interface HollanderYardConfig {
  readonly code: string;
  readonly tenant: string;
  readonly name: string;
  readonly logo: string;
  readonly operator: string | null;
  readonly address: string;
  readonly city: string;
  readonly state: string;
  readonly postalCode: string;
  readonly phone: string | null;
  readonly email: string | null;
  readonly lat: number;
  readonly lng: number;
  readonly websiteUrl: string;
  readonly storeUrl?: string | undefined;
  readonly minimum: number;
}

export interface HollanderSourceConfig {
  readonly source: IngestionSource;
  readonly baseUrl: string;
  readonly yards: readonly HollanderYardConfig[];
  readonly photoVariant?: HollanderPhotoVariant | undefined;
  readonly detailsUrlMode?: HollanderDetailsUrlMode | undefined;
  readonly requireVinCheckDigit?: boolean | undefined;
  readonly decodeMissingMakes?: boolean | undefined;
  readonly preservePriorPhoto?: boolean | undefined;
  readonly minYear?: number | undefined;
}

export interface HollanderEmittedRow {
  readonly card: HollanderParsedCard;
  readonly resolvedMake: string | null;
  readonly currentYear: number;
  readonly conflicted: boolean;
}

type PendingVpicBatch = {
  readonly vins: readonly string[];
  readonly currentYear: number;
  readonly cards: readonly HollanderParsedCard[];
};

export type HollanderPlatformState = {
  readonly vpicBatches: Readonly<Record<string, PendingVpicBatch>>;
  readonly vpicDegraded?: boolean;
};

function makePlatformState(
  vpicBatches: Readonly<Record<string, PendingVpicBatch>>,
  vpicDegraded: boolean,
): HollanderPlatformState {
  return vpicDegraded ? { vpicBatches, vpicDegraded: true } : { vpicBatches };
}

function parseVpicBatchIndex(yardCode: string, key: string): number | null {
  const prefix = `vpic::${yardCode}::`;

  if (!key.startsWith(prefix)) return null;
  const idx = Number(key.slice(prefix.length));

  return Number.isSafeInteger(idx) && idx >= 0 ? idx : null;
}

function nextVpicPageRequest(
  yardCode: string,
  batches: Readonly<Record<string, PendingVpicBatch>>,
): PageRequest | null {
  let lowestIdx: number | null = null;
  let lowestBatch: PendingVpicBatch | null = null;

  for (const [key, batch] of Object.entries(batches)) {
    const idx = parseVpicBatchIndex(yardCode, key);

    if (idx === null) continue;

    if (lowestIdx === null || idx < lowestIdx) {
      lowestIdx = idx;
      lowestBatch = batch;
    }
  }

  return lowestIdx !== null && lowestBatch !== null
    ? makeVpicPageRequest(yardCode, lowestIdx, lowestBatch.vins)
    : null;
}

interface ResolvedHollanderYard {
  readonly yard: YardDefinition;
  readonly target: HollanderParseTarget;
}

const VpicResponseSchema = Schema.Struct({
  Count: Schema.Int,
  Results: Schema.Array(
    Schema.Struct({
      VIN: Schema.String,
      Make: Schema.NullOr(Schema.String),
      ErrorCode: Schema.String,
    }),
  ).check(Schema.isMaxLength(VPIC_BATCH_SIZE)),
});

const decodeVpicResponse = Schema.decodeUnknownSync(Schema.fromJsonString(VpicResponseSchema));

function isRequiredValue(value: string | null | undefined): value is string {
  if (value === undefined || value === null) return false;
  const trimmed = value.trim();

  return trimmed.length > 0 && !PLACEHOLDER_VALUE_RE.test(trimmed);
}

export function hollanderYear(
  displayYear: string,
  currentYear: number,
  minYear = 1886,
): number | null {
  if (!/^'\d{2}$/u.test(displayYear)) return null;
  const suffix = Number(displayYear.slice(1));

  const candidates = [1800 + suffix, 1900 + suffix, 2000 + suffix].filter(
    (year) => year >= minYear && year <= currentYear + 1,
  );

  return candidates.at(-1) ?? null;
}

function hollanderCanonicalMake(raw: string): string {
  return normalizeCanonicalMake(raw.replace(/^ALFA-ROMEO$/iu, "Alfa Romeo"));
}

function resolveVpicMake(rawMake: string | null | undefined, vin: string): string | null {
  if (!isRequiredValue(rawMake)) return null;
  const trimmed = rawMake.trim();

  if (trimmed.toUpperCase() === "SPRINTER (DODGE OR FREIGHTLINER)") {
    return vin.startsWith("WD2") ? "FREIGHTLINER" : null;
  }

  return trimmed;
}

function parseVpicBatch(
  rawBody: string,
  expectedVins: readonly string[],
): ReadonlyMap<string, string | null> | null {
  let decoded: typeof VpicResponseSchema.Type;

  try {
    decoded = decodeVpicResponse(rawBody);
  } catch {
    return null;
  }

  const byVin = new Map<string, string | null>();

  for (const row of decoded.Results) {
    byVin.set(row.VIN, resolveVpicMake(row.Make, row.VIN));
  }

  if (
    decoded.Count !== expectedVins.length ||
    decoded.Results.length !== expectedVins.length ||
    byVin.size !== expectedVins.length ||
    expectedVins.some((vin) => !byVin.has(vin))
  ) {
    return null;
  }

  return byVin;
}

function findIntraYardConflictingVins(rows: readonly HollanderParsedCard[]): ReadonlySet<string> {
  const firstByVin = new Map<string, HollanderParsedCard>();
  const conflicts = new Set<string>();

  for (const row of rows) {
    const vin = inventoryVin(row.vin, "");

    if (vin === null || conflicts.has(vin)) continue;
    const prev = firstByVin.get(vin);

    if (prev === undefined) {
      firstByVin.set(vin, row);
      continue;
    }

    if (
      prev.displayYear !== row.displayYear ||
      prev.make !== row.make ||
      prev.model !== row.model ||
      prev.vin !== row.vin ||
      prev.stock !== row.stock ||
      prev.url !== row.url ||
      prev.imageUrl !== row.imageUrl
    ) {
      conflicts.add(vin);
    }
  }

  return conflicts;
}

function toYardDefinition(source: IngestionSource, cfg: HollanderYardConfig): YardDefinition {
  const region = Region.fromAbbr(cfg.state);

  if (region === null) {
    throw new Error(`Unrecognized state/province "${cfg.state}" for Hollander yard ${cfg.code}.`);
  }

  return {
    code: cfg.code,
    name: cfg.name,
    operator: cfg.operator,
    address: cfg.address,
    city: cfg.city,
    state: cfg.state,
    stateName: region.name,
    postalCode: cfg.postalCode,
    lat: cfg.lat,
    lng: cfg.lng,
    websiteUrl: cfg.websiteUrl,
    phone: cfg.phone,
    email: cfg.email,
    service: YardService.resolve(source, cfg.code),
    initialMinimumCount: cfg.minimum,
  };
}

function buildResolvedYards(config: HollanderSourceConfig): readonly ResolvedHollanderYard[] {
  const photoVariant = config.photoVariant ?? "card";
  const detailsUrlMode = config.detailsUrlMode ?? "show-parts";

  return config.yards.map((cfg) => {
    const rawStoreUrl = cfg.storeUrl ?? cfg.websiteUrl;
    const parsedStore = URL.parse(rawStoreUrl);

    if (parsedStore === null) {
      throw new Error(`Invalid Hollander store URL "${rawStoreUrl}" for ${cfg.code}.`);
    }

    const storeUrl = `${parsedStore.origin}/`;

    return {
      yard: toYardDefinition(config.source, cfg),
      target: {
        code: cfg.code,
        tenant: cfg.tenant,
        logo: cfg.logo,
        storeOrigin: parsedStore.origin,
        storeUrl,
        photoVariant,
        detailsUrlMode,
      },
    };
  });
}

function makeCardPageRequest(resolved: ResolvedHollanderYard): PageRequest {
  return {
    key: `card::${resolved.yard.code}`,
    kind: "listing",
    url: `${resolved.target.storeOrigin}/VehicleDealerSearch`,
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: "hdnChangeDisplay=card",
    expectedMime: "text/html",
    followRedirects: false,
    streamBody: true,
    yardCode: resolved.yard.code,
  };
}

function makeVpicPageRequest(
  yardCode: string,
  batchIndex: number,
  vins: readonly string[],
): PageRequest {
  return {
    key: `vpic::${yardCode}::${batchIndex}`,
    kind: "enrichment",
    url: VPIC_DECODE_BATCH_URL,
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: new URLSearchParams({ format: "json", data: vins.join(";") }).toString(),
    expectedMime: "application/json",
    retryableStatuses: [500],
    timeoutMs: 20_000,
    yardCode,
  };
}

function buildVpicOutcome(
  yardCode: string,
  pageKey: string,
  batch: PendingVpicBatch,
  state: HollanderPlatformState,
  decodedMakes: ReadonlyMap<string, string | null> | null,
  degradeRun = false,
): ReadOutcome<HollanderEmittedRow, HollanderPlatformState> {
  const cars: RawRowObservation<HollanderEmittedRow>[] = [];

  const emitBatch = (
    target: PendingVpicBatch,
    makes: ReadonlyMap<string, string | null> | null,
  ) => {
    for (const card of target.cards) {
      const vin = inventoryVinWithCheckDigit(card.vin, "");
      const resolvedMake = makes !== null && vin !== null ? (makes.get(vin) ?? null) : null;

      cars.push({
        yardCode,
        identityKey: cardIdentityKey(card),
        row: {
          card,
          resolvedMake,
          currentYear: target.currentYear,
          conflicted: false,
        },
      });
    }
  };

  emitBatch(batch, decodedMakes);

  const remainingBatches: Record<string, PendingVpicBatch> = {};

  for (const [k, v] of Object.entries(state.vpicBatches)) {
    if (k === pageKey) continue;

    if (degradeRun && k.startsWith(`vpic::${yardCode}::`)) {
      emitBatch(v, null);
      continue;
    }

    remainingBatches[k] = v;
  }

  const vpicDegraded = degradeRun || state.vpicDegraded === true;
  const nextReq = vpicDegraded ? null : nextVpicPageRequest(yardCode, remainingBatches);

  return {
    cars,
    next: nextReq !== null ? [nextReq] : undefined,
    nextPlacement: nextReq !== null ? "front" : undefined,
    empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
    state: makePlatformState(remainingBatches, vpicDegraded),
  };
}

function cardIdentityKey(card: HollanderParsedCard): string {
  const stock = card.stock.trim();

  if (stock.length > 0) return stock;

  return card.url;
}

function priorMakesByVin(priorRun: PriorRunSnapshot | undefined): ReadonlyMap<string, string> {
  const byYard = priorRun?.priorVehiclesByYard;

  if (priorRun === undefined || byYard === undefined) return EMPTY_STRING_MAP;

  const cached = priorMakeCache.get(priorRun);

  if (cached !== undefined) return cached;

  const makes = new Map<string, string>();

  for (const vehicles of byYard.values()) {
    for (const vehicle of vehicles) {
      if (!isRequiredValue(vehicle.make)) continue;
      const vin = vehicle.vin.trim().toUpperCase();

      if (vin.length > 0 && !makes.has(vin)) {
        makes.set(vin, vehicle.make.trim());
      }
    }
  }

  priorMakeCache.set(priorRun, makes);

  return makes;
}

function priorPhotosByVin(
  priorRun: PriorRunSnapshot | undefined,
  yardCode: string,
): ReadonlyMap<string, string> {
  const photos = new Map<string, string>();
  const prior = priorRun?.priorVehiclesByYard?.get(yardCode);

  if (prior === undefined) return photos;

  for (const vehicle of prior) {
    const url = vehicle.imageUrl?.trim();

    if (url !== undefined && url.length > 0) {
      photos.set(vehicle.vin.trim().toUpperCase(), url);
    }
  }

  return photos;
}

function preservePriorPhoto(
  card: HollanderParsedCard,
  priorPhotos: ReadonlyMap<string, string>,
  currentYear: number,
  minYear: number,
  requireVinCheckDigit: boolean,
): HollanderParsedCard {
  if (card.imageUrl !== null || priorPhotos.size === 0) return card;

  const year = hollanderYear(card.displayYear, currentYear, minYear);

  const vin = requireVinCheckDigit
    ? inventoryVinWithCheckDigit(card.vin, "")
    : inventoryVin(card.vin, year === null ? "" : String(year));

  if (vin === null) return card;

  const priorPhoto = priorPhotos.get(vin);

  return priorPhoto !== undefined ? { ...card, imageUrl: priorPhoto } : card;
}

/**
 * Shared Hollander Stores single-read card-view platform module.
 * Reads each tenant's full vehicle inventory in one streamed POST
 * (`hdnChangeDisplay=card`), optionally decodes blank-make check-digit-valid
 * VINs via NHTSA vPIC batches of 50, and emits canonical `CensusVehicle` rows.
 */
export function createHollanderStoresSource(
  config: HollanderSourceConfig,
): SourceDefinition<HollanderEmittedRow, HollanderPlatformState> {
  const resolvedYards = buildResolvedYards(config);
  const byCode = new Map(resolvedYards.map((r) => [r.yard.code, r] as const));
  const requireVinCheckDigit = config.requireVinCheckDigit ?? true;
  const decodeMissingMakes = config.decodeMissingMakes ?? true;
  const preservePriorPhotos = config.preservePriorPhoto === true;
  const minYear = config.minYear ?? 1886;

  return {
    source: config.source,
    yards: {
      kind: "static",
      yards: resolvedYards.map((r) => r.yard),
    },
    site: {
      baseUrl: config.baseUrl,
      platform: "hollanderstores",
      transport: "http",
      limits: {
        requestTimeoutMs: documentedOverride(
          120_000,
          "Large Hollander card rosters such as Stricker (12,456 cars) take up to ~75s for IIS/ASP.NET to render.",
        ),
        maxBodyBytes: documentedOverride(
          50 * 1024 * 1024,
          "Stricker Auto Parts card-view HTML measures ~47.9 MiB (12,456 vehicles) in one response.",
        ),
      },
    },

    start: () => ({
      pages: resolvedYards.map(makeCardPageRequest),
      initialState: { vpicBatches: {} },
    }),

    read: async (
      page,
      body,
      ctx,
    ): Promise<ReadOutcome<HollanderEmittedRow, HollanderPlatformState>> => {
      const yardCode = page.yardCode;
      const resolved = yardCode !== undefined ? byCode.get(yardCode) : undefined;

      if (yardCode === undefined || resolved === undefined) {
        throw new Error(`Hollander Stores page "${page.key}" is missing a valid yardCode.`);
      }

      if (page.key === `card::${yardCode}`) {
        const parsed = await parseHollanderCardStream(body, resolved.target);
        const hasStaleBatches = Object.keys(ctx.state.vpicBatches).length > 0;
        const vpicDegraded = ctx.state.vpicDegraded === true;

        if (parsed.kind === "logo-mismatch") {
          return {
            yardGuardFailure: {
              yardCode,
              reason: "owner-or-config-changed",
              detail: parsed.detail,
            },
            state: hasStaleBatches ? makePlatformState({}, vpicDegraded) : undefined,
          };
        }

        if (parsed.kind === "empty") {
          return {
            claimedTotal: { scope: "yard", count: 0 },
            empty: { kind: "confirmed-empty" },
            state: hasStaleBatches ? makePlatformState({}, vpicDegraded) : undefined,
          };
        }

        const currentYear = new Date(body.fetchedAt).getUTCFullYear();
        const conflicts = findIntraYardConflictingVins(parsed.rows);

        const priorPhotos = preservePriorPhotos
          ? priorPhotosByVin(ctx.priorRun, yardCode)
          : EMPTY_STRING_MAP;

        const priorMakes = decodeMissingMakes ? priorMakesByVin(ctx.priorRun) : EMPTY_STRING_MAP;
        const immediateCars: RawRowObservation<HollanderEmittedRow>[] = [];
        const pendingByVin = new Map<string, HollanderParsedCard[]>();

        for (const rawCard of parsed.rows) {
          const identityVinValue = inventoryVin(rawCard.vin, "");
          const conflicted = identityVinValue !== null && conflicts.has(identityVinValue);
          const hasNativeMake = isRequiredValue(rawCard.make);
          const checkDigitVin = inventoryVinWithCheckDigit(rawCard.vin, "");
          const validYear = hollanderYear(rawCard.displayYear, currentYear, minYear) !== null;

          const card = preservePriorPhoto(
            rawCard,
            priorPhotos,
            currentYear,
            minYear,
            requireVinCheckDigit,
          );

          let resolvedMake: string | null = hasNativeMake ? card.make : null;

          if (
            decodeMissingMakes &&
            !hasNativeMake &&
            !conflicted &&
            checkDigitVin !== null &&
            validYear &&
            isRequiredValue(card.model)
          ) {
            const knownMake = resolveVpicMake(priorMakes.get(checkDigitVin), checkDigitVin);

            if (knownMake !== null) {
              resolvedMake = knownMake;
            } else if (!vpicDegraded) {
              const list = pendingByVin.get(checkDigitVin);

              if (list === undefined) pendingByVin.set(checkDigitVin, [card]);
              else list.push(card);

              continue;
            }
          }

          immediateCars.push({
            yardCode,
            identityKey: cardIdentityKey(card),
            row: {
              card,
              resolvedMake,
              currentYear,
              conflicted,
            },
          });
        }

        if (pendingByVin.size === 0) {
          return {
            cars: immediateCars,
            claimedTotal: { scope: "yard", count: parsed.total },
            empty: immediateCars.length === 0 ? { kind: "confirmed-empty" } : undefined,
            state: hasStaleBatches ? makePlatformState({}, vpicDegraded) : undefined,
          };
        }

        const missingVins = [...pendingByVin.keys()].sort();
        let firstBatchReq: PageRequest | null = null;
        const nextBatches: Record<string, PendingVpicBatch> = {};

        for (let offset = 0; offset < missingVins.length; offset += VPIC_BATCH_SIZE) {
          const batchIndex = offset / VPIC_BATCH_SIZE;
          const batchVins = missingVins.slice(offset, offset + VPIC_BATCH_SIZE);
          const batchCards: HollanderParsedCard[] = [];

          for (const vin of batchVins) {
            const grouped = pendingByVin.get(vin);

            if (grouped !== undefined) batchCards.push(...grouped);
          }

          const req = makeVpicPageRequest(yardCode, batchIndex, batchVins);

          if (firstBatchReq === null) firstBatchReq = req;
          nextBatches[req.key] = {
            vins: batchVins,
            currentYear,
            cards: batchCards,
          };
        }

        return {
          cars: immediateCars,
          next: firstBatchReq !== null ? [firstBatchReq] : undefined,
          nextPlacement: firstBatchReq !== null ? "front" : undefined,
          claimedTotal: { scope: "yard", count: parsed.total },
          empty: immediateCars.length === 0 ? { kind: "confirmed-empty" } : undefined,
          state: makePlatformState(nextBatches, vpicDegraded),
        };
      }

      if (!page.key.startsWith(`vpic::${yardCode}::`)) {
        throw new Error(`Unexpected Hollander Stores page key "${page.key}".`);
      }

      const batch = ctx.state.vpicBatches[page.key];

      if (batch === undefined) {
        throw new Error(`Missing pending vPIC batch state for "${page.key}".`);
      }

      const decodedMakes = parseVpicBatch(PageBody.readText(body), batch.vins);

      return buildVpicOutcome(yardCode, page.key, batch, ctx.state, decodedMakes);
    },

    onPageFailure: (page, error, ctx) => {
      const yardCode = page.yardCode;

      if (yardCode === undefined || !page.key.startsWith(`vpic::${yardCode}::`)) {
        return null;
      }

      const batch = ctx.state.vpicBatches[page.key];

      if (batch === undefined) return null;

      return buildVpicOutcome(
        yardCode,
        page.key,
        batch,
        ctx.state,
        null,
        error.rateLimited === true,
      );
    },

    toVehicle: (row, yard) => {
      const { card, resolvedMake, currentYear, conflicted } = row;
      const year = hollanderYear(card.displayYear, currentYear, minYear);

      const vin = requireVinCheckDigit
        ? inventoryVinWithCheckDigit(card.vin, "")
        : inventoryVin(card.vin, year === null ? "" : String(year));

      const rawMake = isRequiredValue(resolvedMake) ? resolvedMake : null;
      const model = isRequiredValue(card.model) ? card.model.trim() : null;
      const stockNumber = isRequiredValue(card.stock) ? card.stock.trim() : null;

      if (
        conflicted ||
        vin === null ||
        year === null ||
        rawMake === null ||
        model === null ||
        yard.lat === null ||
        yard.lng === null
      ) {
        const reason = conflicted
          ? "conflicting-vin"
          : vin === null
            ? "invalid-vin"
            : rawMake === null
              ? "missing-make"
              : "invalid-required-fields";

        return VehicleResult.rejected(reason, vin ?? undefined, {
          stockNumber,
          partialVin: card.vin.trim().length > 0 ? card.vin.trim() : null,
          year,
          make: rawMake !== null ? hollanderCanonicalMake(rawMake) : null,
          model,
        });
      }

      const vehicle: CensusVehicle = {
        source: config.source,
        vin,
        year,
        make: hollanderCanonicalMake(rawMake),
        model,
        color: null,
        stockNumber,
        imageUrl: card.imageUrl,
        availableDate: null,
        locationCode: yard.code,
        locationName: yard.name,
        locationCity: yard.city,
        state: yard.stateName,
        stateAbbr: yard.state,
        lat: yard.lat,
        lng: yard.lng,
        section: null,
        row: null,
        space: null,
        detailsUrl: card.url,
        partsUrl: card.url,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      };

      return VehicleResult.accepted(vehicle);
    },
  };
}
