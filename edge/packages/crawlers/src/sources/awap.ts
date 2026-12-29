import * as Engine from "../engine/public.ts";
import {
  assertCompleteHtmlDocument,
  decodeHtmlEntities,
  extractBalancedElements,
  extractSingleBalancedElement,
  hasClassToken,
  htmlAttribute,
  plainHtmlText,
} from "../platforms/html-scrape.ts";

const ORIGIN = "https://www.alwholesaleautoparts.com";
const ABOUT_URL = `${ORIGIN}/about/`;
const CATALOG_URL = `${ORIGIN}/cars-at-yard/`;
const CODE = "birmingham";
const PAGE_SIZE = 25;
const MAX_PAGES = 32;

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "Alabama Wholesale Auto Parts",
  operator: "Alabama Wholesale Auto Parts",
  address: "120 Princeton Pkwy",
  city: "Birmingham",
  state: "AL",
  stateName: "Alabama",
  postalCode: "35211",
  lat: 33.502776,
  lng: -86.8482328,
  websiteUrl: `${ORIGIN}/`,
  phone: "205-538-2538",
  email: null,
  service: Engine.YardService.resolve("awap", CODE),
  initialMinimumCount: 1,
};

export interface AwapRow {
  readonly detailsUrl: string;
  readonly title: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vinClaims: readonly string[];
  readonly color: string | null;
  readonly engine: string | null;
  readonly transmission: string | null;
  readonly imageUrl: string | null;
}

type AwapState = {
  readonly expectedTotal: number | null;
};

const strictText = (raw: string) => plainHtmlText(raw, { strict: true });

const strictAttr = (tag: string, key: string): string | null => {
  const raw = htmlAttribute(tag, key);

  return raw === null ? null : decodeHtmlEntities(raw, { strict: true });
};

function catalogPageNum(raw: string): number | null {
  if (raw === CATALOG_URL) return 1;

  const m = /^https:\/\/www\.alwholesaleautoparts\.com\/cars-at-yard\/page\/([1-9]\d*)\/$/u.exec(
    raw,
  );

  const page = Number(m?.[1]);

  return Number.isSafeInteger(page) && page >= 2 && page <= MAX_PAGES ? page : null;
}

function isDonorUrl(raw: string): boolean {
  return (
    /^https:\/\/www\.alwholesaleautoparts\.com\/cars-at-yard\/[a-z0-9-]+\/$/u.test(raw) &&
    catalogPageNum(raw) === null &&
    raw !== CATALOG_URL
  );
}

function awapImageUrl(raw: string | null): string | null {
  if (raw === null || raw.length > 2000) return null;
  const url = URL.parse(raw);

  return url !== null &&
    url.origin === ORIGIN &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^\/wp-content\/uploads\/.+\.(?:jpg|jpeg|png|webp)$/iu.test(url.pathname)
    ? raw
    : null;
}

function verifyDocument(raw: string, expectedUrl: string): string {
  const html = assertCompleteHtmlDocument(raw, `AWAP ${expectedUrl}`);

  const canonicals = [...html.matchAll(/<link\b[^>]*>/giu)].filter(
    ([tag]) => strictAttr(tag, "rel") === "canonical",
  );

  if (canonicals.length !== 1 || strictAttr(canonicals[0]?.[0] ?? "", "href") !== expectedUrl) {
    throw new Error("AWAP canonical destination contradicts requested page.");
  }

  const titles = [...html.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title>/giu)];

  if (
    titles.length !== 1 ||
    !strictText(titles[0]?.[1] ?? "").includes("Alabama Wholesale Auto Parts")
  ) {
    throw new Error("AWAP native business identity changed.");
  }

  return html;
}

function linksByClass(html: string, cls: string) {
  return [...html.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu)].filter((m) =>
    hasClassToken(m[1] ?? "", cls),
  );
}

function queryControl(
  html: string,
  cls: string,
  pathname: string,
  allowedKeys: readonly string[],
): URLSearchParams | null {
  const matches = linksByClass(html, cls);

  if (matches.length === 0) return null;
  const raw = strictAttr(matches[0]?.[1] ?? "", "href");
  const url = raw !== null ? URL.parse(raw) : null;

  if (
    matches.length !== 1 ||
    url === null ||
    url.origin !== ORIGIN ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== pathname ||
    [...url.searchParams.keys()].some((k) => !allowedKeys.includes(k)) ||
    allowedKeys.some((k) => k !== "sku" && url.searchParams.getAll(k).length > 1)
  ) {
    throw new Error(`AWAP native metadata control .${cls} is foreign or ambiguous.`);
  }

  return url.searchParams;
}

function optionalText(raw: string): string | null {
  try {
    return strictText(raw);
  } catch {
    return null;
  }
}

function optionalScalar(values: readonly (string | null)[]): string | null {
  if (
    values.some(
      (v) =>
        v === null ||
        v.length > 500 ||
        [...v].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127),
    )
  ) {
    return null;
  }

  const unique = [
    ...new Set(
      values.flatMap((v) => {
        if (v === null) return [];
        const trimmed = v.trim();

        return trimmed.length > 0 &&
          !/^(?:unknown|other|n\/?a|null|none|not specified|not available|-)$/iu.test(trimmed)
          ? [trimmed]
          : [];
      }),
    ),
  ];

  return unique.length === 1 ? (unique[0] ?? null) : null;
}

function optionalImage(card: string): string | null {
  try {
    const imgs = [
      ...new Set(
        [...card.matchAll(/<img\b[^>]*>/giu)]
          .flatMap(([tag]) => [
            awapImageUrl(strictAttr(tag, "data-src")),
            awapImageUrl(strictAttr(tag, "src")),
          ])
          .filter((u): u is string => u !== null),
      ),
    ];

    return imgs.length === 1 ? (imgs[0] ?? null) : null;
  } catch {
    return null;
  }
}

function parseCard(card: string): AwapRow {
  const titles = linksByClass(card, "awap-cy-card-title");
  const title = strictText(titles[0]?.[2] ?? "");
  const detailsUrl = strictAttr(titles[0]?.[1] ?? "", "href") ?? "";
  const thumbs = linksByClass(card, "awap-cy-thumb");

  if (
    titles.length !== 1 ||
    !isDonorUrl(detailsUrl) ||
    thumbs.some((link) => strictAttr(link[1] ?? "", "href") !== detailsUrl)
  ) {
    throw new Error("AWAP donor destination is missing or contradictory.");
  }

  const statuses = extractBalancedElements(
    card,
    "div",
    (tag) => hasClassToken(tag, "awap-cy-dismantling"),
    { forbidNestedMatch: true },
  );

  if (
    statuses.some(
      (s) =>
        strictText(s.innerHtml)
          .replace(/[–-]/gu, "")
          .trim() !== "Dismantling",
    )
  ) {
    throw new Error("AWAP active own-yard donor status changed.");
  }

  const metadata = queryControl(card, "awap-cy-inquiry", "/request-a-part/", [
    "vin",
    "year",
    "make",
    "model",
    "sku",
  ]);

  const parts = queryControl(card, "awap-cy-view", "/inventory/", ["vin"]);

  const specs = extractBalancedElements(card, "div", (tag) => hasClassToken(tag, "awap-cy-specs"), {
    forbidNestedMatch: true,
  });

  const pairs = specs
    .flatMap((spec) => [
      ...spec.innerHtml.matchAll(/<div\b[^>]*>\s*<b\b[^>]*>([\s\S]*?)<\/b>([\s\S]*?)<\/div>/giu),
    ])
    .map((m): readonly [string | null, string | null] => [
      optionalText(m[1] ?? "")?.replace(/:$/u, "") ?? null,
      optionalText(m[2] ?? ""),
    ]);

  const field = (key: string) => optionalScalar(pairs.filter(([k]) => k === key).map(([, v]) => v));

  return {
    detailsUrl,
    title,
    year: metadata?.get("year")?.trim() ?? "",
    make: metadata?.get("make")?.trim() ?? "",
    model: metadata?.get("model")?.trim() ?? "",
    vinClaims: [metadata?.get("vin"), parts?.get("vin")].filter(
      (v): v is string => v !== null && v !== undefined,
    ),
    color: field("Color"),
    engine: field("Engine"),
    transmission: field("Trans"),
    imageUrl: optionalImage(card),
  };
}

function parseListingPage(raw: string, url: string) {
  const page = catalogPageNum(url);

  if (page === null) throw new Error(`Unpublished AWAP catalog URL ${url}.`);
  const html = verifyDocument(raw, url);

  const scope = extractSingleBalancedElement(
    html,
    "div",
    "awap-cy-wrap",
    (tag) => hasClassToken(tag, "awap-cy-wrap"),
    { forbidNestedMatch: true },
  ).innerHtml;

  const headings = [...scope.matchAll(/(<h1\b[^>]*>)([\s\S]*?)<\/h1>/giu)].filter((m) =>
    hasClassToken(m[1] ?? "", "awap-cy-title"),
  );

  const subtitles = [...scope.matchAll(/(<p\b[^>]*>)([\s\S]*?)<\/p>/giu)].filter((m) =>
    hasClassToken(m[1] ?? "", "awap-cy-subtitle"),
  );

  if (
    headings.length !== 1 ||
    strictText(headings[0]?.[2] ?? "") !== "Cars at Yard \u2013 Available Donor Vehicles" ||
    subtitles.length !== 1 ||
    strictText(subtitles[0]?.[2] ?? "") !==
      "Select a make, narrow by model, or use the filters below to find donor vehicles currently being dismantled."
  ) {
    throw new Error("AWAP available own-yard donor scope changed.");
  }

  const metaHtml = extractSingleBalancedElement(
    scope,
    "div",
    "awap-cy-meta",
    (tag) => hasClassToken(tag, "awap-cy-meta"),
    { forbidNestedMatch: true },
  ).innerHtml;

  const countMatch = /^Showing (\d+) donor vehicles\s*\.$/u.exec(strictText(metaHtml));
  const total = Number(countMatch?.[1]);
  const lastPage = Math.ceil(total / PAGE_SIZE);

  if (!Number.isSafeInteger(total) || total < 1 || lastPage > MAX_PAGES || page > lastPage) {
    throw new Error("AWAP native donor count is missing or out of bounds.");
  }

  const grid = extractSingleBalancedElement(
    scope,
    "div",
    "awap-cy-grid",
    (tag) => hasClassToken(tag, "awap-cy-grid"),
    { forbidNestedMatch: true },
  ).innerHtml;

  const articles = [...grid.matchAll(/(<article\b[^>]*>)([\s\S]*?)<\/article\s*>/giu)];

  if (
    articles.length !== [...grid.matchAll(/<article\b/giu)].length ||
    articles.some((m) => !hasClassToken(m[1] ?? "", "awap-cy-card")) ||
    grid.replace(/<article\b[^>]*>[\s\S]*?<\/article\s*>/giu, "").trim().length > 0
  ) {
    throw new Error("AWAP donor grid is truncated or contains unaccounted cards.");
  }

  const records = articles.map((m) => parseCard(m[2] ?? ""));

  if (records.length !== Math.min(PAGE_SIZE, total - (page - 1) * PAGE_SIZE)) {
    throw new Error("AWAP native page count is short or oversized.");
  }

  const nav = extractSingleBalancedElement(
    scope,
    "div",
    "awap-cy-pagination",
    (tag) => hasClassToken(tag, "awap-cy-pagination"),
    { forbidNestedMatch: true },
  ).innerHtml;

  const current = [...nav.matchAll(/(<span\b[^>]*>)([\s\S]*?)<\/span>/giu)].filter(
    (m) => strictAttr(m[1] ?? "", "aria-current") === "page",
  );

  if (current.length !== 1 || strictText(current[0]?.[2] ?? "") !== String(page)) {
    throw new Error("AWAP ignored the requested native page.");
  }

  const nextLinks: string[] = [];
  const prevLinks: string[] = [];

  for (const a of nav.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu)) {
    const href = strictAttr(a[1] ?? "", "href") ?? "";
    const num = catalogPageNum(href);

    if (num === null || num > lastPage) {
      throw new Error("AWAP pagination contains an unverified destination.");
    }

    if (hasClassToken(a[1] ?? "", "next")) nextLinks.push(href);
    else if (hasClassToken(a[1] ?? "", "prev")) prevLinks.push(href);
    else if (strictText(a[2] ?? "") !== String(num)) {
      throw new Error("AWAP numbered pagination label contradicts destination.");
    }
  }

  if (
    nextLinks.length !== (page < lastPage ? 1 : 0) ||
    (nextLinks.length === 1 && catalogPageNum(nextLinks[0] ?? "") !== page + 1) ||
    prevLinks.length !== (page > 1 ? 1 : 0) ||
    (prevLinks.length === 1 && catalogPageNum(prevLinks[0] ?? "") !== page - 1)
  ) {
    throw new Error("AWAP next/previous pagination or terminal evidence changed.");
  }

  return { page, total, nextUrl: nextLinks[0] ?? null, records };
}

const isMissing = (raw: string) =>
  /^(?:unknown|other|n\/?a|null|none|not specified|not available|-)?$/iu.test(raw.trim());

export const AWAP_SOURCE: Engine.SourceDefinition<AwapRow, AwapState> = {
  source: "awap",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "awap",
    transport: "http",
    limits: {
      spacingMs: { value: 1_600, reason: "AWAP 1.6s serial request spacing." },
      maxBodyBytes: { value: 2 * 1024 * 1024, reason: "AWAP 2 MiB HTML bound." },
    },
  },
  start: () => ({
    pages: [
      {
        key: "awap:about",
        kind: "owner-guard",
        url: ABOUT_URL,
        expectedMime: "text/html",
        followRedirects: false,
        yardCode: CODE,
      },
    ],
    initialState: { expectedTotal: null },
  }),
  read(page, body, { state }) {
    if (page.key === "awap:about") {
      const text = strictText(verifyDocument(body.body, ABOUT_URL));

      if (
        !text.includes("Based in Birmingham, Alabama") ||
        !text.includes("Birmingham, AL 35211") ||
        !text.includes("205-538-2538")
      ) {
        return {
          yardGuardFailure: {
            yardCode: CODE,
            reason: "owner-or-config-changed",
            detail: "AWAP native physical owner city, postal code, or phone changed.",
          },
        };
      }

      return {
        next: [
          {
            key: "awap:page:1",
            kind: "listing",
            url: CATALOG_URL,
            expectedMime: "text/html",
            followRedirects: false,
            yardCode: CODE,
          },
        ],
      };
    }

    const parsed = parseListingPage(body.body, page.url);

    if (state.expectedTotal !== null && parsed.total !== state.expectedTotal) {
      throw new Error(
        `AWAP stated donor total changed mid-crawl (${state.expectedTotal} -> ${parsed.total}).`,
      );
    }

    return {
      cars: parsed.records.map((row) => ({
        yardCode: CODE,
        identityKey: row.detailsUrl,
        row,
      })),
      claimedTotal: parsed.page === 1 ? { scope: "yard", count: parsed.total } : undefined,
      next:
        parsed.nextUrl !== null
          ? [
              {
                key: `awap:page:${parsed.page + 1}`,
                kind: "listing",
                url: parsed.nextUrl,
                expectedMime: "text/html",
                followRedirects: false,
                yardCode: CODE,
              },
            ]
          : undefined,
      state: { expectedTotal: parsed.total },
    };
  },
  toVehicle(row, yard) {
    const claims = new Set(row.vinClaims.map((v) => v.trim().toUpperCase()).filter(Boolean));

    if (claims.size > 1) {
      throw new Error("AWAP same-card native VIN controls contradict.");
    }

    const observedVins = [
      ...new Set(
        row.vinClaims
          .map((raw) => Engine.inventoryVin(raw, row.year))
          .filter((v): v is string => v !== null),
      ),
    ];

    const vin = observedVins[0];
    const make = Engine.normalizeCanonicalMake(row.make);

    const completeYmm =
      /^\d{4}$/u.test(row.year) &&
      Number(row.year) >= 1886 &&
      Number(row.year) <= 2100 &&
      !isMissing(make) &&
      !isMissing(row.make) &&
      !isMissing(row.model);

    if (
      completeYmm &&
      row.title.toUpperCase() !== `${row.year} ${row.make} ${row.model}`.toUpperCase()
    ) {
      throw new Error("AWAP native title contradicts explicit year, make, or model.");
    }

    if (
      !completeYmm ||
      vin === undefined ||
      row.vinClaims.length !== 2 ||
      row.vinClaims.some((raw) => Engine.inventoryVin(raw, row.year) !== vin)
    ) {
      return Engine.VehicleResult.rejected("Incomplete AWAP donor.", vin);
    }

    return Engine.VehicleResult.accepted({
      source: "awap",
      vin,
      year: Number(row.year),
      make,
      model: row.model,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat ?? 0,
      lng: yard.lng ?? YARD.lng ?? 0,
      detailsUrl: row.detailsUrl,
      color: row.color,
      imageUrl: row.imageUrl,
      engine: row.engine,
      transmission: row.transmission,
      stockNumber: null,
      availableDate: null,
      row: null,
      section: null,
      space: null,
      partsUrl: null,
      pricesUrl: null,
      trim: null,
    });
  },
};
