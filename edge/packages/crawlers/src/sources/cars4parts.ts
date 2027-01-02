import {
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
  wpBalancedElements,
  wpHtmlAttribute,
  wpOneElement,
  wpText,
} from "../platforms/wp-html.ts";

const ORIGIN = "https://cars4parts.carzrus1.com";
const INVENTORY_URL = `${ORIGIN}/inventory/`;
const MAX_PAGES = 200;

type BranchCode = "heyworth" | "armington";

const YARDS = [
  buildWpYard({
    source: "cars4parts",
    code: "heyworth",
    name: "Carz R Us 1",
    operator: "Carz R Us 1",
    address: "1281 W Cleveland Street",
    city: "Heyworth",
    state: "IL",
    postalCode: "61745",
    phone: "309-220-8410",
    email: null,
    lat: 40.312453,
    lng: -88.9935285,
    websiteUrl: `${ORIGIN}/`,
    initialMinimumCount: 23,
  }),
  buildWpYard({
    source: "cars4parts",
    code: "armington",
    name: "Carz R Us 1",
    operator: "Carz R Us 1",
    address: "614 W. 3Rd Street",
    city: "Armington",
    state: "IL",
    postalCode: "61721",
    phone: "309-392-2000",
    email: null,
    lat: 40.3376265,
    lng: -89.3186942,
    websiteUrl: `${ORIGIN}/`,
    initialMinimumCount: 1,
  }),
] as const;

function parseBranch(label: string): BranchCode | null {
  if (/^Heyworth IL\b/u.test(label)) return "heyworth";

  return /^Armington IL\b/u.test(label) ? "armington" : null;
}

function ownedUrl(raw: string): URL | null {
  const url = URL.parse(raw, ORIGIN);

  return url !== null &&
    url.origin === ORIGIN &&
    url.username.length === 0 &&
    url.password.length === 0 &&
    url.search.length === 0 &&
    url.hash.length === 0
    ? url
    : null;
}

function leafUrl(raw: string): string | null {
  const url = ownedUrl(raw);

  return url !== null && /^\/inventory\/[^/]+\/$/u.test(url.pathname) ? url.href : null;
}

const attr = (tag: string, key: string): string | null => {
  const val = wpHtmlAttribute(tag, key);

  return val === null ? null : wpText(val);
};

const hasClass = (tag: string, name: string): boolean =>
  (attr(tag, "class") ?? "").split(/\s+/u).includes(name);

const claimKey = (value: string): string => value.trim().replace(/\s+/gu, " ").toLowerCase();

const singleClaim = (values: readonly string[]): string | null =>
  new Set(values.map(claimKey)).size === 1 ? (values[0] ?? null) : null;

const singleOptional = (claims: readonly string[]): string | null => {
  const values = [...new Set(claims.filter((v) => v.length > 0))];

  return values.length === 1 ? (values[0] ?? null) : null;
};

type Cars4PartsListingMeta = {
  readonly ymm: string;
  readonly branchLabel: string;
  readonly branch: BranchCode;
  readonly stock: string | null;
  readonly image: string | null;
};

type Cars4PartsState = {
  readonly makes: readonly string[];
  readonly totalPages: number | null;
  readonly rowsByUrl: Readonly<Record<string, Cars4PartsListingMeta>>;
};

export interface Cars4PartsDetailRow {
  readonly destination: string;
  readonly branch: BranchCode;
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly stockNumber: string | null;
  readonly color: string | null;
  readonly imageUrl: string | null;
}

function resultPageUrl(page: number | null): string {
  const nonce = Math.random();

  return `${ORIGIN}/wp-admin/admin-ajax.php?action=ajax_custom_search&cps_use_ajax=1&${page === null ? "" : `page=${page}&`}${nonce}`;
}

function resultPageRequest(page: number): PageRequest {
  return {
    key: `cars4parts:results:${page}`,
    kind: "directory",
    url: resultPageUrl(page === 1 ? null : page),
    expectedMime: "text/html",
    followRedirects: false,
    extraHeaders: { Accept: "text/html" },
  };
}

function parseInventoryMakes(raw: string): readonly string[] {
  const html = assertCompleteWpHtml(raw, "Cars4Parts inventory", { requireSingleBody: true });
  const form = wpOneElement(html, "form", (tag) => hasClass(tag, "advSearch"));

  if (attr(form.tag, "data-domain") !== ORIGIN) {
    throw new Error("Cars4Parts search origin is missing or changed.");
  }

  const switches = [...form.body.matchAll(/<input\b[^>]*>/giu)].flatMap(([tag]) =>
    attr(tag, "name") === "cps_use_ajax" ? [tag] : [],
  );

  if (switches.length !== 1 || attr(switches[0] ?? "", "value") !== "1") {
    throw new Error("Cars4Parts AJAX enablement control is missing or conflicting.");
  }

  const select = wpOneElement(form.body, "select", (tag) => attr(tag, "id") === "makemodel");

  const makes = wpBalancedElements(select.body, "option").flatMap((option) => {
    const value = attr(option.tag, "value");

    if (value === "") return [];

    if (value === null || value !== wpText(option.body)) {
      throw new Error("Cars4Parts make option value and label are missing or disagree.");
    }

    return [value];
  });

  if (makes.length === 0 || makes.length > 256 || new Set(makes).size !== makes.length) {
    throw new Error("Cars4Parts make boundaries are empty, oversized, or duplicated.");
  }

  return makes;
}

function parseResultsPage(raw: string, page: number) {
  if (raw.trim().length === 0) throw new Error("Cars4Parts result page is empty.");
  const html = stripWpRawText(raw);
  wpOneElement(html, "div", (tag) => hasClass(tag, "top-single-bar"));
  const results = wpOneElement(html, "div", (tag) => hasClass(tag, "hideOnSearch")).body;

  for (const [tag] of html.matchAll(/<(?:a|button|input|div)\b[^>]*>/giu)) {
    if (
      ["data-next-page", "data-next-url", "data-next-cursor"].some(
        (key) => attr(tag, key) !== null,
      ) ||
      /load.?more|page-numbers/iu.test(attr(tag, "class") ?? "") ||
      /\b(?:next|prev|last)\b/iu.test(attr(tag, "rel") ?? "")
    ) {
      throw new Error("Cars4Parts unclassified continuation control detected.");
    }
  }

  const paging = wpOneElement(results, "p", (tag) => hasClass(tag, "paging")).body;

  const pages = wpBalancedElements(paging, "a").map((item) => {
    const href = attr(item.tag, "href") ?? "";
    const match = /^javascript:manual_hashchange\((["'])(.*?)\1\)$/u.exec(href);
    const hash = match?.[2] !== undefined ? decodeURIComponent(match[2]) : "";
    const num = /^#search\/page-([1-9]\d*)\/$/u.exec(hash)?.[1];

    if (num === undefined || wpText(item.body) !== num) {
      throw new Error("Cars4Parts native pager control changed.");
    }

    return Number(num);
  });

  if (
    pages.length === 0 ||
    pages.length > MAX_PAGES ||
    pages.some((val, idx) => val !== idx + 1) ||
    !pages.includes(page)
  ) {
    throw new Error("Cars4Parts native pager is not a complete contiguous finite graph.");
  }

  const blocks = wpBalancedElements(results, "div", (tag) => hasClass(tag, "result-car"));

  if (
    wpBalancedElements(html, "div", (tag) => hasClass(tag, "result-car")).length !== blocks.length
  ) {
    throw new Error("Cars4Parts result cards exist outside the search-result region.");
  }

  const rows = blocks.map((block) => {
    const anchors = wpBalancedElements(block.body, "a");

    const destinations = anchors
      .filter(
        (item) => hasClass(item.tag, "result-car-link") || wpText(item.body) === "View Details",
      )
      .map((item) => leafUrl(attr(item.tag, "href") ?? ""));

    const destination = destinations[0];

    if (
      destination === null ||
      destination === undefined ||
      destinations.length !== 2 ||
      destinations.some((val) => val !== destination)
    ) {
      throw new Error("Cars4Parts row donor links are missing, conflicting, or unowned.");
    }

    const field = (name: string) =>
      wpText(wpOneElement(block.body, "p", (tag) => hasClass(tag, name)).body);

    const stocks = wpBalancedElements(block.body, "p", (tag) =>
      hasClass(tag, "stock-inventory"),
    ).map((item) => wpText(item.body).replace(/^Stock\s*#\s*:\s*/iu, ""));

    const imgTag = [...block.body.matchAll(/<img\b[^>]*>/giu)][0]?.[0];
    const branchLabel = field("location-tag");
    const branch = parseBranch(branchLabel);

    if (branch === null) {
      throw new Error(`Cars4Parts row has unallocated branch "${branchLabel}".`);
    }

    return {
      destination,
      ymm: field("vehicle-name"),
      branchLabel,
      branch,
      stock: stocks.length === 1 ? (stocks[0] ?? null) : null,
      image: imgTag !== undefined ? attr(imgTag, "src") : null,
    };
  });

  if (rows.length === 0 || rows.length > 200) {
    throw new Error("Cars4Parts result page is empty or oversized.");
  }

  return { pages, rows };
}

function labelledFields(raw: string, tag: "strong" | "p"): Map<string, string[]> {
  const fields = new Map<string, string[]>();

  for (const item of wpBalancedElements(raw, "li")) {
    const labels = wpBalancedElements(item.body, tag);

    if (labels.length === 0) continue;

    if (labels.length !== 1) throw new Error("Cars4Parts labelled field has multiple labels.");
    const label = wpText(labels[0]?.body ?? "");
    const text = wpText(item.body);

    if (!text.startsWith(label) || !label.endsWith(":")) {
      throw new Error("Cars4Parts field label boundary changed.");
    }

    const key = label.slice(0, -1).trim().toLowerCase();
    fields.set(key, [...(fields.get(key) ?? []), text.slice(label.length).trim()]);
  }

  return fields;
}

function normalizeProseLabel(label: string | undefined): string | undefined {
  if (label === "model year") return "year";

  if (label === "series") return "model";

  return label;
}

function proseFields(raw: string): Map<string, string[]> {
  const fields = new Map<string, string[]>();
  const text = wpText(raw).split(/\bShop by Make:/iu)[0] ?? "";

  const labels = [
    ...text.matchAll(
      /\b(Year|Make|Model|VIN|Stock|Exterior color|Color|Miles|Body|Trim|Engine|Transmission|Drivetrain|Key|Title Condition|Seller|Located at Google Maps \/ Driving Directions|Phone|Price|Vehicle Condition \/ Dealer Notes)\s*:/giu,
    ),
  ].filter((match) => !/Engine\s+$/iu.test(text.slice(0, match.index ?? 0)));

  labels.forEach((match, index) => {
    const key = (match[1] ?? "").toLowerCase();

    if (!/^(?:year|make|model|vin|stock|exterior color|color)$/u.test(key)) return;
    const start = (match.index ?? 0) + match[0].length;
    const end = labels[index + 1]?.index ?? text.length;

    const value = text.slice(start, end).replace(/^[\s\u2013\u2014-]+|[\s\u2013\u2014-]+$/gu, "");

    fields.set(key, [
      ...(fields.get(key) ?? []),
      key === "vin" ? (value.split(/\s/u)[0] ?? "") : value,
    ]);
  });

  for (const table of wpBalancedElements(raw, "table")) {
    for (const row of wpBalancedElements(table.body, "tr")) {
      const cells = [...row.body.matchAll(/<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)\s*>/giu)].map(
        (m) => wpText(m[1] ?? ""),
      );

      const label = cells[0]?.toLowerCase();
      const key = normalizeProseLabel(label);

      if (cells.length === 2 && key !== undefined && /^(?:year|make|model|vin)$/u.test(key)) {
        fields.set(key, [...(fields.get(key) ?? []), cells[1] ?? ""]);
      }
    }
  }

  for (const cell of wpBalancedElements(raw, "td")) {
    const cellLabels = wpBalancedElements(cell.body, "strong", (tag) =>
      hasClass(tag, "line-item-title"),
    );

    const cellValues = wpBalancedElements(cell.body, "span", (tag) =>
      hasClass(tag, "line-item-text"),
    );

    const label = wpText(cellLabels[0]?.body ?? "").toLowerCase();
    const key = normalizeProseLabel(label);

    if (
      cellLabels.length === 1 &&
      cellValues.length === 1 &&
      key !== undefined &&
      /^(?:year|make|model|vin)$/u.test(key)
    ) {
      fields.set(key, [...(fields.get(key) ?? []), wpText(cellValues[0]?.body ?? "")]);
    }
  }

  for (const match of text.matchAll(/\bVIN(?:\s+NUMBERS?)?\s*:?\s*([A-HJ-NPR-Z0-9]{17})\b/giu)) {
    fields.set("vin", [...(fields.get("vin") ?? []), match[1] ?? ""]);
  }

  return fields;
}

function parseDetailAndAssess(
  raw: string,
  destination: string,
  meta: Cars4PartsListingMeta,
  makes: readonly string[],
) {
  if (leafUrl(destination) !== destination) {
    throw new Error("Cars4Parts detail destination is outside owned inventory leaf graph.");
  }

  const html = assertCompleteWpHtml(raw, `Cars4Parts detail ${destination}`, {
    requireSingleBody: true,
  });

  const overview = wpOneElement(html, "div", (tag) => attr(tag, "id") === "overview").body;
  const headings = wpBalancedElements(overview, "h1").map((item) => wpText(item.body));

  if (headings.length === 0) throw new Error("Cars4Parts structured vehicle heading is missing.");

  const below = wpOneElement(html, "div", (tag) => hasClass(tag, "below_make")).body;
  const quick = wpOneElement(html, "ul", (tag) => hasClass(tag, "quick-list")).body;
  const fields = labelledFields(below, "strong");
  const glance = labelledFields(quick, "p");
  const prose = proseFields(overview);
  const narrative = wpText(overview);

  const values = (key: string) => [...(fields.get(key) ?? []), ...(glance.get(key) ?? [])];

  const canonicalClaims = [...html.matchAll(/<(?:link|meta)\b[^>]*>/giu)].flatMap(([tag]) =>
    attr(tag, "rel") === "canonical"
      ? [attr(tag, "href") ?? ""]
      : attr(tag, "property") === "og:url"
        ? [attr(tag, "content") ?? ""]
        : [],
  );

  const titles = headings.slice(0, 1);
  const subHeadings = headings.slice(1);
  const branches = [wpText(wpBalancedElements(quick, "li")[0]?.body ?? "")];

  const vins = [
    ...values("vin"),
    ...(prose.get("vin") ?? []),
    ...[...narrative.matchAll(/\b[A-HJ-NPR-Z0-9]{17}\b/giu)].map((m) => m[0]),
  ];

  const stockClaims = [...values("stock #"), ...values("stock"), ...(prose.get("stock") ?? [])];

  const colorClaims = [
    ...values("exterior color"),
    ...(prose.get("exterior color") ?? []),
    ...(prose.get("color") ?? []),
  ];

  const imageClaims = [...below.matchAll(/<img\b[^>]*>/giu)].flatMap(([tag]) => {
    const src = attr(tag, "src");

    return src === null ? [] : [src];
  });

  const reasons: string[] = [];
  const title = singleClaim(titles);
  const match = title === null ? null : /^(\d{4})\s+(.+)$/u.exec(title);
  const yearText = match?.[1] ?? "";
  const rest = match?.[2] ?? "";
  const candidates = makes.filter((m) => rest.startsWith(`${m} `));
  const make = candidates.length === 1 ? (candidates[0] ?? null) : null;
  const model = make === null ? null : rest.slice(make.length + 1).trim();

  const year =
    /^\d{4}$/u.test(yearText) && Number(yearText) >= 1886 && Number(yearText) <= 2100
      ? Number(yearText)
      : null;

  if (year === null || make === null || model === null || model.length === 0) {
    reasons.push("missing-or-ambiguous-native-ymm");
  }

  for (const [key, actual] of [
    ["year", yearText],
    ["make", make],
    ["model", model],
  ] as const) {
    if (
      actual !== null &&
      (prose.get(key) ?? []).some((val) => claimKey(val) !== claimKey(actual))
    ) {
      reasons.push(`conflicting-native-${key}`);
    }
  }

  const validVinClaims = [
    ...new Set(
      vins.flatMap((val) => {
        const parsed = inventoryVin(val, yearText);

        return parsed === null ? [] : [parsed];
      }),
    ),
  ].sort();

  const vin = singleClaim(vins)?.toUpperCase() ?? null;

  if (validVinClaims.length > 1) reasons.push("conflicting-native-vin");

  if (vin === null || inventoryVin(vin, yearText) === null) {
    reasons.push("missing-or-invalid-native-vin");
  }

  if (canonicalClaims.length !== 2 || canonicalClaims.some((val) => val !== destination)) {
    reasons.push("conflicting-or-unowned-native-destination");
  }

  const branchLabel = singleClaim(branches);
  const detailBranch = branchLabel === null ? null : parseBranch(branchLabel);

  if (detailBranch === null) reasons.push("missing-or-conflicting-native-branch");

  if (titles.some((t) => claimKey(t) !== claimKey(meta.ymm))) {
    reasons.push("conflicting-result-detail-ymm");
  }

  if (branches.some((b) => b !== meta.branchLabel)) {
    reasons.push("conflicting-result-detail-branch");
  }

  const donor =
    subHeadings.some((val) =>
      /(?:parting\s+(?:out\s+)?\d{4}\b|\bfor\s+parts\s+\d{4}\b|\b\d{4}\b.*\b(?:cheap\s+(?:oem\s+)?parts|any\s+part)\b)/iu.test(
        val,
      ),
    ) ||
    /\b(?:any\s+parts?\s+(?:you|u)\s+(?:need|want)|you\s+must\s+pull\s+your\s+own\s+part|we\s+can\s+part\s+it\s+out)\b/iu.test(
      narrative,
    );

  const retail = !donor && subHeadings.some((val) => /^for sale\b/iu.test(val));
  const role = donor ? "donor" : retail ? "retail" : "unresolved";

  if (role === "unresolved") reasons.push("unresolved-native-listing-role");

  if (role === "retail") {
    return { kind: "excluded" as const };
  }

  const allStockClaims = [...stockClaims, ...(meta.stock !== null ? [meta.stock] : [])];

  if (reasons.length > 0 || vin === null || year === null || make === null || model === null) {
    const singleStock = singleOptional(allStockClaims);
    const candidateStock = singleStock ?? meta.stock;

    return {
      kind: "rejected" as const,
      reasons: [...new Set(reasons)],
      validVinClaims,
      context: {
        stockNumber:
          candidateStock !== null && candidateStock.length <= 100 ? candidateStock : null,
        partialVin: vin,
        year,
        make: make !== null ? normalizeCanonicalMake(make) : null,
        model,
      },
    };
  }

  const allImageClaims = [...imageClaims, ...(meta.image !== null ? [meta.image] : [])];

  const stockRaw =
    new Set(allStockClaims.filter((v) => v.length > 0)).size > 1
      ? null
      : singleOptional(stockClaims);

  const colorRaw = singleOptional(colorClaims);

  const imageRaw =
    new Set(allImageClaims.filter((v) => v.length > 0)).size > 1
      ? null
      : singleOptional(imageClaims);

  const imageParsed = imageRaw === null ? null : ownedUrl(imageRaw);

  const imageUrl =
    imageParsed !== null &&
    imageParsed.href.startsWith(`${ORIGIN}/wp-content/uploads/`) &&
    /\.(?:jpe?g|png|webp)$/iu.test(imageParsed.pathname)
      ? imageParsed.href
      : null;

  return {
    kind: "accepted" as const,
    row: {
      destination,
      branch: meta.branch,
      vin,
      year,
      make: normalizeCanonicalMake(make),
      model,
      stockNumber: stockRaw !== null && stockRaw.length <= 100 ? stockRaw : null,
      color: colorRaw !== null && colorRaw.length <= 100 ? colorRaw : null,
      imageUrl,
    } satisfies Cars4PartsDetailRow,
  };
}

export const CARS4PARTS_SOURCE: SourceDefinition<Cars4PartsDetailRow, Cars4PartsState> = {
  source: "cars4parts",
  realVinConflictPolicy: "quarantine-on-identity-mismatch",
  yards: { kind: "static", yards: YARDS },
  site: {
    baseUrl: ORIGIN,
    platform: "wp-cars4parts",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: documentedOverride(1_600, "Cars4Parts legacy 1.6s serial request gap."),
      notReadMaxRatio: documentedOverride(0.1, "Preserve legacy 10% maximum rejection ratio."),
    },
  },
  start: () => ({
    pages: [
      {
        key: "cars4parts:inventory",
        kind: "config-guard",
        url: INVENTORY_URL,
        expectedMime: "text/html",
        followRedirects: false,
        extraHeaders: { Accept: "text/html" },
      },
    ],
    initialState: { makes: [], totalPages: null, rowsByUrl: {} },
  }),
  read(page, body, ctx) {
    if (page.kind === "config-guard") {
      const makes = parseInventoryMakes(body.body);

      return {
        next: [resultPageRequest(1)],
        state: { makes, totalPages: null, rowsByUrl: {} },
      };
    }

    if (page.kind === "directory") {
      const pageNum = Number(page.key.split(":").at(-1) ?? "0");
      const parsed = parseResultsPage(body.body, pageNum);
      const totalPages = ctx.state.totalPages ?? parsed.pages.length;

      if (parsed.pages.length !== totalPages) {
        throw new Error(
          `Cars4Parts total pages changed mid-crawl from ${totalPages} to ${parsed.pages.length}.`,
        );
      }

      const rowsByUrl = Object.fromEntries(Object.entries(ctx.state.rowsByUrl));

      for (const row of parsed.rows) {
        if (rowsByUrl[row.destination] === undefined) {
          rowsByUrl[row.destination] = {
            ymm: row.ymm,
            branchLabel: row.branchLabel,
            branch: row.branch,
            stock: row.stock,
            image: row.image,
          };
        }
      }

      const next: PageRequest[] = [];

      if (pageNum < totalPages) {
        next.push(resultPageRequest(pageNum + 1));
      } else {
        // Queue all unique detail pages in discovered order once all result pages are read.
        for (const [url, meta] of Object.entries(rowsByUrl)) {
          next.push({
            key: `cars4parts:detail:${url}`,
            kind: "detail",
            url,
            expectedMime: "text/html",
            followRedirects: false,
            extraHeaders: { Accept: "text/html" },
            yardCode: meta.branch,
          });
        }
      }

      return {
        contacts: parsed.rows.map(({ branch, branchLabel }) => ({
          kind: "values",
          yardCode: branch,
          values: { phone: /\bPh:\s*(.+)$/u.exec(branchLabel)?.[1] ?? null },
        })),
        next,
        state: { makes: ctx.state.makes, totalPages, rowsByUrl },
      };
    }

    const meta = ctx.state.rowsByUrl[page.url];

    if (meta === undefined) {
      throw new Error(`Cars4Parts detail ${page.url} missing listing metadata.`);
    }

    const assessed = parseDetailAndAssess(body.body, page.url, meta, ctx.state.makes);

    if (assessed.kind === "excluded") {
      return { empty: { kind: "confirmed-empty" } };
    }

    if (assessed.kind === "rejected") {
      const reason = assessed.reasons.join("; ");
      const vinForReject = assessed.validVinClaims[0] ?? null;
      const extraVins = assessed.validVinClaims.filter((v) => v !== vinForReject);

      return {
        empty: { kind: "confirmed-empty" },
        rejected: [
          {
            yardCode: meta.branch,
            vin: vinForReject,
            reason,
            context: {
              ...assessed.context,
              detailsUrl: page.url,
              extraVins: extraVins.length > 0 ? extraVins : undefined,
            },
          },
        ],
      };
    }

    return {
      cars: [
        {
          yardCode: assessed.row.branch,
          identityKey: assessed.row.vin,
          row: assessed.row,
        },
      ],
    };
  },
  toVehicle(row, yard) {
    return VehicleResult.accepted({
      source: "cars4parts",
      vin: row.vin,
      year: row.year,
      make: row.make,
      model: row.model,
      color: row.color,
      stockNumber: row.stockNumber,
      imageUrl: row.imageUrl,
      availableDate: null,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? YARDS[0].lat ?? 0,
      lng: yard.lng ?? YARDS[0].lng ?? 0,
      section: null,
      row: null,
      space: null,
      detailsUrl: row.destination,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
