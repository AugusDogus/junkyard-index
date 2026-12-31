import {
  documentedOverride,
  inventoryVinWithCheckDigit,
  matchCanonicalMakePrefix,
  normalizeCanonicalMake,
  Schema,
  VehicleResult,
  YardService,
  type CensusVehicle,
  type PageRequest,
  type PriorRunSnapshot,
  type RawRowObservation,
  type ReadOutcome,
  type RejectedRowObservation,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";

const ORIGIN = "https://www.alsautosalvagewi.com";
const CATALOG_URL = `${ORIGIN}/latest-inventory`;
const YARD_CODE = "franklin";
const SOURCE = "alsauto" as const;

// November 17, 2026 native census: 693 accepted of 703 donors. Carry the
// legacy floor so a Copart feed change does not silently publish an empty
// yard.
const ALSAUTO_MINIMUM_INVENTORY = 231;

// Al's listing shows 18 cards per page; the historical native crawler capped
// at 40 pages. 60 keeps roughly 50% headroom to cover the realistic 700-1,000
// car inventory range without ever silently truncating a run.
const MAX_LISTING_PAGES = 60;

const ALSAUTO_YARD: YardDefinition = {
  code: YARD_CODE,
  name: "Al's Auto Salvage",
  operator: "Al's Auto Salvage",
  address: "10942 S 124th Street",
  city: "Franklin",
  state: "WI",
  stateName: "Wisconsin",
  postalCode: "53132",
  lat: 42.854344204484,
  lng: -88.069801192946,
  websiteUrl: CATALOG_URL,
  phone: "414-425-1890",
  email: "alsautosales@gmail.com",
  service: YardService.resolve(SOURCE, YARD_CODE),
  initialMinimumCount: ALSAUTO_MINIMUM_INVENTORY,
};

const LISTING_PAGE_KEY_PREFIX = "alsauto:listing:";
const BID_CARS_PAGE_KEY_PREFIX = "alsauto:bidcars:";

function listingPageKey(page: number): string {
  return `${LISTING_PAGE_KEY_PREFIX}${page}`;
}

function bidCarsPageKey(lot: string): string {
  return `${BID_CARS_PAGE_KEY_PREFIX}${lot}`;
}

export function alsautoListingUrl(page: number): string {
  if (!Number.isSafeInteger(page) || page < 1 || page > MAX_LISTING_PAGES) {
    throw new Error(`Al's listing page ${page} is outside the 1-${MAX_LISTING_PAGES} range.`);
  }

  return page === 1 ? CATALOG_URL : `${CATALOG_URL}?page=${page}`;
}

export function bidCarsLotUrl(lot: string): string {
  if (!/^\d{8}$/u.test(lot)) {
    throw new Error(`bid.cars lookup lot "${lot}" is not an 8-digit Copart lot number.`);
  }

  return `https://bid.cars/en/lot/1-${lot}`;
}

const HTML_ENTITY_MAP: ReadonlyMap<string, string> = new Map([
  ["&amp;", "&"],
  ["&lt;", "<"],
  ["&gt;", ">"],
  ["&quot;", '"'],
  ["&#39;", "'"],
  ["&apos;", "'"],
  ["&nbsp;", " "],
]);

function decodeHtmlEntities(raw: string): string {
  return raw.replace(
    /&(?:amp|lt|gt|quot|#39|apos|nbsp);/giu,
    (match) => HTML_ENTITY_MAP.get(match.toLowerCase()) ?? match,
  );
}

function stripTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]*>/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();
}

const MONTH_INDEX: ReadonlyMap<string, number> = new Map([
  ["jan", 1],
  ["feb", 2],
  ["mar", 3],
  ["apr", 4],
  ["may", 5],
  ["jun", 6],
  ["jul", 7],
  ["aug", 8],
  ["sep", 9],
  ["oct", 10],
  ["nov", 11],
  ["dec", 12],
]);

function parseAcquiredDate(raw: string | null): string | null {
  if (raw === null) return null;
  const match = /^([A-Z][a-z]{2})\s+(\d{1,2}),\s+(\d{4})$/u.exec(raw.trim());

  if (match === null) return null;

  const monthToken = match[1]?.slice(0, 3).toLowerCase() ?? "";
  const month = MONTH_INDEX.get(monthToken);
  const day = Number.parseInt(match[2] ?? "", 10);
  const year = Number.parseInt(match[3] ?? "", 10);

  if (
    month === undefined ||
    !Number.isInteger(day) ||
    !Number.isInteger(year) ||
    day < 1 ||
    day > 31 ||
    year < 2000 ||
    year > 2100
  ) {
    return null;
  }

  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export interface AlsautoListingCard {
  readonly lot: string;
  readonly year: number;
  readonly rawMake: string;
  readonly canonicalMake: string;
  readonly model: string;
  readonly acquired: string | null;
  readonly imageUrl: string | null;
  readonly detailsUrl: string | null;
}

export interface AlsautoListingPage {
  readonly cards: readonly AlsautoListingCard[];
  readonly hasNext: boolean;
  readonly page: number;
}

// Copart CDN URL for Al's listing photos. The template keeps the full-size
// `_ful.jpg` when present and falls back to the thumbnail path otherwise.
export function alsautoPhotoUrl(raw: string | null): string | null {
  if (raw === null) return null;

  const trimmed = raw.trim();

  if (trimmed.length === 0) return null;

  const parsed = URL.parse(trimmed);

  if (parsed === null) return null;

  if (parsed.protocol !== "https:" || parsed.hostname !== "cs.copart.com") {
    return null;
  }

  if (
    !/^\/v1\/AUTH_[A-Za-z0-9._]+\/[A-Za-z0-9/._-]+\.(?:jpe?g|png|webp)$/iu.test(parsed.pathname)
  ) {
    return null;
  }

  parsed.hash = "";
  parsed.search = "";

  return parsed.toString();
}

function parseCardImageUrl(cardHtml: string): string | null {
  const photoBlockMatch = /<a[^>]*class=["'][^"']*inventory-photo[^"']*["'][\s\S]*?<\/a>/iu.exec(
    cardHtml,
  );

  const scope = photoBlockMatch?.[0] ?? cardHtml;

  const fallbackSrcMatch = /data-photo-fallback=["']([^"']+)["']/iu.exec(scope);
  const srcMatch = /<img[^>]*\bsrc=["']([^"']+)["'][^>]*data-inventory-card-image/iu.exec(scope);

  const genericSrcMatch = /<img[^>]*data-inventory-card-image[^>]*\bsrc=["']([^"']+)["']/iu.exec(
    scope,
  );

  const preferred = srcMatch?.[1] ?? genericSrcMatch?.[1] ?? fallbackSrcMatch?.[1] ?? null;

  return alsautoPhotoUrl(preferred !== null ? decodeHtmlEntities(preferred) : null);
}

function parseDetailsUrl(cardHtml: string): string | null {
  const anchorMatch = /<a\b([^>]*\bclass=["'][^"']*inventory-photo[^"']*["'][^>]*)>/iu.exec(
    cardHtml,
  );

  if (anchorMatch === null) return null;

  const hrefMatch = /\bhref=["']([^"']+)["']/iu.exec(anchorMatch[1] ?? "");

  if (hrefMatch === null) return null;

  const raw = decodeHtmlEntities(hrefMatch[1] ?? "");
  const parsed = URL.parse(raw);

  if (parsed === null) return null;

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "www.alsautosalvagewi.com" ||
    !/^\/latest-inventory\/vehicle\/\d+$/u.test(parsed.pathname)
  ) {
    return null;
  }

  parsed.hash = "";
  parsed.search = "";

  return parsed.toString();
}

function parseCardHeading(
  cardHtml: string,
): { year: number; rawMake: string; model: string } | null {
  const headingMatch = /<h3[^>]*>([\s\S]*?)<\/h3>/iu.exec(cardHtml);

  if (headingMatch === null) return null;

  const text = stripTags(headingMatch[1] ?? "");
  const yearMatch = /^(\d{4})\s+(.+)$/u.exec(text);

  if (yearMatch === null) return null;

  const year = Number.parseInt(yearMatch[1] ?? "", 10);

  if (!Number.isInteger(year) || year < 1886 || year > new Date().getUTCFullYear() + 2) {
    return null;
  }

  const rest = (yearMatch[2] ?? "").trim();
  const prefix = matchCanonicalMakePrefix(rest);

  if (prefix === null) {
    const [rawMake, ...modelTokens] = rest.split(/\s+/u);

    if (rawMake === undefined || modelTokens.length === 0) return null;

    return { year, rawMake, model: modelTokens.join(" ") };
  }

  const rawMake = rest.slice(0, prefix.end).trim();
  const model = rest.slice(prefix.end).trim();

  return rawMake.length > 0 && model.length > 0 ? { year, rawMake, model } : null;
}

function parseCardLot(cardHtml: string): string | null {
  const metaMatch =
    /<div[^>]*class=["'][^"']*inventory-card-meta[^"']*["'][^>]*>([\s\S]*?)<\/div>/iu.exec(
      cardHtml,
    );

  if (metaMatch === null) return null;

  const text = stripTags(metaMatch[1] ?? "");
  const lotMatch = /^Lot\s*#\s*(\d{8})$/iu.exec(text);

  return lotMatch?.[1] ?? null;
}

function parseCardAcquired(cardHtml: string): string | null {
  const dateMatch =
    /<span[^>]*class=["'][^"']*inventory-card-date[^"']*["'][^>]*>([\s\S]*?)<\/span>/iu.exec(
      cardHtml,
    );

  if (dateMatch === null) return null;

  return parseAcquiredDate(stripTags(dateMatch[1] ?? ""));
}

export function parseAlsautoListing(html: string, page: number): AlsautoListingPage {
  if (!/<\/html>/iu.test(html)) {
    throw new Error("Al's listing HTML is truncated (missing </html>).");
  }

  if (!/<div[^>]*class=["'][^"']*inventory-card-grid[^"']*["']/iu.test(html)) {
    throw new Error("Al's listing HTML is missing the .inventory-card-grid wrapper.");
  }

  const cards: AlsautoListingCard[] = [];

  for (const match of html.matchAll(
    /<article[^>]*class=["'][^"']*inventory-card[^"']*["'][\s\S]*?<\/article>/giu,
  )) {
    const cardHtml = match[0];
    const lot = parseCardLot(cardHtml);
    const heading = parseCardHeading(cardHtml);

    if (lot === null || heading === null) {
      throw new Error("Al's inventory-card is missing a Lot # or valid YMM heading.");
    }

    const canonicalMake = normalizeCanonicalMake(heading.rawMake);

    cards.push({
      lot,
      year: heading.year,
      rawMake: heading.rawMake,
      canonicalMake,
      model: heading.model,
      acquired: parseCardAcquired(cardHtml),
      imageUrl: parseCardImageUrl(cardHtml),
      detailsUrl: parseDetailsUrl(cardHtml),
    });
  }

  if (cards.length === 0) {
    throw new Error("Al's listing HTML contains an .inventory-card-grid but zero inventory cards.");
  }

  const nextHrefPattern = new RegExp(
    `<nav[^>]*class=["'][^"']*inventory-pagination[^"']*["'][\\s\\S]*?<a[^>]*href=["'][^"']*\\?page=${page + 1}\\b`,
    "iu",
  );

  const hasNext = nextHrefPattern.test(html);

  return { cards, hasNext, page };
}

const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/u;

const JSON_LD_SCRIPT_RE =
  /<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/giu;

// bid.cars serves one schema.org Vehicle JSON-LD block per primary lot;
// similar-lots cards never emit their own Vehicle block, so parsing this
// schema at the I/O boundary pins the extractor to the authoritative VIN and
// discards all the stray VINs that related-lot cards scatter across the body.
const VehicleJsonLdSchema = Schema.Struct({
  "@type": Schema.Literal("Vehicle"),
  vehicleIdentificationNumber: Schema.String,
  url: Schema.String,
  name: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  manufacturer: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
});

type VehicleJsonLd = typeof VehicleJsonLdSchema.Type;

const isVehicleJsonLd = Schema.is(VehicleJsonLdSchema);

export interface BidCarsResolution {
  readonly kind: "accepted" | "rejected";
  readonly vin?: string;
  readonly reason?: string;
  readonly candidates?: readonly string[];
}

function extractVehicleBlocks(html: string): readonly VehicleJsonLd[] {
  const blocks: VehicleJsonLd[] = [];

  for (const match of html.matchAll(JSON_LD_SCRIPT_RE)) {
    const raw = match[1];

    if (raw === undefined) continue;

    const trimmed = raw.trim();

    if (trimmed.length === 0) continue;

    let parsed: unknown;

    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const nodes: readonly unknown[] = Array.isArray(parsed) ? parsed : [parsed];

    for (const node of nodes) {
      if (isVehicleJsonLd(node)) blocks.push(node);
    }
  }

  return blocks;
}

function haystackFromVehicle(vehicle: VehicleJsonLd): string {
  const parts: string[] = [];

  if (vehicle.name !== undefined) parts.push(vehicle.name);

  if (vehicle.description !== undefined) parts.push(vehicle.description);

  if (vehicle.manufacturer !== undefined) parts.push(vehicle.manufacturer);

  if (vehicle.model !== undefined) parts.push(vehicle.model);

  return parts.join(" ").toUpperCase();
}

export function resolveBidCarsVin(
  html: string,
  lot: string,
  year: number,
  canonicalMake: string,
  model: string,
): BidCarsResolution {
  if (html.length < 1024) {
    return { kind: "rejected", reason: "bid.cars body too small to contain a lot listing" };
  }

  const vehicles = extractVehicleBlocks(html);

  if (vehicles.length === 0) {
    return {
      kind: "rejected",
      reason: "bid.cars body is missing a JSON-LD @type:Vehicle block",
    };
  }

  const yearStr = String(year);
  const makeToken = canonicalMake.toUpperCase();
  const modelHead = (model.split(/\s+/u)[0] ?? "").toUpperCase();
  const lotSegment = `/1-${lot}/`;

  const vinCandidates: string[] = [];
  const survivors = new Set<string>();

  for (const vehicle of vehicles) {
    const vin = vehicle.vehicleIdentificationNumber.trim().toUpperCase();

    if (!VIN_PATTERN.test(vin)) continue;

    if (inventoryVinWithCheckDigit(vin, yearStr) === null) continue;

    vinCandidates.push(vin);

    if (!vehicle.url.includes(lotSegment)) continue;

    if (!vehicle.url.toUpperCase().includes(vin)) continue;

    const haystack = haystackFromVehicle(vehicle);

    if (!haystack.includes(yearStr)) continue;

    if (makeToken.length > 0 && !haystack.includes(makeToken)) continue;

    if (modelHead.length >= 3 && !haystack.includes(modelHead)) continue;

    survivors.add(vin);
  }

  if (survivors.size === 0) {
    const reason =
      "bid.cars JSON-LD Vehicle block did not produce a VIN with matching lot URL and YMM";

    return vinCandidates.length > 0
      ? { kind: "rejected", reason, candidates: vinCandidates }
      : { kind: "rejected", reason };
  }

  if (survivors.size > 1) {
    return {
      kind: "rejected",
      reason:
        "bid.cars JSON-LD produced multiple distinct check-digit valid VINs with matching lot URL and YMM (ambiguous)",
      candidates: [...survivors],
    };
  }

  const [only] = [...survivors];

  if (only === undefined) {
    return { kind: "rejected", reason: "bid.cars resolver survivor set unexpectedly empty" };
  }

  return { kind: "accepted", vin: only };
}

export interface AlsautoRow {
  readonly lot: string;
  readonly vin: string;
  readonly year: number;
  readonly rawMake: string;
  readonly canonicalMake: string;
  readonly model: string;
  readonly acquired: string | null;
  readonly imageUrl: string | null;
  readonly detailsUrl: string | null;
}

type PendingLookup = {
  readonly lot: string;
  readonly year: number;
  readonly rawMake: string;
  readonly canonicalMake: string;
  readonly model: string;
  readonly acquired: string | null;
  readonly imageUrl: string | null;
  readonly detailsUrl: string | null;
};

export type AlsautoState = {
  readonly pending: Readonly<Record<string, PendingLookup>>;
  readonly highestListingPage: number;
  // Lots observed on any listing page this run, whether resolved from priorRun,
  // queued for enrichment, or already resolved by a bid.cars response. Keeps a
  // duplicate card on a later listing page from re-queuing or orphaning entries.
  readonly seenLots: Readonly<Record<string, true>>;
};

function omitPendingEntry(pending: Readonly<Record<string, PendingLookup>>, lot: string) {
  if (!(lot in pending)) return pending;

  const copy: Record<string, PendingLookup> = {};

  for (const [key, value] of Object.entries(pending)) {
    if (key !== lot) copy[key] = value;
  }

  return copy satisfies Readonly<Record<string, PendingLookup>>;
}

interface PriorEntry {
  readonly vin: string;
  readonly year: number;
  readonly canonicalMake: string;
}

export function indexAlsautoPriorRun(
  priorRun: PriorRunSnapshot | undefined,
): ReadonlyMap<string, PriorEntry> {
  const index = new Map<string, PriorEntry>();

  const vehicles: readonly CensusVehicle[] | undefined =
    priorRun?.priorVehiclesByYard?.get(YARD_CODE);

  if (vehicles === undefined) return index;

  for (const vehicle of vehicles) {
    const stock = vehicle.stockNumber;

    if (stock === null || !/^\d{8}$/u.test(stock)) continue;

    if (inventoryVinWithCheckDigit(vehicle.vin, String(vehicle.year)) === null) continue;

    index.set(stock, {
      vin: vehicle.vin,
      year: vehicle.year,
      canonicalMake: normalizeCanonicalMake(vehicle.make),
    });
  }

  return index;
}

function listingPageRequest(page: number): PageRequest {
  return {
    key: listingPageKey(page),
    kind: "listing",
    url: alsautoListingUrl(page),
    expectedMime: "text/html",
    deferrableStatuses: [403, 500, 502, 503, 504],
    retryableStatuses: [500, 502, 503, 504],
    yardCode: YARD_CODE,
  };
}

function bidCarsEnrichmentRequest(lot: string): PageRequest {
  return {
    key: bidCarsPageKey(lot),
    kind: "enrichment",
    url: bidCarsLotUrl(lot),
    expectedMime: "text/html",
    deferrableStatuses: [403, 500, 502, 503, 504],
    retryableStatuses: [500, 502, 503, 504],
    yardCode: YARD_CODE,
  };
}

function extractListingPageNumber(key: string): number | null {
  const match = /^alsauto:listing:(\d+)$/u.exec(key);

  if (match === null) return null;

  const page = Number.parseInt(match[1] ?? "", 10);

  return Number.isSafeInteger(page) && page >= 1 && page <= MAX_LISTING_PAGES ? page : null;
}

function extractBidCarsLot(key: string): string | null {
  const match = /^alsauto:bidcars:(\d{8})$/u.exec(key);

  return match?.[1] ?? null;
}

function cardIdentityKey(lot: string): string {
  return `${YARD_CODE}:${lot}`;
}

export const ALSAUTO_SOURCE: SourceDefinition<AlsautoRow, AlsautoState> = {
  source: SOURCE,
  identityMode: "vin-only",
  yards: { kind: "static", yards: [ALSAUTO_YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "als-static-html-bid-cars-vin",
    transport: "proxy",
    limits: {
      spacingMs: documentedOverride(
        1_000,
        "1s polite spacing covers both Al's listing pages and bid.cars VIN lookups.",
      ),
      maxBodyBytes: documentedOverride(
        1_024 * 1_024,
        "bid.cars lot pages run up to ~300 KB; Al's listing pages stay well under 512 KB.",
      ),
    },
  },
  start: () => ({
    pages: [listingPageRequest(1)],
    initialState: { pending: {}, highestListingPage: 1, seenLots: {} },
  }),
  read(page, body, { state, priorRun }): ReadOutcome<AlsautoRow, AlsautoState> {
    const listingPage = extractListingPageNumber(page.key);

    if (listingPage !== null) {
      const parsed = parseAlsautoListing(body.body, listingPage);
      const priorIndex = indexAlsautoPriorRun(priorRun);
      const cars: RawRowObservation<AlsautoRow>[] = [];
      const next: PageRequest[] = [];
      const pending = { ...state.pending };
      const seenLots = { ...state.seenLots };

      for (const card of parsed.cards) {
        if (card.lot in seenLots) continue;

        const cached = priorIndex.get(card.lot);

        if (
          cached !== undefined &&
          cached.year === card.year &&
          cached.canonicalMake === card.canonicalMake
        ) {
          seenLots[card.lot] = true;
          cars.push({
            yardCode: YARD_CODE,
            identityKey: cardIdentityKey(card.lot),
            row: {
              lot: card.lot,
              vin: cached.vin,
              year: card.year,
              rawMake: card.rawMake,
              canonicalMake: card.canonicalMake,
              model: card.model,
              acquired: card.acquired,
              imageUrl: card.imageUrl,
              detailsUrl: card.detailsUrl,
            },
          });
          continue;
        }

        seenLots[card.lot] = true;
        pending[card.lot] = {
          lot: card.lot,
          year: card.year,
          rawMake: card.rawMake,
          canonicalMake: card.canonicalMake,
          model: card.model,
          acquired: card.acquired,
          imageUrl: card.imageUrl,
          detailsUrl: card.detailsUrl,
        };
        next.push(bidCarsEnrichmentRequest(card.lot));
      }

      const nextListingPage = parsed.hasNext ? listingPage + 1 : null;
      const highestListingPage = Math.max(state.highestListingPage, listingPage);

      if (nextListingPage !== null && nextListingPage <= MAX_LISTING_PAGES) {
        next.push(listingPageRequest(nextListingPage));
      }

      // bufferedCount reports listing-side observations whose cars arrive via
      // the enrichment queue so the engine does not treat the listing page as
      // "unconfirmed empty" when every card still needs a bid.cars lookup.
      const bufferedCount = next.filter((p) => p.kind === "enrichment").length;

      return {
        cars,
        next,
        bufferedCount: bufferedCount > 0 ? bufferedCount : undefined,
        state: { pending, highestListingPage, seenLots },
      };
    }

    const lot = extractBidCarsLot(page.key);

    if (lot === null) {
      throw new Error(`Al's unified source received an unexpected page key "${page.key}".`);
    }

    const meta = state.pending[lot];

    if (meta === undefined) {
      throw new Error(`Al's bid.cars page for lot ${lot} has no pending metadata in state.`);
    }

    const resolution = resolveBidCarsVin(body.body, lot, meta.year, meta.canonicalMake, meta.model);

    const nextState: AlsautoState = {
      pending: omitPendingEntry(state.pending, lot),
      highestListingPage: state.highestListingPage,
      seenLots: state.seenLots,
    };

    if (resolution.kind === "rejected") {
      const rejected: RejectedRowObservation = {
        yardCode: YARD_CODE,
        vin: null,
        reason: resolution.reason ?? "bid.cars VIN resolution failed",
        context: {
          stockNumber: lot,
          partialVin: null,
          year: meta.year,
          make: meta.rawMake,
          model: meta.model,
          detailsUrl: meta.detailsUrl,
          extraVins: resolution.candidates,
        },
      };

      return { rejected: [rejected], state: nextState };
    }

    const vin = resolution.vin;

    if (vin === undefined) {
      throw new Error(`Al's bid.cars resolver accepted lot ${lot} without returning a VIN.`);
    }

    return {
      cars: [
        {
          yardCode: YARD_CODE,
          identityKey: cardIdentityKey(lot),
          row: {
            lot,
            vin,
            year: meta.year,
            rawMake: meta.rawMake,
            canonicalMake: meta.canonicalMake,
            model: meta.model,
            acquired: meta.acquired,
            imageUrl: meta.imageUrl,
            detailsUrl: meta.detailsUrl,
          },
        },
      ],
      state: nextState,
    };
  },
  toVehicle(row, yard): ReturnType<typeof VehicleResult.accepted> {
    return VehicleResult.accepted({
      source: SOURCE,
      vin: row.vin,
      year: row.year,
      make: row.canonicalMake,
      model: row.model,
      sourceMake: row.rawMake,
      sourceModel: row.model,
      color: null,
      stockNumber: row.lot,
      imageUrl: row.imageUrl,
      availableDate: row.acquired,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? ALSAUTO_YARD.lat ?? 0,
      lng: yard.lng ?? ALSAUTO_YARD.lng ?? 0,
      section: null,
      row: null,
      space: null,
      detailsUrl: row.detailsUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};

export const ALSAUTO_CATALOG_URL = CATALOG_URL;
export const ALSAUTO_YARD_DEFINITION = ALSAUTO_YARD;
export const ALSAUTO_MINIMUM_INVENTORY_COUNT = ALSAUTO_MINIMUM_INVENTORY;
