import * as Engine from "../engine/public.ts";
import {
  assertCompleteHtmlDocument,
  decodeHtmlEntities,
  htmlAttribute,
  plainHtmlText,
} from "../platforms/html-scrape.ts";

const ORIGIN = "https://bigtruckpage.com";
const SELLER_PATH = "/sellers/misiuk-motors-llc";
const CATALOG_PATH = `${SELLER_PATH}/dismantling-trucks`;
const CATALOG_URL = `${ORIGIN}${CATALOG_PATH}`;
const CODE = "misiuk-motors-llc";

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "Misiuk Motors LLC",
  operator: "Misiuk Motors LLC",
  address: "101 E Monticello ST",
  city: "Strafford",
  state: "MO",
  stateName: "Missouri",
  postalCode: "65757",
  lat: 37.2761689,
  lng: -93.1189117,
  websiteUrl: `${ORIGIN}${SELLER_PATH}`,
  phone: "5037805340",
  email: null,
  service: Engine.YardService.resolve("bigtruckpage", CODE),
  initialMinimumCount: 1,
};

export interface BigtruckpageRow {
  readonly url: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly label: string;
  readonly nativeTitle: string | null;
  readonly imageUrl: string | null;
}

type BigtruckpageState = {
  readonly expectedTotal: number | null;
  readonly expectedLastPage: number | null;
};

const catalogUrl = (page: number) => (page === 1 ? CATALOG_URL : `${CATALOG_URL}?page=${page}`);

const cleanText = (raw: string) =>
  plainHtmlText(raw.replace(/<!--[\s\S]*?-->/gu, " "), { strict: true });

function resolveHref(tag: string): string | null {
  const raw = htmlAttribute(tag, "href");

  if (raw === null) return null;
  const decoded = decodeHtmlEntities(raw, { strict: true }).replace(/\s+/gu, " ").trim();

  return decoded.startsWith("/") && !decoded.startsWith("//") ? `${ORIGIN}${decoded}` : decoded;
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
    new RegExp(`^${CATALOG_PATH}/[a-z0-9]+(?:-[a-z0-9]+)*-(?:\\d{6}|[0-9a-f]{8})$`, "u").test(
      url.pathname,
    ) &&
    url.href === raw
  );
}

function isFirebaseImage(raw: string): boolean {
  const url = URL.parse(raw);

  return (
    url !== null &&
    url.origin === "https://firebasestorage.googleapis.com" &&
    !url.username &&
    !url.password &&
    !url.hash &&
    /^\/v0\/b\/bigtruckpage\.firebasestorage\.app\/o\/trucks%2F[^/]+$/iu.test(url.pathname) &&
    url.searchParams.get("alt") === "media" &&
    [...url.searchParams.keys()].every((k) => k === "alt" || k === "token") &&
    [...url.searchParams.keys()].length === new Set(url.searchParams.keys()).size
  );
}

function verifySellerProfile(raw: string): void {
  const clean = assertCompleteHtmlDocument(raw, "BigTruckPage seller profile");
  const mains = [...clean.matchAll(/<main\b[^>]*>([\s\S]*?)<\/main>/giu)];
  const main = mains[0]?.[1] ?? "";

  const plain = (s: string) =>
    s
      .replace(/<[^>]*>/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();

  const headings = [...main.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/giu)];
  const phones = [...main.matchAll(/<dt\b[^>]*>Phone<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/giu)];

  const addresses = [...main.matchAll(/<dt\b[^>]*>Address<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/giu)];

  const phoneLinks = [...(phones[0]?.[1] ?? "").matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu)];

  const addressLinks = [
    ...(addresses[0]?.[1] ?? "").matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu),
  ].filter((m) => htmlAttribute(m[1] ?? "", "aria-label")?.startsWith("Open directions to "));

  const mobileAddresses = [
    ...(addresses[0]?.[1] ?? "").matchAll(/<span\b[^>]*class="text-white"[^>]*>([^<]*)<\/span>/giu),
  ];

  const catalogLinks = [...main.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu)].filter(
    (m) => htmlAttribute(m[1] ?? "", "href") === CATALOG_PATH,
  );

  const phone = plain(phoneLinks[0]?.[2] ?? "").replace(/\D/gu, "");
  const address = plain(addressLinks[0]?.[2] ?? "");

  if (
    mains.length !== 1 ||
    headings.length !== 1 ||
    plain(headings[0]?.[1] ?? "") !== YARD.name ||
    phones.length !== 1 ||
    addresses.length !== 1 ||
    phoneLinks.length !== 1 ||
    addressLinks.length !== 1 ||
    mobileAddresses.length !== 1 ||
    plain(mobileAddresses[0]?.[1] ?? "") !== address ||
    catalogLinks.length === 0 ||
    !/<p\b[^>]*>Strafford\s*,\s*MO<\/p>/u.test(main) ||
    phone !== YARD.phone ||
    address !== "101 E Monticello ST Strafford MO 65757" ||
    htmlAttribute(phoneLinks[0]?.[1] ?? "", "href") !== `tel:+1${phone}` ||
    htmlAttribute(addressLinks[0]?.[1] ?? "", "aria-label") !==
      `Open directions to ${address} in Google Maps`
  ) {
    throw new Error("BigTruckPage seller physical identity changed or is incomplete.");
  }
}

function completeDivFrom(html: string, start: number): string {
  const rest = html.slice(start);
  let depth = 0;

  for (const m of rest.matchAll(/<\/?div\b[^>]*>/giu)) {
    depth += m[0].startsWith("</") ? -1 : 1;

    if (depth === 0 && m.index !== undefined) return rest.slice(0, m.index + m[0].length);
  }

  throw new Error("BigTruckPage donor card div is unclosed.");
}

function parseCatalogPage(raw: string, page: number) {
  assertCompleteHtmlDocument(raw, `BigTruckPage catalog page ${page}`);

  // Keep React's `<!-- -->` text-node boundaries so multiword makes split cleanly from models.
  const rendered = raw
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, "")
    .replace(/<!--[\s\S]*?-->/gu, (c) => (c === "<!-- -->" ? c : ""));

  const mains = [...rendered.matchAll(/<main\b[^>]*>([\s\S]*?)<\/main>/giu)];
  const main = mains[0]?.[1];

  if (mains.length !== 1 || main === undefined || /<main\b/iu.test(main)) {
    throw new Error("BigTruckPage main inventory is missing or incomplete.");
  }

  const anchorsOf = (s: string) => [...s.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu)];

  const sellerLinksCount = (s: string) =>
    anchorsOf(s).filter(
      (m) =>
        resolveHref(m[1] ?? "") === `${ORIGIN}${SELLER_PATH}` &&
        cleanText(m[2] ?? "") === YARD.name,
    ).length;

  const headings = [...main.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/giu)];

  if (
    headings.length !== 1 ||
    cleanText(headings[0]?.[1] ?? "") !== `Dismantling trucks from ${YARD.name}` ||
    sellerLinksCount(headings[0]?.[1] ?? "") !== 1 ||
    !cleanText(main).includes(
      "Select a donor truck by make, model, or VIN. Click a listing to browse parts from that vehicle.",
    )
  ) {
    throw new Error("BigTruckPage native seller or donor inventory scope changed.");
  }

  const forms = [...main.matchAll(/(<form\b[^>]*>)([\s\S]*?)<\/form>/giu)];

  const filters = [
    ...(forms[0]?.[2] ?? "").matchAll(/<(?:input|select|textarea|button)\b[^>]*>/giu),
  ];

  if (
    forms.length !== 1 ||
    htmlAttribute(forms[0]?.[1] ?? "", "method") !== "get" ||
    filters.filter(([tag]) => htmlAttribute(tag, "name") !== null).length !== 4 ||
    !(
      [
        ["q", ""],
        ["vin", ""],
        ["make", "ALL"],
        ["model", "ALL"],
      ] as const
    ).every(([name, val]) => {
      const matched = filters.filter(([tag]) => htmlAttribute(tag, "name") === name);

      return matched.length === 1 && htmlAttribute(matched[0]?.[0] ?? "", "value") === val;
    })
  ) {
    throw new Error("BigTruckPage catalog filters are missing, repeated, or active.");
  }

  const totals = [...main.matchAll(/<span\b[^>]*>(\d+)<!-- --> donor trucks<\/span>/gu)];

  const pagers = [
    ...main.matchAll(/<span\b[^>]*>Page <!-- -->(\d+)<!-- -->\/<!-- -->(\d+)<\/span>/gu),
  ];

  const total = Number(totals[0]?.[1]);
  const lastPage = Number(pagers[0]?.[2]);

  if (
    totals.length !== 1 ||
    pagers.length !== 1 ||
    Number(pagers[0]?.[1]) !== page ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    total > 10_000 ||
    lastPage !== Math.ceil(total / 20) ||
    page > lastPage
  ) {
    throw new Error("BigTruckPage total or requested page is unverified.");
  }

  const selects = [...main.matchAll(/(<select\b[^>]*>)([\s\S]*?)<\/select>/giu)].filter(
    (m) => htmlAttribute(m[1] ?? "", "aria-label") === "Items per page",
  );

  if (
    selects.length !== 1 ||
    !/<option value="20" selected="">20<!-- --> \/ page<\/option>/u.test(selects[0]?.[2] ?? "")
  ) {
    throw new Error("BigTruckPage native 20-row page size changed.");
  }

  const openings = [...main.matchAll(/<div\b[^>]*>/giu)].filter(([tag]) =>
    htmlAttribute(tag, "class")?.split(/\s+/u).includes("if-steel-card"),
  );

  const records: BigtruckpageRow[] = openings.map((op) => {
    if (op.index === undefined) throw new Error("BigTruckPage card index missing.");
    const card = completeDivFrom(main, op.index);
    const cardLinks = anchorsOf(card);

    const openLinks = cardLinks.filter((m) =>
      htmlAttribute(m[1] ?? "", "aria-label")?.startsWith("Open donor truck:"),
    );

    const link = openLinks[0];
    const content = link?.[2] ?? "";
    const h3s = [...content.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/giu)];
    const identity = /^(.*?)<!-- --> <!-- -->(.*?)$/u.exec(h3s[0]?.[1] ?? "");

    if (
      openLinks.length !== 1 ||
      h3s.length !== 1 ||
      identity === null ||
      /<|>/u.test(`${identity[1] ?? ""}${identity[2] ?? ""}`) ||
      /<a\b/iu.test(content) ||
      cardLinks.length !== 2 ||
      sellerLinksCount(card) !== 1
    ) {
      throw new Error("BigTruckPage donor card identity boundaries or seller ownership changed.");
    }

    const years = [...content.matchAll(/<span\b[^>]*>(\d{4})<\/span>/giu)];
    const vins = [...content.matchAll(/<p\b[^>]*>VIN <!-- -->([^<]*)<\/p>/giu)];
    const imgs = [...content.matchAll(/<img\b[^>]*>/giu)];

    if (years.length !== 1 || vins.length !== 1 || imgs.length > 1) {
      throw new Error("BigTruckPage native donor scalars are missing or repeated.");
    }

    const url = resolveHref(link?.[1] ?? "");

    if (url === null || !isDonorUrl(url)) {
      throw new Error(`Invalid BigTruckPage donor URL: ${String(url)}`);
    }

    const imgTag = imgs[0]?.[0];
    const rawImg = imgTag !== undefined ? cleanText(htmlAttribute(imgTag, "src") ?? "") : "";
    const alt = imgTag !== undefined ? cleanText(htmlAttribute(imgTag, "alt") ?? "") : "";

    return {
      url,
      year: cleanText(years[0]?.[1] ?? ""),
      make: cleanText(identity[1] ?? ""),
      model: cleanText(identity[2] ?? ""),
      vin: cleanText(vins[0]?.[1] ?? ""),
      label: cleanText(htmlAttribute(link?.[1] ?? "", "aria-label") ?? ""),
      nativeTitle: alt.length > 0 ? alt : null,
      imageUrl: rawImg.length > 0 && isFirebaseImage(rawImg) ? rawImg : null,
    };
  });

  if (
    records.length !== Math.min(20, total - (page - 1) * 20) ||
    new Set(records.map((r) => r.url)).size !== records.length
  ) {
    throw new Error("BigTruckPage donor counts or URLs do not reconcile.");
  }

  const donorLinks = anchorsOf(main).filter((m) =>
    URL.parse(resolveHref(m[1] ?? "") ?? "")?.pathname.startsWith(`${CATALOG_PATH}/`),
  );

  if (
    donorLinks.length !== records.length ||
    [...main.matchAll(/<h3\b/giu)].length !== records.length
  ) {
    throw new Error("BigTruckPage donor cards or URLs are incomplete.");
  }

  const pageLinks = anchorsOf(main).filter((m) => {
    const u = URL.parse(resolveHref(m[1] ?? "") ?? "");

    return u?.pathname === CATALOG_PATH && cleanText(m[2] ?? "") !== "Reset";
  });

  if (
    pageLinks.length !== lastPage ||
    pageLinks.some(
      (m, idx) =>
        resolveHref(m[1] ?? "") !== catalogUrl(idx + 1) ||
        cleanText(m[2] ?? "") !== String(idx + 1) ||
        (htmlAttribute(m[1] ?? "", "class")
          ?.split(/\s+/u)
          .includes("if-molten") ?? false) !==
          (idx + 1 === page),
    )
  ) {
    throw new Error("BigTruckPage native pagination is not a contiguous terminal graph.");
  }

  return { page, lastPage, total, records };
}

const normKey = (v: string) =>
  v
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();

const isMissing = (v: string) =>
  normKey(v).length === 0 ||
  /^(?:other|unknown|none|null|undefined|na|n a|not available|unavailable|0+)$/u.test(normKey(v));

export const BIGTRUCKPAGE_SOURCE: Engine.SourceDefinition<BigtruckpageRow, BigtruckpageState> = {
  source: "bigtruckpage",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "bigtruckpage",
    transport: "http",
    limits: {
      spacingMs: { value: 1_600, reason: "BigTruckPage 1.6s serial request spacing." },
    },
  },
  start: () => ({
    pages: [
      {
        key: "bigtruckpage:profile",
        kind: "owner-guard",
        url: YARD.websiteUrl ?? `${ORIGIN}${SELLER_PATH}`,
        expectedMime: "text/html",
        followRedirects: false,
        yardCode: CODE,
      },
    ],
    initialState: { expectedTotal: null, expectedLastPage: null },
  }),
  read(page, body, { state }) {
    if (page.key === "bigtruckpage:profile") {
      verifySellerProfile(body.body);

      return {
        next: [
          {
            key: "bigtruckpage:page:1",
            kind: "listing",
            url: CATALOG_URL,
            expectedMime: "text/html",
            followRedirects: false,
            yardCode: CODE,
          },
        ],
      };
    }

    const pageNum = Number(page.key.slice("bigtruckpage:page:".length));
    const parsed = parseCatalogPage(body.body, pageNum);

    if (
      (state.expectedTotal !== null && parsed.total !== state.expectedTotal) ||
      (state.expectedLastPage !== null && parsed.lastPage !== state.expectedLastPage)
    ) {
      throw new Error("BigTruckPage catalog total or lastPage changed mid-crawl.");
    }

    return {
      cars: parsed.records.map((row) => ({
        yardCode: CODE,
        identityKey: row.url,
        row,
      })),
      next:
        pageNum < parsed.lastPage
          ? [
              {
                key: `bigtruckpage:page:${pageNum + 1}`,
                kind: "listing",
                url: catalogUrl(pageNum + 1),
                expectedMime: "text/html",
                followRedirects: false,
                yardCode: CODE,
              },
            ]
          : undefined,
      state: { expectedTotal: parsed.total, expectedLastPage: parsed.lastPage },
    };
  },
  toVehicle(row, yard) {
    const vin = Engine.inventoryVin(row.vin, row.year);
    const year = Number(row.year);
    const identity = normKey(`${row.year} ${row.make} ${row.model}`);
    const title = row.nativeTitle === null ? null : normKey(row.nativeTitle);

    if (
      vin === null ||
      !/^\d{4}$/u.test(row.year) ||
      year < 1886 ||
      year > 2100 ||
      isMissing(row.make) ||
      !/[a-z]/u.test(normKey(row.make)) ||
      isMissing(row.model) ||
      normKey(row.label) !== normKey(`Open donor truck: ${row.make} ${row.model}`) ||
      (title !== null && title !== identity && !title.startsWith(`${identity} `))
    ) {
      return Engine.VehicleResult.rejected("Incomplete BigTruckPage donor.", vin ?? undefined);
    }

    return Engine.VehicleResult.accepted({
      source: "bigtruckpage",
      vin,
      year,
      make: Engine.normalizeCanonicalMake(row.make),
      model: row.model,
      imageUrl: row.imageUrl,
      stockNumber: null,
      color: null,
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
