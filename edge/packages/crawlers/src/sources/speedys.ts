import * as Engine from "../engine/public.ts";
import {
  assertCompleteHtmlDocument,
  htmlAttribute,
  plainHtmlText,
} from "../platforms/html-scrape.ts";

const ORIGIN = "https://parts.speedysgroup.com";
const CATALOG_URL = `${ORIGIN}/partingout/`;
const ALL_URL = `${CATALOG_URL}?cat=0&pag=0`;
const CODE = "richmond";
const MAX_DONORS = 256;
const MAX_CATEGORIES = 32;

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "Speedy's Transmission",
  operator: "Speedy's Towing & Auto",
  address: "5300 Midlothian Turnpike",
  city: "Richmond",
  state: "VA",
  stateName: "Virginia",
  postalCode: "23225",
  lat: 37.507737999999996,
  lng: -77.4950018,
  websiteUrl: CATALOG_URL,
  phone: "804-999-1845",
  email: null,
  service: Engine.YardService.resolve("speedys", CODE),
  initialMinimumCount: 1,
};

type SpeedysPost = {
  readonly id: string;
  readonly url: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
};

export interface SpeedysRow {
  readonly url: string;
  readonly years: readonly string[];
  readonly makes: readonly string[];
  readonly models: readonly string[];
  readonly vins: readonly string[];
  readonly stocks: readonly string[];
}

type SpeedysState = {
  readonly defaultPostIds: readonly string[];
  readonly expectedCategoryCounts: Readonly<Record<string, number>>;
  readonly pendingCategories: readonly string[];
  readonly categoryPostIds: readonly string[];
  readonly postsByUrl: Readonly<Record<string, SpeedysPost>>;
};

function catalogCategory(raw: string): string | null {
  if (raw === CATALOG_URL) return "default";

  return (
    /^https:\/\/parts\.speedysgroup\.com\/partingout\/\?cat=(0|[1-9]\d{0,8})&pag=0$/u.exec(
      raw,
    )?.[1] ?? null
  );
}

function donorId(raw: string): string | null {
  return /^https:\/\/parts\.speedysgroup\.com\/car\/\?car=([1-9]\d{0,8})$/u.exec(raw)?.[1] ?? null;
}

function extractMain(raw: string): string {
  const clean = assertCompleteHtmlDocument(raw, "Speedys");
  const content = [...clean.matchAll(/<main\b[^>]*>([\s\S]*?)<\/main\s*>/giu)];
  const inner = content[0]?.[1];

  if (
    content.length !== 1 ||
    inner === undefined ||
    [...clean.matchAll(/<\/?main\b/giu)].length !== 2 ||
    !/Speedy's Transmission/iu.test(plainHtmlText(clean))
  ) {
    throw new Error("Speedys native HTML is incomplete or has an unrecognized owner.");
  }

  return inner;
}

function parseCatalog(raw: string, url: string) {
  const category = catalogCategory(url);
  const content = extractMain(raw);

  const pagers = [...content.matchAll(/<ul\b([^>]*)>([\s\S]*?)<\/ul\s*>/giu)].filter((m) =>
    (htmlAttribute(`<ul${m[1] ?? ""}>`, "class") ?? "").split(/\s+/u).includes("pagination"),
  );

  if (
    category === null ||
    pagers.length !== 1 ||
    plainHtmlText(pagers[0]?.[2] ?? "").length > 0 ||
    /<a\b|<li\b/iu.test(pagers[0]?.[2] ?? "") ||
    /<(?:form|select|input|button)\b/iu.test(content) ||
    [...content.matchAll(/<h6\b[^>]*>\s*MAKES\s*<\/h6>/giu)].length !== 1
  ) {
    throw new Error(
      "Speedys catalog has unsupported pagination, filters, or make-directory structure.",
    );
  }

  const categories: { readonly id: string; readonly make: string; readonly count: number }[] = [];
  const posts: SpeedysPost[] = [];
  let allCount = 0;

  for (const m of content.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/giu)) {
    const href = htmlAttribute(`<a${m[1] ?? ""}>`, "href");

    if (href === null) throw new Error("Speedys catalog link lacks href.");
    const dest = new URL(href.replaceAll("&amp;", "&"), url).href;
    const cat = catalogCategory(dest);
    const id = donorId(dest);
    const body = m[2] ?? "";

    if (cat !== null && cat !== "default") {
      const label = plainHtmlText(body);

      if (cat === "0") {
        if (label !== "ALL") throw new Error("Speedys ALL control label changed.");
        allCount += 1;
      } else {
        const named = /^(.+?)\s*\(([1-9]\d*)\)$/u.exec(label);

        if (named?.[1] === undefined || named[2] === undefined) {
          throw new Error("Speedys category label/count is missing.");
        }

        categories.push({ id: cat, make: named[1], count: Number(named[2]) });
      }
    } else if (id !== null) {
      const makes = [
        ...body.matchAll(
          /<h5\b[^>]*class=["'][^"']*\bcard-title\b[^"']*["'][^>]*>([\s\S]*?)<\/h5>/giu,
        ),
      ];

      const labels = [
        ...body.matchAll(
          /<p\b[^>]*class=["'][^"']*\bcard-text\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/giu,
        ),
      ];

      const named = /^(.*?)\s*-\s*(\d{4})$/u.exec(plainHtmlText(labels[0]?.[1] ?? ""));

      if (
        makes.length !== 1 ||
        labels.length !== 1 ||
        named?.[1] === undefined ||
        named[2] === undefined
      ) {
        throw new Error("Speedys donor card has ambiguous native year/make/model.");
      }

      posts.push({
        id,
        url: dest,
        make: plainHtmlText(makes[0]?.[1] ?? ""),
        model: named[1],
        year: named[2],
      });
    } else {
      throw new Error(`Speedys catalog contains unsupported destination ${dest}.`);
    }
  }

  if (
    allCount !== 1 ||
    categories.length === 0 ||
    categories.length > MAX_CATEGORIES ||
    posts.length === 0 ||
    posts.length > MAX_DONORS ||
    new Set(categories.map((c) => c.id)).size !== categories.length ||
    new Set(posts.map((p) => p.id)).size !== posts.length ||
    (category !== "default" && category !== "0" && !categories.some((c) => c.id === category))
  ) {
    throw new Error("Speedys category controls or donor identities repeat or disagree.");
  }

  return { category, categories, posts };
}

function parseDetail(raw: string, post: SpeedysPost): SpeedysRow {
  const content = extractMain(raw);

  const headings = [
    ...content.matchAll(
      /<div\b[^>]*class=["'][^"']*\bflex-center\b[^"']*\bborde2\b[^"']*["'][^>]*>([\s\S]*?)<div\b[^>]*class=["']p-2["']/giu,
    ),
  ];

  const header = headings[0]?.[1] ?? "";
  const makes = [...header.matchAll(/<h5\b[^>]*>([\s\S]*?)<\/h5>/giu)];

  const ymm = [...header.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/giu)].filter((m) =>
    (htmlAttribute(`<p${m[1] ?? ""}>`, "class") ?? "").split(/\s+/u).includes("text-seconday"),
  );

  if (headings.length !== 1 || makes.length !== 1 || ymm.length !== 2) {
    throw new Error("Speedys primary donor heading changed.");
  }

  // Each car names its own yard. A new street in Richmond is fine, another town is not.
  if (!/\bRichmond,? (?:VA|Virginia)\b/iu.test(plainHtmlText(header))) {
    throw new Error("Speedys donor is not listed at the Richmond, VA yard.");
  }

  const years = [post.year, plainHtmlText(ymm[1]?.[2] ?? "")];
  const makeClaims = [post.make, plainHtmlText(makes[0]?.[1] ?? "")];
  const models = [post.model, plainHtmlText(ymm[0]?.[2] ?? "")];
  const vins: string[] = [];
  const stocks: string[] = [];

  for (const p of content.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/giu)) {
    const val = plainHtmlText(p[1] ?? "");
    const stock = /^Inventory\s*#\s*(\S+)/iu.exec(val);

    if (stock?.[1] !== undefined) stocks.push(stock[1]);
    const vin = /^VIN\s*:\s*(.*)$/iu.exec(val);

    if (vin !== null) vins.push(vin[1] ?? "");

    for (const claim of val.matchAll(/(?:^|,\s*)(Manufacturer|Make|Model|Year)\s*:\s*([^,]*)/giu)) {
      const candidate = claim[2]?.trim();

      if (candidate === undefined || candidate.length === 0) continue;
      const key = claim[1]?.toLowerCase();

      if (key === "manufacturer" || key === "make") makeClaims.push(candidate);
      else if (key === "model") models.push(candidate);
      else years.push(candidate);
    }
  }

  if (stocks.length !== 1 || stocks[0] !== post.id) {
    throw new Error("Speedys detail inventory ID does not join its enumerated donor destination.");
  }

  return { url: post.url, years, makes: makeClaims, models, vins, stocks };
}

const cmp = (v: string) => v.trim().replace(/\s+/gu, " ").toUpperCase();

function scalar(values: readonly string[]): string | null {
  const nonempty = values.flatMap((v) => {
    const t = v.trim();

    return t.length > 0 ? [t] : [];
  });

  const first = nonempty[0];

  return first !== undefined &&
    !/^(?:unknown|other|n\/?a|none|null|-)$/iu.test(first) &&
    nonempty.every((v) => cmp(v) === cmp(first))
    ? first
    : null;
}

export const SPEEDYS_SOURCE: Engine.SourceDefinition<SpeedysRow, SpeedysState> = {
  source: "speedys",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "speedys",
    transport: "http",
    limits: {
      spacingMs: { value: 1_600, reason: "Speedys 1.6s serial request spacing." },
      maxBodyBytes: { value: 2 * 1024 * 1024, reason: "Speedys 2 MiB HTML bound." },
    },
  },
  start: () => ({
    pages: [
      {
        key: "speedys:default",
        kind: "directory",
        url: CATALOG_URL,
        expectedMime: "text/html",
        followRedirects: false,
        yardCode: CODE,
      },
    ],
    initialState: {
      defaultPostIds: [],
      expectedCategoryCounts: {},
      pendingCategories: [],
      categoryPostIds: [],
      postsByUrl: {},
    },
  }),
  read(page, body, { state }) {
    if (page.key === "speedys:default") {
      const parsed = parseCatalog(body.body, page.url);
      const expectedCategoryCounts: Record<string, number> = {};
      const postsByUrl: Record<string, SpeedysPost> = {};

      for (const c of parsed.categories) expectedCategoryCounts[c.id] = c.count;

      for (const p of parsed.posts) postsByUrl[p.url] = p;

      const next: Engine.PageRequest[] = [
        {
          key: "speedys:all",
          kind: "directory",
          url: ALL_URL,
          expectedMime: "text/html",
          followRedirects: false,
          yardCode: CODE,
        },
        ...parsed.categories.map((c): Engine.PageRequest => ({
          key: `speedys:cat:${c.id}`,
          kind: "directory",
          url: `${CATALOG_URL}?cat=${c.id}&pag=0`,
          expectedMime: "text/html",
          followRedirects: false,
          yardCode: CODE,
        })),
      ];

      return {
        next,
        state: {
          defaultPostIds: parsed.posts.map((p) => p.id).sort(),
          expectedCategoryCounts,
          pendingCategories: parsed.categories.map((c) => c.id),
          categoryPostIds: [],
          postsByUrl,
        },
      };
    }

    if (page.key === "speedys:all") {
      const parsed = parseCatalog(body.body, page.url);
      const allIds = parsed.posts.map((p) => p.id).sort();

      if (JSON.stringify(allIds) !== JSON.stringify(state.defaultPostIds)) {
        throw new Error("Speedys ALL listing disagreed with default listing.");
      }

      return {};
    }

    if (page.key.startsWith("speedys:cat:")) {
      const catId = page.key.slice("speedys:cat:".length);
      const parsed = parseCatalog(body.body, page.url);
      const expectedCount = state.expectedCategoryCounts[catId];

      if (expectedCount !== parsed.posts.length) {
        throw new Error(
          `Speedys category ${catId} count ${parsed.posts.length} disagreed with advertised ${String(expectedCount)}.`,
        );
      }

      const remaining = state.pendingCategories.filter((c) => c !== catId);
      const categoryPostIds = [...state.categoryPostIds, ...parsed.posts.map((p) => p.id)];

      if (remaining.length > 0) {
        return {
          state: { ...state, pendingCategories: remaining, categoryPostIds },
        };
      }

      const sortedCats = [...categoryPostIds].sort();

      if (JSON.stringify(sortedCats) !== JSON.stringify(state.defaultPostIds)) {
        throw new Error("Speedys category partition did not equal default/ALL donor set.");
      }

      const detailReqs: Engine.PageRequest[] = Object.values(state.postsByUrl).map((post) => ({
        key: `speedys:detail:${post.id}`,
        kind: "detail",
        url: post.url,
        expectedMime: "text/html",
        followRedirects: false,
        yardCode: CODE,
      }));

      return {
        next: detailReqs,
        state: { ...state, pendingCategories: [], categoryPostIds: [] },
      };
    }

    const post = state.postsByUrl[page.url];

    if (post === undefined) throw new Error(`Missing Speedys post metadata for ${page.url}.`);
    const row = parseDetail(body.body, post);

    return {
      contacts: Engine.pageContacts(CODE, body.body, ["address", "postalCode"]),
      cars: [{ yardCode: CODE, identityKey: post.id, row }],
    };
  },
  toVehicle(row, yard) {
    const year = scalar(row.years);
    const make = scalar(row.makes);
    const model = scalar(row.models);
    const rawVin = scalar(row.vins);

    const observedVins = [
      ...new Set(
        row.vins.flatMap((raw) => {
          const vin = Engine.inventoryVin(raw, year ?? "");

          return vin !== null && vin === raw.trim() ? [vin] : [];
        }),
      ),
    ];

    const vin = observedVins[0];

    if (
      year === null ||
      !/^\d{4}$/u.test(year) ||
      Number(year) < 1886 ||
      Number(year) > 2100 ||
      make === null ||
      model === null ||
      cmp(make) === cmp(model) ||
      rawVin === null ||
      vin === undefined ||
      observedVins.length !== 1 ||
      rawVin !== vin
    ) {
      return Engine.VehicleResult.rejected("Incomplete or conflicting Speedys donor.", vin);
    }

    return Engine.VehicleResult.accepted({
      source: "speedys",
      vin,
      year: Number(year),
      make: Engine.normalizeCanonicalMake(make),
      model,
      stockNumber: scalar(row.stocks),
      imageUrl: null,
      color: null,
      availableDate: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARD.lat ?? 0,
      lng: yard.lng ?? YARD.lng ?? 0,
      detailsUrl: row.url,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
      section: null,
      row: null,
      space: null,
    });
  },
};
