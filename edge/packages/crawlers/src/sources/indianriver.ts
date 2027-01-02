import {
  VehicleResult,
  documentedOverride,
  inventoryVin,
  normalizeCanonicalMake,
  pageContacts,
  type PageRequest,
  type RawRowObservation,
  type RejectedRowObservation,
  type SourceDefinition,
} from "../engine/public.ts";
import {
  assertCompleteWpHtml,
  buildWpYard,
  parseUsSlashDate,
  wpBalancedElements,
  wpHtmlAttribute,
  wpText,
} from "../platforms/wp-html.ts";
import { parseWpInventoryPagination, parseWpInventoryTable } from "../platforms/wp-inventory.ts";

const ORIGIN = "https://indianriverautosalvage.com";
const OWNER_URL = `${ORIGIN}/`;
const CATALOG_URL = `${ORIGIN}/inventory-3/`;
const PAGE_SIZE = 500;
const MAX_PAGES = 20;

const COLUMNS = [
  { className: "inventory_year", headerText: "Year:" },
  { className: "inventory_make", headerText: "Make:" },
  { className: "inventory_model", headerText: "Model:" },
  { className: "inventory_description", headerText: "Reference:" },
  { className: "inventory_number", headerText: "Row:" },
  { className: "inventory_date_added", headerText: "Arrival Date:" },
  { className: "inventory_name", headerText: "Name:" },
] as const;

const YARD = buildWpYard({
  source: "indianriver",
  code: "vero-beach",
  name: "Indian River U-Pull-It",
  operator: "Indian River U-Pull-It",
  address: "4600 45th St",
  city: "Vero Beach",
  state: "FL",
  postalCode: "32967",
  phone: "772-569-1563",
  email: "irscrapmetal@yahoo.com",
  lat: 27.675247000555,
  lng: -80.432334987156,
  websiteUrl: OWNER_URL,
  initialMinimumCount: 349,
});

function pageUrl(index: number): string {
  if (index === 0) return CATALOG_URL;

  return `${CATALOG_URL}?inventory_page=${index}&status=0&status_all=0&status_label=Status&sort_label=Sort+By&categories=1&button=Search&search_label=Search+For&inventory_search=&sortby=inventory_number&sortdir=&inventory_sort_by=inventory_number&inventory_category_id=&inventory_status=`;
}

function expectedPaginationHref(pageIndex: number): string {
  const full =
    pageIndex === 0
      ? pageUrl(1).replace("inventory_page=1", "inventory_page=0")
      : pageUrl(pageIndex);

  return full.replace("/inventory-3/?", "/inventory-3?");
}

function pageRequest(index: number): PageRequest {
  return {
    key: `indianriver:page:${index}`,
    kind: "listing",
    url: pageUrl(index),
    expectedMime: "text/html",
    followRedirects: false,
    extraHeaders: { Accept: "text/html" },
    yardCode: YARD.code,
  };
}

type IndianriverBufferedRow = readonly [
  id: string,
  year: string,
  make: string,
  model: string,
  vinRaw: string,
  arrivalRaw: string,
];

type IndianriverState = {
  readonly expectedTotal: number | null;
  readonly seenIds: readonly string[];
  readonly bufferedRows: readonly IndianriverBufferedRow[];
};

export interface IndianriverRow {
  readonly id: string;
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly availableDate: string | null;
}

const usable = (v: string): boolean =>
  v.length > 0 &&
  v.length <= 200 &&
  /[A-Z0-9]/iu.test(v) &&
  !/^(?:unknown|other|n\/?a|null|none|undefined)$/iu.test(v);

function parseStrictArrivalDate(raw: string): string | null {
  return /^\d{2}\/\d{2}\/\d{4}$/u.test(raw) ? parseUsSlashDate(raw, "iso-date") : null;
}

function verifyOwnerPage(raw: string): void {
  const html = assertCompleteWpHtml(raw, "Indian River owner", { requireSingleBody: true });
  const body = wpText(html);

  const required = [
    YARD.name,
    "Visit the auto salvage yard of Indian River U-Pull-It",
    "Inventory",
  ];

  if (!required.every((s) => body.includes(s))) {
    throw new Error("Indian River owned-yard identity changed.");
  }

  const hasInventoryLink = wpBalancedElements(html, "a").some(
    (a) =>
      wpText(wpHtmlAttribute(a.tag, "href") ?? "") === CATALOG_URL &&
      wpText(a.body) === "Inventory",
  );

  if (!hasInventoryLink) {
    throw new Error("Indian River native inventory destination link changed.");
  }
}

export const INDIANRIVER_SOURCE: SourceDefinition<IndianriverRow, IndianriverState> = {
  source: "indianriver",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "wp-inventory",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: documentedOverride(2_500, "Indian River legacy 2.5s serial request gap."),
      notReadMaxRatio: documentedOverride(0.1, "Preserve legacy 10% maximum rejection ratio."),
    },
  },
  start: () => ({
    pages: [
      {
        key: "indianriver:owner",
        kind: "owner-guard",
        url: OWNER_URL,
        expectedMime: "text/html",
        followRedirects: false,
        extraHeaders: { Accept: "text/html" },
        yardCode: YARD.code,
      },
    ],
    initialState: { expectedTotal: null, seenIds: [], bufferedRows: [] },
  }),
  read(page, body, ctx) {
    if (page.kind === "owner-guard") {
      verifyOwnerPage(body.body);

      return {
        contacts: pageContacts(YARD.code, body.body, ["address", "postalCode", "phone"]),
        next: [pageRequest(0)],
      };
    }

    const index = Number(page.key.split(":").at(-1) ?? "0");

    const html = assertCompleteWpHtml(body.body, `Indian River page ${index}`, {
      requireSingleBody: true,
    });

    const tableRows = parseWpInventoryTable(html, {
      label: "Indian River",
      columns: COLUMNS,
      maxRows: PAGE_SIZE,
      maxFieldLength: 2000,
    });

    const { total, pages } = parseWpInventoryPagination(html, {
      label: "Indian River",
      origin: ORIGIN,
      index,
      pageSize: PAGE_SIZE,
      maxPages: MAX_PAGES,
      rowCount: tableRows.length,
      expectedHrefForPage: expectedPaginationHref,
    });

    if (ctx.state.expectedTotal !== null && total !== ctx.state.expectedTotal) {
      throw new Error(
        `Indian River total changed mid-census from ${ctx.state.expectedTotal} to ${total}.`,
      );
    }

    const seenIds = new Set<string>(ctx.state.seenIds);
    const bufferedRows: IndianriverBufferedRow[] = [...ctx.state.bufferedRows];

    for (const tr of tableRows) {
      if (seenIds.has(tr.itemId)) {
        throw new Error(`Indian River page ${index} repeated item ID ${tr.itemId}.`);
      }

      seenIds.add(tr.itemId);
      bufferedRows.push([
        tr.itemId,
        tr.cells[0] ?? "",
        tr.cells[1] ?? "",
        tr.cells[2] ?? "",
        tr.cells[4] ?? "",
        tr.cells[5] ?? "",
      ]);
    }

    if (index + 1 < pages) {
      return {
        bufferedCount: tableRows.length,
        next: [pageRequest(index + 1)],
        state: {
          expectedTotal: total,
          seenIds: [...seenIds],
          bufferedRows,
        },
      };
    }

    if (bufferedRows.length !== total) {
      throw new Error(
        `Indian River collected ${bufferedRows.length} rows across ${pages} pages; expected ${total}.`,
      );
    }

    // Track non-empty YMM claims and dates per VIN across all pages so duplicate rows
    // with conflicting YMM reject all sightings and conflicting arrival dates null out.
    const claims = new Map<
      string,
      { readonly year: Set<string>; readonly make: Set<string>; readonly model: Set<string> }
    >();

    for (const [, yr, mk, md, vinRaw] of bufferedRows) {
      const vin = inventoryVin(vinRaw, yr);

      if (vin === null) continue;
      const entry = claims.get(vin) ?? { year: new Set(), make: new Set(), model: new Set() };

      if (yr.length > 0) entry.year.add(yr);

      if (mk.length > 0) entry.make.add(mk);

      if (md.length > 0) entry.model.add(md);
      claims.set(vin, entry);
    }

    const conflictingVins = new Set<string>();

    for (const [vin, c] of claims) {
      if (c.year.size > 1 || c.make.size > 1 || c.model.size > 1) conflictingVins.add(vin);
    }

    const datesByVin = new Map<string, Set<string>>();
    const validRowsByVin = new Map<string, IndianriverRow>();
    const rejected: RejectedRowObservation[] = [];

    for (const [itemId, yearStr, makeRaw, modelRaw, vinRaw, arrivalRaw] of bufferedRows) {
      const vin = inventoryVin(vinRaw, yearStr);
      const yearNum = /^\d{4}$/u.test(yearStr) ? Number(yearStr) : 0;

      const reasons: string[] = [];

      if (vin === null) reasons.push("missing-or-invalid-vin");

      if (yearNum < 1886 || yearNum > 2100) reasons.push("missing-or-invalid-year");

      if (!usable(makeRaw) || !usable(modelRaw)) reasons.push("missing-or-invalid-make-model");

      if (vin !== null && conflictingVins.has(vin)) {
        reasons.push("conflicting-native-required-identity");
      }

      if (vin === null || reasons.length > 0) {
        rejected.push({
          yardCode: YARD.code,
          vin,
          reason: reasons.join("; "),
          context: {
            partialVin: vinRaw || null,
            year: yearNum > 0 ? yearNum : null,
            make: makeRaw || null,
            model: modelRaw || null,
          },
        });
        continue;
      }

      const arrival = parseStrictArrivalDate(arrivalRaw);
      const dateSet = datesByVin.get(vin) ?? new Set<string>();

      if (arrival !== null) dateSet.add(arrival);
      datesByVin.set(vin, dateSet);

      if (!validRowsByVin.has(vin)) {
        validRowsByVin.set(vin, {
          id: itemId,
          vin,
          year: yearNum,
          make: normalizeCanonicalMake(makeRaw),
          model: modelRaw,
          availableDate: arrival,
        });
      }
    }

    const cars: RawRowObservation<IndianriverRow>[] = [];

    for (const [vin, row] of validRowsByVin) {
      const dates = datesByVin.get(vin);
      const resolvedDate = dates?.size === 1 ? ([...dates][0] ?? null) : null;

      cars.push({
        yardCode: YARD.code,
        identityKey: vin,
        row: { ...row, availableDate: resolvedDate },
      });
    }

    return {
      cars,
      rejected,
      empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
      state: { expectedTotal: total, seenIds: [...seenIds], bufferedRows: [] },
    };
  },
  toVehicle(row, yard) {
    return VehicleResult.accepted({
      source: "indianriver",
      vin: row.vin,
      year: row.year,
      make: row.make,
      model: row.model,
      color: null,
      stockNumber: null,
      imageUrl: null,
      availableDate: row.availableDate,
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
      detailsUrl: CATALOG_URL,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
