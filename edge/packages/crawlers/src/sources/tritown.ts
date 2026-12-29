import {
  Schema,
  VehicleResult,
  documentedOverride,
  inventoryVin,
  normalizeCanonicalMake,
  type PageRequest,
  type SourceDefinition,
} from "../engine/public.ts";
import {
  assertCompleteWpHtml,
  buildWpYard,
  stripWpRawText,
  validateWpPhotoUrl,
  wpHtmlAttribute,
  wpText,
} from "../platforms/wp-html.ts";

const ORIGIN = "https://tritownautosalvage.com";
const CATALOG_URL = `${ORIGIN}/cars/`;
const PAGE_SIZE = 5;
const MAX_PAGES = 2_000;

const TRITOWN_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["raquo", "\u00bb"],
  ["hellip", "..."],
]);

const MAKE_ALIASES = new Map<string, string>([
  ["Chevy", "Chevrolet"],
  ["VW", "Volkswagen"],
  ["Mercedes", "Mercedes-Benz"],
]);

const YARD = buildWpYard({
  source: "tritown",
  code: "mount-joy",
  name: "Tri Town Auto Salvage",
  operator: "Tri Town Auto Salvage",
  address: "865 Milton Grove Rd",
  city: "Mount Joy",
  state: "PA",
  postalCode: "17552",
  phone: "717-409-5279",
  email: null,
  lat: 40.12761,
  lng: -76.49085,
  websiteUrl: CATALOG_URL,
  initialMinimumCount: 156,
});

const WpcmConfigSchema = Schema.Struct({
  ajax_url_get_vehicles: Schema.Literal(`${ORIGIN}/?wpcm-ajax=get_vehicle_results`),
});

const WpcmResponseSchema = Schema.Struct({
  listings: Schema.String,
  pagination: Schema.NonEmptyString,
});

const decodeWpcmConfig = Schema.decodeUnknownSync(Schema.fromJsonString(WpcmConfigSchema));
const decodeWpcmResponse = Schema.decodeUnknownSync(Schema.fromJsonString(WpcmResponseSchema));

const tText = (raw: string) => wpText(raw, { strict: true, allowedNamed: TRITOWN_ENTITIES });

const tAttr = (tag: string, name: string): string | null => {
  const raw = wpHtmlAttribute(tag, name);

  return raw === null ? null : tText(raw);
};

const hasClass = (tag: string, name: string): boolean =>
  (tAttr(tag, "class") ?? "").split(/\s+/u).includes(name);

type TritownState = {
  readonly nonce: string;
  readonly makes: readonly string[];
  readonly lastPage: number | null;
  readonly seenSlugs: readonly string[];
  readonly seenVins: readonly string[];
};

export interface TritownRow {
  readonly title: string;
  readonly vin: string;
  readonly description: string;
  readonly donorUrl: string;
  readonly imageUrl: string | null;
  readonly nativeMakes: readonly string[];
}

function pageUrl(page: number, nonce: string): string {
  return `${ORIGIN}/?${new URLSearchParams({
    "wpcm-ajax": "get_vehicle_results",
    nonce,
    page: String(page),
    sort: "power_kw-asc",
  }).toString()}`;
}

function pageRequest(page: number, nonce: string): PageRequest {
  return {
    key: `tritown:page:${page}`,
    kind: "listing",
    url: pageUrl(page, nonce),
    expectedMime: "application/json",
    followRedirects: false,
    yardCode: YARD.code,
  };
}

interface TritownContext {
  readonly nonce: string;
  readonly makes: readonly string[];
}

function parseContext(raw: string): TritownContext {
  const html = assertCompleteWpHtml(raw, "TriTown inventory");
  const body = tText(html);

  if (
    !body.includes("865 Milton Grove Rd") ||
    !body.includes("Mount Joy, PA 17552") ||
    !body.replace(/\D/gu, "").includes("7174095279") ||
    !body.includes(
      "The list below represents the most up to date inventory at our location in Mount Joy.",
    )
  ) {
    throw new Error("TriTown physical ownership or current active inventory statement changed.");
  }

  const configMatches = [...raw.matchAll(/\bvar\s+wpcm\s*=\s*(\{[^;\n]*\})\s*;/gu)];
  const configBody = configMatches[0]?.[1];

  if (configMatches.length !== 1 || configBody === undefined) {
    throw new Error("TriTown native listing endpoint is missing or ambiguous.");
  }

  decodeWpcmConfig(configBody);

  const nonces = [...html.matchAll(/<input\b[^>]*>/giu)].filter(
    ([tag]) => tAttr(tag, "id") === "wpcm-listings-nonce",
  );

  const nonce = tAttr(nonces[0]?.[0] ?? "", "value");

  if (nonces.length !== 1 || nonce === null || !/^[a-f0-9]{10}$/u.test(nonce)) {
    throw new Error("TriTown native listing nonce is missing or invalid.");
  }

  const selectors = [...html.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/giu)];
  const makeSelectors = selectors.filter((m) => tAttr(m[1] ?? "", "name") === "make");
  const makeHtml = makeSelectors[0]?.[2];

  const makes = [...(makeHtml ?? "").matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/giu)].flatMap(
    (m) => (tAttr(m[1] ?? "", "value") !== "0" ? [tText(m[2] ?? "")] : []),
  );

  const sort = selectors.filter((m) => tAttr(m[1] ?? "", "id") === "wpcm-sort");
  const sortOptions = [...(sort[0]?.[2] ?? "").matchAll(/<option\b[^>]*>/giu)];

  if (
    makeSelectors.length !== 1 ||
    makes.length < 1 ||
    makes.length > 100 ||
    new Set(makes).size !== makes.length ||
    makes.some((m) => m.length === 0 || m.length > 100) ||
    sort.length !== 1 ||
    !sortOptions.some(([tag]) => tAttr(tag, "value") === "power_kw-asc")
  ) {
    throw new Error("TriTown native make directory or complete-catalog sort changed.");
  }

  return { nonce, makes };
}

function parseResultsPage(raw: string, requestedPage: number, nativeMakes: readonly string[]) {
  const response = decodeWpcmResponse(raw);
  const pagination = stripWpRawText(response.pagination);

  const current = [...pagination.matchAll(/<span\b([^>]*)>([\s\S]*?)<\/span>/giu)].filter((m) =>
    hasClass(m[1] ?? "", "current"),
  );

  const anchors = [...pagination.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/giu)];

  const numbered = anchors.flatMap((m) => {
    const p = tAttr(m[1] ?? "", "data-page");

    return p !== null && /^\d+$/u.test(p) ? [Number(p)] : [];
  });

  const lastPage = Math.max(requestedPage, ...numbered);
  const next = anchors.filter((m) => hasClass(m[1] ?? "", "next"));
  const prev = anchors.filter((m) => hasClass(m[1] ?? "", "prev"));

  if (
    current.length !== 1 ||
    tText(current[0]?.[2] ?? "") !== String(requestedPage) ||
    !Number.isSafeInteger(requestedPage) ||
    requestedPage < 1 ||
    lastPage > MAX_PAGES ||
    numbered.some((n) => n < 1 || n === requestedPage) ||
    next.length !== (requestedPage < lastPage ? 1 : 0) ||
    (next.length === 1 && tAttr(next[0]?.[1] ?? "", "data-page") !== "next") ||
    prev.length !== (requestedPage > 1 ? 1 : 0) ||
    (prev.length === 1 && tAttr(prev[0]?.[1] ?? "", "data-page") !== "prev")
  ) {
    throw new Error("TriTown pagination ignored requested page or changed terminal contract.");
  }

  const html = stripWpRawText(response.listings);

  const starts = [...html.matchAll(/<li\b[^>]*>/giu)].filter(([tag]) =>
    hasClass(tag, "wpcm-listings-item"),
  );

  if (starts.length === 0 || html.slice(0, starts[0]?.index ?? 0).trim().length > 0) {
    throw new Error("TriTown listing response has no complete donor cards.");
  }

  const rows: TritownRow[] = starts.map((start, index) => {
    const block = html.slice((start.index ?? 0) + start[0].length, starts[index + 1]?.index).trim();

    if (!/<\/a>\s*<\/li>$/iu.test(block)) {
      throw new Error("TriTown donor card is truncated.");
    }

    const headings = [...block.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/giu)];
    const links = [...block.matchAll(/<a\b[^>]*>/giu)];
    const donorHref = tAttr(links[0]?.[0] ?? "", "href");
    const url = donorHref !== null ? URL.parse(donorHref) : null;

    if (
      headings.length !== 1 ||
      links.length !== 1 ||
      url === null ||
      url.origin !== ORIGIN ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.search.length > 0 ||
      url.hash.length > 0 ||
      !/^\/vehicle\/[a-z0-9_-]+\/$/u.test(url.pathname)
    ) {
      throw new Error("TriTown donor identity or physical-owner destination changed.");
    }

    const descriptions = [...block.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/giu)];

    if (descriptions.length > 1) throw new Error("TriTown donor description is ambiguous.");
    const description = tText(descriptions[0]?.[1] ?? "");

    if (/\b(?:sold|crushed|crush|hold|unavailable|removed|pending)\b/iu.test(description)) {
      throw new Error("TriTown current catalog contains an unavailable or held donor.");
    }

    const identities = [...description.matchAll(/\bvin\s*#?\s*([a-z0-9]+)/giu)];

    const imageUrl =
      [...block.matchAll(/<img\b[^>]*>/giu)].flatMap(([tag]) => {
        if (!hasClass(tag, "wpcm-listings-item-image")) return [];

        const photo = validateWpPhotoUrl(
          tAttr(tag, "data-src") ?? tAttr(tag, "src"),
          ["tritownautosalvage.com"],
          /^\/wp-content\/uploads\/\d{4}\/\d{2}\/[^/]+\.(?:jpe?g|png|webp)$/iu,
          { rejectPlaceholders: true },
        );

        return photo !== null ? [photo] : [];
      })[0] ?? null;

    return {
      title: tText(headings[0]?.[1] ?? ""),
      description,
      vin: identities.length === 1 ? (identities[0]?.[1] ?? "") : "",
      donorUrl: url.href,
      imageUrl,
      nativeMakes,
    };
  });

  if (rows.length > PAGE_SIZE || (requestedPage < lastPage && rows.length !== PAGE_SIZE)) {
    throw new Error("TriTown pagination returned a short or oversized non-terminal page.");
  }

  return { rows, lastPage };
}

export const TRITOWN_SOURCE: SourceDefinition<TritownRow, TritownState> = {
  source: "tritown",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "wp-car-manager",
    transport: "http",
    limits: {
      spacingMs: documentedOverride(1_600, "TriTown legacy 1.6s serial request gap."),
      notReadMaxRatio: documentedOverride(0.1, "Preserve legacy 10% maximum rejection ratio."),
    },
  },
  start: () => ({
    pages: [
      {
        key: "tritown:directory",
        kind: "owner-guard",
        url: CATALOG_URL,
        expectedMime: "text/html",
        followRedirects: false,
        yardCode: YARD.code,
      },
    ],
    initialState: { nonce: "", makes: [], lastPage: null, seenSlugs: [], seenVins: [] },
  }),
  read(page, body, ctx) {
    if (page.kind === "owner-guard") {
      const { nonce, makes } = parseContext(body.body);

      return {
        next: [pageRequest(1, nonce)],
        state: { nonce, makes, lastPage: null, seenSlugs: [], seenVins: [] },
      };
    }

    const pageNum = Number(page.key.split(":").at(-1) ?? "0");
    const parsed = parseResultsPage(body.body, pageNum, ctx.state.makes);

    if (ctx.state.lastPage !== null && parsed.lastPage !== ctx.state.lastPage) {
      throw new Error(
        `TriTown total pages changed mid-crawl from ${ctx.state.lastPage} to ${parsed.lastPage}.`,
      );
    }

    const seenSlugs = new Set<string>(ctx.state.seenSlugs);
    const seenVins = new Set<string>(ctx.state.seenVins);
    const vehiclePrefix = `${ORIGIN}/vehicle/`;

    for (const row of parsed.rows) {
      const slug = row.donorUrl.startsWith(vehiclePrefix)
        ? row.donorUrl.slice(vehiclePrefix.length, -1)
        : row.donorUrl;

      if (seenSlugs.has(slug)) {
        throw new Error(`TriTown page ${pageNum} repeated donor listing ${row.donorUrl}.`);
      }

      seenSlugs.add(slug);

      const yearStr = /^(\d{4})\s+/u.exec(row.title)?.[1] ?? "";
      const validVin = inventoryVin(row.vin, yearStr);

      if (validVin !== null) {
        if (seenVins.has(validVin)) {
          throw new Error(`TriTown page ${pageNum} reused VIN ${validVin} across listings.`);
        }

        seenVins.add(validVin);
      }
    }

    const cars = parsed.rows.map((row) => ({
      yardCode: YARD.code,
      identityKey: row.donorUrl,
      row,
    }));

    return {
      cars,
      next: pageNum < parsed.lastPage ? [pageRequest(pageNum + 1, ctx.state.nonce)] : undefined,
      state: {
        ...ctx.state,
        lastPage: parsed.lastPage,
        seenSlugs: [...seenSlugs],
        seenVins: [...seenVins],
      },
    };
  },
  toVehicle(row, yard) {
    const titleMatch = /^(\d{4})\s+(.+)$/u.exec(row.title);
    const yearStr = titleMatch?.[1] ?? "";
    const remainder = titleMatch?.[2] ?? "";
    const vin = inventoryVin(row.vin, yearStr);

    const prefix = [...row.nativeMakes, ...MAKE_ALIASES.keys()]
      .sort((a, b) => b.length - a.length)
      .find((m) => remainder.startsWith(`${m} `));

    const nativeMake = prefix !== undefined ? (MAKE_ALIASES.get(prefix) ?? prefix) : "";
    const make = normalizeCanonicalMake(nativeMake);
    const model = prefix !== undefined ? remainder.slice(prefix.length).trim() : "";
    const year = /^\d{4}$/u.test(yearStr) ? Number(yearStr) : null;

    if (
      vin === null ||
      year === null ||
      year < 1886 ||
      year > 2100 ||
      nativeMake.length === 0 ||
      !row.nativeMakes.includes(nativeMake) ||
      /^(?:other|unknown)$/iu.test(make) ||
      model.length === 0 ||
      /^(?:other|unknown|n\/?a)$/iu.test(model) ||
      !/^https:\/\/tritownautosalvage\.com\/vehicle\/[a-z0-9-]+\/$/u.test(row.donorUrl)
    ) {
      return VehicleResult.rejected(
        vin === null ? "Invalid or missing VIN." : "Invalid YMM or trashed donor URL.",
        vin ?? undefined,
        {
          partialVin: row.vin || null,
          year,
          make: make || null,
          model: model || null,
        },
      );
    }

    const rowLabel = /^Row\s+(.+?)\s+Vin\b/iu.exec(row.description)?.[1]?.trim() ?? null;

    return VehicleResult.accepted({
      source: "tritown",
      vin,
      year,
      make,
      model,
      color: null,
      stockNumber: null,
      imageUrl: row.imageUrl,
      availableDate: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat ?? 0,
      lng: yard.lng ?? YARD.lng ?? 0,
      section: null,
      row: rowLabel,
      space: null,
      detailsUrl: row.donorUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
