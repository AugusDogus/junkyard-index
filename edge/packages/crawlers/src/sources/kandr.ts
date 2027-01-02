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

const ORIGIN = "https://kandrtruckparts.com";
const CONTROLS_URL = `${ORIGIN}/used-truck-parts-search/`;
const CODE = "holland";

type KandrCategory = "99994" | "99992";

const CATEGORIES: Readonly<Record<KandrCategory, string>> = {
  "99994": "Vehicles For Parts",
  "99992": "Dismantled Vehicles",
};

const FORM_DEFAULTS = {
  keywords: "",
  manufacturer: "",
  model: "",
  category: "",
  year_start: "0",
  year_end: "0",
  sortby: "price",
  sortorder: "DESC",
  zip: "",
  distance: "",
  result_size: "25",
} as const;

const YARD: Engine.YardDefinition = {
  code: CODE,
  name: "K&R Truck Parts",
  operator: "K&R Truck Sales / West Michigan International",
  address: "840 Interchange Drive",
  city: "Holland",
  state: "MI",
  stateName: "Michigan",
  postalCode: "49423",
  lat: 42.740238356939,
  lng: -86.071435768538,
  websiteUrl: `${ORIGIN}/`,
  phone: "616-392-8377",
  email: null,
  service: Engine.YardService.resolve("kandr", CODE),
  initialMinimumCount: 16,
};

type KandrCardSummary = {
  readonly id: string;
  readonly category: KandrCategory;
  readonly titles: readonly string[];
  readonly year: readonly string[];
  readonly make: readonly string[];
  readonly model: readonly string[];
  readonly tags: readonly string[];
};

export interface KandrRow {
  readonly id: string;
  readonly url: string;
  readonly category: KandrCategory;
  readonly cardTitles: readonly string[];
  readonly cardYear: readonly string[];
  readonly cardMake: readonly string[];
  readonly cardModel: readonly string[];
  readonly cardTags: readonly string[];
  readonly detailTitle: string;
  readonly detailFields: Readonly<Record<string, readonly string[]>>;
  readonly descriptions: readonly string[];
  readonly imageUrl: string | null;
  readonly fetchedAt: number;
}

type KandrState = {
  readonly cardsByUrl: Readonly<Record<string, KandrCardSummary>>;
  readonly totalsByCategory: Readonly<Record<string, number>>;
};

const strictText = (raw: string) => plainHtmlText(raw, { strict: true });

const strictAttr = (tag: string, name: string): string | null => {
  const val = htmlAttribute(tag, name);

  return val === null ? null : decodeHtmlEntities(val, { strict: true });
};

function verifyDoc(raw: string): string {
  const clean = assertCompleteHtmlDocument(raw, "K&R");

  if (!/<title\b[^>]*>[^<]*K&amp;R[^<]*<\/title>/iu.test(clean)) {
    throw new Error("K&R operator title changed.");
  }

  return clean;
}

/** Each car names its own yard. A new street in Holland is fine, another town is not. */
function verifyTown(html: string): void {
  if (!/\bHolland,? (?:MI|Michigan)\b/iu.test(strictText(html))) {
    throw new Error("K&R donor is not listed at the Holland, MI yard.");
  }
}

function parseDestination(raw: string, detail: boolean) {
  const url = URL.parse(raw, ORIGIN);

  if (url === null || url.origin !== ORIGIN || url.username || url.password || url.hash) {
    throw new Error(`Foreign K&R destination: ${raw}`);
  }

  const query = url.searchParams;
  const keys = [...query.keys()];
  const pageRaw = query.get("page_number") ?? "1";

  const allowed = [
    ...(query.has("page_number") ? ["page_number"] : []),
    "part_type",
    ...Object.keys(FORM_DEFAULTS),
    ...(detail ? ["more"] : []),
  ];

  const category = (["99992", "99994"] as const).find((c) => c === query.get("part_type")) ?? null;

  const page = Number(pageRaw);

  if (
    url.pathname !== "/results-page/" ||
    keys.length !== allowed.length ||
    new Set(keys).size !== keys.length ||
    keys.some((k) => !allowed.includes(k)) ||
    !/^[1-9]\d{0,2}$/u.test(pageRaw) ||
    page > 400 ||
    category === null ||
    Object.entries(FORM_DEFAULTS).some(([k, v]) => query.get(k) !== v)
  ) {
    throw new Error("K&R destination has active filters, unknown keys, or invalid category/page.");
  }

  const id = detail ? query.get("more") : null;

  if (detail && !/^6483483\/1\/[1-9]\d{0,11}$/u.test(id ?? "")) {
    throw new Error("K&R donor left its native supplier/yard boundary.");
  }

  return { url: url.href, category, page, id };
}

function parseLabeledFields(html: string, detail: boolean) {
  const found: Record<string, string[]> = {};

  const pattern = detail
    ? /<div\b[^>]*>\s*<strong\b[^>]*>([^<]*)<\/strong>([^<]*)<\/div>/giu
    : /<div\b[^>]*>\s*<span\b[^>]*class=["']label["'][^>]*>([^<]*)<\/span>\s*<span\b[^>]*class=["']value["'][^>]*>([^<]*)<\/span>\s*<\/div>/giu;

  for (const m of html.matchAll(pattern)) {
    const label = strictText(m[1] ?? "").replace(/:\s*$/u, "");
    const list = found[label] ?? [];
    list.push(strictText(m[2] ?? ""));
    found[label] = list;
  }

  const observed = detail
    ? [...html.matchAll(/<strong\b/giu)].length
    : [...html.matchAll(/<span\b[^>]*class=["']label["']/giu)].length;

  const total = Object.values(found).reduce((n, vals) => n + vals.length, 0);

  if (total !== observed) throw new Error("K&R labeled fields are incomplete or ambiguous.");

  return found;
}

function parseControls(raw: string): readonly string[] {
  const html = verifyDoc(raw);

  const form = extractSingleBalancedElement(
    html,
    "form",
    "search form",
    (tag) => hasClassToken(tag, "heavysearch-form"),
    { forbidNestedMatch: true },
  );

  if (
    strictAttr(form.tag, "method") !== "get" ||
    strictAttr(form.tag, "action") !== "/results-page/"
  ) {
    throw new Error("K&R native search form method/action changed.");
  }

  const partTypes = extractSingleBalancedElement(
    form.outerHtml,
    "select",
    "part_type selector",
    (tag) => strictAttr(tag, "name") === "part_type",
    { forbidNestedMatch: true },
  ).outerHtml;

  const options = [...partTypes.matchAll(/(<option\b[^>]*>)([\s\S]*?)<\/option>/giu)].map((m) => ({
    value: strictAttr(m[1] ?? "", "value"),
    label: strictText(m[2] ?? ""),
  }));

  for (const [value, label] of Object.entries(CATEGORIES)) {
    if (options.filter((o) => o.value === value && o.label === label).length !== 1) {
      throw new Error("K&R published donor categories changed.");
    }
  }

  if (
    options.some(
      (o) =>
        /^(?:Dismantled Vehicles|Vehicles For )/iu.test(o.label) &&
        !["99992", "99994", "99993"].includes(o.value ?? ""),
    )
  ) {
    throw new Error("K&R gained an unclassified vehicle category.");
  }

  const inputs = [...form.outerHtml.matchAll(/<(?:input|select)\b[^>]*>/giu)].map(([tag]) => ({
    tag,
    name: strictAttr(tag, "name"),
  }));

  const expected = ["page_number", "part_type", ...Object.keys(FORM_DEFAULTS)];

  if (
    inputs.length !== expected.length ||
    expected.some((name) => inputs.filter((i) => i.name === name).length !== 1)
  ) {
    throw new Error("K&R native form fields changed.");
  }

  for (const [name, expectedValue] of Object.entries({ page_number: "1", ...FORM_DEFAULTS })) {
    const input = inputs.find((i) => i.name === name);

    if (input === undefined) throw new Error(`Missing K&R form field ${name}.`);
    let selected: string | null;

    if (/^<input\b/iu.test(input.tag)) {
      selected = strictAttr(input.tag, "value");
    } else {
      const select = extractSingleBalancedElement(
        form.outerHtml,
        "select",
        `${name} selector`,
        (tag) => strictAttr(tag, "name") === name,
        { forbidNestedMatch: true },
      ).outerHtml;

      const choices = [...select.matchAll(/<option\b[^>]*>/giu)].map((m) => m[0]);
      const marked = choices.filter((tag) => strictAttr(tag, "selected") !== null);

      if (marked.length > 1) throw new Error("K&R form has multiple selected defaults.");
      selected = strictAttr(marked[0] ?? choices[0] ?? "", "value");
    }

    if (selected !== expectedValue) {
      throw new Error(`K&R native form default changed: ${name}.`);
    }
  }

  return (["99994", "99992"] as const).map((category) => {
    const query = new URLSearchParams({
      page_number: "1",
      keywords: FORM_DEFAULTS.keywords,
      part_type: category,
      ...Object.fromEntries(Object.entries(FORM_DEFAULTS).filter(([k]) => k !== "keywords")),
    });

    return `${ORIGIN}/results-page/?${query.toString()}`;
  });
}

function parseListing(raw: string, sourceUrl: string) {
  const source = parseDestination(sourceUrl, false);
  const html = verifyDoc(raw);

  const region = extractSingleBalancedElement(
    html,
    "section",
    "inventory region",
    (tag) => hasClassToken(tag, "heavysearch-results"),
    { forbidNestedMatch: true },
  ).outerHtml;

  const heading = extractSingleBalancedElement(
    region,
    "h1",
    "category heading",
    (tag) => hasClassToken(tag, "heavysearch-results-heading"),
    { forbidNestedMatch: true },
  ).outerHtml;

  if (strictText(heading) !== CATEGORIES[source.category]) {
    throw new Error("K&R donor category heading changed.");
  }

  const summary = extractSingleBalancedElement(
    region,
    "p",
    "count summary",
    (tag) => hasClassToken(tag, "heavysearch-results-summary"),
    { forbidNestedMatch: true },
  ).outerHtml;

  const count = /^Your search has (\d+) matches\. Now showing results (\d+) through (\d+)\.$/u.exec(
    strictText(summary),
  );

  const total = Number(count?.[1]);
  const lastPage = Math.ceil(total / 25);

  if (
    count === null ||
    total < 1 ||
    total > 10_000 ||
    source.page > lastPage ||
    Number(count[2]) !== (source.page - 1) * 25 + 1 ||
    Number(count[3]) !== Math.min(total, source.page * 25)
  ) {
    throw new Error("K&R native counts or page ranges do not reconcile.");
  }

  const table = extractSingleBalancedElement(
    region,
    "table",
    "donor table",
    (tag) => hasClassToken(tag, "heavysearch-results-table"),
    { forbidNestedMatch: true },
  ).outerHtml;

  const rows = extractBalancedElements(table, "tr", () => true);

  if (
    rows.length !== Math.min(25, total - (source.page - 1) * 25) * 3 ||
    [...table.matchAll(/<tr\b/giu)].length !== rows.length
  ) {
    throw new Error("K&R donor row groups are incomplete.");
  }

  const cards: { readonly url: string; readonly summary: KandrCardSummary }[] = [];

  for (let i = 0; i < rows.length; i += 3) {
    const header = rows[i];
    const top = rows[i + 1];
    const bottom = rows[i + 2];

    if (
      header === undefined ||
      top === undefined ||
      bottom === undefined ||
      !hasClassToken(header.tag, "header") ||
      !hasClassToken(top.tag, "bodyTop") ||
      !hasClassToken(bottom.tag, "bodyBottom")
    ) {
      throw new Error("K&R row grouping changed.");
    }

    const group = header.outerHtml + top.outerHtml + bottom.outerHtml;

    const links = [...group.matchAll(/<a\b[^>]*>/giu)].flatMap(([tag]) => {
      const literal = strictAttr(tag, "href");

      if (literal === null || !literal.includes("more=")) return [];
      const dest = parseDestination(literal, true);

      if (dest.category !== source.category || dest.page !== source.page) {
        throw new Error("K&R donor link changed its parent category/page.");
      }

      return [dest];
    });

    const link = links[0];

    if (
      link?.id === null ||
      link?.id === undefined ||
      links.length < 3 ||
      links.some((l) => l.id !== link.id || l.url !== link.url) ||
      decodeURIComponent(strictAttr(header.tag, "id") ?? "") !== link.id
    ) {
      throw new Error("K&R native donor destinations conflict or disappear.");
    }

    verifyTown(top.outerHtml);

    const titles = [...group.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/giu)].map((m) =>
      strictText(m[1] ?? ""),
    );

    if (titles.length !== 2) throw new Error("K&R donor titles are structurally incomplete.");
    const parsedFields = parseLabeledFields(top.outerHtml, false);

    cards.push({
      url: link.url,
      summary: {
        id: link.id,
        category: source.category,
        titles,
        year: parsedFields.Year ?? [],
        make: parsedFields.Make ?? [],
        model: parsedFields.Model ?? [],
        tags: parsedFields["Tag #"] ?? [],
      },
    });
  }

  if (new Set(cards.map((c) => c.summary.id)).size !== cards.length) {
    throw new Error("K&R page repeats a traversal identifier.");
  }

  const pagers = extractBalancedElements(
    region,
    "p",
    (tag) => hasClassToken(tag, "heavysearch-results-pagination"),
    { forbidNestedMatch: true },
  );

  if (pagers.length !== 2) throw new Error("K&R header/footer pagination is incomplete.");

  let nextUrl: string | null = null;

  for (const pager of pagers) {
    const links = [...pager.outerHtml.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/giu)].map((m) => ({
      url: parseDestination(strictAttr(m[1] ?? "", "href") ?? "", false),
      label: strictText(m[2] ?? ""),
    }));

    if (links.some((l) => l.url.category !== source.category || l.url.page > lastPage)) {
      throw new Error("K&R pagination leaves its category.");
    }

    const next = links.filter((l) => l.label === "Next \u00BB");

    if (
      source.page < lastPage
        ? next.length !== 1 || next[0]?.url.page !== source.page + 1
        : next.length !== 0
    ) {
      throw new Error("K&R terminal or next-page evidence changed.");
    }

    const currNext = next[0]?.url.url ?? null;

    if (nextUrl !== null && nextUrl !== currNext) {
      throw new Error("K&R pagination controls disagree.");
    }

    nextUrl = currNext;
  }

  return { category: source.category, page: source.page, total, nextUrl, cards };
}

function parseDetail(
  raw: string,
  sourceUrl: string,
  card: KandrCardSummary,
  fetchedAt: number,
): KandrRow {
  const source = parseDestination(sourceUrl, true);
  const html = verifyDoc(raw);

  const region = extractSingleBalancedElement(
    html,
    "div",
    "donor detail",
    (tag) => hasClassToken(tag, "heavysearch-results-moredetails-cnt"),
    { forbidNestedMatch: true },
  ).outerHtml;

  const detailTitle = strictText(
    extractSingleBalancedElement(
      html,
      "h1",
      "detail heading",
      (tag) => hasClassToken(tag, "heavysearch-results-heading"),
      { forbidNestedMatch: true },
    ).outerHtml,
  );

  if (
    source.id === null ||
    source.id !== card.id ||
    !detailTitle.endsWith(` ${CATEGORIES[source.category]}`)
  ) {
    throw new Error("K&R detail lost its donor scope or ID.");
  }

  verifyTown(region);

  const descriptions = [...region.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/giu)].flatMap((m) => {
    const d = strictText(m[1] ?? "");

    return d.length > 0 ? [d] : [];
  });

  const suffix = source.id.replaceAll("/", "_");

  const images = [
    ...new Set(
      [...region.matchAll(/<a\b[^>]*>/giu)].flatMap(([tag]) => {
        const literal = strictAttr(tag, "href");
        const img = literal === null ? null : URL.parse(literal);

        return img?.origin === "https://imagehost.heavytruckparts.net" &&
          !img.search &&
          !img.hash &&
          !img.username &&
          !img.password &&
          new RegExp(`_${suffix}_\\d+\\.jpg$`, "u").test(img.pathname)
          ? [img.href]
          : [];
      }),
    ),
  ];

  return {
    id: source.id,
    url: source.url,
    category: source.category,
    cardTitles: card.titles,
    cardYear: card.year,
    cardMake: card.make,
    cardModel: card.model,
    cardTags: card.tags,
    detailTitle,
    detailFields: parseLabeledFields(region, true),
    descriptions,
    imageUrl: images[0] ?? null,
    fetchedAt,
  };
}

const scalar = (values: readonly string[]): string => {
  const unique = [
    ...new Set(
      values.flatMap((v) => {
        const t = v.trim();

        return t.length > 0 ? [t] : [];
      }),
    ),
  ];

  return unique.length === 1 ? (unique[0] ?? "") : "";
};

const usable = (raw: string) =>
  /[a-z0-9]/iu.test(raw) && !/^(?:unknown|other|n\/?a|none|null|undefined|[-?]+)$/iu.test(raw);

export const KANDR_SOURCE: Engine.SourceDefinition<KandrRow, KandrState> = {
  source: "kandr",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "kandr",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: { value: 2_500, reason: "K&R Truck Parts 2.5s serial request spacing." },
      maxBodyBytes: { value: 2 * 1024 * 1024, reason: "K&R 2 MiB HTML bound." },
    },
  },
  start: () => ({
    pages: [
      {
        key: "kandr:controls",
        kind: "directory",
        url: CONTROLS_URL,
        expectedMime: "text/html",
        followRedirects: false,
        yardCode: CODE,
      },
    ],
    initialState: { cardsByUrl: {}, totalsByCategory: {} },
  }),
  read(page, body, { state }) {
    if (page.key === "kandr:controls") {
      const urls = parseControls(body.body);

      return {
        next: urls.map((url, idx) => ({
          key: `kandr:list:${idx}:1`,
          kind: "directory",
          url,
          expectedMime: "text/html",
          followRedirects: false,
          yardCode: CODE,
        })),
      };
    }

    if (page.key.startsWith("kandr:list:")) {
      const parsed = parseListing(body.body, page.url);
      const prevTotal = state.totalsByCategory[parsed.category];

      if (prevTotal !== undefined && prevTotal !== parsed.total) {
        throw new Error(
          `K&R category ${parsed.category} stated total changed mid-crawl (${prevTotal} -> ${parsed.total}).`,
        );
      }

      const cardsByUrl = { ...state.cardsByUrl };
      const totalsByCategory = { ...state.totalsByCategory, [parsed.category]: parsed.total };
      const next: Engine.PageRequest[] = [];

      if (parsed.nextUrl !== null) {
        next.push({
          key: `kandr:list:${parsed.category}:${parsed.page + 1}`,
          kind: "directory",
          url: parsed.nextUrl,
          expectedMime: "text/html",
          followRedirects: false,
          yardCode: CODE,
        });
      }

      for (const card of parsed.cards) {
        cardsByUrl[card.url] = card.summary;
        next.push({
          key: `kandr:detail:${card.summary.category}:${card.summary.id}`,
          kind: "detail",
          url: card.url,
          expectedMime: "text/html",
          followRedirects: false,
          yardCode: CODE,
        });
      }

      return {
        // Each car card carries the yard's address, so a page without cars shows none.
        contacts:
          parsed.cards.length > 0
            ? Engine.pageContacts(CODE, body.body, ["address", "postalCode", "phone"])
            : undefined,
        next,
        state: { cardsByUrl, totalsByCategory },
      };
    }

    const card = state.cardsByUrl[page.url];

    if (card === undefined) throw new Error(`Missing K&R card summary for ${page.url}.`);
    const row = parseDetail(body.body, page.url, card, body.fetchedAt);

    return {
      cars: [{ yardCode: CODE, identityKey: `${row.category}:${row.id}`, row }],
    };
  },
  toVehicle(row, yard) {
    const claim = (name: string) => row.detailFields[name] ?? [];
    const yearRaw = scalar(claim("Year"));
    const make = scalar(claim("Vehicle Make"));
    const model = scalar(claim("Vehicle Model"));
    const year = Number(yearRaw);
    const maxYear = new Date(row.fetchedAt).getUTCFullYear() + 1;
    const vin = Engine.inventoryVin(scalar(claim("VIN")), yearRaw);

    const validVins = [
      ...new Set(
        claim("VIN").flatMap((raw) =>
          [yearRaw, ...claim("Year")].flatMap((nativeYear) => {
            const candidate = Engine.inventoryVin(raw, nativeYear);

            return candidate !== null ? [candidate] : [];
          }),
        ),
      ),
    ];

    const reasons: string[] = [];

    if (!/^\d{4}$/u.test(yearRaw) || year < 1886 || year > maxYear) {
      reasons.push("missing-or-invalid-native-year");
    }

    if (!usable(make) || !usable(model) || !/[a-z]/iu.test(make)) {
      reasons.push("missing-native-make-model");
    }

    if (vin === null) reasons.push("missing-or-conflicting-native-vin");

    const title = `${yearRaw} ${make} ${model} ${CATEGORIES[row.category]}`;
    const partMake = scalar(claim("Part Manufacturer"));
    const partModel = scalar(claim("Part Model"));

    const detailTitle = strictText(
      `${yearRaw} ${partMake} ${partModel} ${CATEGORIES[row.category]}`,
    );

    if (
      row.cardTitles.some((v) => v !== title) ||
      row.detailTitle !== detailTitle ||
      (partMake !== "" && partMake !== make) ||
      (partModel !== "" && partModel !== model) ||
      scalar(row.cardYear) !== yearRaw ||
      scalar(row.cardMake) !== make ||
      scalar(row.cardModel) !== model
    ) {
      reasons.push("native-listing-detail-identity-conflict");
    }

    if (["Year", "Vehicle Make", "Vehicle Model", "VIN"].some((k) => new Set(claim(k)).size > 1)) {
      reasons.push("conflicting-native-required-claims");
    }

    if (
      row.id === "6483483/1/81643" ||
      row.descriptions.some((d) => /^used refrigerator cabinet\.?$/iu.test(d))
    ) {
      reasons.push("component-only-scope-conflict");
    }

    const quantity = scalar(claim("Available Quantity"));

    if (quantity !== "" && (!/^\d+$/u.test(quantity) || Number(quantity) === 0)) {
      reasons.push("native-donor-unavailable-or-invalid-quantity");
    }

    if (reasons.length > 0 || vin === null) {
      return Engine.VehicleResult.rejected(
        reasons.join("; ") || "Invalid K&R donor.",
        validVins[0],
      );
    }

    const stock = scalar([...row.cardTags, ...(row.detailFields["Tag #"] ?? [])]);

    return Engine.VehicleResult.accepted({
      source: "kandr",
      vin,
      year,
      make: Engine.normalizeCanonicalMake(make),
      model,
      stockNumber: usable(stock) ? stock : null,
      imageUrl: row.imageUrl,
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
