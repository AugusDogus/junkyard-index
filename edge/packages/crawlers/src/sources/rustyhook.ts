import * as Engine from "../engine/public.ts";
import {
  assertCompleteHtmlDocument,
  htmlAttribute,
  plainHtmlText,
} from "../platforms/html-scrape.ts";

const ORIGIN = "http://salvage.rustyhooktowing.com";
const CATALOG_URL = `${ORIGIN}/`;
const CODE = "pittsburgh";
const MAX_PAGES = 32;

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "Rusty Hook Auto Salvage Pittsburgh",
  operator: "Rusty Hook Auto Salvage",
  address: "3015 Mt. Troy Rd.",
  city: "Pittsburgh",
  state: "PA",
  stateName: "Pennsylvania",
  postalCode: "15212",
  lat: 40.47834,
  lng: -79.98681,
  websiteUrl: CATALOG_URL,
  phone: "412-657-9522",
  email: null,
  service: Engine.YardService.resolve("rustyhook", CODE),
  initialMinimumCount: 1,
};

const NATIVE_LABELS = new Set([
  "VIN",
  "Stock Number",
  "Year",
  "Make",
  "Model",
  "Mileage",
  "Engine",
  "Transmission",
  "Transfer Case",
  "Axle Ratio",
  "Body Style",
  "Interior Color",
  "Exterior Color",
  "Car Notes",
]);

export interface RustyhookRow {
  readonly url: string;
  readonly postTitle: string;
  readonly heading: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly imageUrl: string | null;
}

type RustyhookState = {
  readonly expectedLastPage: number | null;
  readonly titlesByUrl: Readonly<Record<string, string>>;
};

function listingPageNumber(raw: string): number | null {
  const url = URL.parse(raw);

  if (url === null || url.origin !== ORIGIN || url.username || url.password || url.hash)
    return null;

  if (url.href === CATALOG_URL) return 1;
  const match = /^\?SPage=(0|[1-9]\d*)$/u.exec(url.search);
  const page = Number(match?.[1]) + 1;

  return url.pathname === "/index.php" && match !== null && page <= MAX_PAGES ? page : null;
}

function isDonorUrl(raw: string): boolean {
  const url = URL.parse(raw);

  return (
    url !== null &&
    url.origin === ORIGIN &&
    !url.username &&
    !url.password &&
    !url.hash &&
    url.pathname === "/index.php" &&
    /^\?E=Detail&ID=(0|[1-9]\d*)$/u.test(url.search)
  );
}

function isBoundImage(raw: string, vin: string): boolean {
  const url = URL.parse(raw);

  return (
    url !== null &&
    url.origin === ORIGIN &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^[A-Z0-9]{5,17}$/iu.test(vin) &&
    url.pathname.startsWith(`/Salvage/${vin}/Images/`) &&
    !/%|(?:^|\/)\.\.(?:\/|$)/u.test(url.pathname) &&
    /\.(?:jpe?g|png|webp)$/iu.test(url.pathname)
  );
}

function parseDocument(raw: string): string {
  const clean = assertCompleteHtmlDocument(raw, "Rusty Hook");
  const text = plainHtmlText(clean);

  if (
    !text.includes("Rusty Hook Auto Salvage in Pittsburgh") ||
    !text.includes("Pittsburgh Yard Loose Parts") ||
    /727 Perry Hwy|access denied|request rejected|bot verification|checking your browser/iu.test(
      text,
    )
  ) {
    throw new Error(
      "Rusty Hook Pittsburgh physical header, catalog scope, or access check failed.",
    );
  }

  return clean;
}

function parseAnchors(html: string, base: string) {
  const openings = [...html.matchAll(/<a\b[^>]*>/giu)];
  const matches = [...html.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a\s*>/giu)];

  if (openings.length !== matches.length) throw new Error("Rusty Hook anchor is incomplete.");

  return matches.map((m) => {
    const tag = m[1] ?? "";
    const body = m[2] ?? "";

    if (/<a\b/iu.test(body)) throw new Error("Rusty Hook nested anchor.");
    const href = htmlAttribute(tag, "href");

    return {
      url: href !== null ? (URL.parse(plainHtmlText(href), base)?.href ?? "") : "",
      text: plainHtmlText(body),
    };
  });
}

function parseCatalogPage(raw: string, url: string) {
  const expectedPage = listingPageNumber(url);

  if (expectedPage === null) throw new Error(`Invalid Rusty Hook catalog URL ${url}.`);
  const clean = parseDocument(raw);
  const allAnchors = parseAnchors(clean, url);
  const headings = [...clean.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3\s*>/giu)].map((m) => m[1] ?? "");

  const posts = headings.flatMap((h) =>
    parseAnchors(h, url)
      .filter((a) => isDonorUrl(a.url))
      .map((a) => ({ url: a.url, title: a.text })),
  );

  const donorAnchors = allAnchors.filter((a) => /[?&]E=Detail(?:&|$)/u.test(a.url));

  if (
    posts.length === 0 ||
    posts.length > 12 ||
    new Set(posts.map((p) => p.url)).size !== posts.length ||
    posts.some((p) => p.title.length === 0) ||
    donorAnchors.some((a) => !isDonorUrl(a.url) || !posts.some((p) => p.url === a.url))
  ) {
    throw new Error("Rusty Hook donor cards are missing, duplicate, or have unbound destinations.");
  }

  const pagination = headings.filter((h) => /^Previous\b/u.test(plainHtmlText(h)));

  // Legitimate single-page catalog: site omits top/bottom pagination headings only when
  // all donors fit on page 1 (< 12 donors, or 12 donors reaching terminal ID=0).
  if (pagination.length === 0) {
    const hasPageLinks = allAnchors.some((a) => /[?&]SPage=/iu.test(a.url));
    const hasIdZero = posts.some((p) => URL.parse(p.url)?.searchParams.get("ID") === "0");

    if (expectedPage !== 1 || hasPageLinks || (posts.length >= 12 && !hasIdZero)) {
      throw new Error("Rusty Hook pagination missing on paginated catalog.");
    }

    const nextUrl: string | null = null;

    return {
      page: 1,
      lastPage: 1,
      nextUrl,
      posts,
    };
  }

  if (pagination.length !== 2) {
    throw new Error(`Rusty Hook expected 0 or 2 pagination bars, found ${pagination.length}.`);
  }

  const dirs = pagination.map((h) => {
    const numbers = plainHtmlText(h)
      .replace(/\b(?:Previous|Next)\b/gu, "")
      .trim()
      .split(/\s+/u)
      .map(Number);

    if (numbers.length === 0 || numbers.some((n, idx) => n !== idx + 1)) {
      throw new Error("Rusty Hook published page numbers are not contiguous.");
    }

    const links = parseAnchors(h, url)
      .filter((a) => /^\d+$/u.test(a.text))
      .map((a) => ({ page: Number(a.text), url: a.url }));

    const current = numbers.filter((n) => !links.some((l) => l.page === n));

    if (current.length !== 1 || current[0] !== expectedPage) {
      throw new Error("Rusty Hook selected native page is ambiguous or disagrees with URL.");
    }

    for (const l of links) {
      if (listingPageNumber(l.url) !== l.page) {
        throw new Error("Rusty Hook pagination link target disagrees with page label.");
      }
    }

    return { page: expectedPage, lastPage: numbers.length, links };
  });

  if (JSON.stringify(dirs[0]) !== JSON.stringify(dirs[1])) {
    throw new Error("Rusty Hook top and bottom pagination controls disagree.");
  }

  const dir = dirs[0];

  if (
    dir === undefined ||
    dir.page > dir.lastPage ||
    (dir.page < dir.lastPage && posts.length !== 12)
  ) {
    throw new Error("Rusty Hook page capacity or terminal page boundary changed.");
  }

  const nextUrl =
    dir.page < dir.lastPage ? (dir.links.find((l) => l.page === dir.page + 1)?.url ?? null) : null;

  if (dir.page < dir.lastPage && nextUrl === null) {
    throw new Error("Rusty Hook missing next catalog page link.");
  }

  return {
    page: dir.page,
    lastPage: dir.lastPage,
    nextUrl,
    posts,
  };
}

function parseDetailPage(raw: string, url: string, postTitle: string): RustyhookRow {
  const clean = parseDocument(raw);

  const headings = [...clean.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2\s*>/giu)].map((m) =>
    plainHtmlText(m[1] ?? ""),
  );

  const heading = headings[0];

  if (headings.length !== 1 || heading !== postTitle) {
    throw new Error("Rusty Hook donor heading conflicts with its listing label.");
  }

  const fields: Record<string, string> = {};

  for (const m of clean.matchAll(
    /<h3\b[^>]*>([\s\S]*?)<\/h3>\s*<\/td>\s*<\/tr>\s*<tr\b[^>]*>\s*<td\b[^>]*>([\s\S]*?)<\/td>/giu,
  )) {
    const label = plainHtmlText(m[1] ?? "");

    if (!NATIVE_LABELS.has(label)) continue;

    if (Object.hasOwn(fields, label) || /<\/?(?:table|tr|td)\b/iu.test(m[2] ?? "")) {
      throw new Error(`Rusty Hook native field duplicated or incomplete: ${label}.`);
    }

    fields[label] = plainHtmlText(m[2] ?? "");
  }

  for (const m of clean.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/giu)) {
    const label = plainHtmlText(m[1] ?? "");

    if (NATIVE_LABELS.has(label) && !Object.hasOwn(fields, label)) {
      throw new Error(`Rusty Hook native field value truncated: ${label}.`);
    }
  }

  const vinRaw = fields.VIN ?? "";

  const images = [
    ...new Set(
      [...clean.matchAll(/<img\b[^>]*>/giu)].flatMap(([tag]) => {
        const src = htmlAttribute(tag, "src");
        const resolved = src !== null ? URL.parse(plainHtmlText(src), url)?.href : undefined;

        return resolved !== undefined && isBoundImage(resolved, vinRaw) ? [resolved] : [];
      }),
    ),
  ];

  return {
    url,
    postTitle,
    heading,
    fields,
    imageUrl: images[0] ?? null,
  };
}

function optionalField(raw: string | undefined): string | null {
  const value = raw?.trim() ?? "";

  return !/[A-Z0-9]/iu.test(value) ||
    /^(?:other|unknown|none|null|na|notavailable)$/u.test(
      value.toLowerCase().replace(/[\s/_.-]+/gu, ""),
    )
    ? null
    : value;
}

export const RUSTYHOOK_SOURCE: Engine.SourceDefinition<RustyhookRow, RustyhookState> = {
  source: "rustyhook",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "rustyhook",
    transport: "http",
    limits: {
      spacingMs: {
        value: 30_000,
        reason: "Rusty Hook origin requires 30-second spacing between requests.",
      },
      maxPagesPerChunk: {
        value: 5,
        reason: "30-second spacing limits Rusty Hook to at most 5 requests per 3-minute chunk.",
      },
    },
  },
  start: () => ({
    pages: [
      {
        key: "rustyhook:catalog:1",
        kind: "directory",
        url: CATALOG_URL,
        expectedMime: "text/html",
        followRedirects: false,
        deferrableStatuses: [403],
        yardCode: CODE,
      },
    ],
    initialState: { expectedLastPage: null, titlesByUrl: {} },
  }),
  read(page, body, { state }) {
    if (page.key.startsWith("rustyhook:catalog:")) {
      const parsed = parseCatalogPage(body.body, page.url);

      if (state.expectedLastPage !== null && parsed.lastPage !== state.expectedLastPage) {
        throw new Error(
          `Rusty Hook lastPage changed mid-crawl (${state.expectedLastPage} -> ${parsed.lastPage}).`,
        );
      }

      const titlesByUrl = { ...state.titlesByUrl };
      const next: Engine.PageRequest[] = [];

      if (parsed.nextUrl !== null) {
        next.push({
          key: `rustyhook:catalog:${parsed.page + 1}`,
          kind: "directory",
          url: parsed.nextUrl,
          expectedMime: "text/html",
          followRedirects: false,
          deferrableStatuses: [403],
          yardCode: CODE,
        });
      }

      for (const post of parsed.posts) {
        if (Object.hasOwn(titlesByUrl, post.url)) {
          throw new Error(`Rusty Hook repeated donor URL across catalog pages: ${post.url}.`);
        }

        titlesByUrl[post.url] = post.title;
        next.push({
          key: `rustyhook:detail:${post.url}`,
          kind: "detail",
          url: post.url,
          expectedMime: "text/html",
          followRedirects: false,
          deferrableStatuses: [403],
          yardCode: CODE,
        });
      }

      return {
        contacts: Engine.pageContacts(CODE, body.body, ["address", "postalCode"]),
        next,
        state: { expectedLastPage: parsed.lastPage, titlesByUrl },
      };
    }

    const postTitle = state.titlesByUrl[page.url];

    if (postTitle === undefined) {
      throw new Error(`Missing Rusty Hook listing title for ${page.url}.`);
    }

    const row = parseDetailPage(body.body, page.url, postTitle);

    return {
      cars: [{ yardCode: CODE, identityKey: page.url, row }],
    };
  },
  toVehicle(row, yard) {
    const fields = row.fields;
    const yearStr = fields.Year?.trim() ?? "";

    const noteVins = [...(fields["Car Notes"] ?? "").matchAll(/\b[A-HJ-NPR-Z0-9]{17}\b/giu)].map(
      ([v]) => v,
    );

    const observedVins = [
      ...new Set(
        [fields.VIN ?? "", ...noteVins].flatMap((v) => {
          const parsed = Engine.inventoryVin(v, yearStr);

          return parsed !== null ? [parsed] : [];
        }),
      ),
    ];

    const vin = Engine.inventoryVin(fields.VIN ?? "", yearStr);

    if (observedVins.length > 1) {
      return Engine.VehicleResult.rejected(
        "Conflicting VIN claims between field and Car Notes.",
        vin ?? observedVins[0],
      );
    }

    const make = optionalField(fields.Make);
    const model = optionalField(fields.Model);

    if (
      vin === null ||
      !/^\d{4}$/u.test(yearStr) ||
      Number(yearStr) <= 0 ||
      make === null ||
      model === null ||
      /^0+$/u.test(make) ||
      /^0+$/u.test(model) ||
      `${yearStr} ${make} ${model}` !== row.heading ||
      row.heading !== row.postTitle
    ) {
      return Engine.VehicleResult.rejected(
        "Invalid required Rusty Hook donor fields.",
        vin ?? undefined,
      );
    }

    if (
      /\b(?:whole\s+(?:vehicle|car|donor)\s+(?:is\s+)?sold|(?:vehicle|car|donor)\s+(?:(?:has\s+been|is|was)\s+)?(?:sold|scrapped|removed))\b/iu.test(
        fields["Car Notes"] ?? "",
      )
    ) {
      return Engine.VehicleResult.rejected("Inactive or sold whole donor.", vin);
    }

    return Engine.VehicleResult.accepted({
      source: "rustyhook",
      vin,
      year: Number(yearStr),
      make: Engine.normalizeCanonicalMake(make),
      model,
      color: Engine.normalizeCanonicalColor(optionalField(fields["Exterior Color"])),
      stockNumber: optionalField(fields["Stock Number"]),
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
      row: null,
      space: null,
      detailsUrl: row.url,
      partsUrl: null,
      pricesUrl: null,
      engine: optionalField(fields.Engine),
      trim: null,
      transmission: optionalField(fields.Transmission),
    });
  },
};
