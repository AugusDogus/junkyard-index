import {
  Schema,
  VehicleResult,
  documentedOverride,
  inventoryVin,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  type ContactObservation,
  type PageRequest,
  type RawRowObservation,
  type RejectedRowObservation,
  type SourceDefinition,
} from "../engine/public.ts";
import {
  assertCompleteWpHtml,
  buildWpYard,
  decodeWpEntities,
  stripWpRawText,
  wpHtmlAttribute,
  wpText,
} from "../platforms/wp-html.ts";

const ORIGIN = "https://nvpap.com";
const FIRST_YEAR = 1886;
const LAST_YEAR = 2100;
const RESULT_CAP = 200;

type NvpapYardCode = "1074" | "1075";

const NVPAP_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

const KNOWN_COLORS = new Set([
  "Beige",
  "Black",
  "Blue",
  "Bronze",
  "Brown",
  "Burgundy",
  "Champagne",
  "Charcoal",
  "Copper",
  "Gold",
  "Gray",
  "Green",
  "Maroon",
  "Multi",
  "Orange",
  "Pewter",
  "Pink",
  "Purple",
  "Red",
  "Silver",
  "Tan",
  "Teal",
  "Violet",
  "White",
  "Yellow",
]);

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function inventoryUrl(code: NvpapYardCode): string {
  const payload = btoa(JSON.stringify([Number(code), 1, "-2", -1, -1, -1]));

  return `${ORIGIN}/part-interchange.html?p=${payload}`;
}

const YARD_SPECS: Readonly<
  Record<
    NvpapYardCode,
    {
      readonly name: string;
      readonly city: string;
      readonly address: string;
      readonly postalCode: string;
      readonly phone: string;
      readonly lat: number;
      readonly lng: number;
      readonly storeLabel: string;
      readonly stockPrefix: string;
      readonly initialMinimumCount: number;
    }
  >
> = {
  "1074": {
    name: "Nevada Pic-A-Part North Las Vegas",
    city: "North Las Vegas",
    address: "5100 N. Lamb Blvd. #5",
    postalCode: "89115",
    phone: "+1-702-643-1776",
    lat: 36.2527229,
    lng: -115.0794377,
    storeLabel: "Las Vegas",
    stockPrefix: "L",
    initialMinimumCount: 727,
  },
  "1075": {
    name: "Nevada Pic-A-Part Henderson",
    city: "Henderson",
    address: "110 W. Rolly Str.",
    postalCode: "89015",
    phone: "+1-702-565-1414",
    lat: 36.0565206,
    lng: -115.0027763,
    storeLabel: "Henderson",
    stockPrefix: "H",
    initialMinimumCount: 365,
  },
};

const YARDS = (["1074", "1075"] as const).map((code) => {
  const spec = YARD_SPECS[code];

  return buildWpYard({
    source: "nvpap",
    code,
    name: spec.name,
    operator: "Nevada Pic-A-Part",
    address: spec.address,
    city: spec.city,
    state: "NV",
    postalCode: spec.postalCode,
    phone: spec.phone,
    email: "info@nvpap.com",
    lat: spec.lat,
    lng: spec.lng,
    websiteUrl: inventoryUrl(code),
    initialMinimumCount: spec.initialMinimumCount,
  });
});

/** Optional, so a detail the site drops is reported instead of stopping the yard. */
const ContactText = Schema.optionalKey(Schema.NullOr(Schema.String));

const ContactSchema = Schema.Struct({
  department: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      telephone: ContactText,
      address: Schema.optionalKey(
        Schema.Struct({
          streetAddress: ContactText,
          addressLocality: ContactText,
          addressRegion: ContactText,
          postalCode: ContactText,
        }),
      ),
    }),
  ),
});

const MetadataSchema = Schema.Struct({
  search_results: Schema.Array(
    Schema.Tuple([
      Schema.String,
      Schema.String,
      Schema.Int.check(Schema.isBetween({ minimum: 1886, maximum: 2100 })),
      Schema.String,
      Schema.Int,
      Schema.Int,
    ]),
  ),
});

const decodeContact = Schema.decodeUnknownSync(Schema.fromJsonString(ContactSchema));
const decodeMetadata = Schema.decodeUnknownSync(Schema.fromJsonString(MetadataSchema));

type NvpapState = {
  readonly pendingByYard: Readonly<Record<string, readonly string[]>>;
  readonly emittedByYard: Readonly<Record<string, number>>;
};

export interface NvpapRow {
  readonly yardCode: NvpapYardCode;
  readonly make: string;
  readonly model: string;
  readonly year: number;
  readonly vin: string;
  readonly stock: string;
  readonly color: string;
  readonly row: string;
  readonly date: string;
  readonly images: readonly string[];
}

function stockPostRequest(code: NvpapYardCode, year: number): PageRequest {
  return {
    key: `nvpap:${code}:${year === 0 ? "broad" : year}`,
    kind: year === 0 ? "directory" : "listing",
    url: `${ORIGIN}/wp-json/pt1/v1/vehicle-stock`,
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: new URLSearchParams({
      makes: "0",
      models: "0",
      years: String(year),
      beginDate: "",
      store: code,
    }).toString(),
    expectedMime: "text/html",
    allowedContentTypes: ["text/plain", "application/json"],
    followRedirects: false,
    yardCode: code,
  };
}

/** Finds both stores by name. Their contact details are only compared with ours. */
function readContactDirectory(raw: string): readonly ContactObservation[] {
  assertCompleteWpHtml(raw, "Nevada Pic-A-Part contact");
  const scripts = [...raw.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gu)];
  const script = scripts[0]?.[1];

  if (scripts.length !== 1 || script === undefined) {
    throw new Error("Nevada Pic-A-Part contact JSON-LD directory missing or ambiguous.");
  }

  const directory = decodeContact(script);

  if (directory.department.length !== 2) {
    throw new Error("Nevada Pic-A-Part department count changed.");
  }

  return (["1074", "1075"] as const).map((code) => {
    const storeName = `Nevada Pic-A-Part - ${YARD_SPECS[code].storeLabel}`;
    const matches = directory.department.filter((d) => d.name === storeName);
    const entry = matches[0];

    if (matches.length !== 1 || entry === undefined) {
      throw new Error(`Nevada Pic-A-Part yard ${code} is no longer listed as "${storeName}".`);
    }

    return {
      kind: "values",
      yardCode: code,
      values: {
        address: entry.address?.streetAddress ?? null,
        city: entry.address?.addressLocality ?? null,
        state: entry.address?.addressRegion ?? null,
        postalCode: entry.address?.postalCode ?? null,
        phone: entry.telephone ?? null,
      },
    };
  });
}

function parseNvpapResponse(raw: string, yardCode: NvpapYardCode, year: number) {
  const prefix = /^(\d{6})\n/u.exec(raw);

  if (prefix?.[1] === undefined) {
    throw new Error("Nevada inventory length prefix is missing.");
  }

  const length = Number(prefix[1]);
  const markup = stripWpRawText(raw.slice(prefix[0].length, prefix[0].length + length));
  const data = decodeMetadata(raw.slice(prefix[0].length + length));

  if (
    data.search_results.length > RESULT_CAP ||
    !markup.startsWith('<div class="body-search-results">') ||
    !markup.endsWith("</div>") ||
    (data.search_results.length === 0 &&
      !markup.includes('<div class="body-search-results__empty">')) ||
    (data.search_results.length > 0 && !markup.includes('<div class="products-body-search">'))
  ) {
    throw new Error("Nevada inventory result wrapper or explicit empty state is missing.");
  }

  let depth = 0;

  for (const [tag] of markup.matchAll(/<\/?div\b[^>]*>/giu)) {
    depth += tag.startsWith("</") ? -1 : 1;

    if (depth < 0) throw new Error("Nevada inventory has unmatched closing markup.");
  }

  if (depth !== 0) throw new Error("Nevada inventory is truncated.");

  const chunks = markup.split(/(?=<div class="products-body-search__item"\s)/u).slice(1);

  if (chunks.length !== data.search_results.length) {
    throw new Error("Nevada inventory HTML and JSON row counts disagree.");
  }

  const spec = YARD_SPECS[yardCode];
  const strictOpts = { strict: true, allowedNamed: NVPAP_ENTITIES } as const;
  const records: NvpapRow[] = [];

  const contradictions: {
    readonly stock: string;
    readonly key: string;
    readonly vin: string | null;
    readonly year: number;
    readonly message: string;
  }[] = [];

  const stocks = new Set<string>();

  for (const [index, entry] of data.search_results.entries()) {
    const [make, model, sourceYear, vin, _unlabeled, store] = entry;
    const chunk = chunks[index];

    if (
      chunk === undefined ||
      !chunk.startsWith(`<div class="products-body-search__item" id="pt1-row-${index}">`)
    ) {
      throw new Error("Nevada inventory row identity is missing or reordered.");
    }

    const readCell = (name: string, absentValue?: ""): string => {
      const matches = [
        ...chunk.matchAll(
          new RegExp(`<div class="products-body-search__${name}">([\\s\\S]*?)<\\/div>`, "gu"),
        ),
      ];

      const val = matches[0]?.[1];

      if (matches.length === 0 && absentValue !== undefined) return absentValue;

      if (matches.length !== 1 || val === undefined) {
        throw new Error(`Nevada inventory field missing or duplicated: ${name}`);
      }

      return wpText(val, strictOpts);
    };

    const stock = readCell("stock");

    if (
      store !== Number(yardCode) ||
      (year !== 0 && sourceYear !== year) ||
      readCell("store") !== spec.storeLabel ||
      !/^[LH]\d{6}$/u.test(stock) ||
      !stock.startsWith(spec.stockPrefix)
    ) {
      throw new Error(
        `Nevada inventory page check failed for yard ${yardCode} year ${year} row ${index}.`,
      );
    }

    if (stocks.has(stock)) throw new Error(`Nevada inventory repeated stock ${stock}.`);
    stocks.add(stock);

    const vins = [...chunk.matchAll(/<button\b[^>]*>/gu)].flatMap(([tag]) => {
      const val = wpHtmlAttribute(tag, "data-pt1-vin");

      return val !== null ? [val] : [];
    });

    const vinUpper = vin.trim().toUpperCase();
    const vinMatches = vins.length === 1 && vins[0]?.trim().toUpperCase() === vinUpper;
    const expectedModel = model === "" && make !== "" ? make : `${make} ${model}`;

    const rowOk =
      vinMatches &&
      readCell("year") === String(sourceYear) &&
      readCell("model").toLowerCase() === expectedModel.toLowerCase();

    if (!rowOk) {
      contradictions.push({
        stock,
        key: `${stock}:${vinUpper}`,
        vin: vinMatches ? vinUpper : null,
        year: sourceYear,
        message: `Nevada row ${index} stock ${stock} contradicted JSON identity.`,
      });
      continue;
    }

    const images = [...chunk.matchAll(/<img\b[^>]*>/gu)].flatMap(([tag]) => {
      const src = wpHtmlAttribute(tag, "src");

      return src === null ? [] : [decodeWpEntities(src, strictOpts)];
    });

    records.push({
      yardCode,
      make: make.trim(),
      model: model.trim(),
      year: sourceYear,
      vin: vinUpper,
      stock,
      color: readCell("color", ""),
      row: readCell("row", ""),
      date: readCell("date", ""),
      images,
    });
  }

  return { records, contradictions };
}

function parseNvpapDate(raw: string): string | null {
  const match = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})$/u.exec(raw);

  if (match === null) return null;
  const monthIdx = MONTHS.findIndex((m) => m === match[1]);
  const day = Number(match[2]);
  const year = Number(match[3]);

  if (monthIdx < 0 || year < 1886 || year > 2100) return null;
  const date = new Date(Date.UTC(year, monthIdx, day));

  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === monthIdx &&
    date.getUTCDate() === day
    ? date.toISOString()
    : null;
}

export const NVPAP_SOURCE: SourceDefinition<NvpapRow, NvpapState> = {
  source: "nvpap",
  yards: { kind: "static", yards: YARDS },
  site: {
    baseUrl: ORIGIN,
    platform: "wp-nvpap",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      spacingMs: documentedOverride(1_600, "Nevada Pic-A-Part legacy 1.6s serial request gap."),
      notReadMaxRatio: documentedOverride(0.1, "Preserve legacy 10% maximum rejection ratio."),
    },
  },
  start: () => ({
    pages: [
      {
        key: "nvpap:contact",
        kind: "owner-guard",
        url: `${ORIGIN}/contact.html`,
        expectedMime: "text/html",
        followRedirects: false,
      },
    ],
    initialState: { pendingByYard: {}, emittedByYard: {} },
  }),
  read(page, body, ctx) {
    if (page.kind === "owner-guard") {
      return {
        contacts: readContactDirectory(body.body),
        next: [stockPostRequest("1074", 0), stockPostRequest("1075", 0)],
      };
    }

    if (page.yardCode !== "1074" && page.yardCode !== "1075") {
      throw new Error(`Nevada page ${page.key} has unknown yard code "${String(page.yardCode)}".`);
    }

    const yardCode: NvpapYardCode = page.yardCode;

    if (page.kind === "directory") {
      const parsed = parseNvpapResponse(body.body, yardCode, 0);

      const controls = [
        ...parsed.records.map((r) => `${r.stock}:${r.vin}`),
        ...parsed.contradictions.map((c) => c.key),
      ];

      if (controls.length === 0) {
        throw new Error(`Nevada yard ${yardCode} returned no broad positive controls.`);
      }

      return {
        next: [stockPostRequest(yardCode, FIRST_YEAR)],
        state: {
          pendingByYard: { ...ctx.state.pendingByYard, [yardCode]: controls },
          emittedByYard: { ...ctx.state.emittedByYard, [yardCode]: 0 },
        },
      };
    }

    const year = Number(page.key.split(":").at(-1) ?? "0");
    const parsed = parseNvpapResponse(body.body, yardCode, year);
    const totalRows = parsed.records.length + parsed.contradictions.length;

    if (totalRows >= RESULT_CAP) {
      throw new Error(
        `Nevada yard ${yardCode} year ${year} reached the ${RESULT_CAP}-result cap; enumeration incomplete.`,
      );
    }

    const recovered = new Set([
      ...parsed.records.map((r) => `${r.stock}:${r.vin}`),
      ...parsed.contradictions.map((c) => c.key),
    ]);

    const prevPending = ctx.state.pendingByYard[yardCode] ?? [];
    const remainingPending = prevPending.filter((k) => !recovered.has(k));
    const emitted = (ctx.state.emittedByYard[yardCode] ?? 0) + parsed.records.length;

    if (year === LAST_YEAR && (remainingPending.length > 0 || emitted === 0)) {
      throw new Error(
        `Nevada yard ${yardCode} completion failed: ${remainingPending.length} broad controls missing, ${emitted} emitted.`,
      );
    }

    const cars: RawRowObservation<NvpapRow>[] = parsed.records.map((row) => ({
      yardCode,
      identityKey: `${row.stock}:${row.vin}`,
      row,
    }));

    const rejected: RejectedRowObservation[] = parsed.contradictions.map((c) => ({
      yardCode,
      vin: c.vin !== null ? inventoryVin(c.vin, String(c.year)) : null,
      reason: c.message,
      context: { stockNumber: c.stock, partialVin: c.vin, year: c.year },
    }));

    return {
      cars,
      rejected,
      empty: cars.length === 0 ? { kind: "confirmed-empty" } : undefined,
      next: year < LAST_YEAR ? [stockPostRequest(yardCode, year + 1)] : undefined,
      state: {
        pendingByYard: { ...ctx.state.pendingByYard, [yardCode]: remainingPending },
        emittedByYard: { ...ctx.state.emittedByYard, [yardCode]: emitted },
      },
    };
  },
  toVehicle(row, yard) {
    const vin = inventoryVin(row.vin, String(row.year));
    const make = normalizeCanonicalMake(row.make);
    const model = row.model.trim();
    const spec = YARD_SPECS[row.yardCode];

    if (
      vin === null ||
      make.length === 0 ||
      /^(?:other|unknown)$/iu.test(make) ||
      model.length === 0 ||
      /^(?:other|unknown)$/iu.test(model) ||
      !Number.isInteger(row.year) ||
      row.year < 1886 ||
      row.year > 2100
    ) {
      return VehicleResult.rejected(
        vin === null ? "Invalid or missing VIN." : "Invalid required YMM.",
        vin ?? undefined,
        {
          stockNumber: row.stock,
          partialVin: row.vin,
          year: row.year,
          make: make || null,
          model: model || null,
        },
      );
    }

    const normalizedColor = normalizeCanonicalColor(row.color);

    const color =
      normalizedColor !== null && KNOWN_COLORS.has(normalizedColor) ? normalizedColor : null;

    const validStock = /^[LH]\d{6}$/u.test(row.stock) && row.stock.startsWith(spec.stockPrefix);

    const imageUrl = validStock
      ? (row.images.find((raw) => {
          const url = URL.parse(raw);

          return (
            url !== null &&
            url.origin === ORIGIN &&
            url.username.length === 0 &&
            url.password.length === 0 &&
            url.search.length === 0 &&
            url.hash.length === 0 &&
            new RegExp(
              `^/photos/preview_photos/${row.stock}_(?:left|right|back|interior)\\.JPG$`,
              "u",
            ).test(url.pathname)
          );
        }) ?? null)
      : null;

    return VehicleResult.accepted({
      source: "nvpap",
      vin,
      year: row.year,
      make,
      model,
      color,
      stockNumber: validStock ? row.stock : null,
      imageUrl,
      availableDate: parseNvpapDate(row.date),
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? spec.lat,
      lng: yard.lng ?? spec.lng,
      section: null,
      row: /^Row [1-9]\d*$/u.test(row.row) ? row.row : null,
      space: null,
      detailsUrl: inventoryUrl(row.yardCode),
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
