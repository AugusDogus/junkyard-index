import {
  documentedOverride,
  inventoryVin,
  normalizeCanonicalColor,
  normalizeCanonicalMake,
  Schema,
  VehicleResult,
  YardService,
  type ContactObservation,
  type PageRequest,
  type SourceDefinition,
  type YardDefinition,
} from "../engine/public.ts";
import { decodeJsonBody, ownerGuardFailure } from "../platforms/json-rest.ts";
import { TRANSIENT_ORIGIN_STATUSES } from "../platforms/transient-statuses.ts";

const ORIGIN = "https://u-pullandsave.com";
const STATIC_IMAGE_ORIGIN = "https://static.u-pullandsave.com";
const STORE_ID = 105;
const CODE = "105";
const STOCK_RE = /^P\d{5,10}$/u;
const IMAGE_PATH_RE = /^\/medium\/[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}\.jpg$/iu;
const ISO_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const INVALID_LABEL_RE = /^(?:unknown|other|na|n\/a)$/iu;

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
  "Cream",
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

const idSchema = Schema.Int.check(Schema.isGreaterThan(0));
const yearSchema = Schema.Int.check(Schema.isBetween({ minimum: 1886, maximum: 2100 }));
const nameSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(150));
const optNullStr = Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.String)));

const optRow = Schema.optionalKey(
  Schema.UndefinedOr(
    Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))),
  ),
);

const ControlSchema = Schema.Struct({
  vehicleID: idSchema,
  storeNumber: Schema.Literal(STORE_ID),
  modelYear: yearSchema,
  vehicleMake: nameSchema,
  modelName: nameSchema,
});

const YearEntrySchema = Schema.Struct({ modelYear: yearSchema });
const MakeEntrySchema = Schema.Struct({ vehicleMake: nameSchema });

const ModelEntrySchema = Schema.Struct({
  hollanderModel: nameSchema,
  trueModel: Schema.NullOr(Schema.String),
  mmdCD: Schema.String,
  mmdCategory: Schema.String,
});

const SearchEntrySchema = Schema.Struct({
  vehicleID: idSchema,
  stockID: optNullStr,
  modelYear: yearSchema,
  modelMake: nameSchema,
  modelName: nameSchema,
  colorOfVehicle: optNullStr,
  yardRow: optRow,
});

const DetailImageSchema = Schema.Struct({
  referenceID: idSchema,
  displayOrder: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.Int))),
  imageMedium: Schema.String,
});

const DetailSchema = Schema.Struct({
  vehicleID: idSchema,
  storeNumber: Schema.Literal(STORE_ID),
  stockID: optNullStr,
  VIN: optNullStr,
  modelYear: yearSchema,
  vehicleMake: nameSchema,
  modelName: nameSchema,
  colorOfVehicle: optNullStr,
  YardLocation: nameSchema,
  YardLocationDT: optNullStr,
  YardRow: optRow,
  images: Schema.optionalKey(Schema.UndefinedOr(Schema.NullOr(Schema.Array(DetailImageSchema)))),
});

type ControlTuple = readonly [number, number, string, string];

type YearMakeTuple = readonly [number, string];

type QueryTuple = readonly [number, string, string];

type DonorTuple = readonly [string | null, number, string, string, string | null, number | null];

type PontiacState =
  | { readonly phase: "owner" }
  | { readonly phase: "controls" }
  | { readonly phase: "years"; readonly controls: readonly ControlTuple[] }
  | {
      readonly phase: "makes";
      readonly controls: readonly ControlTuple[];
      readonly years: readonly number[];
      readonly pairs: readonly YearMakeTuple[];
    }
  | {
      readonly phase: "models";
      readonly controls: readonly ControlTuple[];
      readonly pairs: readonly YearMakeTuple[];
      readonly mappings: Readonly<Record<string, QueryTuple>>;
    }
  | {
      readonly phase: "search";
      readonly controls: readonly ControlTuple[];
      readonly queries: readonly QueryTuple[];
      readonly donors: Readonly<Record<string, DonorTuple>>;
    }
  | {
      readonly phase: "details";
      readonly donors: Readonly<Record<string, DonorTuple>>;
      readonly donorIds: readonly number[];
    };

interface PontiacCombinedRow {
  readonly vehicleID: number;
  readonly stockID: string | null;
  readonly vin: string | null;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly color: string | null;
  readonly row: number | null;
  readonly yardLocationDt: string | null;
  readonly fetchedAt: number;
  readonly imageUrl: string | null;
  readonly hasUnusableImages: boolean;
}

const PONTIAC_YARD: YardDefinition = {
  code: CODE,
  name: "U-Pull and Save Pontiac",
  operator: "U-Pull and Save",
  address: "240 E. Columbia",
  city: "Pontiac",
  state: "MI",
  stateName: "Michigan",
  postalCode: "48340",
  lat: 42.6684624,
  lng: -83.2932624,
  websiteUrl: `${ORIGIN}/used-car-parts-pontiac`,
  phone: "+12486185000",
  email: null,
  service: YardService.resolve("pontiac", CODE),
  initialMinimumCount: 1,
};

function pontiacColor(value: string | null | undefined): string | null {
  const normalized = normalizeCanonicalColor(value ?? "");

  return normalized !== null && KNOWN_COLORS.has(normalized) ? normalized : null;
}

function comparable(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toUpperCase();
}

function checkStock(raw: string | null | undefined, context: string): string | null {
  if (raw === null || raw === undefined) return null;

  if (!STOCK_RE.test(raw)) {
    throw new Error(`${context}: unexpected Pontiac stockID "${raw}".`);
  }

  return raw;
}

function sameSearch(a: DonorTuple, b: DonorTuple): boolean {
  return (
    (a[0] === null || b[0] === null || a[0] === b[0]) &&
    a[1] === b[1] &&
    comparable(a[2]) === comparable(b[2]) &&
    comparable(a[3]) === comparable(b[3]) &&
    (a[4] === null || b[4] === null || a[4] === b[4]) &&
    (a[5] === null || b[5] === null || a[5] === b[5])
  );
}

function searchPath(year: number, make: string, model: string): string {
  return `/api/vehicles/search/?${new URLSearchParams({
    store: CODE,
    year: String(year),
    make,
    model,
  })}`;
}

const PONTIAC_DEFER_SCHEDULE_MS = [900_000, 1_800_000, 3_600_000] as const;

function apiPage(
  key: string,
  kind: PageRequest["kind"],
  path: string,
  allowMissing = false,
): PageRequest {
  return {
    key,
    kind,
    url: `${ORIGIN}${path}`,
    expectedMime: "application/json",
    followRedirects: false,
    deferrableStatuses: [403, ...TRANSIENT_ORIGIN_STATUSES],
    deferBackoffMs: [...PONTIAC_DEFER_SCHEDULE_MS],
    allowedStatuses: allowMissing ? [404] : undefined,
    yardCode: CODE,
  };
}

function readContactHtml(html: string): ContactObservation | null {
  if (!/<\/html>\s*$/iu.test(html)) {
    throw new Error("Official Pontiac contact page is truncated.");
  }

  const stores: string[] = [];

  for (const m of html.matchAll(
    /<div\b[^>]*itemtype="https?:\/\/schema\.org\/AutoPartsStore"[^>]*>([\s\S]*?)<\/div>/gu,
  )) {
    const block = m[1] ?? "";

    if (/itemprop="name"[^>]*>\s*U-Pull and Save Pontiac\s*</u.test(block)) {
      stores.push(block);
    }
  }

  const store = stores[0];

  if (
    stores.length !== 1 ||
    store === undefined ||
    !store.includes("Vehicle Purchasing &amp; Part Sales")
  ) {
    return null;
  }

  const props = new Map<string, string>();

  for (const m of store.matchAll(
    /<span\b[^>]*itemprop="(streetAddress|addressLocality|addressRegion|postalCode)"[^>]*>([^<]*)<\/span>/gu,
  )) {
    if (m[1] !== undefined && m[2] !== undefined) props.set(m[1], m[2].trim());
  }

  return {
    kind: "values",
    yardCode: CODE,
    values: {
      address: props.get("streetAddress") ?? null,
      city: props.get("addressLocality") ?? null,
      state: props.get("addressRegion") ?? null,
      postalCode: props.get("postalCode") ?? null,
      phone: /itemprop="telephone"[^>]*content="([^"]*)"/u.exec(store)?.[1] ?? null,
    },
  };
}

function assertDistinctBounded<T>(
  rows: readonly T[],
  cap: number,
  keyOf: (item: T) => string | number,
  context: string,
): void {
  if (rows.length >= cap) {
    throw new Error(`${context}: response reached cap (${rows.length} >= ${cap}).`);
  }

  const seen = new Set<string | number>();

  for (const row of rows) {
    const key = keyOf(row);

    if (seen.has(key)) throw new Error(`${context}: duplicate key "${String(key)}".`);
    seen.add(key);
  }
}

export const PONTIAC_SOURCE: SourceDefinition<PontiacCombinedRow, PontiacState> = {
  source: "pontiac",
  realVinConflictPolicy: "quarantine-on-identity-mismatch",
  yards: { kind: "static", yards: [PONTIAC_YARD] },
  site: {
    baseUrl: ORIGIN,
    platform: "pontiac",
    transport: "http",
    userAgentProfile: "bot",
    limits: {
      requestTimeoutMs: documentedOverride(20_000, "Pontiac legacy 20s request deadline."),
      spacingMs: documentedOverride(250, "Pontiac legacy 4 req/s pacing (250 ms gap)."),
      maxPagesPerChunk: documentedOverride(
        60,
        "Pontiac has ~7,750 small JSON pages; 60 pages/chunk fits well inside the 180s chunk budget.",
      ),
    },
  },
  start: () => ({
    pages: [
      {
        key: "p:owner",
        kind: "owner-guard",
        url: `${ORIGIN}/used-car-parts-pontiac`,
        expectedMime: "text/html",
        followRedirects: false,
        deferrableStatuses: [...TRANSIENT_ORIGIN_STATUSES],
        deferBackoffMs: [...PONTIAC_DEFER_SCHEDULE_MS],
        yardCode: CODE,
      },
    ],
    initialState: { phase: "owner" },
  }),
  read(page, body, ctx) {
    const st = ctx.state;

    if (page.key === "p:owner") {
      const contact = readContactHtml(body.body);

      return contact === null
        ? ownerGuardFailure(CODE, "Official Pontiac yard contact identity is missing or ambiguous.")
        : {
            contacts: [contact],
            next: [apiPage("p:controls", "directory", `/api/vehicles/recent/${CODE}`)],
            state: { phase: "controls" },
          };
    }

    if (page.key === "p:controls") {
      const rows = decodeJsonBody(body, Schema.Array(ControlSchema), "Pontiac controls");
      assertDistinctBounded(rows, 100, (r) => r.vehicleID, "Pontiac controls");

      if (rows.length === 0) throw new Error("Pontiac controls returned 0 recent arrivals.");

      return {
        next: [apiPage("p:years", "directory", "/api/vehicles/years")],
        state: {
          phase: "years",
          controls: rows.map((r) => [r.vehicleID, r.modelYear, r.vehicleMake, r.modelName]),
        },
      };
    }

    if (page.key === "p:years") {
      if (st.phase !== "years") throw new Error("Pontiac years received out of phase.");
      const rows = decodeJsonBody(body, Schema.Array(YearEntrySchema), "Pontiac years");
      assertDistinctBounded(rows, 150, (r) => r.modelYear, "Pontiac years");

      if (rows.length === 0) throw new Error("Pontiac years returned empty list.");

      const years = rows.map((r) => r.modelYear).sort((a, b) => b - a);
      const firstYear = years[0];

      if (firstYear === undefined) throw new Error("Pontiac years empty after sort.");

      return {
        next: [apiPage("p:mk:0", "directory", `/api/vehicles/make/${firstYear}`)],
        state: {
          phase: "makes",
          controls: st.controls,
          years,
          pairs: [],
        },
      };
    }

    if (page.key.startsWith("p:mk:")) {
      if (st.phase !== "makes") throw new Error("Pontiac make received out of phase.");
      const idx = Number(page.key.slice("p:mk:".length));
      const { years } = st;
      const year = years[idx];

      if (year === undefined) throw new Error(`Pontiac make index ${idx} out of range.`);

      const rows = decodeJsonBody(body, Schema.Array(MakeEntrySchema), `Pontiac make/${year}`);
      assertDistinctBounded(rows, 150, (r) => r.vehicleMake, `Pontiac make/${year}`);

      const pairs: YearMakeTuple[] = [
        ...st.pairs,
        ...rows.map((r): YearMakeTuple => [year, r.vehicleMake]),
      ];

      const nextYear = years[idx + 1];

      if (nextYear !== undefined) {
        return {
          next: [apiPage(`p:mk:${idx + 1}`, "directory", `/api/vehicles/make/${nextYear}`)],
          state: { phase: "makes", controls: st.controls, years, pairs },
        };
      }

      const firstPair = pairs[0];

      if (firstPair === undefined) throw new Error("Pontiac make directories were all empty.");

      return {
        next: [
          apiPage(
            "p:md:0",
            "directory",
            `/api/vehicles/model/${firstPair[0]}/${encodeURIComponent(firstPair[1])}`,
          ),
        ],
        state: { phase: "models", controls: st.controls, pairs, mappings: {} },
      };
    }

    if (page.key.startsWith("p:md:")) {
      if (st.phase !== "models") throw new Error("Pontiac model received out of phase.");
      const idx = Number(page.key.slice("p:md:".length));
      const { pairs } = st;
      const pair = pairs[idx];

      if (pair === undefined) throw new Error(`Pontiac model index ${idx} out of range.`);

      const [year, make] = pair;

      const rows = decodeJsonBody(
        body,
        Schema.Array(ModelEntrySchema),
        `Pontiac model/${year}/${make}`,
      );

      assertDistinctBounded(
        rows,
        300,
        (r) => JSON.stringify([r.hollanderModel, r.trueModel, r.mmdCD, r.mmdCategory]),
        `Pontiac model/${year}/${make}`,
      );

      const mappings = new Map<string, QueryTuple>(Object.entries(st.mappings));

      for (const r of rows) {
        const key = JSON.stringify([make, r.hollanderModel, r.trueModel, r.mmdCD, r.mmdCategory]);
        const prev = mappings.get(key);

        if (prev === undefined || prev[0] < year) {
          mappings.set(key, [year, make, r.hollanderModel]);
        }
      }

      const nextPair = pairs[idx + 1];

      if (nextPair !== undefined) {
        return {
          next: [
            apiPage(
              `p:md:${idx + 1}`,
              "directory",
              `/api/vehicles/model/${nextPair[0]}/${encodeURIComponent(nextPair[1])}`,
            ),
          ],
          state: {
            phase: "models",
            controls: st.controls,
            pairs,
            mappings: Object.fromEntries(mappings),
          },
        };
      }

      const dedupedQueries = new Map<string, QueryTuple>();

      for (const q of mappings.values()) {
        const p = searchPath(q[0], q[1], q[2]);

        if (!dedupedQueries.has(p)) dedupedQueries.set(p, q);
      }

      const queries = [...dedupedQueries.values()];
      const firstQuery = queries[0];

      if (firstQuery === undefined) throw new Error("Pontiac model directories were all empty.");

      return {
        next: [
          apiPage("p:q:0", "directory", searchPath(firstQuery[0], firstQuery[1], firstQuery[2])),
        ],
        state: { phase: "search", controls: st.controls, queries, donors: {} },
      };
    }

    if (page.key.startsWith("p:q:")) {
      if (st.phase !== "search") throw new Error("Pontiac search received out of phase.");
      const idx = Number(page.key.slice("p:q:".length));
      const { queries } = st;
      const query = queries[idx];

      if (query === undefined) throw new Error(`Pontiac search index ${idx} out of range.`);

      const rows = decodeJsonBody(body, Schema.Array(SearchEntrySchema), `Pontiac search ${idx}`);

      assertDistinctBounded(rows, 100, (r) => r.vehicleID, `Pontiac search ${idx}`);

      const donors = new Map<string, DonorTuple>(Object.entries(st.donors));
      const stockToId = new Map<string, string>();

      for (const [idStr, d] of donors) {
        if (d[0] !== null) stockToId.set(d[0], idStr);
      }

      for (const r of rows) {
        const idStr = String(r.vehicleID);
        const stock = checkStock(r.stockID, `Pontiac search ${r.vehicleID}`);
        const color = pontiacColor(r.colorOfVehicle);
        const rowNum = r.yardRow ?? null;
        const incoming: DonorTuple = [stock, r.modelYear, r.modelMake, r.modelName, color, rowNum];
        const prev = donors.get(idStr);

        if (prev !== undefined && !sameSearch(prev, incoming)) {
          throw new Error(`Pontiac searches disagree on donor ${r.vehicleID}.`);
        }

        if (stock !== null) {
          const owner = stockToId.get(stock);

          if (owner !== undefined && owner !== idStr) {
            throw new Error(`Pontiac stock "${stock}" claimed by donors ${owner} and ${idStr}.`);
          }

          stockToId.set(stock, idStr);
        }

        donors.set(idStr, [
          stock ?? prev?.[0] ?? null,
          r.modelYear,
          r.modelMake,
          r.modelName,
          color ?? prev?.[4] ?? null,
          rowNum ?? prev?.[5] ?? null,
        ]);
      }

      const nextQuery = queries[idx + 1];

      if (nextQuery !== undefined) {
        return {
          next: [
            apiPage(
              `p:q:${idx + 1}`,
              "directory",
              searchPath(nextQuery[0], nextQuery[1], nextQuery[2]),
            ),
          ],
          state: {
            phase: "search",
            controls: st.controls,
            queries,
            donors: Object.fromEntries(donors),
          },
        };
      }

      for (const [vid, cyear, cmake, cmodel] of st.controls) {
        const donor = donors.get(String(vid));

        if (
          donor === undefined ||
          donor[1] !== cyear ||
          comparable(donor[2]) !== comparable(cmake) ||
          comparable(donor[3]) !== comparable(cmodel)
        ) {
          throw new Error(`Pontiac search enumeration missed recent-arrival control ${vid}.`);
        }
      }

      const donorIds = [...donors.keys()].map((k) => Number(k));
      const firstId = donorIds[0];

      if (firstId === undefined) throw new Error("Pontiac search returned 0 donors.");

      return {
        next: [apiPage("p:d:0", "detail", `/api/vehicles/${firstId}`, true)],
        state: { phase: "details", donors: Object.fromEntries(donors), donorIds },
      };
    }

    if (st.phase !== "details") throw new Error("Pontiac detail received out of phase.");
    const idx = Number(page.key.slice("p:d:".length));
    const { donorIds } = st;
    const vehicleID = donorIds[idx];

    if (vehicleID === undefined) throw new Error(`Pontiac detail index ${idx} out of range.`);

    const donors = { ...st.donors };
    const searchDonor = donors[String(vehicleID)];
    delete donors[String(vehicleID)];

    const nextId = donorIds[idx + 1];

    const next =
      nextId !== undefined
        ? [apiPage(`p:d:${idx + 1}`, "detail", `/api/vehicles/${nextId}`, true)]
        : [];

    const nextState: PontiacState = { phase: "details", donors, donorIds };

    if (body.status === 404) {
      return { empty: { kind: "confirmed-empty" }, next, state: nextState };
    }

    if (searchDonor === undefined) {
      throw new Error(`Pontiac detail ${vehicleID} missing saved search donor.`);
    }

    const detail = decodeJsonBody(body, DetailSchema, `Pontiac detail ${vehicleID}`);
    const detailStock = checkStock(detail.stockID, `Pontiac detail ${vehicleID}`);
    const detailColor = pontiacColor(detail.colorOfVehicle);
    const detailRow = detail.YardRow ?? null;

    const detailTuple: DonorTuple = [
      detailStock,
      detail.modelYear,
      detail.vehicleMake,
      detail.modelName,
      detailColor,
      detailRow,
    ];

    if (detail.vehicleID !== vehicleID || !sameSearch(searchDonor, detailTuple)) {
      throw new Error(`Pontiac search and detail disagree for donor ${vehicleID}.`);
    }

    if (detail.YardLocation !== "YARD") {
      return { empty: { kind: "confirmed-empty" }, next, state: nextState };
    }

    const sortedImages = [...(detail.images ?? [])].sort(
      (a, b) =>
        (a.displayOrder ?? Number.MAX_SAFE_INTEGER) - (b.displayOrder ?? Number.MAX_SAFE_INTEGER),
    );

    if (sortedImages.length > 100) {
      throw new Error(`Pontiac detail ${vehicleID} returned >100 images.`);
    }

    const validImage = sortedImages.find((candidate) => {
      const url = URL.parse(candidate.imageMedium);

      return (
        candidate.referenceID === detail.vehicleID &&
        url !== null &&
        url.origin === STATIC_IMAGE_ORIGIN &&
        url.search.length === 0 &&
        url.hash.length === 0 &&
        url.username.length === 0 &&
        url.password.length === 0 &&
        IMAGE_PATH_RE.test(url.pathname)
      );
    });

    const canonical =
      detail.VIN !== null && detail.VIN !== undefined
        ? inventoryVin(detail.VIN, String(detail.modelYear))
        : null;

    return {
      cars: [
        {
          yardCode: CODE,
          identityKey: canonical ?? String(detail.vehicleID),
          row: {
            vehicleID: detail.vehicleID,
            stockID: detailStock ?? searchDonor[0],
            vin: detail.VIN ?? null,
            year: detail.modelYear,
            make: detail.vehicleMake,
            model: detail.modelName,
            color: detailColor ?? searchDonor[4],
            row: detailRow ?? searchDonor[5],
            yardLocationDt: detail.YardLocationDT ?? null,
            fetchedAt: body.fetchedAt,
            imageUrl: validImage?.imageMedium ?? null,
            hasUnusableImages: sortedImages.length > 0 && validImage === undefined,
          },
        },
      ],
      next,
      state: nextState,
    };
  },
  toVehicle(row, yard) {
    const vin = row.vin !== null ? inventoryVin(row.vin, String(row.year)) : null;
    const make = normalizeCanonicalMake(row.make);
    const model = row.model.trim();

    const ctx = {
      stockNumber: row.stockID,
      partialVin: row.vin,
      year: row.year,
      make: make || null,
      model: model || null,
    };

    if (
      vin === null ||
      make.length === 0 ||
      model.length === 0 ||
      INVALID_LABEL_RE.test(make) ||
      INVALID_LABEL_RE.test(model) ||
      row.hasUnusableImages
    ) {
      return VehicleResult.rejected(
        vin === null ? "Invalid or missing VIN." : "Incomplete Pontiac donor metadata.",
        vin ?? undefined,
        ctx,
      );
    }

    const rawDt = row.yardLocationDt;
    const dateMs = rawDt !== null && ISO_OFFSET_RE.test(rawDt) ? Date.parse(rawDt) : Number.NaN;

    const availableDate =
      Number.isFinite(dateMs) && dateMs <= row.fetchedAt && dateMs >= Date.UTC(1886, 0, 1)
        ? new Date(dateMs).toISOString()
        : null;

    return VehicleResult.accepted({
      source: "pontiac",
      vin,
      year: row.year,
      make,
      model,
      color: row.color,
      stockNumber: row.stockID,
      imageUrl: row.imageUrl,
      availableDate,
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: yard.stateName,
      stateAbbr: yard.state,
      lat: yard.lat ?? 42.6684624,
      lng: yard.lng ?? -83.2932624,
      section: null,
      row: row.row === null ? null : String(row.row),
      space: null,
      detailsUrl: `${ORIGIN}/vehicles/${row.vehicleID}`,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  },
};
