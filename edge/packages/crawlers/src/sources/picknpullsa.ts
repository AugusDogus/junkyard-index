import * as Engine from "../engine/public.ts";
import { documentedOverride } from "../engine/public.ts";
import {
  acceptYardVehicle,
  decodeLenientHtmlText,
  isRepeatedCharVin,
  isUsableText,
  htmlPageRequest,
  yardDefinition,
  parseUsSlashDate,
} from "../platforms/html-table.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://picknpullsa.com";
const CATALOG_URL = `${ORIGIN}/inventory`;
const CODE = "san-antonio";
const PAGE_SIZE = 24;
const MAX_PAGES = 500;

const REQUIRED_HEADERS = [
  "year",
  "make",
  "model",
  "color",
  "stock #",
  "vin",
  "engine",
  "row",
  "arrival",
] as const;

const YARD = yardDefinition({
  source: "picknpullsa",
  code: CODE,
  name: "Pick-N-Pull San Antonio",
  operator: "Pick-N-Pull San Antonio",
  address: "11795 Applewhite Rd",
  city: "San Antonio",
  state: "TX",
  stateName: "Texas",
  postalCode: "78224",
  lat: 29.298925,
  lng: -98.5473834,
  websiteUrl: `${ORIGIN}/`,
  phone: "210-298-5420",
  email: "info@picknpullsa.com",
  initialMinimumCount: 1_245,
});

interface PicknpullsaRow {
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly color: string;
  readonly stock: string;
  readonly vin: string;
  readonly engine: string;
  readonly row: string;
  readonly arrival: string;
}

type PicknpullsaRowTuple = readonly [
  year: string,
  make: string,
  model: string,
  color: string,
  stock: string,
  vin: string,
  engine: string,
  row: string,
  arrival: string,
];

type PicknpullsaVinClaim =
  | {
      readonly status: "ok";
      readonly claim: string;
      readonly row: PicknpullsaRowTuple;
      readonly stock: string | null;
    }
  | {
      readonly status: "conflict";
      readonly stock: string | null;
      readonly reason: string;
    };

type PicknpullsaState = {
  readonly expectedTotalPages: number | null;
  readonly vinClaims: Readonly<Record<string, PicknpullsaVinClaim>>;
  readonly stockClaims: Readonly<Record<string, string | null>>;
};

function comparePicknpullsaTuples(a: PicknpullsaRowTuple, b: PicknpullsaRowTuple): number {
  const dateA = parseUsSlashDate(a[8], { allowSingleDigit: true, twoDigitCutoff: 70 }) ?? "";
  const dateB = parseUsSlashDate(b[8], { allowSingleDigit: true, twoDigitCutoff: 70 }) ?? "";

  return dateB.localeCompare(dateA) || b[4].localeCompare(a[4]);
}

function rowFromTuple(t: PicknpullsaRowTuple): PicknpullsaRow {
  return {
    year: t[0],
    make: t[1],
    model: t[2],
    color: t[3],
    stock: t[4],
    vin: t[5],
    engine: t[6],
    row: t[7],
    arrival: t[8],
  };
}

function pageRequest(page: number): Engine.PageRequest {
  return htmlPageRequest({
    key: `picknpullsa:page:${page}`,
    kind: "listing",
    url: `${CATALOG_URL}?page=${page}`,
    yardCode: CODE,
    deferrableStatuses: [403, ...TRANSIENT_ORIGIN_STATUSES],
    extraHeaders: { referer: CATALOG_URL, "cache-control": "no-cache" },
  });
}

function parsePowertrain(raw: string) {
  const cleaned = raw.trim();

  if (cleaned.length === 0) return { engine: null, transmission: null };

  const slashIdx = cleaned.indexOf("/");

  const rawEngine = (slashIdx >= 0 ? cleaned.slice(0, slashIdx) : cleaned)
    .replace(/^[\s,;-]+|[\s,;-]+$/gu, "")
    .trim();

  const rawTrans = (slashIdx >= 0 ? cleaned.slice(slashIdx + 1) : "")
    .replace(/^[\s,;-]+|[\s,;-]+$/gu, "")
    .trim();

  const engine = isUsableText(rawEngine) ? rawEngine : null;
  let transmission: string | null = null;

  if (isUsableText(rawTrans)) {
    const upper = rawTrans.toUpperCase();

    if (upper === "AT") transmission = "Automatic";
    else if (upper === "MT") transmission = "Manual";
    else transmission = rawTrans;
  }

  return { engine, transmission };
}

function parseRow(rowHtml: string, page: number, index: number): PicknpullsaRow {
  const cells = new Map<string, string>();

  for (const match of rowHtml.matchAll(
    /<td\b[^>]*\bdata-l=["']([^"']+)["'][^>]*>([\s\S]*?)<\/td>/giu,
  )) {
    const label = match[1]?.trim().toLowerCase();
    const rawValue = match[2];

    if (label !== undefined && label.length > 0 && rawValue !== undefined) {
      cells.set(label, decodeLenientHtmlText(rawValue));
    }
  }

  for (const required of REQUIRED_HEADERS) {
    if (!cells.has(required)) {
      throw new Error(
        `Pick-N-Pull San Antonio page ${page} row ${index + 1} is missing cell "${required}".`,
      );
    }
  }

  return {
    year: cells.get("year") ?? "",
    make: cells.get("make") ?? "",
    model: cells.get("model") ?? "",
    color: cells.get("color") ?? "",
    stock: cells.get("stock #") ?? "",
    vin: (cells.get("vin") ?? "").toUpperCase(),
    engine: cells.get("engine") ?? "",
    row: cells.get("row") ?? "",
    arrival: cells.get("arrival") ?? "",
  };
}

function parseInventoryPage(html: string, page: number) {
  const tableMatch =
    /<table\b[^>]*\bclass=["'][^"']*\binv-table\b[^"']*["'][^>]*>([\s\S]*?)<\/table>/iu.exec(html);

  if (tableMatch?.[1] === undefined) {
    throw new Error(
      `Pick-N-Pull San Antonio page ${page} lost expected <table class="inv-table">.`,
    );
  }

  const tableHtml = tableMatch[1];
  const theadMatch = /<thead\b[^>]*>([\s\S]*?)<\/thead>/iu.exec(tableHtml);

  if (theadMatch?.[1] === undefined) {
    throw new Error(`Pick-N-Pull San Antonio page ${page} lost <thead>.`);
  }

  const headers = [...theadMatch[1].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/giu)].map((m) =>
    decodeLenientHtmlText(m[1] ?? "")
      .replace(/[↕↑↓]/gu, "")
      .trim()
      .toLowerCase(),
  );

  for (const required of REQUIRED_HEADERS) {
    if (!headers.includes(required)) {
      throw new Error(
        `Pick-N-Pull San Antonio page ${page} lost column "${required}" (found: ${headers.join(", ")}).`,
      );
    }
  }

  const pagerMatch =
    /<nav\b[^>]*\bclass=["'][^"']*\bpager\b[^"']*["'][^>]*>[\s\S]*?Page\s+(\d+)\s+of\s+(\d+)[\s\S]*?<\/nav>/iu.exec(
      html,
    );

  if (pagerMatch?.[1] === undefined || pagerMatch[2] === undefined) {
    throw new Error(`Pick-N-Pull San Antonio page ${page} lost pagination nav.`);
  }

  const reportedPage = Number.parseInt(pagerMatch[1], 10);
  const totalPages = Number.parseInt(pagerMatch[2], 10);

  if (
    reportedPage !== page ||
    !Number.isInteger(totalPages) ||
    totalPages < 1 ||
    totalPages > MAX_PAGES ||
    page > totalPages
  ) {
    throw new Error(
      `Pick-N-Pull San Antonio page ${page} reported invalid Page ${reportedPage} of ${totalPages}.`,
    );
  }

  const tbodyMatch = /<tbody\b[^>]*>([\s\S]*?)<\/tbody>/iu.exec(tableHtml);

  if (tbodyMatch?.[1] === undefined) {
    throw new Error(`Pick-N-Pull San Antonio page ${page} lost <tbody>.`);
  }

  const records = [...tbodyMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/giu)].map((m, idx) =>
    parseRow(m[1] ?? "", page, idx),
  );

  if (page < totalPages && records.length !== PAGE_SIZE) {
    throw new Error(
      `Pick-N-Pull San Antonio page ${page}/${totalPages} returned ${records.length} rows; expected ${PAGE_SIZE}.`,
    );
  }

  if (page === totalPages && (records.length < 1 || records.length > PAGE_SIZE)) {
    throw new Error(
      `Pick-N-Pull San Antonio final page ${page}/${totalPages} returned ${records.length} rows.`,
    );
  }

  return { totalPages, records };
}

export const PICKNPULLSA_SOURCE: Engine.SourceDefinition<PicknpullsaRow, PicknpullsaState> = {
  source: "picknpullsa",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "html-table",
    transport: "http",
    userAgentProfile: "bot-compatible",
    limits: {
      spacingMs: {
        value: 250,
        reason: "Pick-N-Pull San Antonio 250ms request gap across ~160 paginated pages.",
      },
      maxBodyBytes: {
        value: 2 * 1024 * 1024,
        reason: "Pick-N-Pull San Antonio HTML pages stay within a 2 MiB bound.",
      },
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Pick-N-Pull San Antonio.",
      ),
    },
  },
  start: () => ({
    pages: [pageRequest(1)],
    initialState: { expectedTotalPages: null, vinClaims: {}, stockClaims: {} },
  }),
  read(page, body, ctx) {
    const match = /^picknpullsa:page:(\d+)$/u.exec(page.key);

    if (match === null) {
      throw new Error(`Invalid Pick-N-Pull San Antonio page key "${page.key}".`);
    }

    const pageNumber = Number(match[1]);
    const parsed = parseInventoryPage(body.body, pageNumber);

    if (
      ctx.state.expectedTotalPages !== null &&
      parsed.totalPages !== ctx.state.expectedTotalPages
    ) {
      throw new Error(
        `Pick-N-Pull San Antonio totalPages drifted from ${ctx.state.expectedTotalPages} to ${parsed.totalPages} on page ${pageNumber}.`,
      );
    }

    const expectedTotalPages = ctx.state.expectedTotalPages ?? parsed.totalPages;
    const vinClaims = { ...ctx.state.vinClaims };
    const stockClaims = { ...ctx.state.stockClaims };
    const immediateRejected: Engine.RejectedRowObservation[] = [];

    for (const r of parsed.records) {
      const yearStr = r.year.trim();
      const make = r.make.trim();
      const model = r.model.trim();
      const stockRaw = r.stock.trim();
      const stock = isUsableText(stockRaw) ? stockRaw : null;
      const canonicalMake = Engine.normalizeCanonicalMake(make);

      if (stock !== null) {
        const sKey = `${r.vin.trim().toUpperCase()}\0${yearStr}\0${canonicalMake}\0${model.toUpperCase()}`;
        const prevStock = stockClaims[stock];

        if (prevStock === undefined) stockClaims[stock] = sKey;
        else if (prevStock !== null && prevStock !== sKey) stockClaims[stock] = null;
      }

      const vin = Engine.inventoryVinWithCheckDigit(r.vin, r.year);
      const year = /^\d{4}$/u.test(yearStr) ? Number(yearStr) : Number.NaN;

      if (vin === null) {
        immediateRejected.push({
          yardCode: CODE,
          vin: null,
          reason: "Invalid VIN.",
          context: {
            stockNumber: stock,
            partialVin: r.vin || null,
            year: Number.isInteger(year) ? year : null,
            make: make || null,
            model: model || null,
          },
        });
        continue;
      }

      const isValidRow =
        !isRepeatedCharVin(vin) &&
        Number.isInteger(year) &&
        year >= 1886 &&
        year <= 2100 &&
        isUsableText(make) &&
        isUsableText(model);

      const vKey = `${yearStr}\0${canonicalMake}\0${model.toUpperCase()}`;
      const existing = vinClaims[vin];

      if (!isValidRow) {
        vinClaims[vin] = {
          status: "conflict",
          stock: existing?.stock ?? stock,
          reason: existing !== undefined ? "Conflicting duplicate VIN." : "Invalid YMM.",
        };
        continue;
      }

      const tuple: PicknpullsaRowTuple = [
        r.year,
        r.make,
        r.model,
        r.color,
        r.stock,
        r.vin,
        r.engine,
        r.row,
        r.arrival,
      ];

      if (existing === undefined) {
        vinClaims[vin] = { status: "ok", claim: vKey, row: tuple, stock };
      } else if (existing.status === "conflict" || existing.claim !== vKey) {
        vinClaims[vin] = {
          status: "conflict",
          stock: existing.stock ?? stock,
          reason: "Conflicting duplicate VIN.",
        };
      } else if (comparePicknpullsaTuples(tuple, existing.row) < 0) {
        vinClaims[vin] = { status: "ok", claim: vKey, row: tuple, stock };
      }
    }

    if (pageNumber < expectedTotalPages) {
      return {
        rejected: immediateRejected.length > 0 ? immediateRejected : undefined,
        empty: { kind: "confirmed-empty" },
        state: { expectedTotalPages, vinClaims, stockClaims },
        next: [pageRequest(pageNumber + 1)],
      };
    }

    const cars: Engine.RawRowObservation<PicknpullsaRow>[] = [];
    const rejected: Engine.RejectedRowObservation[] = [...immediateRejected];

    for (const [vin, claim] of Object.entries(vinClaims)) {
      if (claim.status === "conflict") {
        rejected.push({
          yardCode: CODE,
          vin,
          reason: claim.reason,
          context: claim.stock !== null ? { stockNumber: claim.stock } : undefined,
        });
        continue;
      }

      if (claim.stock !== null && stockClaims[claim.stock] === null) {
        rejected.push({
          yardCode: CODE,
          vin,
          reason: "Conflicting duplicate stock number.",
          context: { stockNumber: claim.stock },
        });
        continue;
      }

      cars.push({
        yardCode: CODE,
        identityKey: vin,
        row: rowFromTuple(claim.row),
      });
    }

    return {
      cars,
      rejected: rejected.length > 0 ? rejected : undefined,
      empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
      state: { expectedTotalPages, vinClaims: {}, stockClaims: {} },
      next: [],
    };
  },
  toVehicle(r, yard) {
    const vin = Engine.inventoryVinWithCheckDigit(r.vin, r.year);
    const year = /^\d{4}$/u.test(r.year.trim()) ? Number(r.year) : Number.NaN;
    const make = r.make.trim();
    const model = r.model.trim();
    const stock = r.stock.trim();

    if (
      vin === null ||
      isRepeatedCharVin(vin) ||
      !Number.isInteger(year) ||
      year < 1886 ||
      year > 2100 ||
      !isUsableText(make) ||
      !isUsableText(model)
    ) {
      return Engine.VehicleResult.rejected(
        vin === null ? "Invalid VIN." : "Invalid YMM.",
        vin ?? undefined,
        {
          stockNumber: isUsableText(stock) ? stock : null,
          partialVin: r.vin || null,
          year: Number.isInteger(year) ? year : null,
          make: make || null,
          model: model || null,
        },
      );
    }

    const { engine, transmission } = parsePowertrain(r.engine);
    const color = r.color.trim();
    const row = r.row.trim();

    return acceptYardVehicle(
      yard,
      { lat: 29.298925, lng: -98.5473834 },
      {
        source: "picknpullsa",
        vin,
        year,
        make: Engine.normalizeCanonicalMake(make),
        model,
        color: isUsableText(color) ? color : null,
        stockNumber: isUsableText(stock) ? stock : null,
        availableDate: parseUsSlashDate(r.arrival, { allowSingleDigit: true, twoDigitCutoff: 70 }),
        row: isUsableText(row) ? row : null,
        detailsUrl: CATALOG_URL,
        engine,
        transmission,
      },
    );
  },
};
