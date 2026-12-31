import {
  VehicleResult,
  documentedOverride,
  inventoryVin,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  type PageRequest,
  type SourceDefinition,
} from "../engine/public.ts";
import {
  assertCompleteWpHtml,
  buildWpYard,
  decodeWpEntities,
  parseUsSlashDate,
  wpHtmlAttribute,
  wpText,
} from "../platforms/wp-html.ts";
import { parseWpInventoryTable } from "../platforms/wp-inventory.ts";

const ORIGIN = "https://rightwayautorecycling.com";
const INVENTORY_URL = `${ORIGIN}/vehicle-search/`;
const SCRIPT_PATHNAME = "/wp-content/plugins/wp-inventory-manager/js/wpinventory.js";
const SCRIPT_VER_RE = /^[a-z0-9._-]{1,64}$/iu;

const RIGHTWAY_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

const COLUMNS = [
  { className: "inventory_date_added", headerText: "Date Added", requireHeaderClass: true },
  { className: "inventory_year", headerText: "Year", requireHeaderClass: true },
  { className: "inventory_make", headerText: "Make", requireHeaderClass: true },
  { className: "inventory_model", headerText: "Model", requireHeaderClass: true },
  { className: "inventory_number", headerText: "Stock #", requireHeaderClass: true },
  { className: "inventory_fob", headerText: "Color", requireHeaderClass: true },
  { className: "inventory_serial", headerText: "VIN", requireHeaderClass: true },
] as const;

const YARD = buildWpYard({
  source: "rightway",
  code: "decaturville",
  name: "Rightway Auto Recycling",
  operator: "Rightway Auto Recycling",
  address: "7945 TN-100 W",
  city: "Decaturville",
  state: "TN",
  postalCode: "38329",
  phone: "731-549-3179",
  email: null,
  lat: 35.5290422,
  lng: -88.2404327,
  websiteUrl: INVENTORY_URL,
  initialMinimumCount: 181,
});

type RightwayState = {
  readonly pricesUrl: string | null;
};

export interface RightwayRow {
  readonly dateAdded: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly stock: string;
  readonly color: string;
  readonly vin: string;
  readonly nativeUrl: string;
  readonly pricesUrl: string | null;
}

const strictOpts = { strict: true, allowedNamed: RIGHTWAY_ENTITIES } as const;

const parseStock = (raw: string): string | null =>
  /^\d{1,2}-\d{1,3}-\d{2}$/u.test(raw) ? raw : null;

interface RightwayOwnerInfo {
  readonly pricesUrl: string | null;
}

function verifyOwnerPage(raw: string): RightwayOwnerInfo {
  const html = assertCompleteWpHtml(raw, "Rightway home");
  const plain = wpText(html, strictOpts);
  const links = [...html.matchAll(/<a\b[^>]*>/giu)].map(([tag]) => wpHtmlAttribute(tag, "href"));

  if (
    !plain.includes("Rightway Auto Recycling is a you-pull-it yard") ||
    !plain.includes("Vehicle List Inventory changes daily") ||
    !plain.includes("We are located at 7945 TN 100 W. Decaturville, TN 38329") ||
    !plain.includes("731-549-3179") ||
    !links.includes(INVENTORY_URL)
  ) {
    throw new Error("Official Rightway active yard identity changed.");
  }

  const priceUrl = `${ORIGIN}/price-list/`;

  return { pricesUrl: links.includes(priceUrl) ? priceUrl : null };
}

function verifyPaginationScript(raw: string): void {
  if (
    !raw.includes("$( 'table.wpinventory_loop' ).DataTable();") ||
    /\b(?:serverSide|bServerSide|sAjaxSource|ajax)\b/u.test(raw)
  ) {
    throw new Error("Rightway pagination script changed away from client-side DataTable().");
  }
}

interface ParsedCatalog {
  readonly rows: readonly RightwayRow[];
  readonly scriptUrl: string;
}

function extractPaginationScriptUrl(raw: string): string {
  const scripts = [
    ...raw.replace(/<!--[\s\S]*?-->/gu, "").matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/giu),
  ];

  const invScripts = scripts.filter(
    (s) => wpHtmlAttribute(s[1] ?? "", "id") === "wpinventory-common-js",
  );

  const hasInlinePaginationScript = scripts.some(
    (s) =>
      wpHtmlAttribute(s[1] ?? "", "src") === null &&
      /\b(?:DataTable|dataTable|serverSide)\b|wpinventory_loop/u.test(s[2] ?? ""),
  );

  const invScript = invScripts[0];
  const rawSrc = invScript !== undefined ? wpHtmlAttribute(invScript[1] ?? "", "src") : null;
  const inlineBody = invScript?.[2]?.trim() ?? "";

  const scriptUrl =
    rawSrc !== null && rawSrc.trim().length > 0
      ? URL.parse(decodeWpEntities(rawSrc.trim(), strictOpts))
      : null;

  const ver = scriptUrl?.searchParams.get("ver") ?? null;

  const validQuery =
    scriptUrl !== null &&
    (scriptUrl.searchParams.size === 0 ||
      (scriptUrl.searchParams.size === 1 && ver !== null && SCRIPT_VER_RE.test(ver)));

  if (
    invScripts.length !== 1 ||
    inlineBody.length > 0 ||
    hasInlinePaginationScript ||
    scriptUrl === null ||
    scriptUrl.origin !== ORIGIN ||
    scriptUrl.username.length > 0 ||
    scriptUrl.password.length > 0 ||
    scriptUrl.hash.length > 0 ||
    scriptUrl.pathname !== SCRIPT_PATHNAME ||
    !validQuery
  ) {
    throw new Error("Rightway inline pagination contract changed.");
  }

  return scriptUrl.href;
}

function parseCatalog(raw: string, pricesUrl: string | null): ParsedCatalog {
  const html = assertCompleteWpHtml(raw, "Rightway catalog");
  const plain = wpText(html, strictOpts);

  if (
    !plain.includes("check which parts are still available on each vehicle") ||
    !plain.includes("7945 TN-100 Decaturville, TN 38329") ||
    !plain.includes("731-549-3179")
  ) {
    throw new Error("Rightway inventory no longer confirms verified active yard.");
  }

  if (
    /<form\b/iu.test(html) ||
    /\brel\s*=\s*["']?next\b|\bclass\s*=\s*["'][^"']*\b(?:pagination|page-numbers)\b/iu.test(html)
  ) {
    throw new Error("Rightway exposes an unprocessed filter or pagination control.");
  }

  for (const [tag] of html.matchAll(/<a\b[^>]*>/giu)) {
    const href = wpHtmlAttribute(tag, "href");
    const url = href === null ? null : URL.parse(decodeWpEntities(href, strictOpts), INVENTORY_URL);

    if (
      url?.origin === ORIGIN &&
      ([...url.searchParams.keys()].some((k) =>
        /^(?:page|paged|offset|inventory_page)$/iu.test(k),
      ) ||
        (url.pathname === "/vehicle-search/" &&
          [...url.searchParams.keys()].some((k) => k !== "inventory_id")))
    ) {
      throw new Error("Rightway exposes an unprocessed filter or pagination link.");
    }
  }

  const scriptUrl = extractPaginationScriptUrl(raw);

  const tableRows = parseWpInventoryTable(html, {
    label: "Rightway",
    columns: COLUMNS,
    requireLoopAllClasses: true,
    decodeOpts: strictOpts,
    itemUrlOrigin: ORIGIN,
    itemUrlPath: "/vehicle-search/",
    requireCellAnchorUrl: true,
    maxFieldLength: 300,
  });

  const seenVins = new Set<string>();
  const seenStocks = new Set<string>();
  const seenUrls = new Set<string>();

  const rows = tableRows.map((tr): RightwayRow => {
    const year = tr.cells[1] ?? "";
    const stock = tr.cells[4] ?? "";
    const vinRaw = tr.cells[6] ?? "";
    const nativeUrl = tr.itemUrl ?? "";
    const vin = inventoryVin(vinRaw, year);
    const parsedStock = parseStock(stock);

    if (
      (vin !== null && seenVins.has(vin)) ||
      (parsedStock !== null && seenStocks.has(parsedStock)) ||
      seenUrls.has(nativeUrl)
    ) {
      throw new Error("Rightway catalog has duplicate valid VIN, stock, or donor URL.");
    }

    if (vin !== null) seenVins.add(vin);

    if (parsedStock !== null) seenStocks.add(parsedStock);
    seenUrls.add(nativeUrl);

    return {
      dateAdded: tr.cells[0] ?? "",
      year,
      make: tr.cells[2] ?? "",
      model: tr.cells[3] ?? "",
      stock,
      color: tr.cells[5] ?? "",
      vin: vinRaw,
      nativeUrl,
      pricesUrl,
    };
  });

  return { rows, scriptUrl };
}

const scriptRequest = (url: string): PageRequest => ({
  key: "rightway:script",
  kind: "config-guard",
  url,
  expectedMime: "text/html",
  allowedContentTypes: ["application/javascript", "text/javascript"],
  followRedirects: false,
  yardCode: YARD.code,
});

const catalogRequest = (): PageRequest => ({
  key: "rightway:catalog",
  kind: "listing",
  url: INVENTORY_URL,
  expectedMime: "text/html",
  followRedirects: false,
  yardCode: YARD.code,
});

export const RIGHTWAY_SOURCE: SourceDefinition<RightwayRow, RightwayState> = {
  source: "rightway",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "wp-inventory",
    transport: "http",
    limits: {
      spacingMs: documentedOverride(1_600, "Rightway legacy 1.6s serial request gap."),
      notReadMaxRatio: documentedOverride(0.1, "Preserve legacy 10% maximum rejection ratio."),
    },
  },
  start: () => ({
    pages: [
      {
        key: "rightway:home",
        kind: "owner-guard",
        url: `${ORIGIN}/`,
        expectedMime: "text/html",
        followRedirects: false,
        yardCode: YARD.code,
      },
    ],
    initialState: { pricesUrl: null },
  }),
  read(page, body, ctx) {
    if (page.kind === "owner-guard") {
      const { pricesUrl } = verifyOwnerPage(body.body);

      return {
        next: [catalogRequest()],
        state: { pricesUrl },
      };
    }

    if (page.kind === "config-guard") {
      verifyPaginationScript(body.body);

      return {};
    }

    const { rows, scriptUrl } = parseCatalog(body.body, ctx.state.pricesUrl);

    return {
      next: [scriptRequest(scriptUrl)],
      cars: rows.map((row) => ({
        yardCode: YARD.code,
        identityKey: row.nativeUrl,
        row,
      })),
    };
  },
  toVehicle(row, yard) {
    const vin = inventoryVin(row.vin, row.year);
    const year = /^\d{4}$/u.test(row.year) ? Number(row.year) : null;
    const make = normalizeCanonicalMake(row.make);
    const model = row.model.trim();
    const unknown = /^(?:other|unknown|none|n\/a|-)$/iu;

    if (
      vin === null ||
      year === null ||
      year < 1886 ||
      year > 2100 ||
      make.length === 0 ||
      unknown.test(make) ||
      model.length === 0 ||
      unknown.test(model)
    ) {
      return VehicleResult.rejected(
        vin === null ? "Invalid or missing VIN." : "Invalid required YMM.",
        vin ?? undefined,
        {
          stockNumber: parseStock(row.stock),
          partialVin: row.vin || null,
          year,
          make: make || null,
          model: model || null,
        },
      );
    }

    const color =
      /^[a-z]+(?:[ /-][a-z]+)*$/iu.test(row.color) && !unknown.test(row.color)
        ? normalizeCanonicalColor(row.color)
        : null;

    return VehicleResult.accepted({
      source: "rightway",
      vin,
      year,
      make,
      model,
      color,
      stockNumber: parseStock(row.stock),
      imageUrl: null,
      availableDate: parseUsSlashDate(row.dateAdded, "iso-timestamp"),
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
      detailsUrl: row.nativeUrl,
      partsUrl: null,
      pricesUrl: row.pricesUrl,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
