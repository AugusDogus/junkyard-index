import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import {
  Schema,
  VehicleResult,
  documentedOverride,
  type IngestionDay,
  type PriorRunSnapshot,
} from "../engine/public.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import type { EnginePartStore } from "../engine/progress.ts";
import type { TransportFetchRequest, TransportRegistry } from "../engine/transport.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import {
  defaultShopifyToVehicle,
  resolveShopifyDonors,
  shopifyBalancedElements,
  shopifyCanonicalUrl,
  shopifyContinuationControls,
  shopifyDonorConflictSignature,
  shopifyHasClass,
  shopifyHtmlAttribute,
  shopifyHtmlText,
  shopifyImageUrl,
  shopifyOptionalText,
  shopifyOwnedUrl,
  shopifyUniqueRegion,
  stripShopifyRawText,
  validateShopifyDocument,
  type ShopifyDonorRow,
} from "./shopify-helpers.ts";
import { createShopifyProductsAggregateSource } from "./shopify-products-aggregate.ts";
import {
  createShopifyCatalogDetailSource,
  createShopifySingleCatalogSource,
  type ShopifyYardConfig,
} from "./shopify.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://shop-yard.test";

const TEST_YARD: ShopifyYardConfig = {
  code: "test-yard",
  name: "Test Shopify Yard",
  operator: "Test Yard LLC",
  address: "100 Salvage Way",
  city: "Austin",
  state: "TX",
  stateName: "Texas",
  postalCode: "78701",
  phone: "512-555-0100",
  email: "parts@shop-yard.test",
  lat: 30.2672,
  lng: -97.7431,
  websiteUrl: ORIGIN,
  initialMinimumCount: 1,
};

function makeValidVin(seq: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix = "1HGCM826";
  const suffix = `3A${String(100000 + seq).slice(-6)}`;
  const draft = `${prefix}0${suffix}`;
  let sum = 0;

  for (let i = 0; i < 17; i += 1) {
    const ch = draft[i] ?? "0";
    const val = /^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)]);
    sum += val * (weights[i] ?? 0);
  }

  const rem = sum % 11;

  return `${prefix}${rem === 10 ? "X" : String(rem)}${suffix}`;
}

function makeDonor(overrides: Partial<ShopifyDonorRow> = {}): ShopifyDonorRow {
  const year = overrides.year ?? "2018";
  const make = overrides.make ?? "honda";
  const model = overrides.model ?? "Civic";
  const status = overrides.status ?? "active";
  const stockNumber = overrides.stockNumber ?? "STK-100";
  const detailsUrl = overrides.detailsUrl ?? `${ORIGIN}/products/donor-1`;

  const base: ShopifyDonorRow = {
    id: overrides.id ?? "1",
    vin: overrides.vin ?? makeValidVin(1),
    year,
    make,
    model,
    status,
    reasons: overrides.reasons ?? [],
    detailsUrl,
    imageUrl: overrides.imageUrl ?? null,
    color: overrides.color ?? "blu",
    stockNumber,
    availableDate: overrides.availableDate ?? null,
    engine: overrides.engine ?? null,
    transmission: overrides.transmission ?? null,
    trim: overrides.trim ?? null,
    conflictSignature:
      overrides.conflictSignature ??
      shopifyDonorConflictSignature({ year, make, model, status, stockNumber, detailsUrl }),
  };

  if (overrides.extraObservedVins !== undefined && overrides.sourceMake !== undefined) {
    return {
      ...base,
      extraObservedVins: overrides.extraObservedVins,
      sourceMake: overrides.sourceMake,
    };
  }

  if (overrides.extraObservedVins !== undefined) {
    return { ...base, extraObservedVins: overrides.extraObservedVins };
  }

  if (overrides.sourceMake !== undefined) {
    return { ...base, sourceMake: overrides.sourceMake };
  }

  return base;
}

function entry(
  url: string,
  bodyText: string,
  opts?: {
    readonly status?: number;
    readonly contentType?: string;
    readonly headers?: Readonly<Record<string, string>>;
  },
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "carsandparts",
      day: DAY,
      runId: "test-run-1",
      request: { method: "GET", url },
      response: {
        status: opts?.status ?? 200,
        finalUrl: url,
        headers: {
          "content-type": opts?.contentType ?? "text/html; charset=utf-8",
          ...opts?.headers,
        },
      },
    },
    bodyText,
  };
}

function makeRecording(pages: readonly RecordedPageEntry[]): RecordedRun {
  return { source: "carsandparts", day: DAY, runId: "test-run-1", pages };
}

function memoryPartStore(): EnginePartStore {
  const objects = new Map<string, Uint8Array>();

  return {
    putBytes: (key, bytes) =>
      Effect.sync(() => {
        objects.set(key, bytes);
      }),
    getBytes: (key) => Effect.sync(() => objects.get(key) ?? null),
  };
}

describe("Shopify HTML & URL helpers", () => {
  test("strips raw script/style/comment blocks and rejects unclosed raw elements", () => {
    const clean = stripShopifyRawText(
      "<html><body><!-- note --><script>var x = 1;</script><style>p{}</style><p>Hi</p></body></html>",
    );

    expect(clean).toBe("<html><body><p>Hi</p></body></html>");
    expect(() => stripShopifyRawText("<html><body><!-- unclosed</body></html>")).toThrow();
    expect(() => stripShopifyRawText("<html><body><script>var x = 1;</body></html>")).toThrow();
  });

  test("validates complete documents, single tags, and access-control interstitials", () => {
    const valid = "<!doctype html><html><body><p>Inventory</p></body></html>";
    expect(
      validateShopifyDocument(valid, { strictSingleTags: true, rejectAccessControl: true }),
    ).toContain("Inventory");
    expect(() => validateShopifyDocument("<html><body><p>Truncated")).toThrow();
    expect(() =>
      validateShopifyDocument("<html><body><html><body>dup</body></html></body></html>", {
        strictSingleTags: true,
      }),
    ).toThrow();
    expect(() =>
      validateShopifyDocument(
        "<html><body><p>Just a moment... Checking your browser</p></body></html>",
        {
          rejectAccessControl: true,
        },
      ),
    ).toThrow();
  });

  test("decodes HTML entities, attributes, classes, balanced regions, canonical links, and URLs", () => {
    expect(shopifyHtmlText("<p>A &amp; B&nbsp;&#x2014;&#32;C</p>")).toBe("A & B \u2014 C");
    expect(shopifyHtmlAttribute('<a href="/p" class="card active">', "href")).toBe("/p");
    expect(() => shopifyHtmlAttribute('<a id="a" id="b">', "id")).toThrow();
    expect(shopifyHasClass('<div class="foo bar">', "bar")).toBe(true);
    expect(shopifyHasClass('<div class="foobar">', "bar")).toBe(false);

    const blocks = shopifyBalancedElements(
      '<div id="a"><span>1</span><div>nested</div></div><div id="b">2</div>',
      "div",
      (t) => shopifyHtmlAttribute(t, "id") === "a",
    );

    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.body).toBe("<span>1</span><div>nested</div>");
    expect(() => shopifyBalancedElements("<div>unclosed", "div")).toThrow();
    expect(
      shopifyUniqueRegion(
        '<div id="only">ok</div>',
        (t) => shopifyHtmlAttribute(t, "id") === "only",
      ),
    ).toBe("ok");
    expect(() =>
      shopifyUniqueRegion('<div id="x">1</div><div id="x">2</div>', () => true),
    ).toThrow();

    expect(shopifyCanonicalUrl('<link rel="canonical" href="https://a.test/p">')).toBe(
      "https://a.test/p",
    );
    expect(shopifyOwnedUrl("/products/car-1", ORIGIN)?.href).toBe(`${ORIGIN}/products/car-1`);
    expect(shopifyOwnedUrl("https://evil.test/car", ORIGIN)).toBeNull();
    expect(shopifyOwnedUrl("/products/car#frag", ORIGIN)).toBeNull();

    expect(shopifyImageUrl("//cdn.shopify.com/pic.jpg", ["cdn.shopify.com"])).toBe(
      "https://cdn.shopify.com/pic.jpg",
    );
    expect(shopifyImageUrl("http://cdn.shopify.com/pic.jpg", ["cdn.shopify.com"])).toBeNull();
    expect(shopifyImageUrl("https://other.test/pic.jpg", ["cdn.shopify.com"])).toBeNull();
  });

  test("detects continuation controls and applies per-source placeholder rules", () => {
    expect(
      shopifyContinuationControls('<a rel="next" href="?page=2">Next</a>').length,
    ).toBeGreaterThan(0);
    expect(shopifyContinuationControls("<p>Showing 1-24 of 50</p>").length).toBeGreaterThan(0);
    expect(shopifyContinuationControls("<p>Showing 1-24 of 24</p>")).toHaveLength(0);

    const jandjPlaceholders = /^(?:unknown|other|n\/?a|null|none|undefined|[-?]+)$/iu;
    const oemPlaceholders = /^(?:unknown|none|null|n\/?a|[-?]+)$/iu;

    expect(
      shopifyOptionalText("  V6 3.5L  ", { placeholders: jandjPlaceholders, requireAlnum: true }),
    ).toBe("V6 3.5L");
    expect(shopifyOptionalText("Unknown", { placeholders: jandjPlaceholders })).toBeNull();
    expect(shopifyOptionalText("0", { placeholders: jandjPlaceholders, requireAlnum: true })).toBe(
      "0",
    );
    expect(shopifyOptionalText("Other", { placeholders: oemPlaceholders })).toBe("Other");
    expect(
      shopifyOptionalText("---", { placeholders: jandjPlaceholders, requireAlnum: true }),
    ).toBeNull();
  });
});

describe("Shopify donor conflict resolution & VIN normalization", () => {
  test("drops non-conflicting excluded rows, rejects intra-yard conflicts, and normalizes fields", () => {
    const vinGood = makeValidVin(10);
    const vinConflict = makeValidVin(11);
    const vinExcluded = makeValidVin(12);

    const donors: readonly ShopifyDonorRow[] = [
      makeDonor({ id: "1", vin: vinGood, make: "bmw", model: "328i", color: "blk" }),
      makeDonor({ id: "2", vin: vinExcluded, status: "excluded" }),
      makeDonor({ id: "3", vin: vinConflict, year: "2019", model: "Accord" }),
      makeDonor({ id: "4", vin: vinConflict, year: "2020", model: "Accord" }),
    ];

    const resolved = resolveShopifyDonors("test-yard", donors, 2026);
    expect(resolved.cars).toHaveLength(1);
    expect(resolved.rejected).toHaveLength(2);
    expect(resolved.rejected.every((r) => r.vin === vinConflict)).toBe(true);

    const firstCar = resolved.cars[0];
    expect(firstCar).toBeDefined();

    if (firstCar !== undefined) {
      const result = defaultShopifyToVehicle(
        "carsandparts",
        firstCar.row,
        {
          code: "test-yard",
          name: TEST_YARD.name,
          operator: TEST_YARD.operator,
          address: TEST_YARD.address,
          city: TEST_YARD.city,
          state: "TX",
          stateName: "Texas",
          postalCode: TEST_YARD.postalCode,
          lat: TEST_YARD.lat,
          lng: TEST_YARD.lng,
          websiteUrl: TEST_YARD.websiteUrl,
          phone: TEST_YARD.phone,
          email: TEST_YARD.email,
          service: { kind: "full_service" },
          initialMinimumCount: 1,
        },
        { requireVinCheckDigit: true },
      );

      expect(VehicleResult.$is("Accepted")(result)).toBe(true);

      if (VehicleResult.$is("Accepted")(result)) {
        expect(result.vehicle.make).toBe("BMW");
        expect(result.vehicle.color).toBe("Black");
        expect(result.vehicle.vin).toBe(vinGood);
      }
    }
  });

  test("emits valid extraObservedVins on rejected rows when primary VIN and SKU are missing", () => {
    const yard = {
      code: "test-yard",
      name: TEST_YARD.name,
      operator: TEST_YARD.operator,
      address: TEST_YARD.address,
      city: TEST_YARD.city,
      state: "TX",
      stateName: "Texas",
      postalCode: TEST_YARD.postalCode,
      lat: TEST_YARD.lat,
      lng: TEST_YARD.lng,
      websiteUrl: TEST_YARD.websiteUrl,
      phone: TEST_YARD.phone,
      email: TEST_YARD.email,
      service: { kind: "full_service" as const },
      initialMinimumCount: 1,
    };

    const jsonVin = makeValidVin(99);

    const donor = makeDonor({
      vin: "BROKEN-VISIBLE-VIN",
      extraObservedVins: ["BROKEN-VISIBLE-VIN", jsonVin],
      stockNumber: null,
      reasons: ["missing-or-invalid-native-identity", "conflicting-native-vin"],
    });

    const result = defaultShopifyToVehicle("alshned", { donor, fetchedYear: 2026 }, yard, {
      requireVinCheckDigit: false,
    });

    expect(VehicleResult.$is("Rejected")(result)).toBe(true);

    if (VehicleResult.$is("Rejected")(result)) {
      expect(result.vin).toBe(jsonVin);
    }
  });

  test("enforces ISO 3779 check digits when required while accepting pre-1981 serials", () => {
    const yard = {
      code: "test-yard",
      name: TEST_YARD.name,
      operator: TEST_YARD.operator,
      address: TEST_YARD.address,
      city: TEST_YARD.city,
      state: "TX",
      stateName: "Texas",
      postalCode: TEST_YARD.postalCode,
      lat: TEST_YARD.lat,
      lng: TEST_YARD.lng,
      websiteUrl: TEST_YARD.websiteUrl,
      phone: TEST_YARD.phone,
      email: TEST_YARD.email,
      service: { kind: "full_service" as const },
      initialMinimumCount: 1,
    };

    const badCheckDigit = makeDonor({ vin: "1HGCM82693A100001", year: "2018" });
    const pre1981 = makeDonor({ vin: "ABC12345", year: "1970" });

    expect(
      VehicleResult.$is("Rejected")(
        defaultShopifyToVehicle("carsandparts", { donor: badCheckDigit, fetchedYear: 2026 }, yard, {
          requireVinCheckDigit: true,
        }),
      ),
    ).toBe(true);

    expect(
      VehicleResult.$is("Accepted")(
        defaultShopifyToVehicle("carsandparts", { donor: badCheckDigit, fetchedYear: 2026 }, yard, {
          requireVinCheckDigit: false,
        }),
      ),
    ).toBe(true);

    expect(
      VehicleResult.$is("Accepted")(
        defaultShopifyToVehicle("carsandparts", { donor: pre1981, fetchedYear: 2026 }, yard, {
          requireVinCheckDigit: true,
        }),
      ),
    ).toBe(true);
  });
});

describe("Shopify platform factories: headers, rejection caps, deferral, and fail-closed guards", () => {
  test("sends JunkyardIndex/1.0 on bot profile and browser UA + Accept-Language on browser profile", async () => {
    const captured: TransportFetchRequest[] = [];
    const vin = makeValidVin(15);

    const makeAdapter = (): TransportRegistry => ({
      adapters: new Map([
        [
          "http",
          {
            kind: "http",
            name: "capture",
            send: (req) => {
              captured.push(req);

              const isOwner = req.url.endsWith("/owner");

              return Effect.succeed({
                status: 200,
                finalUrl: req.url,
                headers: {
                  "content-type": isOwner ? "text/html" : "application/json",
                },
                body: isOwner ? "<html><body>Austin Yard</body></html>" : JSON.stringify([vin]),
                bytes: 64,
              });
            },
          },
        ],
      ]),
    });

    const decodeVins = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)));

    const buildSource = (requestProfile: "bot" | "browser") =>
      createShopifySingleCatalogSource({
        source: "carsandparts",
        baseUrl: ORIGIN,
        limitsPreset: "shopify-12s",
        requestProfile,
        yard: TEST_YARD,
        ownerUrl: `${ORIGIN}/owner`,
        catalogUrl: `${ORIGIN}/catalog.json`,
        catalogMime: "application/json",
        validation: { requireVinCheckDigit: true },
        parseOwner: (raw) =>
          raw.includes("Austin Yard") ? { ok: true } : { ok: false, detail: "bad" },
        parseInventory: (raw) => ({
          donors: decodeVins(raw).map((v, i) => makeDonor({ id: String(i + 1), vin: v })),
        }),
      });

    await Effect.runPromise(
      runEngineChunk({
        definition: buildSource("bot"),
        day: DAY,
        runId: "bot-hdr",
        cursor: null,
        partStore: memoryPartStore(),
        transports: makeAdapter(),
        sleep: () => Effect.void,
      }),
    );

    expect(captured).toHaveLength(2);
    expect(captured[0]?.headers["user-agent"]).toBe("JunkyardIndex/1.0");
    expect(captured[0]?.headers["accept-language"]).toBeUndefined();

    captured.length = 0;

    await Effect.runPromise(
      runEngineChunk({
        definition: buildSource("browser"),
        day: DAY,
        runId: "browser-hdr",
        cursor: null,
        partStore: memoryPartStore(),
        transports: makeAdapter(),
        sleep: () => Effect.void,
      }),
    );

    expect(captured).toHaveLength(2);
    expect(captured[0]?.headers["user-agent"]).toContain("Chrome/");
    expect(captured[0]?.headers["accept-language"]).toBe("en-US,en;q=0.9");
  });

  test("enforces 10% default rejection cap and supports explicit documented 15% override", async () => {
    const decodeRows = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Array(Schema.Struct({ vin: Schema.String }))),
    );

    const rows13PctBad = [
      ...Array.from({ length: 13 }, (_, i) => ({ vin: makeValidVin(200 + i) })),
      { vin: "INVALID-1" },
      { vin: "INVALID-2" },
    ];

    const defaultSource = createShopifySingleCatalogSource({
      source: "carsandparts",
      baseUrl: ORIGIN,
      limitsPreset: "shopify-12s",
      requestProfile: "browser",
      yard: TEST_YARD,
      ownerUrl: `${ORIGIN}/owner`,
      catalogUrl: `${ORIGIN}/catalog.json`,
      catalogMime: "application/json",
      validation: { requireVinCheckDigit: true },
      parseOwner: () => ({ ok: true }),
      parseInventory: (raw) => ({
        donors: decodeRows(raw).map((r, i) => makeDonor({ id: String(i + 1), vin: r.vin })),
      }),
    });

    const rec13 = makeRecording([
      entry(`${ORIGIN}/owner`, "<html><body>ok</body></html>"),
      entry(`${ORIGIN}/catalog.json`, JSON.stringify(rows13PctBad), {
        contentType: "application/json",
      }),
    ]);

    const heldAtDefault = await Effect.runPromise(
      replayRecordedRun({ definition: defaultSource, recording: rec13 }),
    );

    expect(ChunkRunOutcome.$is("Failed")(heldAtDefault.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(heldAtDefault.finalOutcome)) {
      const outcome = heldAtDefault.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("unreadable-slice-cap-exceeded");
        expect(outcome.detail).toContain("> 10%");
      }
    }

    const temp15Source = createShopifySingleCatalogSource({
      source: "carsandparts",
      requestProfile: "browser",
      site: {
        baseUrl: ORIGIN,
        platform: "shopify",
        transport: "http",
        limits: {
          notReadMaxRatio: documentedOverride(
            0.15,
            "Temporary documented 15% cap for unit test verification.",
          ),
        },
      },
      yard: TEST_YARD,
      ownerUrl: `${ORIGIN}/owner`,
      catalogUrl: `${ORIGIN}/catalog.json`,
      catalogMime: "application/json",
      validation: { requireVinCheckDigit: true },
      parseOwner: () => ({ ok: true }),
      parseInventory: (raw) => ({
        donors: decodeRows(raw).map((r, i) => makeDonor({ id: String(i + 1), vin: r.vin })),
      }),
    });

    const acceptedAt15 = await Effect.runPromise(
      replayRecordedRun({ definition: temp15Source, recording: rec13 }),
    );

    expect(ChunkRunOutcome.$is("Complete")(acceptedAt15.finalOutcome)).toBe(true);
    expect(acceptedAt15.vehicles).toHaveLength(13);
  });

  test("single-catalog handles 429 & 503 deferral, owner guard failure, and empty fail-closed", async () => {
    const vin = makeValidVin(20);

    const decodeSimpleRows = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Array(Schema.Struct({ vin: Schema.String }))),
    );

    const source = createShopifySingleCatalogSource({
      source: "carsandparts",
      baseUrl: ORIGIN,
      limitsPreset: "shopify-12s",
      requestProfile: "browser",
      yard: TEST_YARD,
      ownerUrl: `${ORIGIN}/owner`,
      catalogUrl: `${ORIGIN}/catalog.json`,
      catalogMime: "application/json",
      validation: { requireVinCheckDigit: true },
      parseOwner: (raw) =>
        raw.includes("Austin Yard")
          ? { ok: true }
          : { ok: false, detail: "Owner attribution missing." },
      parseInventory: (raw) => {
        const rows = decodeSimpleRows(raw);

        return { donors: rows.map((r, i) => makeDonor({ id: String(i + 1), vin: r.vin })) };
      },
    });

    const deferredRun = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording: makeRecording([
          entry(`${ORIGIN}/owner`, "rate limited", {
            status: 429,
            headers: { "retry-after": "90" },
          }),
          entry(`${ORIGIN}/owner`, "<html><body>Austin Yard</body></html>"),
          entry(`${ORIGIN}/catalog.json`, "busy", {
            status: 503,
            contentType: "application/json",
          }),
          entry(`${ORIGIN}/catalog.json`, "busy", {
            status: 503,
            contentType: "application/json",
          }),
          entry(`${ORIGIN}/catalog.json`, "busy", {
            status: 503,
            contentType: "application/json",
          }),
          entry(`${ORIGIN}/catalog.json`, JSON.stringify([{ vin }]), {
            contentType: "application/json",
          }),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(deferredRun.finalOutcome)).toBe(true);
    expect(deferredRun.deferCount).toBeGreaterThanOrEqual(2);
    expect(deferredRun.vehicles).toHaveLength(1);

    const badOwner = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording: makeRecording([
          entry(`${ORIGIN}/owner`, "<html><body>Wrong Store</body></html>"),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(badOwner.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(badOwner.finalOutcome)) {
      const outcome = badOwner.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("owner-or-config-changed");
      }
    }

    const emptyCatalog = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording: makeRecording([
          entry(`${ORIGIN}/owner`, "<html><body>Austin Yard</body></html>"),
          entry(`${ORIGIN}/catalog.json`, "[]", { contentType: "application/json" }),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(emptyCatalog.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(emptyCatalog.finalOutcome)) {
      const outcome = emptyCatalog.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("unreadable-opening");
      }
    }
  });

  test("catalog-detail handles cross-page VIN conflict and chunk boundaries cleanly", async () => {
    const vinGood = makeValidVin(40);
    const vinDup = makeValidVin(41);

    const decodeCards = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, url: Schema.String }))),
    );

    const decodeDetail = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Struct({ vin: Schema.String, model: Schema.String })),
    );

    const source = createShopifyCatalogDetailSource({
      source: "alshned",
      baseUrl: ORIGIN,
      limitsPreset: "shopify-2.5s",
      requestProfile: "bot",
      yard: TEST_YARD,
      ownerUrl: `${ORIGIN}/owner`,
      catalogUrl: `${ORIGIN}/catalog?page=1`,
      validation: { requireVinCheckDigit: false },
      parseOwner: (raw) =>
        raw.includes("Austin Yard") ? { ok: true } : { ok: false, detail: "bad owner" },
      parseCatalogPage: (raw, url) => {
        const page = url.endsWith("page=1") ? 1 : 2;
        const cards = decodeCards(raw);

        return {
          page,
          lastPage: 2,
          total: 3,
          cards: cards.map((c) => ({ id: c.id, url: c.url, title: c.id, meta: "" })),
          nextUrl: page === 1 ? `${ORIGIN}/catalog?page=2` : null,
        };
      },
      parseDetail: (raw, card) => {
        const d = decodeDetail(raw);

        return makeDonor({ id: card.id, vin: d.vin, model: d.model, detailsUrl: card.url });
      },
    });

    const prior: PriorRunSnapshot = { priorCountsByYard: new Map([["test-yard", 1]]) };

    const run = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        priorState: prior,
        recording: makeRecording([
          entry(`${ORIGIN}/owner`, "<html><body>Austin Yard</body></html>"),
          entry(
            `${ORIGIN}/catalog?page=1`,
            JSON.stringify([
              { id: "c1", url: `${ORIGIN}/d/1` },
              { id: "c2", url: `${ORIGIN}/d/2` },
            ]),
          ),
          entry(`${ORIGIN}/catalog?page=2`, JSON.stringify([{ id: "c3", url: `${ORIGIN}/d/3` }])),
          entry(`${ORIGIN}/d/1`, JSON.stringify({ vin: vinGood, model: "Civic" })),
          entry(`${ORIGIN}/d/2`, JSON.stringify({ vin: vinDup, model: "Accord" })),
          entry(`${ORIGIN}/d/3`, JSON.stringify({ vin: vinDup, model: "CR-V" })),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(run.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(run.finalOutcome)) {
      const outcome = run.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("unreadable-slice-cap-exceeded");
      }
    }
  });

  test("products-aggregate enforces short-page, empty-after-full confirmation, and missing-VIN guards", async () => {
    const decodeItems = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Array(Schema.NullOr(Schema.String))),
    );

    const makeSource = (pageLimit: number, maxPages = 5) =>
      createShopifyProductsAggregateSource<readonly string[]>({
        source: "jandj",
        baseUrl: ORIGIN,
        limitsPreset: "shopify-12s",
        requestProfile: "browser",
        yard: TEST_YARD,
        pageLimit,
        maxPages,
        pageUrl: (p) => `${ORIGIN}/products.json?page=${p}`,
        maxMissingVinRatio: { minProducts: 10, maxRatio: 0.05 },
        validation: { requireVinCheckDigit: true },
        initialAcc: () => [],
        foldPage: (acc, raw) => {
          const items = decodeItems(raw);
          const valid = items.filter((v): v is string => v !== null);

          return {
            productCount: items.length,
            productsWithoutVin: items.length - valid.length,
            acc: [...acc, ...valid],
          };
        },
        finalizeAcc: (acc) => acc.map((v, i) => makeDonor({ id: String(i + 1), vin: v })),
      });

    // Normal EOF: full page 1 (4) -> short page 2 (2 < 4) -> empty page 3 (0) passes with 0 extra requests.
    const normalRun = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSource(4),
        recording: makeRecording([
          entry(
            `${ORIGIN}/products.json?page=1`,
            JSON.stringify([
              makeValidVin(50),
              makeValidVin(51),
              makeValidVin(52),
              makeValidVin(53),
            ]),
            { contentType: "application/json" },
          ),
          entry(
            `${ORIGIN}/products.json?page=2`,
            JSON.stringify([makeValidVin(54), makeValidVin(55)]),
            { contentType: "application/json" },
          ),
          entry(`${ORIGIN}/products.json?page=3`, "[]", { contentType: "application/json" }),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(normalRun.finalOutcome)).toBe(true);
    expect(normalRun.vehicles).toHaveLength(6);
    expect(normalRun.requestsServed).toBe(3);

    // Short page 1 (2 < 4) followed by non-empty page 2 fails closed.
    const shortThenNonEmpty = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSource(4),
        recording: makeRecording([
          entry(
            `${ORIGIN}/products.json?page=1`,
            JSON.stringify([makeValidVin(60), makeValidVin(61)]),
            { contentType: "application/json" },
          ),
          entry(`${ORIGIN}/products.json?page=2`, JSON.stringify([makeValidVin(62)]), {
            contentType: "application/json",
          }),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(shortThenNonEmpty.finalOutcome)).toBe(true);

    // Empty page 2 immediately after full page 1 (4) triggers confirmation re-check;
    // transient empty (confirmation returns non-empty) fails closed!
    const transientEmptyAfterFull = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSource(4),
        recording: makeRecording([
          entry(
            `${ORIGIN}/products.json?page=1`,
            JSON.stringify([
              makeValidVin(70),
              makeValidVin(71),
              makeValidVin(72),
              makeValidVin(73),
            ]),
            { contentType: "application/json" },
          ),
          entry(`${ORIGIN}/products.json?page=2`, "[]", { contentType: "application/json" }),
          entry(`${ORIGIN}/products.json?page=2`, JSON.stringify([makeValidVin(74)]), {
            contentType: "application/json",
          }),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(transientEmptyAfterFull.finalOutcome)).toBe(true);
    expect(transientEmptyAfterFull.requestsServed).toBe(3);

    // Persistent empty page 2 after full page 1 with large drop vs prior live count fails closed.
    const persistentEarlyEmpty = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSource(4),
        priorState: { priorCountsByYard: new Map([["test-yard", 10]]) },
        recording: makeRecording([
          entry(
            `${ORIGIN}/products.json?page=1`,
            JSON.stringify([
              makeValidVin(80),
              makeValidVin(81),
              makeValidVin(82),
              makeValidVin(83),
            ]),
            { contentType: "application/json" },
          ),
          entry(`${ORIGIN}/products.json?page=2`, "[]", { contentType: "application/json" }),
          entry(`${ORIGIN}/products.json?page=2`, "[]", { contentType: "application/json" }),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(persistentEarlyEmpty.finalOutcome)).toBe(true);
    expect(persistentEarlyEmpty.requestsServed).toBe(3);

    // Stripped tags (>5% missing VIN across >= 10 products) fails closed.
    const strippedTags = await Effect.runPromise(
      replayRecordedRun({
        definition: makeSource(12),
        recording: makeRecording([
          entry(
            `${ORIGIN}/products.json?page=1`,
            JSON.stringify([...Array.from({ length: 10 }, (_, i) => makeValidVin(90 + i)), null]),
            { contentType: "application/json" },
          ),
          entry(`${ORIGIN}/products.json?page=2`, "[]", { contentType: "application/json" }),
        ]),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(strippedTags.finalOutcome)).toBe(true);
  });
});
