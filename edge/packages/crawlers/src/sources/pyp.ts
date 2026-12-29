import {
  Region,
  Schema,
  VehicleResult,
  YardService,
  documentedOverride,
  inventoryVin,
  inventoryVinWithCheckDigit,
  matchCanonicalMakePrefix,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  type PageRequest,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";

const PYP_BASE = "https://www.pyp.com";
const PYP_LOCATIONS_URL = `${PYP_BASE}/api/locations`;
const PYP_YARD_INVENTORY_PATH = "/yard-inventory";
const PYP_MIN_LOCATIONS = 20;
const PYP_PAGE_SIZE = 10;

const PYP_TRANSIENT_5XX_STATUSES = [
  500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 529, 530,
] as const;

const OptionalNullableString = Schema.optionalKey(Schema.NullOr(Schema.String));
const OptionalNullableNumber = Schema.optionalKey(Schema.NullOr(Schema.Number));

const PypApiLocationSchema = Schema.Struct({
  gyant_iid: Schema.String,
  gyant_id: OptionalNullableNumber,
  public_name: Schema.String,
  slug: Schema.String,
  address: OptionalNullableString,
  city: Schema.String,
  state: Schema.String,
  postal_code: OptionalNullableString,
  latitude: Schema.Number,
  longitude: Schema.Number,
  phone: OptionalNullableString,
  dba: OptionalNullableString,
});

const decodeRawLocations = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(PypApiLocationSchema)),
);

const PypCardDataSchema = Schema.Struct({
  title: Schema.String,
  images: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  color: OptionalNullableString,
  stockNumber: OptionalNullableString,
  section: OptionalNullableString,
  row: OptionalNullableString,
  space: OptionalNullableString,
  vin: Schema.String,
  availableDate: OptionalNullableString,
  url: OptionalNullableString,
});

const decodePypCardData = Schema.decodeUnknownSync(Schema.fromJsonString(PypCardDataSchema));

export interface PypVehicleCard {
  readonly yardCode: string;
  readonly encodedSlug: string;
  readonly title: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly color: string;
  readonly stockNumber: string;
  readonly section: string;
  readonly row: string;
  readonly space: string;
  readonly vin: string;
  readonly availableDate: string;
  readonly images: readonly string[];
  readonly url: string;
  readonly partsHref: string | null;
}

export type PypSourceState = {
  readonly slugsByCode: Readonly<Record<string, string>>;
};

function slugifySegment(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function resolveRegion(rawState: string) {
  const trimmed = rawState.trim();

  if (trimmed.length === 0) return { state: "", stateName: "Unknown" };

  const byAbbr = Region.fromAbbr(trimmed);

  if (byAbbr !== null) return { state: byAbbr.abbr, stateName: byAbbr.name };

  const bySlug = Region.fromSlug(slugifySegment(trimmed));

  if (bySlug !== null) return { state: bySlug.abbr, stateName: bySlug.name };

  return { state: "", stateName: trimmed };
}

function pypWebsiteUrl(storePath: string): string | null {
  const url = URL.parse(storePath, PYP_BASE);

  if (
    url === null ||
    url.protocol !== "https:" ||
    url.hostname !== "www.pyp.com" ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    return null;
  }

  const validLocation = /^\/locations\/[a-z]{2}\/[a-z0-9-]+\/[a-zA-Z0-9%-]+\/?$/u.test(
    url.pathname,
  );

  const validYardInventory =
    /^\/yard-inventory\/(?!prices(?:\/|$)|find-parts(?:\/|$)|contact(?:\/|$))([a-zA-Z0-9%-]+)(?:\/|$)/u.test(
      url.pathname,
    );

  if (!validLocation && !validYardInventory) return null;

  url.hash = "";
  url.search = "";

  return url.href;
}

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|quot|amp|apos|lt|gt);/gu, (entity, token: string) => {
    switch (token) {
      case "quot":
        return '"';
      case "amp":
        return "&";
      case "apos":
        return "'";
      case "lt":
        return "<";
      case "gt":
        return ">";
      default: {
        const codePoint = token.startsWith("#x")
          ? Number.parseInt(token.slice(2), 16)
          : Number.parseInt(token.slice(1), 10);

        if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
          return entity;
        }

        return String.fromCodePoint(codePoint);
      }
    }
  });
}

export function parsePypVehicleTitle(title: string) {
  const cleaned = title.trim().replace(/\s+/gu, " ");
  const match = /^(\d{4})\s+(.+)$/u.exec(cleaned);

  if (!match?.[1] || !match[2]) {
    return { year: "", make: "", model: cleaned };
  }

  const year = match[1];
  const rest = match[2].trim();
  const makeMatch = matchCanonicalMakePrefix(rest);

  if (makeMatch !== null) {
    return {
      year,
      make: makeMatch.make,
      model: rest.slice(makeMatch.end).trim(),
    };
  }

  const spaceIndex = rest.indexOf(" ");

  if (spaceIndex === -1) {
    return { year, make: rest, model: "" };
  }

  return {
    year,
    make: rest.slice(0, spaceIndex).trim(),
    model: rest.slice(spaceIndex + 1).trim(),
  };
}

function extractPartsLink(articleHtml: string) {
  const match = /\bhref\s*=\s*["'](\/yard-inventory\/find-parts\/[^"']+)["']/iu.exec(articleHtml);

  if (!match?.[1]) {
    return { href: null, year: "", make: "", model: "" };
  }

  const href = decodeHtmlEntities(match[1]);
  const parsed = URL.parse(href, PYP_BASE);

  if (parsed === null) {
    return { href: null, year: "", make: "", model: "" };
  }

  return {
    href: `${parsed.pathname}${parsed.search}`,
    year: parsed.searchParams.get("year")?.trim() ?? "",
    make: parsed.searchParams.get("make")?.trim() ?? "",
    model: parsed.searchParams.get("model")?.trim() ?? "",
  };
}

function normalizeSlugForCompare(slug: string): string {
  try {
    return decodeURIComponent(slug).trim().toLowerCase();
  } catch {
    return slug.trim().toLowerCase();
  }
}

function assertCardMatchesSlug(
  cardUrl: string,
  expectedSlug: string,
  storeCode: string,
  pageNumber: number,
): void {
  if (cardUrl.length === 0) return;

  const parsed = URL.parse(cardUrl, PYP_BASE);
  const match = parsed !== null ? /^\/yard-inventory\/([^/]+)\//u.exec(parsed.pathname) : null;

  if (!match?.[1]) return;

  if (normalizeSlugForCompare(match[1]) !== normalizeSlugForCompare(expectedSlug)) {
    throw new Error(
      `PYP store ${storeCode} page ${pageNumber} card URL slug "${match[1]}" does not match expected slug "${expectedSlug}"`,
    );
  }
}

function parseNextPageLink(
  html: string,
  expectedSlug: string,
  pageNumber: number,
  storeCode: string,
): boolean {
  const anchorTags = html.match(/<a\b[^>]*\bdata-next-page\b[^>]*>/giu) ?? [];

  if (anchorTags.length === 0) return false;

  const anchor = anchorTags[0];
  const hrefMatch = anchor !== undefined ? /\bhref\s*=\s*["']([^"']+)["']/iu.exec(anchor) : null;

  if (!hrefMatch?.[1]) {
    throw new Error(
      `PYP store ${storeCode} page ${pageNumber} included data-next-page without an href`,
    );
  }

  const href = decodeHtmlEntities(hrefMatch[1]);
  const parsed = URL.parse(href, PYP_BASE);
  const slugMatch = parsed !== null ? /^\/yard-inventory\/([^/?#]+)$/u.exec(parsed.pathname) : null;
  const nextPageRaw = parsed?.searchParams.get("page");

  const nextPage =
    nextPageRaw !== null && nextPageRaw !== undefined && /^\d+$/u.test(nextPageRaw)
      ? Number(nextPageRaw)
      : null;

  if (
    !slugMatch?.[1] ||
    normalizeSlugForCompare(slugMatch[1]) !== normalizeSlugForCompare(expectedSlug) ||
    nextPage !== pageNumber + 1
  ) {
    throw new Error(
      `PYP store ${storeCode} page ${pageNumber} data-next-page href "${href}" does not match expected next page ${pageNumber + 1} for "${expectedSlug}"`,
    );
  }

  return true;
}

const EMPTY_INVENTORY_RE =
  /<div\b[^>]*class\s*=\s*["'][^"']*yard-vehicle-inventory__status[^"']*["'][^>]*>[\s\S]*?No vehicle inventory available for this location/iu;

const ARTICLE_RE =
  /<article\b[^>]*class\s*=\s*["'][^"']*\bvehicle-card\b[^"']*["'][^>]*>[\s\S]*?<\/article>/giu;

/** Positions are short provider labels, not descriptions, markup, or URLs. */
function yardPosition(value: string): string | null {
  const label = value.trim();

  if (
    label.length > 40 ||
    !/^[\p{L}\p{N} ./&#'()-]+$/u.test(label) ||
    !/[\p{L}\p{N}]/u.test(label)
  ) {
    return null;
  }

  const placeholder = label.toLowerCase().replace(/[^a-z0-9]/gu, "");

  return /^(?:na|none|null|undefined|unknown|tbd|tba|pending|unassigned|notassigned|notavailable|notapplicable|unavailable)$/u.test(
    placeholder,
  )
    ? null
    : label;
}

function parseAvailableDate(raw: string): string | null {
  const trimmed = raw.trim();

  if (trimmed.length === 0) return null;

  // PYP renders arrival dates as MM/DD/YYYY. Parse in UTC so host timezones
  // never shift the date by a day.
  const usDate = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(trimmed);

  if (usDate?.[1] && usDate[2] && usDate[3]) {
    const month = Number(usDate[1]);
    const day = Number(usDate[2]);
    const year = Number(usDate[3]);
    const utc = new Date(Date.UTC(year, month - 1, day));

    if (
      utc.getUTCFullYear() === year &&
      utc.getUTCMonth() === month - 1 &&
      utc.getUTCDate() === day
    ) {
      return utc.toISOString();
    }

    return null;
  }

  const parsed = new Date(trimmed);

  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function normalizeImageUrl(images: readonly string[]): string | null {
  for (const candidate of images) {
    const trimmed = candidate.trim();

    if (trimmed.length === 0) continue;

    const parsed = URL.parse(trimmed);

    if (parsed !== null && (parsed.protocol === "https:" || parsed.protocol === "http:")) {
      return parsed.href;
    }
  }

  return null;
}

function normalizeDetailsUrl(
  rawUrl: string,
  encodedSlug: string,
  year: number,
  make: string,
  model: string,
  vin: string,
): string {
  const parsed = rawUrl.length > 0 ? URL.parse(rawUrl, PYP_BASE) : null;

  if (
    parsed !== null &&
    parsed.protocol === "https:" &&
    (parsed.hostname === "www.pyp.com" || parsed.hostname === "pyp.com") &&
    parsed.pathname.startsWith("/yard-inventory/")
  ) {
    parsed.hash = "";

    return parsed.href;
  }

  const modelSlug = model.toLowerCase().trim().replace(/\s+/gu, "-");
  const makeSlug = make.toLowerCase().trim().replace(/\s+/gu, "-");

  return `${PYP_BASE}${PYP_YARD_INVENTORY_PATH}/${encodedSlug}/${year}-${makeSlug}-${modelSlug}/${encodeURIComponent(vin)}`;
}

function normalizePartsUrl(
  partsHref: string | null,
  encodedSlug: string,
  year: number,
  make: string,
  model: string,
): string {
  if (partsHref !== null) {
    const parsed = URL.parse(partsHref, PYP_BASE);

    if (
      parsed !== null &&
      parsed.protocol === "https:" &&
      (parsed.hostname === "www.pyp.com" || parsed.hostname === "pyp.com") &&
      parsed.pathname.startsWith("/yard-inventory/find-parts/")
    ) {
      return parsed.href;
    }
  }

  const query = new URLSearchParams({
    year: String(year),
    make,
    model,
  });

  return `${PYP_BASE}${PYP_YARD_INVENTORY_PATH}/find-parts/${encodedSlug}?${query.toString()}`;
}

function directoryPageRequest(): PageRequest {
  return {
    key: "pyp:directory",
    kind: "directory",
    url: PYP_LOCATIONS_URL,
    expectedMime: "application/json",
    extraHeaders: {
      "Accept-Language": "en-US,en;q=0.9",
      Referer: `${PYP_BASE}/locations`,
    },
    followRedirects: false,
    retryableStatuses: [...PYP_TRANSIENT_5XX_STATUSES],
    deferrableStatuses: [...PYP_TRANSIENT_5XX_STATUSES],
  };
}

function inventoryPageRequest(
  storeCode: string,
  encodedSlug: string,
  pageNumber: number,
  allowTrailingNotFound: boolean,
  confirmEof = false,
): PageRequest {
  const base: PageRequest = {
    key: confirmEof
      ? `pyp:listing:${storeCode}:${pageNumber}:confirm-eof`
      : `pyp:listing:${storeCode}:${pageNumber}`,
    kind: "listing",
    url: `${PYP_BASE}${PYP_YARD_INVENTORY_PATH}/${encodedSlug}?page=${pageNumber}`,
    expectedMime: "text/html",
    extraHeaders: {
      "Accept-Language": "en-US,en;q=0.9",
      Referer: `${PYP_BASE}${PYP_YARD_INVENTORY_PATH}/${encodedSlug}`,
    },
    followRedirects: false,
    retryableStatuses: [...PYP_TRANSIENT_5XX_STATUSES],
    deferrableStatuses: [...PYP_TRANSIENT_5XX_STATUSES],
    yardCode: storeCode,
  };

  if (allowTrailingNotFound) {
    return { ...base, allowedStatuses: [404] };
  }

  return base;
}

function parseListingPageKey(key: string) {
  const match = /^pyp:listing:([^:]+):(\d+)(:confirm-eof)?$/u.exec(key);

  if (!match?.[1] || !match[2]) {
    throw new Error(`Unexpected PYP listing page key "${key}".`);
  }

  return {
    storeCode: match[1],
    pageNumber: Number(match[2]),
    confirmEof: match[3] !== undefined,
  };
}

function resolvePypVin(rawVin: string, year: number): string | null {
  const trimmed = rawVin.trim().toUpperCase();
  const direct = inventoryVin(trimmed, String(year));

  if (direct !== null && !/^(.)\1+$/u.test(direct)) {
    return direct;
  }

  if (trimmed.length === 17 && /^[A-Z0-9]{17}$/u.test(trimmed) && /[IOQ]/u.test(trimmed)) {
    const repaired = trimmed.replaceAll("I", "1").replaceAll("O", "0").replaceAll("Q", "0");

    return inventoryVinWithCheckDigit(repaired, String(year));
  }

  return null;
}

function readDirectory(jsonText: string) {
  let rawLocations: ReturnType<typeof decodeRawLocations>;

  try {
    rawLocations = decodeRawLocations(jsonText);
  } catch (cause) {
    throw new Error(
      `PYP locations API returned invalid JSON or schema: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const mapped: { readonly yard: YardDefinition; readonly slug: string }[] = [];

  for (const raw of rawLocations) {
    const code = raw.gyant_iid.trim();
    const slug = raw.slug.trim();
    const publicName = raw.public_name.trim();
    const city = raw.city.trim();

    if (
      code.length === 0 ||
      slug.length === 0 ||
      publicName.length === 0 ||
      city.length === 0 ||
      !Number.isFinite(raw.latitude) ||
      !Number.isFinite(raw.longitude)
    ) {
      continue;
    }

    const region = resolveRegion(raw.state);
    const encodedSlug = encodeURIComponent(slug);
    const citySlug = slugifySegment(city);

    const storePath =
      region.state.length > 0 && citySlug.length > 0
        ? `/locations/${region.state.toLowerCase()}/${citySlug}/${encodedSlug}`
        : `${PYP_YARD_INVENTORY_PATH}/${encodedSlug}`;

    const name = /pick your part/iu.test(publicName)
      ? publicName
      : `Pick Your Part - ${publicName}`;

    const validCoords =
      raw.latitude >= -90 &&
      raw.latitude <= 90 &&
      raw.longitude >= -180 &&
      raw.longitude <= 180 &&
      !(raw.latitude === 0 && raw.longitude === 0);

    mapped.push({
      slug,
      yard: {
        code,
        name,
        operator: "LKQ Pick Your Part",
        address: (raw.address ?? "").trim(),
        city,
        state: region.state,
        stateName: region.stateName,
        postalCode: (raw.postal_code ?? "").trim(),
        lat: validCoords ? raw.latitude : null,
        lng: validCoords ? raw.longitude : null,
        websiteUrl: pypWebsiteUrl(storePath),
        phone: (raw.phone ?? "").trim(),
        email: null,
        service: YardService.resolve("pyp", code),
        initialMinimumCount: 0,
      },
    });
  }

  if (mapped.length < PYP_MIN_LOCATIONS) {
    throw new Error(
      `PYP locations API returned ${mapped.length} valid locations; expected at least ${PYP_MIN_LOCATIONS}.`,
    );
  }

  mapped.sort((a, b) => (a.yard.code < b.yard.code ? -1 : a.yard.code > b.yard.code ? 1 : 0));

  const seenCodes = new Set<string>();
  const slugsByCode: Record<string, string> = {};

  for (const entry of mapped) {
    if (seenCodes.has(entry.yard.code)) {
      throw new Error("PYP location list contains duplicate store codes.");
    }

    seenCodes.add(entry.yard.code);
    slugsByCode[entry.yard.code] = entry.slug;
  }

  return {
    discoveredYards: mapped.map((entry) => entry.yard),
    next: mapped.map((entry) =>
      inventoryPageRequest(entry.yard.code, encodeURIComponent(entry.slug), 1, false),
    ),
    state: { slugsByCode },
  };
}

export const PYP_SOURCE: SourceDefinition<PypVehicleCard, PypSourceState> = {
  source: "pyp",
  yards: { kind: "discovered" },
  site: {
    baseUrl: PYP_BASE,
    platform: "pyp",
    transport: "curl",
    challengePolicy: "defer",
    limits: {
      requestTimeoutMs: documentedOverride(
        45_000,
        "PYP HTML inventory pages can take up to 45s under load.",
      ),
      spacingMs: documentedOverride(
        250,
        "PYP serves ~7,200 10-card HTML pages across 61 yards; 250ms spacing keeps sequential crawl within budget.",
      ),
      maxPagesPerChunk: documentedOverride(
        100,
        "PYP serves ~7,200 10-card HTML pages; 100 pages per chunk matches legacy chunk size within chunk wall budget.",
      ),
    },
  },
  start: () => ({
    pages: [directoryPageRequest()],
    initialState: { slugsByCode: {} },
  }),
  read(page, body, ctx) {
    if (page.kind === "directory") {
      return readDirectory(body.body);
    }

    const { storeCode, pageNumber, confirmEof } = parseListingPageKey(page.key);
    const slug = ctx.state.slugsByCode[storeCode];

    if (slug === undefined) {
      throw new Error(`PYP store ${storeCode} is not in the loaded directory.`);
    }

    const encodedSlug = encodeURIComponent(slug);

    // PYP's Laravel pagination emits data-next-page on full 10-card final pages
    // when a yard's total inventory is an exact multiple of 10, and the linked
    // next page returns HTTP 404. Re-request once before trusting end-of-yard
    // so a stray mid-yard 404 cannot silently truncate the remaining pages.
    if (body.status === 404) {
      if (pageNumber > 1 && page.allowedStatuses?.includes(404) === true) {
        if (!confirmEof) {
          return {
            empty: { kind: "confirmed-empty" },
            next: [inventoryPageRequest(storeCode, encodedSlug, pageNumber, true, true)],
            nextPlacement: "front",
          };
        }

        return { empty: { kind: "confirmed-empty" } };
      }

      throw new Error(
        `PYP store ${storeCode} page ${pageNumber} returned unexpected HTTP 404 without a full-page boundary.`,
      );
    }

    const html = body.body;

    if (!/<\/html\s*>\s*$/iu.test(html)) {
      throw new Error(
        `PYP store ${storeCode} page ${pageNumber} HTML is truncated (missing closing </html> tag)`,
      );
    }

    if (!/\bid\s*=\s*["']yard-vehicle-results["']/iu.test(html)) {
      throw new Error(
        `PYP store ${storeCode} page ${pageNumber} HTML omitted #yard-vehicle-results container`,
      );
    }

    const hasNextPage = parseNextPageLink(html, slug, pageNumber, storeCode);
    const vehicles: PypVehicleCard[] = [];

    for (const match of html.matchAll(ARTICLE_RE)) {
      const articleHtml = match[0];
      const dataMatch = /\bdata-vehicle\s*=\s*"([^"]+)"/iu.exec(articleHtml);

      if (!dataMatch?.[1]) {
        throw new Error(
          `PYP store ${storeCode} page ${pageNumber} vehicle card omitted data-vehicle payload`,
        );
      }

      const rawJson = decodeHtmlEntities(dataMatch[1]);
      let card: ReturnType<typeof decodePypCardData>;

      try {
        card = decodePypCardData(rawJson);
      } catch (cause) {
        throw new Error(
          `PYP store ${storeCode} page ${pageNumber} vehicle card contained invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }

      assertCardMatchesSlug(card.url ?? "", slug, storeCode, pageNumber);

      const parts = extractPartsLink(articleHtml);
      const fallback = parsePypVehicleTitle(card.title);
      const year = parts.year || fallback.year;
      const make = parts.make || fallback.make;
      const model = parts.model || fallback.model;

      vehicles.push({
        yardCode: storeCode,
        encodedSlug,
        title: card.title.trim(),
        year,
        make,
        model,
        color: (card.color ?? "").trim(),
        stockNumber: (card.stockNumber ?? "").trim(),
        section: (card.section ?? "").trim(),
        row: (card.row ?? "").trim(),
        space: (card.space ?? "").trim(),
        vin: card.vin.trim(),
        availableDate: (card.availableDate ?? "").trim(),
        images: card.images ?? [],
        url: (card.url ?? "").trim(),
        partsHref: parts.href,
      });
    }

    if (vehicles.length === 0) {
      const emptyLocation = pageNumber === 1 && !hasNextPage && EMPTY_INVENTORY_RE.test(html);

      if (!emptyLocation) {
        throw new Error(
          `PYP store ${storeCode} page ${pageNumber} returned zero vehicle cards without an empty-location status`,
        );
      }

      return { empty: { kind: "confirmed-empty" } };
    }

    if (vehicles.length >= PYP_PAGE_SIZE && !hasNextPage) {
      throw new Error(
        `PYP store ${storeCode} page ${pageNumber} returned ${vehicles.length} cards without a data-next-page link`,
      );
    }

    if (vehicles.length < PYP_PAGE_SIZE && hasNextPage) {
      throw new Error(
        `PYP store ${storeCode} page ${pageNumber} returned partial page (${vehicles.length} cards) with an unexpected data-next-page link`,
      );
    }

    const cars = vehicles.map((card, index) => ({
      yardCode: storeCode,
      identityKey: card.vin || card.stockNumber || `${storeCode}:p${pageNumber}:${index}`,
      row: card,
    }));

    if (hasNextPage) {
      return {
        cars,
        next: [
          inventoryPageRequest(
            storeCode,
            encodedSlug,
            pageNumber + 1,
            vehicles.length >= PYP_PAGE_SIZE,
          ),
        ],
        nextPlacement: "front",
      };
    }

    return { cars };
  },
  toVehicle(card, yard) {
    const rawVin = card.vin.trim();
    const year = Number.parseInt(card.year, 10) || 0;
    const make = normalizeCanonicalMake(card.make);
    const model = card.model.trim();
    const stockNumber = card.stockNumber.trim() || null;
    const vin = resolvePypVin(rawVin, year);

    const ctx = {
      stockNumber,
      partialVin: rawVin || null,
      year,
      make: make || null,
      model: model || null,
    };

    if (vin === null) {
      return VehicleResult.rejected(
        rawVin.length === 0 ? "Missing VIN." : `Invalid VIN "${rawVin}".`,
        undefined,
        ctx,
      );
    }

    if (model.length === 0) {
      return VehicleResult.rejected("Missing model.", vin, ctx);
    }

    if (yard.lat === null || yard.lng === null) {
      return VehicleResult.rejected("Missing yard coordinates.", vin, ctx);
    }

    const color = normalizeCanonicalColor(card.color);
    const imageUrl = normalizeImageUrl(card.images);
    const availableDate = parseAvailableDate(card.availableDate);
    const detailsUrl = normalizeDetailsUrl(card.url, card.encodedSlug, year, make, model, vin);
    const partsUrl = normalizePartsUrl(card.partsHref, card.encodedSlug, year, make, model);
    const pricesUrl = `${PYP_BASE}${PYP_YARD_INVENTORY_PATH}/prices/${card.encodedSlug}`;

    return VehicleResult.accepted({
      source: "pyp",
      vin,
      year,
      make,
      model,
      color,
      stockNumber,
      imageUrl,
      availableDate,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat,
      lng: yard.lng,
      section: yardPosition(card.section),
      row: yardPosition(card.row),
      space: yardPosition(card.space),
      detailsUrl,
      partsUrl,
      pricesUrl,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
