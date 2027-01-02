import * as Engine from "../engine/public.ts";
import { documentedOverride } from "../engine/public.ts";
import {
  acceptYardVehicle,
  assertCompleteHtml,
  decodeStrictHtmlText,
  extractTableSections,
  guardFailure,
  htmlPageRequest,
  yardDefinition,
  parseUsSlashDate,
  readTagAttribute,
} from "../platforms/html-table.ts";

const DISCLAIMER =
  "Since we are continuously updating our inventory, the information you are viewing is approximately 90% accurate. Pull & Save Auto Parts cannot confirm or deny locations or parts availability.";

const MAX_RECORDS = 10_000;
const EXTRA_ENTITIES: ReadonlyMap<string, string> = new Map([["copy", "©"]]);

const FIELDS = [
  "view",
  "Image",
  "Stock_Ticket",
  "Row",
  "Date_Set",
  "Vin",
  "Year",
  "Make",
  "Model",
] as const;

const LABELS = [
  "",
  "Image",
  "Stock Ticket",
  "Row",
  "Date Set",
  "Vin",
  "Year",
  "Make",
  "Model",
] as const;

const YARD_SPECS = [
  {
    yard: yardDefinition({
      source: "pullsavewa",
      code: "mead",
      name: "Pull & Save Auto Parts, Mead",
      operator: "Pull & Save Auto Parts",
      address: "11125 N Market St",
      city: "Mead",
      state: "WA",
      stateName: "Washington",
      postalCode: "99021",
      lat: 47.758733,
      lng: -117.357121,
      websiteUrl: "http://www.pullandsave.com/north/home.htm",
      phone: "509-928-4000",
      email: null,
      initialMinimumCount: 344,
    }),
    contactFields: ["address", "postalCode", "phone"],
    inventoryUrl: "https://newautopart.net/includes/pullandsave/mead/yard_locationslist.php",
  },
  {
    yard: yardDefinition({
      source: "pullsavewa",
      code: "spokane",
      name: "Pull & Save Auto Parts, Spokane Valley",
      operator: "Pull & Save Auto Parts",
      address: "10414 E Knox Ave",
      city: "Spokane Valley",
      state: "WA",
      stateName: "Washington",
      postalCode: "99206",
      lat: 47.676894,
      lng: -117.265031,
      websiteUrl: "http://www.pullandsave.com/home.htm",
      phone: "509-921-8000",
      email: null,
      initialMinimumCount: 344,
    }),
    // The page shortens this yard's street and city, so those would always differ.
    contactFields: ["postalCode", "phone"],
    inventoryUrl: "https://newautopart.net/includes/pullandsave/spokane/yard_locationslist.php",
  },
] as const;

type YardSpec = (typeof YARD_SPECS)[number];

const SPEC_BY_CODE = new Map<string, YardSpec>(YARD_SPECS.map((s) => [s.yard.code, s]));

interface PullsavewaRow {
  readonly stock: string;
  readonly row: string;
  readonly date: string;
  readonly vin: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly detailsUrl: string;
  readonly nativeImageUrl: string | null;
  readonly fetchedAt: number;
}

type FirstPageSummary = {
  readonly total: number;
  readonly controls: Readonly<Record<string, string>>;
};

type PullsavewaState = {
  readonly firstByYard: Readonly<Record<string, FirstPageSummary>>;
};

function strictText(raw: string): string {
  return decodeStrictHtmlText(raw, { extraEntities: EXTRA_ENTITIES });
}

function optionalText(raw: string): string {
  return decodeStrictHtmlText(raw, { extraEntities: EXTRA_ENTITIES, optional: true });
}

function missingDescription(value: string): boolean {
  return (
    /^(?:|other|unknown|none|null|na|0+)$/u.test(value.toLowerCase().replace(/[\s/_.-]+/gu, "")) ||
    !/[A-Z0-9]/iu.test(value)
  );
}

function cleanStock(raw: string): string | null {
  return !missingDescription(raw) && /^[A-Z0-9]{1,30}$/iu.test(raw) ? raw : null;
}

function controlKey(r: Omit<PullsavewaRow, "fetchedAt">): string {
  return JSON.stringify([r.stock, r.row, r.date, r.vin, r.year, r.make, r.model, r.detailsUrl]);
}

function parseDetailUrl(cell: string, stock: string, spec: YardSpec): string {
  const links = [...cell.matchAll(/<a\b[^>]*>/giu)];
  const href = links[0] !== undefined ? readTagAttribute(links[0][0], "href") : null;
  const url = href === null ? null : URL.parse(strictText(href), spec.inventoryUrl);
  const entries = url !== null ? [...url.searchParams.entries()] : [];
  const nativeStock = url?.searchParams.get("Stock_Ticket");

  if (
    links.length !== 1 ||
    url === null ||
    url.origin !== "https://newautopart.net" ||
    url.pathname !== `/includes/pullandsave/${spec.yard.code}/yard_locationsview.php` ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hash.length > 0 ||
    entries.length !== 2 ||
    url.searchParams.get("showdetail") !== "" ||
    nativeStock === null ||
    nativeStock === undefined ||
    !/^[A-Z0-9]{1,30}$/iu.test(nativeStock) ||
    (cleanStock(stock) !== null && stock !== nativeStock)
  ) {
    throw new Error("Pull & Save donor destination or native stock ownership changed.");
  }

  return url.href;
}

function parsePhotoRef(
  cell: string,
  detailsUrl: string,
  stock: string,
  spec: YardSpec,
): string | null {
  try {
    if (parseDetailUrl(cell, stock, spec) !== detailsUrl) return null;
    const images = [...cell.matchAll(/<img\b[^>]*>/giu)];
    const tag = images[0]?.[0];

    if (images.length !== 1 || tag === undefined) return null;
    const anchored = /<a\b[^>]*>([\s\S]*?)<\/a\s*>/iu.exec(cell)?.[1];

    if (anchored === undefined || !anchored.includes(tag)) return null;
    const raw = readTagAttribute(tag, "data-src") ?? readTagAttribute(tag, "src");

    if (raw === null || /[<>\s]/u.test(raw)) return null;
    const decoded = optionalText(raw);

    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function validatePhotoUrl(r: PullsavewaRow, yardCode: string): string | null {
  if (r.nativeImageUrl === null) return null;
  const photo = URL.parse(r.nativeImageUrl);
  const detail = URL.parse(r.detailsUrl);
  const stock = cleanStock(r.stock);
  const nativeStock = detail?.searchParams.get("Stock_Ticket");

  return photo !== null &&
    photo.href === r.nativeImageUrl &&
    photo.origin === "https://newautopart.net" &&
    !photo.username &&
    !photo.password &&
    !photo.search &&
    !photo.hash &&
    new RegExp(`^/includes/pullandsave/${yardCode}_photos/[1-9]\\d{0,11}_01\\.jpg$`, "u").test(
      photo.pathname,
    ) &&
    detail !== null &&
    detail.origin === photo.origin &&
    detail.pathname === `/includes/pullandsave/${yardCode}/yard_locationsview.php` &&
    !detail.username &&
    !detail.password &&
    !detail.hash &&
    [...detail.searchParams].length === 2 &&
    detail.searchParams.get("showdetail") === "" &&
    nativeStock !== null &&
    nativeStock !== undefined &&
    /^[A-Z0-9]{1,30}$/iu.test(nativeStock) &&
    (stock === null || stock === nativeStock)
    ? photo.href
    : null;
}

function namedCells(row: string, cellTag: "th" | "td"): string[] {
  const pattern = new RegExp(`<${cellTag}\\b[^>]*>[\\s\\S]*?<\\/${cellTag}\\s*>`, "giu");
  const matches = [...row.matchAll(pattern)];

  if (matches.length !== FIELDS.length || row.replace(pattern, "").trim().length > 0) {
    throw new Error("Pull & Save inventory cell count changed.");
  }

  return matches.map(([raw], index) => {
    const opening = raw.slice(0, raw.indexOf(">") + 1);
    const value = raw.slice(opening.length).replace(new RegExp(`<\\/${cellTag}\\s*>$`, "iu"), "");

    if (
      readTagAttribute(opening, "data-name") !== FIELDS[index] ||
      /<\/?(?:tr|th|td)\b/iu.test(value)
    ) {
      throw new Error("Pull & Save inventory fields are reordered or incomplete.");
    }

    return value;
  });
}

function parsePhpPage(html: string, spec: YardSpec, kind: "first" | "all") {
  const clean = assertCompleteHtml(html, `Pull & Save ${spec.yard.code}`);

  const disclaimers = [
    ...clean.matchAll(
      /Since we are continuously updating[\s\S]*?locations or parts availability\./gu,
    ),
  ];

  if (disclaimers.length !== 1 || strictText(disclaimers[0]?.[0] ?? "") !== DISCLAIMER) {
    throw new Error("Pull & Save current inventory disclaimer changed.");
  }

  const filters = [...html.matchAll(/fyard_locationslistsrch\.filterList\s*=\s*([^;]+);/gu)];

  const searches = [...clean.matchAll(/(<form\b[^>]*>)([\s\S]*?)<\/form\s*>/giu)].filter(
    (m) => readTagAttribute(m[1] ?? "", "name") === "fyard_locationslistsrch",
  );

  const search = searches[0];
  const searchInputs = [...(search?.[2] ?? "").matchAll(/<input\b[^>]*>/giu)];

  const expectedSearch = new Map([
    ["cmd", "search"],
    ["t", "yard_locations"],
    ["psearch", ""],
    ["psearchtype", ""],
  ]);

  if (
    filters.length !== 1 ||
    filters[0]?.[1]?.trim() !== "null" ||
    searches.length !== 1 ||
    readTagAttribute(search?.[1] ?? "", "action") !== "yard_locationslist.php" ||
    searchInputs.length !== expectedSearch.size ||
    new Set(searchInputs.map(([tag]) => readTagAttribute(tag, "name"))).size !==
      expectedSearch.size ||
    searchInputs.some(
      ([tag]) =>
        expectedSearch.get(readTagAttribute(tag, "name") ?? "") !== readTagAttribute(tag, "value"),
    )
  ) {
    throw new Error("Pull & Save native search/filter scope changed.");
  }

  const openings = [...clean.matchAll(/<table\b[^>]*>/giu)].filter(
    ([tag]) => readTagAttribute(tag, "id") === "tbl_yard_locationslist",
  );

  const tables = [...clean.matchAll(/(<table\b[^>]*>)([\s\S]*?)<\/table\s*>/giu)].filter(
    (m) => readTagAttribute(m[1] ?? "", "id") === "tbl_yard_locationslist",
  );

  const tableContent = tables[0]?.[2];

  if (openings.length !== 1 || tables.length !== 1 || tableContent === undefined) {
    throw new Error("Expected one complete Pull & Save #tbl_yard_locationslist table.");
  }

  const { head, body } = extractTableSections(tableContent);
  const heading = /^\s*<tr\b[^>]*>([\s\S]*?)<\/tr\s*>\s*$/iu.exec(head)?.[1];

  if (
    heading === undefined ||
    namedCells(heading, "th").some((value, i) => strictText(value) !== LABELS[i])
  ) {
    throw new Error("Pull & Save inventory headings changed.");
  }

  const rowRe = /(<tr\b[^>]*>)([\s\S]*?)<\/tr\s*>/giu;
  const rows = [...body.matchAll(rowRe)];

  if (rows.length === 0 || rows.length > MAX_RECORDS || body.replace(rowRe, "").trim().length > 0) {
    throw new Error("Pull & Save inventory rows are empty, oversized, or incomplete.");
  }

  const records = rows.map((match, i): Omit<PullsavewaRow, "fetchedAt"> => {
    const tag = match[1] ?? "";

    if (
      readTagAttribute(tag, "data-rowindex") !== String(i + 1) ||
      readTagAttribute(tag, "id") !== `r${i + 1}_yard_locations` ||
      readTagAttribute(tag, "data-rowtype") !== "1"
    ) {
      throw new Error("Pull & Save native row numbering changed.");
    }

    const rawCells = namedCells(match[2] ?? "", "td");

    const values = rawCells.map((v, idx) =>
      idx < 2 ? "" : idx < 5 ? optionalText(v) : strictText(v),
    );

    const stock = values[2] ?? "";
    const detailsUrl = parseDetailUrl(rawCells[0] ?? "", stock, spec);

    return {
      stock,
      row: values[3] ?? "",
      date: values[4] ?? "",
      vin: values[5] ?? "",
      year: values[6] ?? "",
      make: values[7] ?? "",
      model: values[8] ?? "",
      detailsUrl,
      nativeImageUrl: parsePhotoRef(rawCells[1] ?? "", detailsUrl, stock, spec),
    };
  });

  if (
    new Set(records.map((r) => new URL(r.detailsUrl).searchParams.get("Stock_Ticket"))).size !==
    records.length
  ) {
    throw new Error("Pull & Save catalog has duplicate native stock identities.");
  }

  const forms = [...clean.matchAll(/(<form\b[^>]*>)([\s\S]*?)<\/form\s*>/giu)].filter(
    (m) => readTagAttribute(m[1] ?? "", "name") === "ew-pager-form",
  );

  if (forms.length !== 2) {
    throw new Error("Pull & Save native pager forms changed.");
  }

  const ranges: string[] = [];

  for (const form of forms) {
    const tag = form[1] ?? "";
    const method = readTagAttribute(tag, "method");
    const inner = form[2] ?? "";

    if (
      readTagAttribute(tag, "action") !== "yard_locationslist.php" ||
      (method !== null && method.toLowerCase() !== "get")
    ) {
      throw new Error("Pull & Save native pager form method or action changed.");
    }

    if (kind === "all") {
      if (inner.trim().length > 0) {
        throw new Error("Pull & Save ALL request retained pagination controls.");
      }

      continue;
    }

    const range = [...strictText(inner).matchAll(/Records (\d+) to (\d+) of (\d+)/gu)];

    if (range.length !== 1) {
      throw new Error("Pull & Save native record count is missing.");
    }

    ranges.push(range[0]?.[0] ?? "");

    const selectors = [...inner.matchAll(/(<select\b[^>]*>)([\s\S]*?)<\/select\s*>/giu)].filter(
      (m) => readTagAttribute(m[1] ?? "", "name") === "recperpage",
    );

    const selector = selectors[0];

    if (
      selectors.length !== 1 ||
      readTagAttribute(selector?.[1] ?? "", "onchange") !== "this.form.submit();" ||
      !/<option\b[^>]*value="ALL"[^>]*>All<\/option>/iu.test(selector?.[2] ?? "")
    ) {
      throw new Error("Pull & Save native ALL selector changed.");
    }
  }

  if (kind === "all") {
    return { records, total: null };
  }

  const rangeMatch = /^Records (\d+) to (\d+) of (\d+)$/u.exec(ranges[0] ?? "");
  const start = Number(rangeMatch?.[1]);
  const end = Number(rangeMatch?.[2]);
  const total = Number(rangeMatch?.[3]);

  if (
    ranges[0] !== ranges[1] ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    total > MAX_RECORDS ||
    start !== 1 ||
    end !== Math.min(20, total) ||
    records.length !== end - start + 1
  ) {
    throw new Error("Pull & Save first-page range or total does not reconcile.");
  }

  return { records, total };
}

export const PULLSAVEWA_SOURCE: Engine.SourceDefinition<PullsavewaRow, PullsavewaState> = {
  source: "pullsavewa",
  yards: { kind: "static", yards: YARD_SPECS.map((s) => s.yard) },
  site: {
    baseUrl: "https://newautopart.net",
    platform: "html-table",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: { value: 1_600, reason: "Pull & Save WA 1.6s polite request spacing." },
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Pull & Save WA.",
      ),
    },
  },
  start: () => ({
    pages: YARD_SPECS.map((spec) =>
      htmlPageRequest({
        key: `pullsavewa:${spec.yard.code}:owner`,
        kind: "owner-guard",
        url: spec.yard.websiteUrl ?? "",
        yardCode: spec.yard.code,
      }),
    ),
    initialState: { firstByYard: {} },
  }),
  read(page, body, ctx) {
    const yardCode = page.yardCode ?? "";
    const spec = SPEC_BY_CODE.get(yardCode);

    if (spec === undefined) {
      throw new Error(`Unknown Pull & Save yard code "${yardCode}".`);
    }

    if (page.kind === "owner-guard") {
      const clean = assertCompleteHtml(body.body, `Pull & Save ${yardCode} home`);

      const text = clean
        .replace(/<[^>]*>/gu, " ")
        .replace(/&(?:amp|nbsp);/giu, " ")
        .replace(/[\s.-]/gu, "")
        .toLowerCase();

      const links = [...clean.matchAll(/<a\b[^>]*>/giu)].map(([tag]) =>
        readTagAttribute(tag, "href"),
      );

      if (
        !text.includes("pullsave") ||
        !text.includes("completelyselfservice") ||
        !text.includes("vehiclestopullpartsfrom") ||
        !text.includes("newvehicleseveryweek") ||
        !links.includes(spec.inventoryUrl)
      ) {
        return guardFailure(
          yardCode,
          `Pull & Save ${yardCode} ownership or inventory link changed.`,
        );
      }

      return {
        contacts: Engine.pageContacts(yardCode, body.body, spec.contactFields),
        next: [
          htmlPageRequest({
            key: `pullsavewa:${yardCode}:first`,
            kind: "directory",
            url: spec.inventoryUrl,
            yardCode,
          }),
        ],
      };
    }

    if (page.kind === "directory") {
      const first = parsePhpPage(body.body, spec, "first");

      if (first.total === null) {
        throw new Error(`Pull & Save ${yardCode} first page lacked total count.`);
      }

      const controls = Object.fromEntries(first.records.map((r) => [r.detailsUrl, controlKey(r)]));

      return {
        state: {
          firstByYard: {
            ...ctx.state.firstByYard,
            [yardCode]: { total: first.total, controls },
          },
        },
        next: [
          htmlPageRequest({
            key: `pullsavewa:${yardCode}:all`,
            kind: "listing",
            url: `${spec.inventoryUrl}?recperpage=ALL`,
            yardCode,
          }),
        ],
      };
    }

    const firstSummary = ctx.state.firstByYard[yardCode];

    if (firstSummary === undefined) {
      throw new Error(`Pull & Save ${yardCode} missing first-page summary before ALL listing.`);
    }

    const all = parsePhpPage(body.body, spec, "all");

    if (all.records.length !== firstSummary.total) {
      throw new Error(
        `Pull & Save ${yardCode} ALL table returned ${all.records.length} rows vs stated total ${firstSummary.total}.`,
      );
    }

    const allMap = new Map(all.records.map((r) => [r.detailsUrl, controlKey(r)]));

    for (const [detailsUrl, expectedKey] of Object.entries(firstSummary.controls)) {
      if (allMap.get(detailsUrl) !== expectedKey) {
        throw new Error(
          `Pull & Save ${yardCode} first-page control differs from ALL table; inventory changed mid-crawl.`,
        );
      }
    }

    const seenVins = new Set<string>();

    const cars: Engine.RawRowObservation<PullsavewaRow>[] = all.records.map((r, i) => {
      const vin = Engine.inventoryVin(r.vin, r.year);

      if (vin !== null) {
        if (seenVins.has(vin)) {
          throw new Error(`Pull & Save ${yardCode} repeated native VIN ${vin} within yard.`);
        }

        seenVins.add(vin);
      }

      return {
        yardCode,
        identityKey: vin ?? cleanStock(r.stock) ?? `row-${i}`,
        row: { ...r, fetchedAt: body.fetchedAt },
      };
    });

    const nextFirstByYard = Object.fromEntries(
      Object.entries(ctx.state.firstByYard).filter(([code]) => code !== yardCode),
    );

    return {
      cars,
      claimedTotal: { scope: "yard", count: firstSummary.total },
      state: { firstByYard: nextFirstByYard },
    };
  },
  toVehicle(r, yard) {
    const vin = Engine.inventoryVin(r.vin, r.year);
    const year = /^\d{4}$/u.test(r.year) ? Number(r.year) : Number.NaN;
    const make = Engine.normalizeCanonicalMake(r.make);
    const model = r.model.trim();

    if (
      vin === null ||
      !Number.isInteger(year) ||
      year < 1886 ||
      year > 2100 ||
      !/[A-Z]/iu.test(make) ||
      missingDescription(make) ||
      missingDescription(model) ||
      /hold|crush|sold|unavailable/iu.test(r.row)
    ) {
      return Engine.VehicleResult.rejected(
        vin === null ? "Invalid VIN." : "Incomplete or unavailable Pull & Save record.",
        vin ?? undefined,
        {
          stockNumber: cleanStock(r.stock),
          partialVin: r.vin || null,
          year: Number.isInteger(year) ? year : null,
          make: make || null,
          model: model || null,
        },
      );
    }

    return acceptYardVehicle(
      yard,
      { lat: yard.lat ?? 47.758733, lng: yard.lng ?? -117.357121 },
      {
        source: "pullsavewa",
        vin,
        year,
        make,
        model,
        stockNumber: cleanStock(r.stock),
        imageUrl: validatePhotoUrl(r, yard.code),
        availableDate: parseUsSlashDate(r.date, {
          requireFourDigitYear: true,
          format: "iso-midnight",
          maxTimeMs: r.fetchedAt,
        }),
        row: /^[A-Z0-9 -]{1,32}$/iu.test(r.row) && !missingDescription(r.row) ? r.row : null,
        detailsUrl: r.detailsUrl,
      },
    );
  },
};
