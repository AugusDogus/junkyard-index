import * as Engine from "../engine/public.ts";
import {
  assertCompleteHtmlDocument,
  htmlAttribute,
  plainHtmlText,
} from "../platforms/html-scrape.ts";

const ORIGIN = "https://importapart.com";
const CATALOG_URL = `${ORIGIN}/blogs/part-outs`;
const CODE = "hazelwood";

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "Importapart",
  operator: "Importapart",
  address: "7373 Hazelwood Ave",
  city: "Hazelwood",
  state: "MO",
  stateName: "Missouri",
  postalCode: "63042",
  lat: 38.77462,
  lng: -90.34407,
  websiteUrl: CATALOG_URL,
  phone: "314-502-3104",
  email: null,
  service: Engine.YardService.resolve("importapart", CODE),
  initialMinimumCount: 1,
};

const YardIdentitySchema = Engine.Schema.Struct({
  "@type": Engine.Schema.Literal("AutoPartsStore"),
  name: Engine.Schema.Literal("Importapart"),
  telephone: Engine.Schema.Literal("+1-314-502-3104"),
  address: Engine.Schema.Struct({
    streetAddress: Engine.Schema.Literal("7373 Hazelwood Ave"),
    addressLocality: Engine.Schema.Literal("Hazelwood"),
    addressRegion: Engine.Schema.Literal("MO"),
    postalCode: Engine.Schema.Literal("63042"),
  }),
});

const isYardIdentity = Engine.Schema.is(YardIdentitySchema);

const MAKE_PATTERN =
  /\b(Mercedes[ -]Benz|Land Rover|Alfa Romeo|Aston Martin|Acura|AMC|Audi|BMW|Buick|Cadillac|Chevrolet|Chrysler|Dodge|Fiat|Ford|Genesis|Geo|GMC|Honda|Hummer|Hyundai|Infiniti|Isuzu|Jaguar|Jeep|Kia|Lexus|Lincoln|Maserati|Mazda|Mercury|Mini|Mitsubishi|Nissan|Oldsmobile|Plymouth|Pontiac|Porsche|Ram|Saab|Saturn|Scion|Subaru|Suzuki|Tesla|Toyota|Volkswagen|Volvo)\b/iu;

const ENTITY_OVERRIDES = { hellip: "..." } as const;

const strictText = (raw: string) =>
  plainHtmlText(raw, { strict: true, overrides: ENTITY_OVERRIDES });

export interface ImportapartRow {
  readonly url: string;
  readonly postTitle: string;
  readonly title: string;
  readonly header: string;
  readonly vin: string;
  readonly stock: string;
}

type ImportapartState = {
  readonly expectedLastPage: number | null;
  readonly titlesByUrl: Readonly<Record<string, string>>;
};

const catalogUrl = (page: number) => (page === 1 ? CATALOG_URL : `${CATALOG_URL}?page=${page}`);

const hasClassSuffix = (tag: string, suffix: string) =>
  htmlAttribute(tag, "class")
    ?.split(/\s+/u)
    .some((tok) => tok.endsWith(suffix)) ?? false;

function titleKey(raw: string): string {
  return raw
    .replace(/\s*-?\s*part\s*out\s*$/iu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

function isDonorUrl(raw: string): boolean {
  const url = URL.parse(raw);

  return (
    url !== null &&
    url.origin === ORIGIN &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^\/blogs\/part-outs\/[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(url.pathname)
  );
}

function verifyYardJsonLd(raw: string): void {
  const scripts = [
    ...raw
      .replace(/<!--[\s\S]*?-->/gu, "")
      .matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/giu),
  ];

  let matches = 0;

  for (const script of scripts) {
    try {
      const value: unknown = JSON.parse(script[1] ?? "null");

      if (isYardIdentity(value)) matches += 1;
    } catch {
      // Ignore unrelated non-JSON-LD script blocks.
    }
  }

  if (matches !== 1) {
    throw new Error("Importapart native physical-yard JSON-LD identity changed or is missing.");
  }
}

function parseCatalog(raw: string, page: number) {
  const clean = assertCompleteHtmlDocument(raw, `Importapart catalog page ${page}`);
  verifyYardJsonLd(raw);

  const plain = clean
    .replace(/<[^>]*>/gu, " ")
    .replace(/&#0*39;|&apos;|&rsquo;/giu, "'")
    .replace(/\s+/gu, " ");

  if (
    !plain.includes("CURRENT INVENTORY") ||
    !plain.includes("Browse the vehicles we're currently parting out.")
  ) {
    throw new Error("Importapart current donor inventory scope changed.");
  }

  const cards = [...clean.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu)].filter((m) =>
    hasClassSuffix(m[1] ?? "", "__card"),
  );

  const openings = [...clean.matchAll(/<a\b[^>]*>/giu)].filter(([tag]) =>
    hasClassSuffix(tag, "__card"),
  );

  if (cards.length === 0 || cards.length !== openings.length || cards.length > 100) {
    throw new Error("Importapart donor cards are empty or incomplete.");
  }

  const posts = cards.map((card) => {
    if (/<a\b/iu.test(card[2] ?? "")) throw new Error("Nested Importapart donor anchor.");
    const href = htmlAttribute(card[1] ?? "", "href");
    const url = href !== null ? URL.parse(strictText(href), ORIGIN) : null;
    const headings = [...(card[2] ?? "").matchAll(/(<h2\b[^>]*>)([\s\S]*?)<\/h2>/giu)];

    if (headings.length !== 1 || !hasClassSuffix(headings[0]?.[1] ?? "", "__card-title")) {
      throw new Error("Importapart donor card title changed.");
    }

    const postUrl = url?.href ?? "";
    const title = strictText(headings[0]?.[2] ?? "");

    if (!isDonorUrl(postUrl) || title.length === 0) {
      throw new Error("Importapart donor card URL or title is invalid.");
    }

    return { url: postUrl, title };
  });

  const donorAnchors = [...clean.matchAll(/<a\b[^>]*>/giu)].filter(([tag]) => {
    const href = htmlAttribute(tag, "href");
    const url = href !== null ? URL.parse(strictText(href), ORIGIN) : null;

    return url?.origin === ORIGIN && url.pathname.startsWith("/blogs/part-outs/");
  });

  if (
    donorAnchors.length !== posts.length ||
    new Set(posts.map((p) => p.url)).size !== posts.length
  ) {
    throw new Error("Importapart donor links are duplicated or outside the card contract.");
  }

  const paginations = [...clean.matchAll(/(<div\b[^>]*>)([\s\S]*?)<\/div>/giu)].filter((m) =>
    hasClassSuffix(m[1] ?? "", "__pagination"),
  );

  const pagination = paginations[0]?.[2];

  if (paginations.length !== 1 || pagination === undefined || /<div\b/iu.test(pagination)) {
    throw new Error("Importapart native pagination is missing or changed.");
  }

  const current = [...pagination.matchAll(/(<span\b[^>]*>)([\s\S]*?)<\/span>/giu)].filter((m) =>
    hasClassSuffix(m[1] ?? "", "partouts-pagination-current"),
  );

  if (current.length !== 1 || strictText(current[0]?.[2] ?? "") !== String(page)) {
    throw new Error("Importapart ignored the requested catalog page.");
  }

  let lastPage = page;
  const next: number[] = [];

  for (const link of pagination.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu)) {
    const href = htmlAttribute(link[1] ?? "", "href");
    const url = href !== null ? URL.parse(strictText(href), ORIGIN) : null;
    const rawPage = url?.searchParams.get("page");

    const target =
      rawPage !== null && rawPage !== undefined && /^[1-9]\d{0,3}$/u.test(rawPage)
        ? Number(rawPage)
        : Number.NaN;

    const label = strictText(link[2] ?? "");

    if (
      url === null ||
      url.origin !== ORIGIN ||
      url.pathname !== "/blogs/part-outs" ||
      url.username ||
      url.password ||
      url.hash ||
      [...url.searchParams.keys()].length !== 1 ||
      !Number.isSafeInteger(target) ||
      target > 1000 ||
      ![String(target), "\u2192", "\u2190"].includes(label) ||
      (label === "\u2190" && target !== page - 1)
    ) {
      throw new Error("Importapart pagination target is unverified.");
    }

    lastPage = Math.max(lastPage, target);

    if (label === "\u2192") next.push(target);
  }

  if (
    page > lastPage ||
    (page < lastPage && (posts.length !== 12 || next.length !== 1 || next[0] !== page + 1)) ||
    (page === lastPage && (posts.length > 12 || next.length !== 0))
  ) {
    throw new Error(
      "Importapart pagination has a gap, capacity mismatch, or missing terminal proof.",
    );
  }

  return { page, lastPage, posts };
}

function parseDetail(raw: string, url: string, postTitle: string): ImportapartRow {
  const clean = assertCompleteHtmlDocument(raw, `Importapart detail ${url}`);
  verifyYardJsonLd(raw);
  const titles = [...clean.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/giu)];
  const title = strictText(titles[0]?.[1] ?? "");

  if (titles.length !== 1 || titleKey(title) !== titleKey(postTitle)) {
    throw new Error("Importapart donor title no longer matches its enumerated native post.");
  }

  const contents = [
    ...clean.matchAll(
      /(<div\b[^>]*>)\s*<rte-formatter\b[^>]*>([\s\S]*?)<\/rte-formatter>\s*<\/div>/giu,
    ),
  ].filter((m) => hasClassSuffix(m[1] ?? "", "blog-post-content"));

  const content = contents[0]?.[2];

  if (contents.length !== 1 || content === undefined || /<rte-formatter\b/iu.test(content)) {
    throw new Error("Importapart donor description is incomplete.");
  }

  const nativeText = content.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ");

  if (
    !/7373 Hazelwood Ave(?:nue|\.)?\s*,?\s*Hazelwood,? (?:Missouri|MO) 63042/iu.test(nativeText)
  ) {
    throw new Error("Importapart donor does not establish physical salvage-yard ownership.");
  }

  const first = /^\s*<p\b[^>]*>([\s\S]*?)<\/p>/iu.exec(content)?.[1];

  if (first === undefined || /<p\b/iu.test(first)) {
    throw new Error("Importapart donor header paragraph is missing.");
  }

  const header = strictText(first.split(/<br\s*\/?\s*>/iu)[0] ?? "");
  const second = /^\s*<p\b[^>]*>[\s\S]*?<\/p>\s*<p\b[^>]*>([\s\S]*?)<\/p>/iu.exec(content)?.[1];

  const secondHeader =
    second !== undefined && /^\s*VIN\s*:/iu.test(second.replace(/<[^>]*>/gu, " ")) ? second : "";

  const metadata = `${first}<br>${secondHeader}`;

  const tokens = metadata.split(/<br\s*\/?\s*>/iu).flatMap((segment) => {
    const line = segment.replace(/<[^>]*>/gu, " ").trim();

    const labelled = [...line.matchAll(/\bVIN\s*:\s*([^\s<>]+)/giu)].map((m) =>
      strictText(m[1] ?? ""),
    );

    return labelled.length > 0 ? labelled : /^[A-HJ-NPR-Z0-9]{17}$/iu.test(line) ? [line] : [];
  });

  if (tokens.length > 1) {
    throw new Error("Importapart donor header publishes multiple VIN identities.");
  }

  let stock = "";

  try {
    const stockLine = metadata
      .split(/<br\s*\/?\s*>/iu)
      .find((segment) => /^\s*Stock\s*#/iu.test(segment.replace(/<[^>]*>/gu, " ")));

    const scalar =
      stockLine === undefined
        ? ""
        : (/^Stock\s*#\s*:?\s*(.*)$/iu.exec(strictText(stockLine))?.[1] ?? "");

    stock = /^[A-Z0-9][A-Z0-9-]{1,39}$/iu.test(scalar) ? scalar : "";
  } catch {
    // Optional stock number remains empty on undecodable metadata.
  }

  return { url, postTitle, title, header, vin: tokens[0] ?? "", stock };
}

const isMissing = (value: string) =>
  !/[A-Z0-9]/iu.test(value) ||
  /^(?:other|unknown|none|null|na|0+)$/u.test(value.toLowerCase().replace(/[\s/_.-]+/gu, ""));

function modelFamily(raw: string, make: string): string {
  const tokens = raw
    .split(/\s+/u)
    .map((tok) => tok.replace(/[^A-Z0-9]/giu, "").toLowerCase())
    .filter((tok) => tok.length > 0 && !(make === "BMW" && /^[efg]\d{2}$/u.test(tok)));

  const first = tokens[0] ?? "";

  return first === "grand" || first === "land" || first === "town"
    ? tokens.slice(0, 2).join(" ")
    : first;
}

export const IMPORTAPART_SOURCE: Engine.SourceDefinition<ImportapartRow, ImportapartState> = {
  source: "importapart",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "shopify-blog",
    transport: "http",
    limits: {
      spacingMs: { value: 1_600, reason: "Importapart 1.6s serial request spacing." },
    },
  },
  start: () => ({
    pages: [
      {
        key: "importapart:page:1",
        kind: "directory",
        url: CATALOG_URL,
        expectedMime: "text/html",
        followRedirects: false,
        yardCode: CODE,
      },
    ],
    initialState: { expectedLastPage: null, titlesByUrl: {} },
  }),
  read(page, body, { state }) {
    if (page.key.startsWith("importapart:page:")) {
      const pageNum = Number(page.key.slice("importapart:page:".length));
      const parsed = parseCatalog(body.body, pageNum);

      if (state.expectedLastPage !== null && parsed.lastPage !== state.expectedLastPage) {
        throw new Error(
          `Importapart lastPage changed mid-crawl (${state.expectedLastPage} -> ${parsed.lastPage}).`,
        );
      }

      const titlesByUrl = { ...state.titlesByUrl };
      const next: Engine.PageRequest[] = [];

      if (pageNum < parsed.lastPage) {
        next.push({
          key: `importapart:page:${pageNum + 1}`,
          kind: "directory",
          url: catalogUrl(pageNum + 1),
          expectedMime: "text/html",
          followRedirects: false,
          yardCode: CODE,
        });
      }

      for (const post of parsed.posts) {
        if (Object.hasOwn(titlesByUrl, post.url)) {
          throw new Error(`Importapart repeated donor URL across pages: ${post.url}.`);
        }

        titlesByUrl[post.url] = post.title;
        next.push({
          key: `importapart:detail:${post.url}`,
          kind: "detail",
          url: post.url,
          expectedMime: "text/html",
          followRedirects: false,
          yardCode: CODE,
        });
      }

      return { next, state: { expectedLastPage: parsed.lastPage, titlesByUrl } };
    }

    const postTitle = state.titlesByUrl[page.url];

    if (postTitle === undefined) {
      throw new Error(`Missing Importapart post title for ${page.url}.`);
    }

    const row = parseDetail(body.body, page.url, postTitle);

    return {
      cars: [{ yardCode: CODE, identityKey: page.url, row }],
    };
  },
  toVehicle(row, yard) {
    const yearText = /^(\d{4})\b/u.exec(row.title)?.[1] ?? "";
    const year = Number(yearText);
    const vin = Engine.inventoryVin(row.vin, yearText);
    const specificHeaderYear = /^(\d{4})\b/u.exec(row.header)?.[1];
    const range = /^(\d{2})-(\d{2})\b/u.exec(row.header);
    const firstYr = Number(range?.[1]);
    const lastYr = Number(range?.[2]);
    const shortYr = year % 100;

    const rangeHeader =
      range !== null &&
      (firstYr <= lastYr
        ? shortYr >= firstYr && shortYr <= lastYr
        : shortYr >= firstYr || shortYr <= lastYr);

    const makeMatch = MAKE_PATTERN.exec(row.header);
    const make = makeMatch !== null ? Engine.normalizeCanonicalMake(makeMatch[1] ?? "") : "";

    const model =
      makeMatch !== null
        ? row.header
            .slice(makeMatch.index + makeMatch[0].length)
            .replace(/\s*-?\s*part\s*out\s*$/iu, "")
            .trim()
        : "";

    const titleMakeMatch = MAKE_PATTERN.exec(row.title);
    const titleMake = titleMakeMatch?.[1];

    const titleModel =
      titleMakeMatch !== null
        ? row.title.slice(titleMakeMatch.index + titleMakeMatch[0].length)
        : row.title.replace(/^\d{4}\s+/u, "");

    if (
      vin === null ||
      yearText.length === 0 ||
      year < 1886 ||
      year > 2100 ||
      titleKey(row.title) !== titleKey(row.postTitle) ||
      (specificHeaderYear === undefined && !rangeHeader) ||
      (specificHeaderYear !== undefined && specificHeaderYear !== yearText) ||
      make.length === 0 ||
      isMissing(make) ||
      isMissing(model) ||
      modelFamily(titleModel, make) !== modelFamily(model, make) ||
      (titleMake !== undefined && Engine.normalizeCanonicalMake(titleMake) !== make)
    ) {
      return Engine.VehicleResult.rejected("Incomplete Importapart donor.", vin ?? undefined);
    }

    const stock = row.stock.trim();

    return Engine.VehicleResult.accepted({
      source: "importapart",
      vin,
      year,
      make,
      model,
      stockNumber: /^[A-Z0-9][A-Z0-9-]{1,39}$/iu.test(stock) && !isMissing(stock) ? stock : null,
      color: null,
      imageUrl: null,
      availableDate: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat ?? 0,
      lng: yard.lng ?? YARD.lng ?? 0,
      section: null,
      row: null,
      space: null,
      detailsUrl: row.url,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
