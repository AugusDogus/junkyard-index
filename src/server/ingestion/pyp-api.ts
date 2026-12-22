import { Schema } from "effect";
import type { Location } from "~/lib/types";
import { matchCanonicalMakePrefix, normalizeRegion } from "./normalization";

const OptionalPypStringField = Schema.optionalWith(Schema.String, {
  nullable: true,
  default: () => "",
});

const PypApiLocationSchema = Schema.Struct({
  gyant_iid: Schema.String,
  gyant_id: Schema.optionalWith(Schema.Number, {
    nullable: true,
    default: () => 0,
  }),
  public_name: Schema.String,
  slug: Schema.String,
  address: OptionalPypStringField,
  city: Schema.String,
  state: Schema.String,
  postal_code: OptionalPypStringField,
  latitude: Schema.Number,
  longitude: Schema.Number,
  phone: OptionalPypStringField,
  dba: OptionalPypStringField,
});

const PypApiLocationsSchema = Schema.Array(PypApiLocationSchema);

type PypApiLocation = Schema.Schema.Type<typeof PypApiLocationSchema>;

export interface PypLocation extends Location {
  readonly slug: string;
  readonly encodedSlug: string;
}

const PypCardDataSchema = Schema.Struct({
  title: Schema.String,
  images: Schema.optionalWith(Schema.Array(Schema.String), {
    nullable: true,
    default: () => [],
  }),
  color: OptionalPypStringField,
  stockNumber: OptionalPypStringField,
  section: OptionalPypStringField,
  row: OptionalPypStringField,
  space: OptionalPypStringField,
  vin: Schema.String,
  availableDate: OptionalPypStringField,
  url: OptionalPypStringField,
});

const decodePypCardData = Schema.decodeUnknownSync(PypCardDataSchema);
const decodeRawLocations = Schema.decodeUnknownSync(PypApiLocationsSchema);

export interface PypVehicleCard {
  readonly yardCode: string;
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

export interface PypInventoryPage {
  readonly storeCode: string;
  readonly slug: string;
  readonly pageNumber: number;
  readonly vehicles: readonly PypVehicleCard[];
  readonly hasNextPage: boolean;
  readonly emptyLocation: boolean;
}

function slugifyCity(city: string): string {
  return city
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function mapApiLocation(raw: PypApiLocation): PypLocation | null {
  const locationCode = raw.gyant_iid.trim();
  const slug = raw.slug.trim();
  const publicName = raw.public_name.trim();
  const city = raw.city.trim();
  if (
    !locationCode ||
    !slug ||
    !publicName ||
    !city ||
    !Number.isFinite(raw.latitude) ||
    !Number.isFinite(raw.longitude)
  ) {
    return null;
  }

  const region = normalizeRegion(raw.state, raw.state);
  const encodedSlug = encodeURIComponent(slug);
  const citySlug = slugifyCity(city);
  const storePath =
    region.stateAbbr && citySlug
      ? `/locations/${region.stateAbbr.toLowerCase()}/${citySlug}/${encodedSlug}`
      : `/yard-inventory/${encodedSlug}`;
  const inventoryPath = `/yard-inventory/${encodedSlug}`;
  const pricesPath = `/yard-inventory/prices/${encodedSlug}`;
  const partsPath = `/yard-inventory/find-parts/${encodedSlug}`;
  const name = /pick your part/i.test(publicName)
    ? publicName
    : `Pick Your Part - ${publicName}`;

  return {
    locationCode,
    locationPageURL: storePath,
    name,
    displayName: publicName,
    address: raw.address.trim(),
    city,
    state: region.state,
    stateAbbr: region.stateAbbr,
    zip: raw.postal_code.trim(),
    phone: raw.phone.trim(),
    lat: raw.latitude,
    lng: raw.longitude,
    distance: 0,
    legacyCode: raw.gyant_id > 0 ? String(raw.gyant_id) : locationCode,
    primo: "",
    source: "pyp",
    slug,
    encodedSlug,
    urls: {
      store: storePath,
      interchange: partsPath,
      inventory: inventoryPath,
      prices: pricesPath,
      directions: "",
      sellACar: "",
      contact: "",
      customerServiceChat: null,
      carbuyChat: null,
      deals: "",
      parts: partsPath,
    },
  };
}

export function decodePypLocations(value: unknown): PypLocation[] {
  const parsed = decodeRawLocations(value);
  const locations: PypLocation[] = [];
  for (const raw of parsed) {
    const mapped = mapApiLocation(raw);
    if (mapped) locations.push(mapped);
  }
  return locations;
}

function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-fA-F]+|#\d+|quot|amp|apos|lt|gt);/g,
    (entity, token: string) => {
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
          if (
            !Number.isFinite(codePoint) ||
            codePoint < 0 ||
            codePoint > 0x10ffff
          ) {
            return entity;
          }
          return String.fromCodePoint(codePoint);
        }
      }
    },
  );
}

export function parsePypVehicleTitle(title: string): {
  readonly year: string;
  readonly make: string;
  readonly model: string;
} {
  const cleaned = title.trim().replace(/\s+/g, " ");
  const match = /^(\d{4})\s+(.+)$/.exec(cleaned);
  if (!match?.[1] || !match[2]) {
    return { year: "", make: "", model: cleaned };
  }
  const year = match[1];
  const rest = match[2].trim();
  const makeMatch = matchCanonicalMakePrefix(rest);
  if (makeMatch) {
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

function extractPartsLink(articleHtml: string): {
  readonly href: string | null;
  readonly year: string;
  readonly make: string;
  readonly model: string;
} {
  const match =
    /\bhref\s*=\s*["'](\/yard-inventory\/find-parts\/[^"']+)["']/i.exec(
      articleHtml,
    );
  if (!match?.[1]) {
    return { href: null, year: "", make: "", model: "" };
  }
  const href = decodeHtmlEntities(match[1]);
  const parsed = URL.parse(href, "https://www.pyp.com");
  if (!parsed) {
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
) {
  if (!cardUrl) return;
  const parsed = URL.parse(cardUrl, "https://www.pyp.com");
  const match = parsed
    ? /^\/yard-inventory\/([^/]+)\//.exec(parsed.pathname)
    : null;
  if (!match?.[1]) return;
  if (
    normalizeSlugForCompare(match[1]) !== normalizeSlugForCompare(expectedSlug)
  ) {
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
  const anchorTags = html.match(/<a\b[^>]*\bdata-next-page\b[^>]*>/gi) ?? [];
  if (anchorTags.length === 0) return false;
  const anchor = anchorTags[0];
  const hrefMatch = anchor
    ? /\bhref\s*=\s*["']([^"']+)["']/i.exec(anchor)
    : null;
  if (!hrefMatch?.[1]) {
    throw new Error(
      `PYP store ${storeCode} page ${pageNumber} included data-next-page without an href`,
    );
  }
  const href = decodeHtmlEntities(hrefMatch[1]);
  const parsed = URL.parse(href, "https://www.pyp.com");
  const slugMatch = parsed
    ? /^\/yard-inventory\/([^/?#]+)$/.exec(parsed.pathname)
    : null;
  const nextPageRaw = parsed?.searchParams.get("page");
  const nextPage =
    nextPageRaw && /^\d+$/.test(nextPageRaw) ? Number(nextPageRaw) : null;
  if (
    !slugMatch?.[1] ||
    normalizeSlugForCompare(slugMatch[1]) !==
      normalizeSlugForCompare(expectedSlug) ||
    nextPage !== pageNumber + 1
  ) {
    throw new Error(
      `PYP store ${storeCode} page ${pageNumber} data-next-page href "${href}" does not match expected next page ${pageNumber + 1} for "${expectedSlug}"`,
    );
  }
  return true;
}

const EMPTY_INVENTORY_RE =
  /<div\b[^>]*class\s*=\s*["'][^"']*yard-vehicle-inventory__status[^"']*["'][^>]*>[\s\S]*?No vehicle inventory available for this location/i;

export function parsePypInventoryPageHtml(
  html: string,
  options: {
    readonly storeCode: string;
    readonly slug: string;
    readonly pageNumber: number; // 1-based
  },
): PypInventoryPage {
  const { storeCode, slug, pageNumber } = options;
  if (!/\bid\s*=\s*["']yard-vehicle-results["']/i.test(html)) {
    throw new Error(
      `PYP store ${storeCode} page ${pageNumber} HTML omitted #yard-vehicle-results container`,
    );
  }

  const hasNextPage = parseNextPageLink(html, slug, pageNumber, storeCode);
  const articlePattern =
    /<article\b[^>]*class\s*=\s*["'][^"']*\bvehicle-card\b[^"']*["'][^>]*>[\s\S]*?<\/article>/gi;
  const vehicles: PypVehicleCard[] = [];

  for (const match of html.matchAll(articlePattern)) {
    const articleHtml = match[0];
    const dataMatch = /\bdata-vehicle\s*=\s*"([^"]+)"/i.exec(articleHtml);
    if (!dataMatch?.[1]) {
      throw new Error(
        `PYP store ${storeCode} page ${pageNumber} vehicle card omitted data-vehicle payload`,
      );
    }
    const rawJson = decodeHtmlEntities(dataMatch[1]);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawJson);
    } catch (cause) {
      throw new Error(
        `PYP store ${storeCode} page ${pageNumber} vehicle card contained invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    const card = decodePypCardData(parsedJson);
    assertCardMatchesSlug(card.url, slug, storeCode, pageNumber);

    const parts = extractPartsLink(articleHtml);
    const fallback = parsePypVehicleTitle(card.title);
    const year = parts.year || fallback.year;
    const make = parts.make || fallback.make;
    const model = parts.model || fallback.model;

    vehicles.push({
      yardCode: storeCode,
      title: card.title.trim(),
      year,
      make,
      model,
      color: card.color.trim(),
      stockNumber: card.stockNumber.trim(),
      section: card.section.trim(),
      row: card.row.trim(),
      space: card.space.trim(),
      vin: card.vin.trim(),
      availableDate: card.availableDate.trim(),
      images: card.images,
      url: card.url.trim(),
      partsHref: parts.href,
    });
  }

  if (vehicles.length === 0) {
    const emptyLocation =
      pageNumber === 1 && !hasNextPage && EMPTY_INVENTORY_RE.test(html);
    if (!emptyLocation) {
      throw new Error(
        `PYP store ${storeCode} page ${pageNumber} returned zero vehicle cards without an empty-location status`,
      );
    }
    return {
      storeCode,
      slug,
      pageNumber,
      vehicles,
      hasNextPage: false,
      emptyLocation: true,
    };
  }

  return {
    storeCode,
    slug,
    pageNumber,
    vehicles,
    hasNextPage,
    emptyLocation: false,
  };
}
