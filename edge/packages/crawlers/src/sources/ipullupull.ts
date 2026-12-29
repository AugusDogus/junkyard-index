import * as Engine from "../engine/public.ts";
import {
  parseCsvObjects,
  parseIsoTimestampDateOnly,
  parseValidVehicleYear,
} from "../platforms/csv-inventory.ts";
import {
  assertCompleteHtmlDocument,
  decodeHtmlEntities,
  extractSingleBalancedElement,
  hasClassToken,
  htmlAttribute,
} from "../platforms/html-scrape.ts";

const ORIGIN = "https://ipullupull.com";
const DIRECTORY_URL = `${ORIGIN}/locations/`;
const INVENTORY_URL = `${ORIGIN}/inventory-pricing/`;
const EXPORT_URL = `${INVENTORY_URL}?ipull_export=1&slug=inventory-pricing&type=inventory&format=csv`;
const UPLOADS_PREFIX = `${ORIGIN}/wp-content/uploads/`;
const MEDIA_PAGE_SIZE = 96;
const MAX_RECORDS = 20_000;

const CSV_REQUIRED = [
  "Stock Number",
  "Status",
  "Yard Date",
  "Yard City",
  "Year",
  "Make",
  "Model",
  "Vehicle Row",
  "Color",
  "Vin",
  "Transmission",
  "Engine",
] as const;

const YardJsonLdSchema = Engine.Schema.Struct({
  "@type": Engine.Schema.Literal("AutoDealer"),
  address: Engine.Schema.Struct({
    streetAddress: Engine.Schema.NonEmptyString,
    addressLocality: Engine.Schema.NonEmptyString,
    postalCode: Engine.Schema.NonEmptyString,
    addressCountry: Engine.Schema.Literal("USA"),
  }),
  telephone: Engine.Schema.optionalKey(Engine.Schema.String),
  geo: Engine.Schema.Struct({
    latitude: Engine.Schema.Finite.check(Engine.Schema.isBetween({ minimum: -90, maximum: 90 })),
    longitude: Engine.Schema.Finite.check(Engine.Schema.isBetween({ minimum: -180, maximum: 180 })),
  }),
});

const GallerySchema = Engine.Schema.Array(Engine.Schema.Struct({ url: Engine.Schema.String }));
const decodeYardJsonLd = Engine.Schema.decodeUnknownSync(YardJsonLdSchema);
const decodeGallery = Engine.Schema.decodeUnknownSync(GallerySchema);

export interface IPullUPullRow {
  readonly stockNumber: string;
  readonly yardDate: string;
  readonly yardCity: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vehicleRow: string;
  readonly color: string;
  readonly vin: string;
  readonly transmission: string;
  readonly engine: string;
  readonly imageUrl: string | null;
}

type IPullUPullState = {
  readonly directoryCities: readonly string[];
  readonly pendingYardCities: readonly string[];
  readonly cityToYardCode: Readonly<Record<string, string>>;
  readonly mediaTotal: number | null;
  readonly mediaByKey: Readonly<Record<string, string>>;
};

function mediaUrl(page: number): string {
  const url = new URL(INVENTORY_URL);
  url.searchParams.set("ipull_inventory_pricing_perpage", String(MEDIA_PAGE_SIZE));
  url.searchParams.set("ipull_inventory_pricing_sort", "stock_number");
  url.searchParams.set("ipull_inventory_pricing_order", "asc");
  url.searchParams.set("ipull_inventory_pricing_page", String(page));

  return url.href;
}

function mediaKey(stock: string, vin: string, city: string): string {
  return `${stock.trim()}\t${vin.trim().toUpperCase()}\t${city.trim().toUpperCase()}`;
}

function directoryLinks(html: string): readonly URL[] {
  const links = new Map<string, URL>();

  for (const match of html.matchAll(/<a\b(?:[^>"']|"[^"]*"|'[^']*')*>/giu)) {
    const url = URL.parse(htmlAttribute(match[0], "href") ?? "", DIRECTORY_URL);

    if (
      url !== null &&
      url.origin === ORIGIN &&
      !url.username &&
      !url.password &&
      /^\/locations\/[a-z]+(?:-[a-z]+)*-[a-z]{2}\/$/u.test(url.pathname)
    ) {
      url.search = "";
      url.hash = "";
      links.set(url.href, url);
    }
  }

  return [...links.values()];
}

function parseDirectory(raw: string): ReadonlyMap<string, string> {
  const clean = assertCompleteHtmlDocument(raw, "iPull-uPull directory");
  const bodies = [...clean.matchAll(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/giu)];
  const body = bodies[0]?.[1];

  if (bodies.length !== 1 || body === undefined) {
    throw new Error("iPull-uPull directory is missing a single <body>.");
  }

  const content = body
    .replace(/<(header|footer)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "")
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav\s*>/giu, "");

  if (/<\/?(?:header|footer|nav)\b/iu.test(content)) {
    throw new Error("iPull-uPull directory has incomplete navigation landmarks.");
  }

  const listing = extractSingleBalancedElement(content, "div", "location-listing section", (tag) =>
    ["section", "breakout", "bg_black"].every((cls) => hasClassToken(tag, cls)),
  ).innerHtml;

  const figures = [
    ...listing.matchAll(/<figure\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/figure\s*>/giu),
  ];

  if (figures.length * 2 !== [...listing.matchAll(/<\/?figure\b/giu)].length) {
    throw new Error("iPull-uPull directory has incomplete location cards.");
  }

  const directory = new Map<string, string>();

  for (const figure of figures) {
    if (!hasClassToken(`<figure${figure[1] ?? ""}>`, "wp-block-image")) {
      throw new Error("iPull-uPull directory location-card markup changed.");
    }

    const links = directoryLinks(figure[2] ?? "");
    const url = links[0];

    const slug =
      url !== undefined ? /^\/locations\/(.+)-[a-z]{2}\/$/u.exec(url.pathname)?.[1] : undefined;

    if (links.length !== 1 || url === undefined || slug === undefined) {
      throw new Error("iPull-uPull directory location card lacks one unambiguous yard link.");
    }

    const city = slug.replaceAll("-", " ").toUpperCase();

    if (directory.has(city)) throw new Error(`iPull-uPull directory has ambiguous city ${city}.`);
    directory.set(city, url.href);
  }

  if (directory.size === 0) throw new Error("iPull-uPull directory returned no location cards.");

  return directory;
}

function parseYardMetadata(html: string, urlHref: string, city: string): Engine.YardDefinition {
  const url = new URL(urlHref);

  for (const script of html.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/giu,
  )) {
    let data: typeof YardJsonLdSchema.Type;

    try {
      data = decodeYardJsonLd(JSON.parse(script[1] ?? ""));
    } catch {
      continue;
    }

    const locality = /^(.+), ([A-Z]{2})$/u.exec(data.address.addressLocality.trim());
    const name = locality?.[1];
    const state = locality?.[2];
    const slug = url.pathname.split("/")[2];

    if (
      name === undefined ||
      state === undefined ||
      slug === undefined ||
      name.toUpperCase() !== city ||
      !slug.endsWith(`-${state.toLowerCase()}`)
    ) {
      continue;
    }

    const code = `IPULLUPULL-${slug.toUpperCase()}`;
    const region = Engine.Region.fromAbbr(state);

    if (region === null) continue;

    return {
      code,
      name: `iPull-uPull - ${name}`,
      operator: "iPull-uPull",
      address: data.address.streetAddress.trim(),
      city: name,
      state: region.abbr,
      stateName: region.name,
      postalCode: data.address.postalCode.trim(),
      lat: data.geo.latitude,
      lng: data.geo.longitude,
      websiteUrl: url.href,
      phone: data.telephone?.trim() || null,
      email: null,
      service: Engine.YardService.resolve("ipullupull", code),
      initialMinimumCount: 1,
    };
  }

  throw new Error(`iPull-uPull yard metadata JSON-LD missing or invalid for ${city}.`);
}

function parseMediaPage(raw: string, expectedPage: number) {
  const clean = assertCompleteHtmlDocument(raw, `iPull-uPull media page ${expectedPage}`);

  const sections = [
    ...clean.matchAll(/<section\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/section\s*>/giu),
  ].filter((m) => htmlAttribute(`<section${m[1] ?? ""}>`, "data-slug") === "inventory-pricing");

  const section = sections[0];

  if (sections.length !== 1 || section === undefined) {
    throw new Error("Expected one inventory media catalog section.");
  }

  const tag = `<section${section[1] ?? ""}>`;
  const content = section[2] ?? "";
  const total = Number(htmlAttribute(tag, "data-total"));

  if (
    Number(htmlAttribute(tag, "data-page")) !== expectedPage ||
    Number(htmlAttribute(tag, "data-per-page")) !== MEDIA_PAGE_SIZE ||
    !Number.isInteger(total) ||
    total < 1 ||
    total > MAX_RECORDS
  ) {
    throw new Error("Invalid media page/total/per-page metadata.");
  }

  const articles = [
    ...content.matchAll(/<article\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/article\s*>/giu),
  ];

  if (
    articles.length !== Math.min(MEDIA_PAGE_SIZE, total - (expectedPage - 1) * MEDIA_PAGE_SIZE) ||
    [...content.matchAll(/<\/?article\b/giu)].length !== articles.length * 2
  ) {
    throw new Error("Missing or truncated media cards.");
  }

  const items: { readonly key: string; readonly compactImage: string }[] = [];

  for (const article of articles) {
    const attrs = `<article${article[1] ?? ""}>`;
    const stock = decodeHtmlEntities(htmlAttribute(attrs, "data-stock") ?? "").trim();
    const galleryAttr = htmlAttribute(attrs, "data-gallery");

    if (stock.length === 0 || galleryAttr === null) {
      throw new Error("Missing media stock/gallery metadata.");
    }

    const specs = new Map<string, string>();

    for (const spec of (article[2] ?? "").matchAll(/<dt>([^<]*)<\/dt>\s*<dd>([^<]*)<\/dd>/giu)) {
      const label = decodeHtmlEntities(spec[1] ?? "");

      if (label !== "VIN" && label !== "Yard City" && label !== "Stock #") continue;

      if (specs.has(label)) throw new Error(`Duplicate media spec ${label}.`);
      specs.set(label, decodeHtmlEntities(spec[2] ?? "").trim());
    }

    if (specs.get("Stock #") !== stock) {
      throw new Error(`Missing or inconsistent media identity for ${stock}.`);
    }

    const vin = specs.get("VIN") ?? "";
    const city = specs.get("Yard City") ?? "";
    const gallery = decodeGallery(JSON.parse(decodeHtmlEntities(galleryAttr)));
    const imageUrl = gallery[0]?.url ?? null;
    let compactImage = "";

    if (imageUrl !== null) {
      const url = URL.parse(imageUrl);
      const originalPrefix = `/wp-content/uploads/ipullupull-catalog/${encodeURIComponent(stock)}/`;

      const validPath =
        url !== null &&
        (/^\/wp-content\/uploads\/ipullupull-optimized\/[\da-f]{2}\/[\da-f]+-(?:large|medium|thumbnail)\.(?:webp|jpg)$/u.test(
          url.pathname,
        ) ||
          (url.pathname.startsWith(originalPrefix) &&
            /^[^/]+\.(?:jpe?g|png|webp)$/iu.test(url.pathname.slice(originalPrefix.length))));

      if (
        url === null ||
        url.origin !== ORIGIN ||
        url.username ||
        url.password ||
        !validPath ||
        url.search ||
        url.hash
      ) {
        throw new Error(`Unrecognized asset image URL for ${stock}.`);
      }

      compactImage = url.href.startsWith(UPLOADS_PREFIX)
        ? url.href.slice(UPLOADS_PREFIX.length)
        : url.href;
    }

    items.push({ key: mediaKey(stock, vin, city), compactImage });
  }

  return { total, items };
}

function isUsableCsvRow(row: Readonly<Record<string, string>>, maxYear: number): boolean {
  const vin = Engine.inventoryVin(row.Vin ?? "", row.Year ?? "");
  const year = parseValidVehicleYear(row.Year ?? "", maxYear);

  return (
    vin !== null &&
    year !== null &&
    (row.Make ?? "").trim().length > 0 &&
    (row.Model ?? "").trim().length > 0
  );
}

function buildDetailsUrl(row: IPullUPullRow): string {
  const url = new URL(INVENTORY_URL);
  const stock = row.stockNumber.trim();

  if (stock.length > 0) url.searchParams.set("ipull_inventory_pricing_search", stock);

  for (const [field, value] of [
    ["yard_city", row.yardCity],
    ["make", row.make],
    ["model", row.model],
  ] as const) {
    if (value.trim().length > 0) {
      url.searchParams.set(`ipull_inventory_pricing_filter[${field}]`, value.trim());
    }
  }

  return url.href;
}

const yardPageReq = (city: string, url: string): Engine.PageRequest => ({
  key: `ipullupull:yard:${city}`,
  kind: "directory",
  url,
  expectedMime: "text/html",
});

const mediaPageReq = (page: number): Engine.PageRequest => ({
  key: `ipullupull:media:${page}`,
  kind: "directory",
  url: mediaUrl(page),
  expectedMime: "text/html",
});

const csvPageReq = (): Engine.PageRequest => ({
  key: "ipullupull:csv",
  kind: "listing",
  url: EXPORT_URL,
  expectedMime: "text/csv",
});

export const IPULLUPULL_SOURCE: Engine.SourceDefinition<IPullUPullRow, IPullUPullState> = {
  source: "ipullupull",
  yards: { kind: "discovered" },
  site: {
    baseUrl: ORIGIN,
    platform: "csv-inventory",
    transport: "http",
    limits: {
      spacingMs: { value: 1_000, reason: "iPull-uPull 1s serial request spacing." },
      maxPagesPerChunk: {
        value: 60,
        reason:
          "iPull-uPull completes directory, 4 yard pages, ~44 media pages, and CSV in one chunk.",
      },
    },
  },
  start: () => ({
    pages: [
      {
        key: "ipullupull:directory",
        kind: "directory",
        url: DIRECTORY_URL,
        expectedMime: "text/html",
      },
    ],
    initialState: {
      directoryCities: [],
      pendingYardCities: [],
      cityToYardCode: {},
      mediaTotal: null,
      mediaByKey: {},
    },
  }),
  read(page, body, { state }) {
    if (page.key === "ipullupull:directory") {
      const directory = parseDirectory(body.body);
      const cities = [...directory.keys()];
      const next = cities.map((city) => yardPageReq(city, directory.get(city) ?? ""));

      return {
        next,
        state: {
          ...state,
          directoryCities: cities,
          pendingYardCities: cities,
        },
      };
    }

    if (page.key.startsWith("ipullupull:yard:")) {
      const city = page.key.slice("ipullupull:yard:".length);
      const yard = parseYardMetadata(body.body, page.url, city);
      const remaining = state.pendingYardCities.filter((c) => c !== city);
      const cityToYardCode = { ...state.cityToYardCode, [city]: yard.code };

      return {
        discoveredYards: [yard],
        next: remaining.length === 0 ? [mediaPageReq(1)] : undefined,
        state: {
          ...state,
          pendingYardCities: remaining,
          cityToYardCode,
        },
      };
    }

    if (page.key.startsWith("ipullupull:media:")) {
      const pageNum = Number(page.key.slice("ipullupull:media:".length));
      const parsed = parseMediaPage(body.body, pageNum);

      if (state.mediaTotal !== null && parsed.total !== state.mediaTotal) {
        throw new Error(
          `iPull-uPull media total changed mid-pagination (${state.mediaTotal} -> ${parsed.total}).`,
        );
      }

      const nextMedia = { ...state.mediaByKey };

      for (const item of parsed.items) {
        if (Object.hasOwn(nextMedia, item.key)) {
          throw new Error(`Repeated iPull-uPull media identity ${item.key}.`);
        }

        nextMedia[item.key] = item.compactImage;
      }

      const hasMore = pageNum * MEDIA_PAGE_SIZE < parsed.total;

      return {
        next: [hasMore ? mediaPageReq(pageNum + 1) : csvPageReq()],
        state: {
          ...state,
          mediaTotal: parsed.total,
          mediaByKey: nextMedia,
        },
      };
    }

    // Final CSV export
    const records = parseCsvObjects(body.body, {
      requiredHeaders: CSV_REQUIRED,
      requireTrailingNewline: true,
      requireUniqueHeaders: true,
      maxRecordChars: 64 * 1024,
      maxRows: MAX_RECORDS,
      minRows: 1,
    });

    if (state.mediaTotal !== null && records.length !== state.mediaTotal) {
      throw new Error(
        `iPull-uPull CSV row count (${records.length}) disagreed with media catalog total (${state.mediaTotal}).`,
      );
    }

    const maxYear = new Date(body.fetchedAt).getUTCFullYear() + 1;
    const directorySet = new Set(state.directoryCities);
    const reportedCities = new Set<string>();

    for (const r of records) {
      if (isUsableCsvRow(r, maxYear)) {
        reportedCities.add((r["Yard City"] ?? "").trim().toUpperCase());
      }
    }

    const missingCities = state.directoryCities.filter((c) => !reportedCities.has(c));

    if (missingCities.length > 0) {
      throw new Error(
        `iPull-uPull export missing usable records for listed yards: ${missingCities.join(", ")}.`,
      );
    }

    const accepted: Readonly<Record<string, string>>[] = [];
    const rejected: Engine.RejectedRowObservation[] = [];

    for (const r of records) {
      const city = (r["Yard City"] ?? "").trim().toUpperCase();
      const yardCode = state.cityToYardCode[city];

      if (!directorySet.has(city) || yardCode === undefined) continue;

      const status = (r.Status ?? "").trim();

      if (/^Sold(?: \(\d+ unsold parts?\))?$/u.test(status)) continue;

      if (status !== "Available") {
        const vin = Engine.inventoryVin(r.Vin ?? "", r.Year ?? "");

        if (vin !== null) {
          rejected.push({ yardCode, vin, reason: `Unknown status ${JSON.stringify(status)}.` });
        }

        continue;
      }

      if ((r["Vehicle Row"] ?? "").trim() === "300") continue;

      if (!isUsableCsvRow(r, maxYear)) {
        const vin = Engine.inventoryVin(r.Vin ?? "", r.Year ?? "");
        rejected.push({
          yardCode,
          vin,
          reason: "Invalid VIN, year, make, or model.",
          context: {
            stockNumber: (r["Stock Number"] ?? "").trim() || null,
            partialVin: (r.Vin ?? "").trim() || null,
          },
        });
        continue;
      }

      accepted.push(r);
    }

    accepted.sort(
      (a, b) =>
        (b["Yard Date"] ?? "").localeCompare(a["Yard Date"] ?? "") ||
        (a["Stock Number"] ?? "").localeCompare(b["Stock Number"] ?? "") ||
        (a["Yard City"] ?? "").localeCompare(b["Yard City"] ?? ""),
    );

    const cars: Engine.RawRowObservation<IPullUPullRow>[] = [];
    const seenVins = new Set<string>();

    for (const r of accepted) {
      const vin = Engine.inventoryVin(r.Vin ?? "", r.Year ?? "");

      if (vin === null || seenVins.has(vin)) continue;
      const city = (r["Yard City"] ?? "").trim().toUpperCase();
      const yardCode = state.cityToYardCode[city];

      if (yardCode === undefined) continue;

      const key = mediaKey(r["Stock Number"] ?? "", r.Vin ?? "", city);
      const compactImg = state.mediaByKey[key];

      if (compactImg === undefined) {
        throw new Error(
          `iPull-uPull media is missing CSV vehicle ${r["Stock Number"] ?? ""} / ${r.Vin ?? ""} / ${city}.`,
        );
      }

      seenVins.add(vin);

      const imageUrl =
        compactImg.length === 0
          ? null
          : compactImg.startsWith("https://")
            ? compactImg
            : `${UPLOADS_PREFIX}${compactImg}`;

      cars.push({
        yardCode,
        identityKey: vin,
        row: {
          stockNumber: r["Stock Number"] ?? "",
          yardDate: r["Yard Date"] ?? "",
          yardCity: r["Yard City"] ?? "",
          year: r.Year ?? "",
          make: r.Make ?? "",
          model: r.Model ?? "",
          vehicleRow: r["Vehicle Row"] ?? "",
          color: r.Color ?? "",
          vin: r.Vin ?? "",
          transmission: r.Transmission ?? "",
          engine: r.Engine ?? "",
          imageUrl,
        },
      });
    }

    return {
      cars,
      rejected,
      state: { ...state, mediaByKey: {} },
    };
  },
  toVehicle(row, yard) {
    const vin = Engine.inventoryVin(row.vin, row.year);
    const year = parseValidVehicleYear(row.year);
    const make = Engine.normalizeCanonicalMake(row.make);
    const model = row.model.trim();

    if (vin === null || year === null || make.length === 0 || model.length === 0) {
      return Engine.VehicleResult.rejected("Invalid VIN or YMM.", vin ?? undefined);
    }

    return Engine.VehicleResult.accepted({
      source: "ipullupull",
      vin,
      year,
      make,
      model,
      color: Engine.normalizeCanonicalColor(row.color),
      stockNumber: row.stockNumber.trim() || null,
      imageUrl: row.imageUrl,
      availableDate: parseIsoTimestampDateOnly(row.yardDate),
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? 0,
      lng: yard.lng ?? 0,
      section: null,
      row: row.vehicleRow.trim() || null,
      space: null,
      detailsUrl: buildDetailsUrl(row),
      partsUrl: null,
      pricesUrl: INVENTORY_URL,
      engine: row.engine.trim() || null,
      trim: null,
      transmission: row.transmission.trim() || null,
    });
  },
};
