import * as Engine from "../engine/public.ts";
import {
  balancedElements,
  carriedDonorObservation,
  catalogModelMatches,
  decodeHtmlText,
  hasHtmlClass,
  htmlAttribute,
  indexPriorDonorsByUrl,
  matchCarriedDonor,
  omitPendingEntry,
  priorRawModel,
  requireCompleteHtml,
  stripRawText,
  type CarriedDonorRow,
} from "../platforms/browser-incremental.ts";

const ORIGIN = "https://citymotorsparts.com";
const CATALOG_URL = `${ORIGIN}/used-car-parts/cars/`;
const CODE = "river-grove";
const REFRESH_CYCLE_DAYS = 6;

const CITYMOTORS_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["nbsp", " "],
  ["quot", '"'],
  ["apos", "'"],
  ["lt", "<"],
  ["gt", ">"],
  ["rsquo", "'"],
  ["lsquo", "'"],
  ["rdquo", '"'],
  ["ldquo", '"'],
  ["ndash", "-"],
  ["mdash", "-"],
  ["hellip", "..."],
]);

const AutoPartsTypeSchema = Engine.Schema.Struct({
  "@type": Engine.Schema.Literal("AutoPartsStore"),
});

const isAutoPartsType = Engine.Schema.is(AutoPartsTypeSchema);

const OwnerSchema = Engine.Schema.Struct({
  "@type": Engine.Schema.Literal("AutoPartsStore"),
  name: Engine.Schema.Literal("City Motors Parts"),
  url: Engine.Schema.Literal("https://citymotorsparts.com/"),
  telephone: Engine.Schema.Literal("+1-708-395-5602"),
  address: Engine.Schema.Struct({
    streetAddress: Engine.Schema.Literal("2150 West St"),
    addressLocality: Engine.Schema.Literal("River Grove"),
    addressRegion: Engine.Schema.Literal("IL"),
    postalCode: Engine.Schema.Literal("60171"),
  }),
  geo: Engine.Schema.Struct({
    latitude: Engine.Schema.Literal("41.9274"),
    longitude: Engine.Schema.Literal("-87.8398"),
  }),
});

const isOwnerLd = Engine.Schema.is(OwnerSchema);

interface CitymotorsCard {
  readonly url: string;
  readonly title: string;
  readonly imageUrl: string | null;
}

interface CitymotorsParsedDetail {
  readonly kind: "detail";
  readonly post: CitymotorsCard;
  readonly availability: "available" | "sold";
  readonly heading: string;
  readonly fields: readonly (readonly [string, string])[];
}

export type CitymotorsRow = CarriedDonorRow | CitymotorsParsedDetail;

type CitymotorsState = {
  readonly lastPage: number | null;
  readonly seenSlugs: readonly string[];
  readonly pending: Readonly<Record<string, readonly [string, string | null]>>;
};

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "City Motors Chicago",
  operator: "City Motors Parts",
  address: "2150 West St",
  city: "River Grove",
  state: "IL",
  stateName: "Illinois",
  postalCode: "60171",
  lat: 41.9274,
  lng: -87.8398,
  websiteUrl: CATALOG_URL,
  phone: "708-395-5602",
  email: null,
  service: Engine.YardService.resolve("citymotors", CODE),
  initialMinimumCount: 57,
};

const text = (raw: string) =>
  decodeHtmlText(raw, { strictEntities: true, entityMap: CITYMOTORS_ENTITIES });

const normKey = (raw: string) => raw.toLowerCase().replace(/[^a-z0-9]/gu, "");

const isMissingValue = (raw: string) =>
  !/[a-z0-9]/iu.test(raw) || /^(?:unknown|other|none|null|not specified|n\/?a)$/iu.test(raw);

function catalogPageNumber(raw: string): number | null {
  if (raw === CATALOG_URL) return 1;

  const match =
    /^https:\/\/citymotorsparts\.com\/used-car-parts\/cars\/\?page-number=([1-9]\d?)$/u.exec(raw);

  const num = Number(match?.[1]);

  return match !== null && num >= 2 && num <= 32 ? num : null;
}

function isDonorUrl(raw: string): boolean {
  return /^https:\/\/citymotorsparts\.com\/cars\/[a-z0-9]+(?:-[a-z0-9]+)*\/$/u.test(raw);
}

function donorSlug(url: string): string {
  return url.slice(ORIGIN.length);
}

function validImage(raw: string | null): string | null {
  return raw !== null &&
    /^https:\/\/citymotorsparts\.com\/wp-content\/uploads\/[a-zA-Z0-9_./-]+\.(?:jpe?g|png|webp)$/iu.test(
      raw,
    ) &&
    !raw.includes("/../")
    ? raw
    : null;
}

function pageReq(kind: "directory" | "detail", url: string, key: string): Engine.PageRequest {
  return {
    key,
    kind,
    url,
    expectedMime: "text/html",
    followRedirects: false,
    extraHeaders: { Referer: `${ORIGIN}/` },
    retryableStatuses: [500, 502, 503, 504],
    deferrableStatuses: [403, 500, 502, 503, 504],
    yardCode: CODE,
  };
}

function verifyDocumentAndOwner(raw: string):
  | { readonly ok: true; readonly html: string }
  | {
      readonly ok: false;
      readonly detail: string;
    } {
  const clean = stripRawText(raw);
  requireCompleteHtml(clean, "City Motors");

  let owners = 0;

  for (const match of raw.matchAll(/(<script\b[^>]*>)([\s\S]*?)<\/script\s*>/giu)) {
    if (htmlAttribute(match[1] ?? "", "type") !== "application/ld+json") continue;

    let value: unknown;

    try {
      value = JSON.parse(match[2] ?? "");
    } catch {
      throw new Error("City Motors JSON-LD script is malformed.");
    }

    if (isAutoPartsType(value)) {
      if (!isOwnerLd(value)) {
        return { ok: false, detail: "City Motors AutoPartsStore JSON-LD ownership changed." };
      }

      owners += 1;
    }
  }

  if (
    owners !== 1 ||
    !/City Motors Chicago\s+2150 West St\s+River Grove IL 60171/u.test(text(clean))
  ) {
    return { ok: false, detail: "City Motors native physical ownership or address changed." };
  }

  return { ok: true, html: clean };
}

function optionalCardImage(card: string): string | null {
  const images = new Set<string>();

  for (const [tag] of card.matchAll(/<img\b[^>]*>/giu)) {
    try {
      const raw = htmlAttribute(tag, "data-full-src");

      if (raw === null) continue;
      const image = validImage(raw);

      if (image === null) return null;
      images.add(image);
    } catch {
      return null;
    }
  }

  return images.size === 1 ? ([...images][0] ?? null) : null;
}

function parseCatalog(html: string, url: string) {
  const page = catalogPageNumber(url);

  if (page === null) throw new Error(`Unpublished City Motors catalog URL "${url}".`);

  const headings = [...html.matchAll(/(<h1\b[^>]*>)([\s\S]*?)<\/h1>/giu)].filter(([, tag]) =>
    hasHtmlClass(tag ?? "", "slider-title"),
  );

  if (headings.length !== 1 || text(headings[0]?.[2] ?? "") !== "Cars") {
    throw new Error("City Motors Cars catalog scope changed.");
  }

  const posts: CitymotorsCard[] = balancedElements(
    html,
    "div",
    (tag) => hasHtmlClass(tag, "product-item"),
    { disallowNestedMatch: true },
  ).map(({ full }) => {
    const titles = [...full.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu)].filter(([, tag]) =>
      hasHtmlClass(tag ?? "", "product-item-title"),
    );

    if (titles.length !== 1) {
      throw new Error("City Motors card needs one complete donor title.");
    }

    const destination = text(htmlAttribute(titles[0]?.[1] ?? "", "href") ?? "");

    const aliases = [...full.matchAll(/<a\b[^>]*>/giu)].map(([anchor]) =>
      text(htmlAttribute(anchor, "href") ?? ""),
    );

    if (aliases.some((alias) => alias !== destination) || !isDonorUrl(destination)) {
      throw new Error("City Motors card donor destination is invalid or contradictory.");
    }

    const title = text(titles[0]?.[2] ?? "");

    if (title.length === 0 || title.length > 500) {
      throw new Error("City Motors card donor title is empty or oversized.");
    }

    return { url: destination, title, imageUrl: optionalCardImage(full) };
  });

  if (posts.length === 0 || posts.length > 32) {
    throw new Error(`City Motors catalog page ${page} returned ${posts.length} cards.`);
  }

  if (new Set(posts.map((p) => p.url)).size !== posts.length) {
    throw new Error("City Motors catalog page repeats a donor destination.");
  }

  const navigations = [...html.matchAll(/(<nav\b[^>]*>)([\s\S]*?)<\/nav>/giu)].filter(([, tag]) =>
    hasHtmlClass(tag ?? "", "pagination"),
  );

  const navigation = navigations[0]?.[2];

  if (navigations.length !== 1 || navigation === undefined) {
    throw new Error("City Motors catalog pagination is missing.");
  }

  const current = [...navigation.matchAll(/(<span\b[^>]*>)([\s\S]*?)<\/span>/giu)].filter(
    ([, tag]) => htmlAttribute(tag ?? "", "aria-current") === "page",
  );

  if (current.length !== 1 || text(current[0]?.[2] ?? "") !== String(page)) {
    throw new Error("City Motors ignored the requested catalog page.");
  }

  let lastPage = page;
  const nextLinks: string[] = [];

  for (const match of navigation.matchAll(/<a\b[^>]*>/giu)) {
    const href = text(htmlAttribute(match[0], "href") ?? "");
    const num = catalogPageNumber(href);

    if (num === null) {
      throw new Error("City Motors pagination contains an unverified destination.");
    }

    lastPage = Math.max(lastPage, num);

    if (hasHtmlClass(match[0], "next")) nextLinks.push(href);
  }

  if (
    (page < lastPage &&
      (nextLinks.length !== 1 ||
        catalogPageNumber(nextLinks[0] ?? "") !== page + 1 ||
        posts.length !== 32)) ||
    (page === lastPage && nextLinks.length !== 0)
  ) {
    throw new Error("City Motors pagination is incomplete or lacks terminal proof.");
  }

  return { page, lastPage, nextUrl: nextLinks[0] ?? null, posts };
}

function parsePrimaryAvailability(primary: string): "available" | "sold" {
  const paragraphs: string[] = [];
  let depth = 0;
  let start: number | null = null;

  for (const match of primary.matchAll(/<\/?(div|p)\b[^>]*>/giu)) {
    const closing = match[0].startsWith("</");
    const index = match.index ?? 0;

    if (match[1]?.toLowerCase() === "div") {
      depth += closing ? -1 : 1;
    } else if (depth === 1) {
      if (!closing) {
        if (start !== null) throw new Error("City Motors primary status paragraph is malformed.");
        start = index + match[0].length;
      } else {
        if (start === null) throw new Error("City Motors primary status paragraph is malformed.");
        paragraphs.push(text(primary.slice(start, index)));
        start = null;
      }
    }
  }

  if (start !== null) throw new Error("City Motors primary status paragraph is incomplete.");

  let sold = false;

  for (const status of paragraphs) {
    if (status === "Available") continue;

    if (/^(?:sold|unavailable|out of stock)$/iu.test(status)) {
      sold = true;
      continue;
    }

    throw new Error("City Motors donor active own-yard status changed.");
  }

  return sold ? "sold" : "available";
}

function activeOwnYardProse(description: string): boolean {
  return (
    /arrived at our warehouse near Chicago/iu.test(description) &&
    /we are dismantling/iu.test(description) &&
    /removed and quality-checked in-house/iu.test(description) &&
    /Local pickup in River Grove, IL/iu.test(description) &&
    !/vehicle has been crushed|vehicle is no longer available|not our vehicle|sold whole|foreign supplier/iu.test(
      description,
    )
  );
}

function parseDetail(html: string, post: CitymotorsCard): CitymotorsParsedDetail {
  const canonicals = [...html.matchAll(/<link\b[^>]*>/giu)].filter(
    ([tag]) => htmlAttribute(tag, "rel") === "canonical",
  );

  if (canonicals.length !== 1 || htmlAttribute(canonicals[0]?.[0] ?? "", "href") !== post.url) {
    throw new Error("City Motors donor canonical contradicts its published destination.");
  }

  const headings = [...html.matchAll(/(<h1\b[^>]*>)([\s\S]*?)<\/h1>/giu)].filter(([, tag]) =>
    hasHtmlClass(tag ?? "", "product-page-title"),
  );

  const primary = balancedElements(
    html,
    "div",
    (tag) => hasHtmlClass(tag, "right-product-description"),
    { disallowNestedMatch: true },
  );

  const descriptions = balancedElements(
    html,
    "div",
    (tag) => hasHtmlClass(tag, "product-description-block"),
    { disallowNestedMatch: true },
  );

  if (headings.length !== 1 || primary.length !== 1 || descriptions.length !== 1) {
    throw new Error("City Motors primary donor regions are missing or incomplete.");
  }

  const primaryFull = primary[0]?.full ?? "";

  const heading = text(
    (headings[0]?.[2] ?? "").replace(
      /<span\b[^>]*class=["']product-sku["'][^>]*>[\s\S]*?<\/span>/giu,
      "",
    ),
  );

  const tables = [...primaryFull.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/giu)];

  if (tables.length !== 1 || /<table\b/iu.test(tables[0]?.[1] ?? "")) {
    throw new Error("City Motors primary field table changed.");
  }

  const table = tables[0]?.[1] ?? "";
  const rows = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/giu)];

  if (rows.length !== [...table.matchAll(/<tr\b/giu)].length) {
    throw new Error("City Motors primary field table is truncated.");
  }

  const fields: (readonly [string, string])[] = rows.map((row) => {
    const cells = [...(row[1] ?? "").matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/giu)];

    if (cells.length !== 2) throw new Error("City Motors primary field row is malformed.");

    return [text(cells[0]?.[1] ?? "").replace(/:$/u, ""), text(cells[1]?.[1] ?? "")];
  });

  const availability = parsePrimaryAvailability(primaryFull);
  const description = text(descriptions[0]?.full ?? "");

  if (availability === "available" && !activeOwnYardProse(description)) {
    throw new Error("City Motors donor active own-yard scope changed.");
  }

  return { kind: "detail", post, availability, heading, fields };
}

function compatibleTitle(title: string, year: number, make: string, model: string): boolean {
  const makes = [make];

  if (["mercedesbenz", "mbenz"].includes(normKey(make))) {
    makes.push("Mercedes", "Mercedes-Benz", "MB");
  }

  if (normKey(make) === "ferrary") makes.push("Ferrari");

  const models = [model];

  if (normKey(make) === "bmw" && normKey(model) === "m8comp") models.push("M8 COMPETITION");

  if (normKey(make) === "bmw" && ["330i", "x740i"].includes(normKey(model))) {
    models.push(`${model} xDrive`);
  }

  if (normKey(make) === "audi" && normKey(model) === "a6") models.push(`${model} S-Line`);

  if (["mercedesbenz", "mbenz"].includes(normKey(make)) && normKey(model) === "glc63s") {
    models.push(`${model} AMG`);
  }

  return (
    makes.some((brand) =>
      models.some((display) => normKey(title) === normKey(`${year} ${brand} ${display}`)),
    ) ||
    (["chevrolette", "chevrolet"].includes(normKey(make)) &&
      normKey(model) === "corvette" &&
      normKey(title) === normKey(`${year} ${model}`))
  );
}

function stripMatchedMake(afterYear: string, candidateMakes: readonly string[]): string | null {
  const prefixes = new Set<string>();

  for (const mk of candidateMakes) {
    const trimmed = mk.trim();

    if (trimmed.length > 0) prefixes.add(trimmed);

    const k = normKey(trimmed);

    if (k === "mercedesbenz" || k === "mbenz") {
      prefixes.add("Mercedes-Benz");
      prefixes.add("Mercedes-AMG");
      prefixes.add("Mercedes-Maybach");
      prefixes.add("Mercedes");
      prefixes.add("M-Benz");
      prefixes.add("MB");
    }

    if (k === "ferrary") prefixes.add("Ferrari");
  }

  const ordered = [...prefixes].sort((a, b) => b.length - a.length);
  const lower = afterYear.toLowerCase();

  for (const prefix of ordered) {
    const pLower = prefix.toLowerCase();

    if (lower.startsWith(`${pLower} `)) {
      return afterYear.slice(prefix.length + 1).trim();
    }
  }

  return null;
}

function carriedTitleMatches(title: string, prior: Engine.CensusVehicle): boolean {
  const candidateMakes = [prior.make];

  if (prior.sourceMake !== null && prior.sourceMake !== undefined && prior.sourceMake.length > 0) {
    candidateMakes.push(prior.sourceMake);
  }

  const priorModel = priorRawModel(prior);

  if (candidateMakes.some((mk) => compatibleTitle(title, prior.year, mk, priorModel))) {
    return true;
  }

  const yearMatch = /^(\d{4})\s+(.+)$/u.exec(title.trim());

  if (yearMatch === null || yearMatch[1] !== String(prior.year)) return false;

  const afterYear = (yearMatch[2] ?? "").trim();
  const cardModel = stripMatchedMake(afterYear, candidateMakes);

  return cardModel !== null && catalogModelMatches(cardModel, priorModel);
}

function fieldValues(
  fields: readonly (readonly [string, string])[],
  name: string,
): readonly string[] {
  return [...new Set(fields.flatMap(([label, value]) => (label === name ? [value] : [])))];
}

function scalarField(fields: readonly (readonly [string, string])[], name: string): string | null {
  const list = fieldValues(fields, name);

  return list.length === 1 && list[0] !== undefined && !isMissingValue(list[0]) ? list[0] : null;
}

export const CITYMOTORS_SOURCE: Engine.SourceDefinition<CitymotorsRow, CitymotorsState> = {
  source: "citymotors",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "citymotors",
    transport: "proxy",
    limits: {
      requestTimeoutMs: {
        value: 45_000,
        reason: "City Motors LiteSpeed uncached pages take 14-28s TTFB; 45s matches legacy budget.",
      },
      maxBodyBytes: {
        value: 2 * 1024 * 1024,
        reason: "City Motors caps individual HTML documents at 2 MiB.",
      },
      spacingMs: {
        value: 1_600,
        reason: "City Motors enforces a 1.6s spacing gap between GETs.",
      },
      maxPagesPerChunk: {
        value: 3,
        reason: "City Motors slow uncached pages fit 3x45s GETs inside the 180s chunk budget.",
      },
    },
  },
  start: () => ({
    pages: [pageReq("directory", CATALOG_URL, "citymotors:catalog:1")],
    initialState: { lastPage: null, seenSlugs: [], pending: {} },
  }),
  read(page, body, { state, priorRun }) {
    const verified = verifyDocumentAndOwner(body.body);

    if (!verified.ok) {
      return {
        yardGuardFailure: {
          yardCode: CODE,
          reason: "owner-or-config-changed",
          detail: verified.detail,
        },
      };
    }

    if (page.kind === "directory") {
      const parsed = parseCatalog(verified.html, page.url);

      if (state.lastPage !== null && parsed.lastPage !== state.lastPage) {
        throw new Error(
          `City Motors pagination lastPage changed from ${state.lastPage} to ${parsed.lastPage}.`,
        );
      }

      const seenSet = new Set(state.seenSlugs);
      const nextSlugs = [...state.seenSlugs];
      const priorByUrl = indexPriorDonorsByUrl(priorRun, CODE);
      const cars: Engine.RawRowObservation<CitymotorsRow>[] = [];
      const next: Engine.PageRequest[] = [];
      const pending = { ...state.pending };

      if (parsed.nextUrl !== null) {
        next.push(pageReq("directory", parsed.nextUrl, `citymotors:catalog:${parsed.page + 1}`));
      }

      for (const post of parsed.posts) {
        const slug = donorSlug(post.url);

        if (seenSet.has(slug)) {
          throw new Error(`City Motors catalog repeated donor "${post.url}" across pages.`);
        }

        seenSet.add(slug);
        nextSlugs.push(slug);

        const carried = matchCarriedDonor({
          priorByUrl,
          detailsUrl: post.url,
          fetchedAtMs: body.fetchedAt,
          refreshCycleDays: REFRESH_CYCLE_DAYS,
          matchesCatalog: (prior) => carriedTitleMatches(post.title, prior),
          withCatalogFields: (prior) => ({ ...prior, imageUrl: post.imageUrl }),
        });

        if (carried !== null) {
          cars.push(carriedDonorObservation(CODE, carried));
        } else {
          pending[post.url] = [post.title, post.imageUrl];
          next.push(pageReq("detail", post.url, `citymotors:detail:${slug}`));
        }
      }

      return {
        cars,
        next,
        state: {
          lastPage: parsed.lastPage,
          seenSlugs: parsed.nextUrl === null ? [] : nextSlugs,
          pending,
        },
      };
    }

    const meta = state.pending[page.url];

    if (meta === undefined) {
      throw new Error(`City Motors detail page "${page.url}" has no pending catalog metadata.`);
    }

    const detail = parseDetail(verified.html, {
      url: page.url,
      title: meta[0],
      imageUrl: meta[1],
    });

    return {
      cars: [{ yardCode: CODE, identityKey: page.url, row: detail }],
      state: { ...state, pending: omitPendingEntry(state.pending, page.url) },
    };
  },
  toVehicle(row, yard) {
    if (row.kind === "carried") {
      return Engine.VehicleResult.accepted({
        ...row.vehicle,
        source: "citymotors",
        locationCode: yard.code,
        locationName: yard.name,
        locationCity: yard.city,
        state: yard.stateName,
        stateAbbr: yard.state,
        lat: yard.lat ?? YARD.lat ?? 41.9274,
        lng: yard.lng ?? YARD.lng ?? -87.8398,
      });
    }

    if (row.availability === "sold") {
      return Engine.VehicleResult.rejected("City Motors donor marked Sold.");
    }

    const headingYear = /^(\d{4})\b/u.exec(row.heading)?.[1] ?? "";

    const vins = [
      ...new Set(
        fieldValues(row.fields, "VIN").flatMap((raw) => {
          const v = Engine.inventoryVin(raw, headingYear);

          return v !== null ? [v] : [];
        }),
      ),
    ];

    const rawYear = scalarField(row.fields, "Year");
    const yearText = /^(\d{4})(?:\s|$)/u.exec(rawYear ?? "")?.[1] ?? "";
    const year = Number(yearText);
    const make = scalarField(row.fields, "Manufacturer");
    const model = scalarField(row.fields, "Model");
    const rawVin = scalarField(row.fields, "VIN");
    const identity = vins[0];

    if (
      make === null ||
      model === null ||
      rawVin === null ||
      identity === undefined ||
      vins.length !== 1 ||
      Engine.inventoryVin(rawVin, yearText) !== identity ||
      yearText.length === 0 ||
      year < 1886 ||
      year > 2100 ||
      (rawYear !== yearText && normKey(rawYear ?? "") !== normKey(row.heading)) ||
      normKey(row.heading) !== normKey(row.post.title) ||
      !compatibleTitle(row.heading, year, make, model)
    ) {
      return Engine.VehicleResult.rejected(
        "Incomplete or inconsistent City Motors donor identity.",
        vins.length === 1 ? identity : undefined,
        {
          partialVin: rawVin,
          year: Number.isInteger(year) && year > 0 ? year : null,
          make,
          model,
        },
      );
    }

    return Engine.VehicleResult.accepted({
      source: "citymotors",
      vin: identity,
      year,
      make,
      model,
      sourceMake: make,
      sourceModel: model,
      color: scalarField(row.fields, "Exterior color"),
      imageUrl: row.post.imageUrl,
      stockNumber: null,
      availableDate: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat ?? 41.9274,
      lng: yard.lng ?? YARD.lng ?? -87.8398,
      detailsUrl: row.post.url,
      partsUrl: null,
      pricesUrl: null,
      section: null,
      row: null,
      space: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
