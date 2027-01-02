import {
  documentedOverride,
  matchCanonicalMakePrefix,
  normalizeCanonicalMake,
  VehicleResult,
  YardService,
  pageContacts,
  type PageRequest,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://www.alsautosalvagewi.com";
const CATALOG_URL = `${ORIGIN}/latest-inventory`;
const YARD_CODE = "franklin";
const SOURCE = "alsauto";

// November 17, 2026 native census: 693 accepted of 703 donors. Carry the
// legacy floor so a Copart feed change does not silently publish an empty
// yard.
const ALSAUTO_MINIMUM_INVENTORY = 231;

const PAGE_SIZE = 18;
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

function listingPageKey(page: number): string {
  return `${LISTING_PAGE_KEY_PREFIX}${page}`;
}

export function alsautoListingUrl(page: number): string {
  if (Number.isSafeInteger(page) === false || page < 1 || page > MAX_LISTING_PAGES) {
    throw new Error(`Al's listing page ${page} is outside the 1-${MAX_LISTING_PAGES} range.`);
  }

  return page === 1 ? CATALOG_URL : `${CATALOG_URL}?page=${page}`;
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
    Number.isInteger(day) === false ||
    Number.isInteger(year) === false ||
    day < 1 ||
    day > 31 ||
    year < 2000 ||
    year > 2100
  ) {
    return null;
  }

  const date = new Date(Date.UTC(year, month - 1, day));

  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? date.toISOString().slice(0, 10)
    : null;
}

export interface AlsautoListingCard {
  readonly lot: string;
  readonly year: number;
  readonly rawMake: string;
  readonly canonicalMake: string;
  readonly model: string;
  readonly acquired: string;
  readonly imageUrl: string | null;
  readonly detailsUrl: string;
}

export interface AlsautoListingPage {
  readonly cards: readonly AlsautoListingCard[];
  readonly hasNext: boolean;
  readonly total: number;
}

// Copart CDN URL for Al's listing photos. The template keeps the full-size
// `_ful.jpg` when present and falls back to the thumbnail path otherwise.
export function alsautoPhotoUrl(raw: string | null): string | null {
  if (raw === null) return null;

  const trimmed = raw.trim();

  if (trimmed.length === 0) return null;

  const parsed = URL.parse(trimmed);

  if (parsed === null) return null;

  const photoPath = /^\/v1\/AUTH_[A-Za-z0-9._]+\/[A-Za-z0-9/._-]+\.(?:jpe?g|png|webp)$/iu;

  if (
    parsed.origin === "https://cs.copart.com" &&
    photoPath.test(parsed.pathname) &&
    parsed.username === "" &&
    parsed.password === ""
  ) {
    parsed.hash = "";
    parsed.search = "";

    return parsed.toString();
  }

  return null;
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

  return alsautoPhotoUrl(preferred === null ? null : decodeHtmlEntities(preferred));
}

function parseDetailsUrl(cardHtml: string): string | null {
  const anchorMatch = /<a\b([^>]*\bclass=["'][^"']*inventory-photo[^"']*["'][^>]*)>/iu.exec(
    cardHtml,
  );

  if (anchorMatch === null) return null;

  const hrefMatch = /\bhref=["']([^"']+)["']/iu.exec(anchorMatch[1] ?? "");

  if (hrefMatch === null) return null;

  const raw = decodeHtmlEntities(hrefMatch[1] ?? "");
  const prefix = `${CATALOG_URL}/vehicle/`;

  return raw.startsWith(prefix) && /^\d+$/u.test(raw.slice(prefix.length)) ? raw : null;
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

  if (Number.isInteger(year) === false || year < 1886 || year > new Date().getUTCFullYear() + 2) {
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
  const [metaMatch, duplicate] = cardHtml.matchAll(
    /<div[^>]*class=["'][^"']*inventory-card-meta[^"']*["'][^>]*>([\s\S]*?)<\/div>/giu,
  );

  if (metaMatch === undefined || duplicate) return null;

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
  if (/<\/html>/iu.test(html) === false) {
    throw new Error("Al's listing HTML is truncated (missing </html>).");
  }

  if (/<div[^>]*class=["'][^"']*inventory-card-grid[^"']*["']/iu.test(html) === false) {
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

    const acquired = parseCardAcquired(cardHtml);
    const detailsUrl = parseDetailsUrl(cardHtml);

    if (acquired === null || detailsUrl === null) {
      throw new Error("Al's card lacks a valid acquisition date or local vehicle link.");
    }

    const canonicalMake = normalizeCanonicalMake(heading.rawMake);

    cards.push({
      lot,
      year: heading.year,
      rawMake: heading.rawMake,
      canonicalMake,
      model: heading.model,
      acquired,
      imageUrl: parseCardImageUrl(cardHtml),
      detailsUrl,
    });
  }

  if (cards.length === 0) {
    throw new Error("Al's listing HTML contains an .inventory-card-grid but zero inventory cards.");
  }

  const owner =
    html.includes(`<link rel="canonical" href="${CATALOG_URL}">`) &&
    /\bAl(?:['’]|&#(?:0*39|x0*27|8217|x2019);|&apos;|&rsquo;)s Auto Salvage\b/iu.test(html);

  if (owner === false) throw new Error("Al's Franklin yard name or catalog changed.");

  const total = Number(
    />(\d{1,4}|1,\d{3}) records listed · Newest records first</u
      .exec(html)?.[1]
      ?.replaceAll(",", ""),
  );

  const pages = Math.ceil(total / PAGE_SIZE);
  const nav = /<nav class="inventory-pagination"[^>]*>([\s\S]*?)<\/nav>/iu.exec(html)?.[1] ?? "";
  const hasNext = page < pages;
  const next = /<a href="([^"]+)">Next<\/a>/u.exec(nav)?.[1];
  const expected = hasNext ? PAGE_SIZE : total - (page - 1) * PAGE_SIZE;

  if (
    pages <= MAX_LISTING_PAGES &&
    page >= 1 &&
    page <= pages &&
    nav.includes(`<span>Page ${page} of ${pages}</span>`) &&
    next === (hasNext ? alsautoListingUrl(page + 1) : undefined) &&
    cards.length === expected &&
    cards.length === html.match(/<article\b/giu)?.length
  ) {
    return { cards, hasNext, total };
  }

  throw new Error(`Al's page ${page} has incomplete cards or inconsistent pagination.`);
}

type AlsautoState = {
  readonly page: number;
  readonly total: number | null;
  readonly seenLots: Readonly<Record<string, true>>;
};

function listingPageRequest(page: number): PageRequest {
  return {
    key: listingPageKey(page),
    kind: "listing",
    url: alsautoListingUrl(page),
    expectedMime: "text/html",
    deferrableStatuses: [403, ...TRANSIENT_ORIGIN_STATUSES],
    yardCode: YARD_CODE,
  };
}

export const ALSAUTO_SOURCE: SourceDefinition<AlsautoListingCard, AlsautoState> = {
  source: SOURCE,
  identityMode: "vin-or-yard-id",
  yards: { kind: "static", yards: [ALSAUTO_YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "als-static-html",
    transport: "proxy",
    limits: {
      spacingMs: documentedOverride(
        1_000,
        "Space consecutive Franklin listing requests by one second.",
      ),
      maxBodyBytes: documentedOverride(1_024 * 1_024, "Al's listing pages stay well under 512 KB."),
    },
  },
  start: () => ({
    pages: [listingPageRequest(1)],
    initialState: { page: 1, total: null, seenLots: {} },
  }),
  read(page, body, { state }) {
    const url = alsautoListingUrl(state.page);

    const expected =
      page.kind === "listing" &&
      page.yardCode === YARD_CODE &&
      page.key === listingPageKey(state.page) &&
      page.url === url &&
      body.finalUrl === url;

    if (expected === false) throw new Error("Unexpected Franklin listing request or redirect.");

    const parsed = parseAlsautoListing(body.body, state.page);

    if (state.total === null || state.total === parsed.total) {
      const seenLots = { ...state.seenLots };

      const cars = parsed.cards.map((row) => {
        if (row.lot in seenLots) throw new Error(`Duplicate Franklin lot ${row.lot}.`);
        seenLots[row.lot] = true;

        return { yardCode: YARD_CODE, identityKey: row.lot, row };
      });

      return {
        contacts:
          state.page === 1
            ? pageContacts(YARD_CODE, body.body, ["address", "postalCode", "phone"])
            : undefined,
        cars,
        next: parsed.hasNext ? [listingPageRequest(state.page + 1)] : [],
        state: { page: state.page + 1, total: parsed.total, seenLots },
        claimedTotal: { scope: "yard", count: parsed.total },
      };
    }

    throw new Error("Al's listed total changed during pagination. Restart the census.");
  },
  toVehicle(row, yard): ReturnType<typeof VehicleResult.accepted> {
    return VehicleResult.accepted({
      source: SOURCE,
      vin: "",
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
