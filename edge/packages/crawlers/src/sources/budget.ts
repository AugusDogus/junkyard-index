import * as Engine from "../engine/public.ts";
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
  resolveTableRows,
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
const MAKE_RETRYABLE_STATUSES = [500] as const;
const MAKE_DEFERRABLE_STATUSES = [500, 502, 503, 504] as const;

type BudgetState = {
  readonly models: Readonly<Record<string, readonly string[]>>;
  readonly updated: string;
  readonly censusToken: string;
};

function pageUrl(make: string): string {
  if (make.length > 100 || [...make].some((ch) => ch.charCodeAt(0) < 32)) {
    throw new Error("Budget make is outside native directory bounds.");
  }

  return `${CATALOG_URL}?make=${encodeURIComponent(make)}&model=`;
}

function requestUrl(make: string, censusToken: string): string {
  return `${pageUrl(make)}&ji_census=${encodeURIComponent(censusToken)}`;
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

  if (
    !bodyText.includes("881 South 9th Street Winter Garden, Fl. 34787") ||
    !bodyText.includes("407-656-4707")
  ) {
    return null;
  }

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
    limits: {
      spacingMs: { value: 3_500, reason: "Budget U Pull It 3.5s polite request spacing." },
    },
  },
  start: (_priorRun, run) => {
    const censusToken = String(run?.startedAt ?? 0);

    return {
      pages: [
        htmlPageRequest({
          key: "budget:directory",
          kind: "directory",
          url: requestUrl("", censusToken),
          yardCode: CODE,
          extraHeaders: NO_CACHE_HEADERS,
        }),
      ],
      initialState: null,
    };
  },
  read(page, body, ctx) {
    if (body.cache.proxyCacheStatus?.trim().toUpperCase() === "HIT") {
      return guardFailure(
        CODE,
        `Budget received SiteGround cached response (x-proxy-cache: HIT) for ${page.url}.`,
      );
    }

    const expectedMake = page.kind === "directory" ? "" : (page.slice?.make ?? "");
    const parsed = parseBudgetHtml(body.body, expectedMake);

    if (parsed === null) {
      return guardFailure(CODE, "Budget physical yard ownership changed.");
    }

    if (page.kind === "directory") {
      const censusToken =
        URL.parse(page.url)?.searchParams.get("ji_census") ?? String(ctx.startedAt ?? 0);

      return {
        state: { models: parsed.models, updated: parsed.updated, censusToken },
        next: parsed.makes.map((make) =>
          htmlPageRequest({
            key: `budget:make:${make}`,
            kind: "listing",
            url: requestUrl(make, censusToken),
            yardCode: CODE,
            slice: { key: make, make },
            retryableStatuses: MAKE_RETRYABLE_STATUSES,
            deferrableStatuses: MAKE_DEFERRABLE_STATUSES,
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

    return resolveTableRows({
      yardCode: CODE,
      rows: parsed.records,
      extractVin: (r) => Engine.inventoryVinWithCheckDigit(r.vin, r.year),
      claimKey: (r) => JSON.stringify([r.year, r.make, r.model]),
      extractStock: (r) => (isUsableText(r.stock) ? r.stock : null),
      stockClaimKey: (r) => JSON.stringify([r.vin.toUpperCase(), r.year, r.make, r.model]),
    });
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
