import * as Engine from "../engine/public.ts";
import { documentedOverride } from "../engine/public.ts";
import {
  acceptYardVehicle,
  assertCompleteHtml,
  decodeLenientHtmlText,
  extractBalancedElements,
  hasHtmlContinuationControls,
  isRepeatedCharVin,
  isUsableText,
  guardFailure,
  htmlPageRequest,
  yardDefinition,
  parseUsDotDate,
  readTagAttribute,
} from "../platforms/html-table.ts";

const ORIGIN = "https://budgetupullit.com";
const CATALOG_URL = `${ORIGIN}/current-inventory/`;
const CODE = "winter-garden";

const YARD = yardDefinition({
  source: "budget",
  code: CODE,
  name: "Budget U Pull It",
  operator: "Budget U Pull It",
  address: "881 South 9th Street",
  city: "Winter Garden",
  state: "FL",
  stateName: "Florida",
  postalCode: "34787",
  lat: 28.553931,
  lng: -81.574973,
  websiteUrl: `${ORIGIN}/`,
  phone: "407-656-4707",
  email: null,
  initialMinimumCount: 535,
});

const ModelMapSchema = Engine.Schema.Record(
  Engine.Schema.String,
  Engine.Schema.Array(Engine.Schema.NonEmptyString),
);

const decodeModelMap = Engine.Schema.decodeUnknownSync(ModelMapSchema);

interface BudgetRow {
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly stock: string;
  readonly row: string;
  readonly vin: string;
  readonly date: string;
}

const NO_CACHE_HEADERS = { "cache-control": "no-cache" } as const;
const RETRYABLE_STATUSES = [500] as const;
const DEFERRABLE_STATUSES = [500, 502, 503, 504] as const;

type BudgetRowTuple = readonly [
  year: string,
  make: string,
  model: string,
  stock: string,
  row: string,
  vin: string,
  date: string,
];

type BudgetVinClaim =
  | {
      readonly status: "ok";
      readonly claim: string;
      readonly row: BudgetRowTuple;
      readonly stock: string | null;
    }
  | {
      readonly status: "conflict";
      readonly stock: string | null;
      readonly reason: string;
    };

type BudgetState = {
  readonly models: Readonly<Record<string, readonly string[]>>;
  readonly updated: string;
  readonly pendingMakes: readonly string[];
  readonly vinClaims: Readonly<Record<string, BudgetVinClaim>>;
  readonly stockClaims: Readonly<Record<string, string | null>>;
};

function budgetRowFromTuple(t: BudgetRowTuple): BudgetRow {
  return {
    year: t[0],
    make: t[1],
    model: t[2],
    stock: t[3],
    row: t[4],
    vin: t[5],
    date: t[6],
  };
}

function pageUrl(make: string): string {
  if (make.length > 100 || [...make].some((ch) => ch.charCodeAt(0) < 32)) {
    throw new Error("Budget make is outside native directory bounds.");
  }

  return `${CATALOG_URL}?make=${encodeURIComponent(make)}&model=`;
}

function cleanAttr(tag: string, key: string): string | null {
  const value = readTagAttribute(tag, key);

  return value === null ? null : decodeLenientHtmlText(value);
}

function parseBudgetHtml(raw: string, expectedMake: string) {
  const html = assertCompleteHtml(raw, "Budget", {
    requireBodyClose: true,
    requireUniqueRoot: true,
  });

  const bodyText = decodeLenientHtmlText(html);

  if (!bodyText.includes("Budget U Pull It")) return null;

  const maps = [...raw.matchAll(/\bvar modelMap = (\{[^\r\n]+\});/gu)];

  if (maps.length !== 1) {
    throw new Error("Budget independent native make/model map is absent or ambiguous.");
  }

  const models = decodeModelMap(JSON.parse(maps[0]?.[1] ?? ""));

  for (const [mk, list] of Object.entries(models)) {
    if (mk.length === 0 || list.length === 0 || list.length > 500) {
      throw new Error(`Budget modelMap entry for "${mk}" is out of bounds.`);
    }
  }

  const selectors = extractBalancedElements(
    html,
    "select",
    (t) => cleanAttr(t, "id") === "makeSelect",
  );

  if (selectors.length !== 1) {
    throw new Error("Budget make directory selector is absent or ambiguous.");
  }

  const makes = extractBalancedElements(selectors[0]?.body ?? "", "option").map((o) => {
    const value = cleanAttr(o.tag, "value");

    if (value === null || value.length === 0 || value !== decodeLenientHtmlText(o.body)) {
      throw new Error("Budget make label and query value disagree.");
    }

    return value;
  });

  if (
    makes.length === 0 ||
    makes.length > 100 ||
    new Set(makes).size !== makes.length ||
    JSON.stringify([...makes].sort()) !== JSON.stringify(Object.keys(models).sort())
  ) {
    throw new Error("Budget native select and make/model map disagree.");
  }

  const tables = extractBalancedElements(html, "table", (t) =>
    (cleanAttr(t, "class") ?? "").split(/\s+/u).includes("resultsTable"),
  ).filter((t) => extractBalancedElements(t.body, "thead").length === 1);

  const tableBlock = tables[0];

  if (tables.length !== 1 || tableBlock === undefined) {
    throw new Error("Budget complete inventory table is absent or ambiguous.");
  }

  const heads = extractBalancedElements(tableBlock.body, "thead");

  const headers = extractBalancedElements(heads[0]?.body ?? "", "th").map((c) =>
    decodeLenientHtmlText(c.body),
  );

  if (
    JSON.stringify(headers) !==
    JSON.stringify(["Year", "Make", "Model", "Stock#", "Row#", "VIN", "Yard Date"])
  ) {
    throw new Error("Budget native table columns changed.");
  }

  const bodies = extractBalancedElements(tableBlock.body, "tbody");
  const expectedLabels = ["Year", "Make", "Model", "Stock#", "Row", "Vin", "Date"];

  const records = bodies.flatMap((b): BudgetRow[] => {
    const rows = extractBalancedElements(b.body, "tr");

    if (rows.length !== 1) throw new Error("Budget donor tbody row count changed.");

    return rows.map((r) => {
      const cells = extractBalancedElements(r.body, "td");

      if (cells.length !== 7 || [...r.body.matchAll(/<td\b/giu)].length !== 7) {
        throw new Error("Budget donor cell structure changed.");
      }

      const labels = cells.map((c) => cleanAttr(c.tag, "data-label"));

      if (JSON.stringify(labels) !== JSON.stringify(expectedLabels)) {
        throw new Error("Budget donor field labels changed.");
      }

      const values = cells.map((c) => {
        const text = decodeLenientHtmlText(c.body);

        if (text.length > 300) throw new Error("Budget donor cell exceeded 300 chars.");

        return text;
      });

      return {
        year: values[0] ?? "",
        make: values[1] ?? "",
        model: values[2] ?? "",
        stock: values[3] ?? "",
        row: values[4] ?? "",
        vin: values[5] ?? "",
        date: values[6] ?? "",
      };
    });
  });

  if (
    records.length > 5_000 ||
    [...tableBlock.body.matchAll(/<tr\b/giu)].length !== records.length + 1 ||
    hasHtmlContinuationControls(html, { checkButtonsAndLinks: true })
  ) {
    throw new Error("Budget inventory has unaccounted rows or server continuation.");
  }

  if (
    (expectedMake.length > 0 && !makes.includes(expectedMake)) ||
    records.some((r) => r.make !== expectedMake || !models[r.make]?.includes(r.model)) ||
    (expectedMake.length === 0 && records.length > 0) ||
    (expectedMake.length > 0 && records.length === 0)
  ) {
    throw new Error("Budget observed make/model disagrees with the requested partition.");
  }

  const updates = [...bodyText.matchAll(/Vehicle Inventory Updated: (\d{2}\/\d{2}\/\d{2})/gu)];
  const updated = updates[0]?.[1];

  if (updates.length !== 1 || updated === undefined) {
    throw new Error("Budget inventory update label is absent or ambiguous.");
  }

  return { makes, models, records, updated };
}

export const BUDGET_SOURCE: Engine.SourceDefinition<BudgetRow, BudgetState | null> = {
  source: "budget",
  yards: { kind: "static", yards: [YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "html-table",
    transport: "http",
    userAgentProfile: "mozilla-minimal",
    cacheBustQueryParam: "ji_census",
    rejectCachedProxyResponse: true,
    limits: {
      spacingMs: { value: 3_500, reason: "Budget U Pull It 3.5s polite request spacing." },
      notReadMaxRatio: documentedOverride(
        0.1,
        "Match legacy 10% maximum rejection ratio for Budget.",
      ),
    },
  },
  start: () => ({
    pages: [
      htmlPageRequest({
        key: "budget:directory",
        kind: "directory",
        url: pageUrl(""),
        yardCode: CODE,
        retryableStatuses: RETRYABLE_STATUSES,
        deferrableStatuses: DEFERRABLE_STATUSES,
        extraHeaders: NO_CACHE_HEADERS,
      }),
    ],
    initialState: null,
  }),
  read(page, body, ctx) {
    const proxyCache = body.cache.proxyCacheStatus?.trim().toUpperCase() ?? null;

    if (proxyCache !== null && proxyCache !== "MISS" && proxyCache !== "BYPASS") {
      return guardFailure(
        CODE,
        `Budget received SiteGround cached response (x-proxy-cache: ${proxyCache}) for ${page.url}.`,
      );
    }

    const expectedMake = page.kind === "directory" ? "" : (page.slice?.make ?? "");
    const parsed = parseBudgetHtml(body.body, expectedMake);

    if (parsed === null) {
      return guardFailure(CODE, "Budget physical yard ownership changed.");
    }

    if (page.kind === "directory") {
      return {
        contacts: Engine.pageContacts(CODE, body.body, ["address", "postalCode", "phone"]),
        state: {
          models: parsed.models,
          updated: parsed.updated,
          pendingMakes: parsed.makes,
          vinClaims: {},
          stockClaims: {},
        },
        next: parsed.makes.map((make) =>
          htmlPageRequest({
            key: `budget:make:${make}`,
            kind: "listing",
            url: pageUrl(make),
            yardCode: CODE,
            slice: { key: make, make },
            retryableStatuses: RETRYABLE_STATUSES,
            deferrableStatuses: DEFERRABLE_STATUSES,
            extraHeaders: NO_CACHE_HEADERS,
          }),
        ),
      };
    }

    if (ctx.state === null) {
      throw new Error("Budget missing directory state before make page.");
    }

    if (parsed.updated !== ctx.state.updated) {
      return guardFailure(
        CODE,
        `Budget make page "${expectedMake}" update label ${parsed.updated} disagrees with directory update label ${ctx.state.updated}.`,
      );
    }

    const expectedModels = ctx.state.models[expectedMake] ?? parsed.models[expectedMake] ?? [];
    const observedModels = new Set(parsed.records.map((r) => r.model));

    if (expectedModels.some((model) => !observedModels.has(model))) {
      throw new Error(`Budget census did not recover every published model for ${expectedMake}.`);
    }

    const vinClaims = { ...ctx.state.vinClaims };
    const stockClaims = { ...ctx.state.stockClaims };
    const immediateRejected: Engine.RejectedRowObservation[] = [];

    for (const r of parsed.records) {
      const stock = isUsableText(r.stock) ? r.stock : null;

      if (stock !== null) {
        const sKey = `${r.vin.toUpperCase()}\0${r.year}\0${r.make}\0${r.model}`;
        const prevStock = stockClaims[stock];

        if (prevStock === undefined) stockClaims[stock] = sKey;
        else if (prevStock !== null && prevStock !== sKey) stockClaims[stock] = null;
      }

      const vin = Engine.inventoryVinWithCheckDigit(r.vin, r.year);
      const year = /^\d{4}$/u.test(r.year) ? Number(r.year) : Number.NaN;

      if (vin === null) {
        immediateRejected.push({
          yardCode: CODE,
          vin: null,
          reason: "Invalid VIN.",
          context: {
            stockNumber: stock,
            partialVin: r.vin || null,
            year: Number.isInteger(year) ? year : null,
            make: r.make || null,
            model: r.model || null,
          },
        });
        continue;
      }

      const isValidRow =
        !isRepeatedCharVin(vin) &&
        Number.isInteger(year) &&
        year >= 1886 &&
        year <= 2100 &&
        isUsableText(r.make) &&
        isUsableText(r.model);

      const vKey = `${r.year}\0${r.make}\0${r.model}`;
      const existing = vinClaims[vin];

      if (!isValidRow) {
        vinClaims[vin] = {
          status: "conflict",
          stock: existing?.stock ?? stock,
          reason: existing !== undefined ? "Conflicting duplicate VIN." : "Invalid YMM.",
        };
        continue;
      }

      if (existing === undefined) {
        vinClaims[vin] = {
          status: "ok",
          claim: vKey,
          row: [r.year, r.make, r.model, r.stock, r.row, r.vin, r.date],
          stock,
        };
      } else if (existing.status === "conflict" || existing.claim !== vKey) {
        vinClaims[vin] = {
          status: "conflict",
          stock: existing.stock ?? stock,
          reason: "Conflicting duplicate VIN.",
        };
      }
    }

    const remainingMakes = ctx.state.pendingMakes.filter((m) => m !== expectedMake);

    if (remainingMakes.length > 0) {
      return {
        rejected: immediateRejected.length > 0 ? immediateRejected : undefined,
        empty: { kind: "confirmed-empty" },
        state: {
          ...ctx.state,
          pendingMakes: remainingMakes,
          vinClaims,
          stockClaims,
        },
      };
    }

    const cars: Engine.RawRowObservation<BudgetRow>[] = [];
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
        row: budgetRowFromTuple(claim.row),
      });
    }

    return {
      cars,
      rejected: rejected.length > 0 ? rejected : undefined,
      empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
      state: {
        ...ctx.state,
        pendingMakes: [],
        vinClaims: {},
        stockClaims: {},
      },
    };
  },
  toVehicle(r, yard) {
    const vin = Engine.inventoryVinWithCheckDigit(r.vin, r.year);
    const year = /^\d{4}$/u.test(r.year) ? Number(r.year) : Number.NaN;

    if (
      vin === null ||
      isRepeatedCharVin(vin) ||
      !Number.isInteger(year) ||
      year < 1886 ||
      year > 2100 ||
      !isUsableText(r.make) ||
      !isUsableText(r.model)
    ) {
      return Engine.VehicleResult.rejected(
        vin === null ? "Invalid VIN." : "Invalid YMM.",
        vin ?? undefined,
        {
          stockNumber: isUsableText(r.stock) ? r.stock : null,
          partialVin: r.vin || null,
          year: Number.isInteger(year) ? year : null,
          make: r.make || null,
          model: r.model || null,
        },
      );
    }

    return acceptYardVehicle(
      yard,
      { lat: 28.553931, lng: -81.574973 },
      {
        source: "budget",
        vin,
        year,
        make: Engine.normalizeCanonicalMake(r.make),
        model: r.model,
        stockNumber: isUsableText(r.stock) ? r.stock : null,
        availableDate: parseUsDotDate(r.date),
        row: isUsableText(r.row) ? r.row : null,
        detailsUrl: pageUrl(r.make),
      },
    );
  },
};
