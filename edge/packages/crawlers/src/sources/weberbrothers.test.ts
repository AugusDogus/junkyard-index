import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { EngineProgress } from "../engine/progress.ts";
import type { CensusVehicle, IngestionDay, PriorRunSnapshot } from "../engine/public.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import { createHttpTransportAdapter } from "../engine/transport.ts";
import { createInMemoryPartStore, replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import {
  WEBERBROTHERS_CATALOG_URL,
  WEBERBROTHERS_ORIGIN,
  WEBERBROTHERS_SOURCE,
  WEBERBROTHERS_YARD,
  assessWeberbrothersDetail,
  isWeberbrothersDonorUrl,
  parseWeberbrothersCatalogPage,
  parseWeberbrothersDetailPage,
  parseWeberbrothersIdentity,
  parseWeberbrothersListingPageNumber,
  shouldRefreshWeberbrothersDetail,
  weberbrothersImageBound,
  type WeberbrothersListingPost,
} from "./weberbrothers.ts";

const DAY: IngestionDay = "2026-12-29";

const FOOTER_TEXT =
  "Weber Brothers Auto 1325 East Main Street<br>Unit 1<br>Annville, PA 17003-1612";

function makeValidVin(index: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix8 = "5N1AZ3BS";
  const suffix8 = `SC${String(100000 + index).slice(-6)}`;
  const draft = `${prefix8}0${suffix8}`;
  let sum = 0;

  for (let i = 0; i < 17; i += 1) {
    const ch = draft[i] ?? "0";
    const val = /^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)]);
    sum += val * (weights[i] ?? 0);
  }

  const rem = sum % 11;
  const check = rem === 10 ? "X" : String(rem);

  return `${prefix8}${check}${suffix8}`;
}

function makePost(
  index: number,
  overrides: Partial<WeberbrothersListingPost> = {},
): WeberbrothersListingPost {
  const stock = overrides.stock ?? `B2B${String(100 + index).padStart(3, "0")}`;

  return {
    url:
      overrides.url ?? `${WEBERBROTHERS_ORIGIN}/product/2025-nissan-murano-${stock.toLowerCase()}/`,
    title: overrides.title ?? "2025 NISSAN MURANO SV",
    stock,
    nativePostId: overrides.nativePostId ?? String(1908000 + index),
  };
}

function wrapDoc(body: string, extraHead = ""): string {
  return `<html><head>${extraHead}</head><body>${body}<footer>${FOOTER_TEXT}</footer></body></html><!-- cache -->`;
}

function listingUrlForPage(page: number): string {
  return page === 1
    ? WEBERBROTHERS_CATALOG_URL
    : `${WEBERBROTHERS_ORIGIN}/product-category/vehicles/page/${page}/?perpage=36`;
}

function buildListingHtml(
  posts: readonly WeberbrothersListingPost[],
  options: {
    readonly page?: number;
    readonly lastPage?: number;
    readonly photoUrlByPostId?: ReadonlyMap<string, string>;
  } = {},
): string {
  const page = options.page ?? 1;
  const lastPage = options.lastPage ?? 1;

  const cards = posts
    .map((post) => {
      const photoUrl = options.photoUrlByPostId?.get(post.nativePostId);

      const photoSlide =
        photoUrl !== undefined
          ? `<div class="swiper-slide loop-img-wrap" style="background-image:url(${photoUrl});"></div>`
          : "";

      return (
        `<div class="product-loop-item product post-${post.nativePostId} product_cat-vehicles">` +
        photoSlide +
        `<div class="title"><a href="${post.url}">${post.title}</a></div>` +
        (post.stock.length > 0 ? `<div class="sku">Stock #: ${post.stock}</div>` : "") +
        `<a href="${post.url}">View Vehicle</a></div>`
      );
    })
    .join("");

  const navItems: string[] = [];

  if (page > 1) {
    navItems.push(
      `<a class="prev page-numbers" href="${listingUrlForPage(page - 1)}">Previous</a>`,
    );
  }

  for (let p = 1; p <= lastPage; p += 1) {
    if (p === page) {
      navItems.push(`<span aria-current="page" class="page-numbers current">${p}</span>`);
    } else {
      navItems.push(`<a class="page-numbers" href="${listingUrlForPage(p)}">${p}</a>`);
    }
  }

  if (page < lastPage) {
    navItems.push(`<a class="next page-numbers" href="${listingUrlForPage(page + 1)}">Next</a>`);
  }

  return wrapDoc(
    `<div class="products-loop">${cards}</div><nav class="woocommerce-pagination">${navItems.join("")}</nav>`,
  );
}

function buildDetailHtml(
  post: WeberbrothersListingPost,
  options: {
    readonly vin?: string;
    readonly comments?: string;
    readonly color?: string;
    readonly arrival?: string;
    readonly grouped?: boolean;
    readonly imageUrl?: string;
    readonly omitStock?: boolean;
    readonly extraAttr?: string;
  } = {},
): string {
  const imageUrl =
    options.imageUrl ??
    `https://weberbrothersauto.s3.amazonaws.com/2026/11/${post.stock || "NONE"}-1.jpg`;

  const skuBlock =
    options.omitStock === true || post.stock.length === 0
      ? ""
      : `<div class="sku"><strong>Stock Number:</strong> ${post.stock}</div>`;

  const nestedComponent =
    options.grouped === false
      ? ""
      : `<div class="product"><h1>Component 2026 MODEL</h1><div>VIN: WRONG PART STOCK</div></div>`;

  return wrapDoc(
    `<div class="product product_cat-vehicles post-${post.nativePostId} product-type-${options.grouped === false ? "simple" : "grouped"}" id="product-${post.nativePostId}">` +
      `<div class="woocommerce-product-gallery"><a href="${imageUrl}"><img src="${imageUrl}"></a></div>` +
      `<div class="summary"><h1 class="product_title">${post.title}</h1>${skuBlock}` +
      `<div class="attr-box">` +
      `<div class="attr"><strong>VIN:</strong> ${options.vin ?? "5N1AZ3BS4SC111240"}</div>` +
      `<div class="attr"><strong>Comments:</strong> ${options.comments ?? "SV 2.0L Turbo AWD Auto"}</div>` +
      `<div class="attr"><strong>Exterior:</strong></div><div class="attr sub"><strong>Color:</strong> ${options.color ?? "Super Black"}</div>` +
      `<div class="attr"><strong>Interior:</strong></div><div class="attr sub"><strong>Color:</strong> Gray</div>` +
      `<div class="attr"><strong>Arrival Date:</strong> ${options.arrival ?? "11/13/2026"}</div>` +
      (options.extraAttr ?? "") +
      `</div></div>${nestedComponent}</div>`,
  );
}

function makePriorVehicle(
  post: WeberbrothersListingPost,
  vin: string,
  overrides: Partial<CensusVehicle> = {},
): CensusVehicle {
  return {
    source: "weberbrothers",
    vin,
    year: 2025,
    make: "Nissan",
    sourceMake: "Nissan",
    model: "Murano SV",
    sourceModel: "MURANO SV",
    color: "Super Black",
    stockNumber: post.stock,
    imageUrl: `https://weberbrothersauto.s3.amazonaws.com/2026/11/${post.stock}-1.jpg`,
    availableDate: "2026-11-13",
    locationCode: WEBERBROTHERS_YARD.code,
    locationName: WEBERBROTHERS_YARD.name,
    locationCity: WEBERBROTHERS_YARD.city,
    state: WEBERBROTHERS_YARD.stateName,
    stateAbbr: WEBERBROTHERS_YARD.state,
    lat: WEBERBROTHERS_YARD.lat ?? 40.3456,
    lng: WEBERBROTHERS_YARD.lng ?? -76.5447,
    section: null,
    row: null,
    space: null,
    detailsUrl: post.url,
    partsUrl: null,
    pricesUrl: null,
    engine: "2.0L I4",
    trim: "SV",
    transmission: "Automatic",
    ...overrides,
  };
}

function testSourceWithFloor(initialMinimumCount: number) {
  return {
    ...WEBERBROTHERS_SOURCE,
    yards: {
      kind: "static" as const,
      yards: [{ ...WEBERBROTHERS_YARD, initialMinimumCount }],
    },
  };
}

function makeRecording(pages: Readonly<Record<string, string>>): RecordedRun {
  return {
    source: "weberbrothers",
    day: DAY,
    runId: "weberbrothers-unit",
    pages: Object.entries(pages).map(([url, bodyText]) => ({
      envelope: {
        version: 1,
        source: "weberbrothers",
        day: DAY,
        runId: "weberbrothers-unit",
        request: { method: "GET", url },
        response: {
          status: 200,
          finalUrl: url,
          headers: { "content-type": "text/html; charset=UTF-8" },
        },
      },
      bodyText,
    })),
  };
}

describe("weberbrothers parser and transform rules", () => {
  test("validates listing URLs, donor URLs, and stock-bound photo URLs", () => {
    expect(parseWeberbrothersListingPageNumber(WEBERBROTHERS_CATALOG_URL)).toBe(1);
    expect(parseWeberbrothersListingPageNumber(listingUrlForPage(164))).toBe(164);
    expect(parseWeberbrothersListingPageNumber(listingUrlForPage(257))).toBeNull();
    expect(
      parseWeberbrothersListingPageNumber(
        "https://example.com/product-category/vehicles/?perpage=36",
      ),
    ).toBeNull();

    expect(
      isWeberbrothersDonorUrl(`${WEBERBROTHERS_ORIGIN}/product/2025-nissan-murano-b2b370/`),
    ).toBe(true);
    expect(
      isWeberbrothersDonorUrl(`${WEBERBROTHERS_ORIGIN}/product/2025-nissan-murano-b2b370/?x=1`),
    ).toBe(false);
    expect(isWeberbrothersDonorUrl("https://evil.test/product/2025-nissan-murano-b2b370/")).toBe(
      false,
    );

    expect(
      weberbrothersImageBound(
        "https://weberbrothersauto.s3.amazonaws.com/2026/10/B2A319_0.jpg",
        "B2A319",
      ),
    ).toBe(true);
    expect(
      weberbrothersImageBound(
        "https://weberbrothersauto.s3.amazonaws.com/2026/11/B2B370-1.jpg",
        "B2B370",
      ),
    ).toBe(true);
    expect(
      weberbrothersImageBound(
        "https://i0.wp.com/weberbrothersauto.s3.amazonaws.com/2023/10/Nissan-Murano-B2B370-10-scaled.jpg?fit=2560%2C1920&ssl=1",
        "B2B370",
      ),
    ).toBe(true);
    expect(
      weberbrothersImageBound(
        "https://weberbrothersauto.s3.amazonaws.com/2026/11/B2A365-1.jpg",
        "B2B370",
      ),
    ).toBe(false);
    expect(
      weberbrothersImageBound(
        "https://weberbrothersauto.s3.amazonaws.com.evil.test/2026/11/B2B370-1.jpg",
        "B2B370",
      ),
    ).toBe(false);
  });

  test("parses make aliases and rejects malformed years, make typos, and missing makes", () => {
    expect(parseWeberbrothersIdentity("2019 Mercedes Benz CLA-250")).toEqual({
      year: 2019,
      make: "Mercedes-Benz",
      model: "CLA-250",
    });
    expect(parseWeberbrothersIdentity("2020 LANDROVER DISCOVERY")).toEqual({
      year: 2020,
      make: "Land Rover",
      model: "DISCOVERY",
    });
    expect(parseWeberbrothersIdentity("2021 CHEVY SILVERADO 1500")).toEqual({
      year: 2021,
      make: "Chevrolet",
      model: "SILVERADO 1500",
    });
    expect(parseWeberbrothersIdentity("2022 VW JETTA")).toEqual({
      year: 2022,
      make: "Volkswagen",
      model: "JETTA",
    });

    for (const bad of [
      "20225 MAZDA CX-90 PREFERRED",
      "20107 NISSAN PATHFINDER",
      "MASERATI LEVANTE BASE",
      "2026 HYNDAI ELANTRA N MODEL",
      "2026 ROGUE SV",
      "2024 MAXZD CX-90 PREFERRED",
    ]) {
      expect(parseWeberbrothersIdentity(bad)).toBeNull();
    }
  });

  test("parses grouped and simple details, comment VIN conflicts, inactive donors, and optional nulls", () => {
    const post = makePost(1);
    const simpleRec = parseWeberbrothersDetailPage(buildDetailHtml(post, { grouped: false }), post);
    const simpleRow = assessWeberbrothersDetail(simpleRec);

    expect(simpleRow).toEqual({
      kind: "vehicle",
      vin: "5N1AZ3BS4SC111240",
      year: 2025,
      make: "Nissan",
      model: "MURANO SV",
      color: "Super Black",
      stockNumber: post.stock,
      imageUrl: `https://weberbrothersauto.s3.amazonaws.com/2026/11/${post.stock}-1.jpg`,
      availableDate: "2026-11-13",
      detailsUrl: post.url,
    });

    const conflictRec = parseWeberbrothersDetailPage(
      buildDetailHtml(post, { comments: "VIN: JM3KKBHD6S1200827" }),
      post,
    );

    expect(assessWeberbrothersDetail(conflictRec)).toMatchObject({
      kind: "rejected",
      reason: "conflicting_native_vin",
    });

    const partSoldRec = parseWeberbrothersDetailPage(
      buildDetailHtml(post, { comments: "Engine sold, other parts available" }),
      post,
    );

    expect(assessWeberbrothersDetail(partSoldRec).kind).toBe("vehicle");

    const wholeSoldRec = parseWeberbrothersDetailPage(
      buildDetailHtml(post, { comments: "Whole vehicle sold" }),
      post,
    );

    expect(assessWeberbrothersDetail(wholeSoldRec)).toMatchObject({
      kind: "rejected",
      reason: "inactive_donor",
      vin: null,
      stockNumber: null,
      partialVin: null,
    });

    const soldBlankVinRec = parseWeberbrothersDetailPage(
      buildDetailHtml(post, { vin: "", comments: "Whole vehicle sold" }),
      post,
    );

    expect(assessWeberbrothersDetail(soldBlankVinRec)).toEqual({
      kind: "rejected",
      reason: "inactive_donor",
      vin: null,
      stockNumber: null,
      partialVin: null,
    });

    const noStockPost = makePost(2, { stock: "" });

    const nullishRec = parseWeberbrothersDetailPage(
      buildDetailHtml(noStockPost, {
        color: "Unknown",
        arrival: "02/30/2026",
        imageUrl: "https://weberbrothersauto.s3.amazonaws.com/2026/11/OTHER-1.jpg",
        omitStock: true,
      }),
      noStockPost,
    );

    expect(assessWeberbrothersDetail(nullishRec)).toMatchObject({
      kind: "vehicle",
      color: null,
      stockNumber: null,
      imageUrl: null,
      availableDate: null,
    });
  });

  test("rejects mismatched detail product IDs, headings, duplicate attributes, and truncation", () => {
    const post = makePost(1);
    const valid = buildDetailHtml(post);

    expect(() =>
      parseWeberbrothersDetailPage(
        valid.replace(`id="product-${post.nativePostId}"`, 'id="product-999"'),
        post,
      ),
    ).toThrow("product ID");

    expect(() =>
      parseWeberbrothersDetailPage(
        buildDetailHtml({ ...post, title: "2026 NISSAN MURANO SV" }),
        post,
      ),
    ).toThrow("heading or stock changed");

    expect(() =>
      parseWeberbrothersDetailPage(
        buildDetailHtml(post, {
          extraAttr: `<div class="attr"><strong>VIN:</strong> 5N1AZ3BS4SC111240</div>`,
        }),
        post,
      ),
    ).toThrow("Duplicate");

    expect(() => parseWeberbrothersDetailPage(valid.replace("</html>", ""), post)).toThrow(
      "truncated",
    );

    expect(() =>
      parseWeberbrothersCatalogPage(
        buildListingHtml([post]).replaceAll(post.url, "https://foreign.example/product/x/"),
        WEBERBROTHERS_CATALOG_URL,
      ),
    ).toThrow();
  });
});

describe("weberbrothers unified-engine execution", () => {
  test("sends exact legacy bot User-Agent and Accept: text/html with 2s spacing and 25s timeout", async () => {
    const post = makePost(1);
    const vin = makeValidVin(1);
    const capturedHeaders: Record<string, string>[] = [];
    const sleeps: number[] = [];
    const decodeHeaders = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

    const http = createHttpTransportAdapter(async (input, init) => {
      const url = input instanceof URL ? input.href : input;
      capturedHeaders.push(decodeHeaders(init?.headers));

      const body =
        url === WEBERBROTHERS_CATALOG_URL
          ? buildListingHtml([post])
          : buildDetailHtml(post, { vin });

      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    });

    let clock = 1_000_000;

    const outcome = await Effect.runPromise(
      runEngineChunk({
        definition: testSourceWithFloor(1),
        day: DAY,
        runId: "headers-check",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", http]]) },
        now: () => clock,
        sleep: (ms) =>
          Effect.sync(() => {
            sleeps.push(ms);
            clock += ms;
          }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(outcome)).toBe(true);
    expect(WEBERBROTHERS_SOURCE.site.limits?.requestTimeoutMs?.value).toBe(25_000);
    expect(WEBERBROTHERS_SOURCE.site.limits?.spacingMs?.value).toBe(2_000);
    expect(sleeps).toEqual([2_000]);
    expect(capturedHeaders).toHaveLength(2);

    for (const hdrs of capturedHeaders) {
      expect(hdrs["user-agent"]).toBe("JunkyardIndex/1.0");
      expect(hdrs.accept).toBe("text/html");
    }
  });

  test("reuses unchanged priorRun vehicles with 0 detail fetches, fetches only new/changed donors, and never leaks departed priors", async () => {
    const unchangedPost = makePost(1, { title: "2025 NISSAN MURANO SV", stock: "B2B101" });

    const dodgeRamPost = makePost(2, {
      title: "2021 DODGE RAM 1500 BIG HORN",
      stock: "B2B102",
      url: `${WEBERBROTHERS_ORIGIN}/product/2021-dodge-ram-1500-b2b102/`,
    });

    const newPost = makePost(3, { title: "2026 KIA K5 GT-LINE", stock: "B2B103" });
    const badTitlePost = makePost(4, { title: "20225 MAZDA CX-90 PREFERRED", stock: "B2B104" });
    const departedPost = makePost(99, { title: "2020 HONDA CIVIC", stock: "DEP099" });

    const vin1 = makeValidVin(1);
    const vin2 = makeValidVin(2);
    const vin3 = makeValidVin(3);
    const departedVin = makeValidVin(99);

    const priorState: PriorRunSnapshot = {
      priorCountsByYard: new Map([[WEBERBROTHERS_YARD.code, 3]]),
      priorVehiclesByYard: new Map([
        [
          WEBERBROTHERS_YARD.code,
          [
            makePriorVehicle(unchangedPost, vin1),
            makePriorVehicle(dodgeRamPost, vin2, {
              year: 2021,
              make: "Ram",
              sourceMake: "Dodge",
              model: "1500",
              sourceModel: "RAM 1500 BIG HORN",
              stockNumber: dodgeRamPost.stock,
              imageUrl: `https://weberbrothersauto.s3.amazonaws.com/2026/11/${dodgeRamPost.stock}-1.jpg`,
            }),
            makePriorVehicle(departedPost, departedVin),
          ],
        ],
      ]),
    };

    const nonCohortTimeMs = (() => {
      let dayMs = Date.parse("2026-12-29T06:00:00.000Z");

      while (
        shouldRefreshWeberbrothersDetail(unchangedPost.url, dayMs) ||
        shouldRefreshWeberbrothersDetail(dodgeRamPost.url, dayMs)
      ) {
        dayMs += 86_400_000;
      }

      return dayMs;
    })();

    const recording = makeRecording({
      [WEBERBROTHERS_CATALOG_URL]: buildListingHtml(
        [unchangedPost, dodgeRamPost, newPost, badTitlePost],
        {
          photoUrlByPostId: new Map([
            [
              unchangedPost.nativePostId,
              `https://weberbrothersauto.s3.amazonaws.com/2026/11/${unchangedPost.stock}-1.jpg`,
            ],
            [
              dodgeRamPost.nativePostId,
              `https://weberbrothersauto.s3.amazonaws.com/2026/11/${dodgeRamPost.stock}-1.jpg`,
            ],
          ]),
        },
      ),
      [newPost.url]: buildDetailHtml(newPost, { vin: vin3, color: "Blue", arrival: "12/28/2026" }),
    });

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithFloor(1),
        recording,
        priorState,
        baseTimeMs: nonCohortTimeMs,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    // Only 1 listing page + 1 new detail page; unchanged, dodgeRam, and badTitle made 0 detail requests!
    expect(result.requestsServed).toBe(2);
    expect(result.vehicles).toHaveLength(3);

    const byVin = new Map(result.vehicles.map((entry) => [entry.vehicle.vin, entry.vehicle]));
    expect(byVin.has(departedVin)).toBe(false);

    // Reused vehicles take fresh listing model/make and keep VIN-decoded engine/trim/transmission null.
    expect(byVin.get(vin1)).toMatchObject({
      year: 2025,
      make: "Nissan",
      model: "MURANO SV",
      color: "Super Black",
      stockNumber: "B2B101",
      engine: null,
      trim: null,
      transmission: null,
    });
    expect(byVin.get(vin2)).toMatchObject({
      year: 2021,
      make: "Dodge",
      model: "RAM 1500 BIG HORN",
      stockNumber: "B2B102",
      engine: null,
    });
    expect(byVin.get(vin3)).toMatchObject({
      year: 2026,
      make: "Kia",
      model: "K5 GT-LINE",
      color: "Blue",
      availableDate: "2026-12-28",
    });

    if (ChunkRunOutcome.$is("Complete")(result.finalOutcome)) {
      expect(result.finalOutcome.counts).toMatchObject({
        raw: 4,
        accepted: 3,
        rejected: 1,
        duplicates: 0,
      });
      const yardOutcome = result.finalOutcome.outcomes[0];
      expect(
        yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome),
      ).toBe(true);

      if (yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome)) {
        expect(yardOutcome.keptVehicles).toEqual([]);
      }
    }
  });

  test("handles cold multi-page runs depth-first with bounded pendingDetails and quarantines conflicting real VINs across pages", async () => {
    const page1Posts = Array.from({ length: 36 }, (_, idx) => makePost(idx + 1));
    const conflictVin = makeValidVin(500);
    const dupVin = makeValidVin(501);

    const p2Conflict = makePost(37, {
      title: "2011 CADILLAC ESCALADE",
      stock: "SA035",
      url: `${WEBERBROTHERS_ORIGIN}/product/2011-cadillac-escalade-sa035/`,
    });

    const p2Dup = makePost(38, {
      title: page1Posts[1]?.title ?? "2025 NISSAN MURANO SV",
      stock: page1Posts[1]?.stock ?? "B2B102",
      url: `${WEBERBROTHERS_ORIGIN}/product/2025-nissan-murano-b2b102-2/`,
    });

    const pages = new Map<string, string>([
      [listingUrlForPage(1), buildListingHtml(page1Posts, { page: 1, lastPage: 2 })],
      [listingUrlForPage(2), buildListingHtml([p2Conflict, p2Dup], { page: 2, lastPage: 2 })],
    ]);

    for (let i = 0; i < page1Posts.length; i += 1) {
      const post = page1Posts[i];

      if (post === undefined) continue;
      let vin = makeValidVin(i + 10);

      if (i === 0) vin = conflictVin;
      else if (i === 1) vin = dupVin;

      pages.set(post.url, buildDetailHtml(post, { vin }));
    }

    pages.set(p2Conflict.url, buildDetailHtml(p2Conflict, { vin: conflictVin }));
    pages.set(p2Dup.url, buildDetailHtml(p2Dup, { vin: dupVin }));

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithFloor(1),
        recording: makeRecording(Object.fromEntries(pages)),
        priorState: { priorCountsByYard: new Map(), priorVehiclesByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.requestsServed).toBe(40);
    expect(result.cursorExceededSoftLimit).toBe(false);
    // 38 total posts: 2 quarantined conflict rows (1st + 37th), 1 benign dup (38th) -> 35 unique published.
    expect(result.vehicles).toHaveLength(35);
    expect(result.vehicles.some((v) => v.vehicle.vin === conflictVin)).toBe(false);
    expect(result.vehicles.filter((v) => v.vehicle.vin === dupVin)).toHaveLength(1);

    if (ChunkRunOutcome.$is("Complete")(result.finalOutcome)) {
      const progress = await Effect.runPromise(
        EngineProgress.unpackCursor(result.finalOutcome.cursor, result.partStore),
      );

      const decodeState = Schema.decodeUnknownSync(
        Schema.Struct({
          pendingDetails: Schema.Record(
            Schema.String,
            Schema.Struct({ nativePostId: Schema.String }),
          ),
        }),
      );

      const sourceState = decodeState(progress.sourceState);

      expect(Object.keys(sourceState.pendingDetails)).toEqual([]);
      expect(result.finalOutcome.counts).toMatchObject({
        raw: 38,
        accepted: 36,
        rejected: 0,
        duplicates: 2,
      });
    }
  });

  test("fails closed on broken HTTP 200 maintenance detail page, short non-terminal page, repeated listing page, and lastPage drift", async () => {
    const post1 = makePost(1);
    const post2 = makePost(2);

    // 1. Broken HTTP 200 maintenance page on detail -> yard held (unreadable-opening)
    const maintResult = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithFloor(1),
        recording: makeRecording({
          [WEBERBROTHERS_CATALOG_URL]: buildListingHtml([post1]),
          [post1.url]:
            "<html><head><title>Site Maintenance</title></head><body>Back soon</body></html>",
        }),
      }),
    );

    const assertHeldUnreadable = (finalOutcome: ChunkRunOutcome) => {
      expect(ChunkRunOutcome.$is("Failed")(finalOutcome)).toBe(true);

      if (ChunkRunOutcome.$is("Failed")(finalOutcome)) {
        const outcome = finalOutcome.outcomes[0];
        expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

        if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
          expect(outcome.reason).toBe("unreadable-opening");
        }
      }
    };

    assertHeldUnreadable(maintResult.finalOutcome);

    // 2. Short non-terminal listing page (1 post instead of 36 when page 1 of 2) -> yard held
    const shortResult = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithFloor(1),
        recording: makeRecording({
          [WEBERBROTHERS_CATALOG_URL]: buildListingHtml([post1], { page: 1, lastPage: 2 }),
        }),
      }),
    );

    assertHeldUnreadable(shortResult.finalOutcome);

    // 3. Repeated donor listing across pages -> yard held
    const fullPage1 = Array.from({ length: 36 }, (_, idx) => makePost(idx + 1));

    const dupPages = new Map<string, string>([
      [listingUrlForPage(1), buildListingHtml(fullPage1, { page: 1, lastPage: 2 })],
      [listingUrlForPage(2), buildListingHtml([fullPage1[0] ?? post2], { page: 2, lastPage: 2 })],
    ]);

    for (let i = 0; i < fullPage1.length; i += 1) {
      const post = fullPage1[i];

      if (post !== undefined) {
        dupPages.set(post.url, buildDetailHtml(post, { vin: makeValidVin(i + 1) }));
      }
    }

    const repeatedResult = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithFloor(1),
        recording: makeRecording(Object.fromEntries(dupPages)),
      }),
    );

    assertHeldUnreadable(repeatedResult.finalOutcome);

    // 4. Terminal lastPage drift between page 1 and page 2 -> yard held
    const driftPages = new Map<string, string>([
      [listingUrlForPage(1), buildListingHtml(fullPage1, { page: 1, lastPage: 2 })],
      [listingUrlForPage(2), buildListingHtml([makePost(40)], { page: 2, lastPage: 3 })],
    ]);

    for (let i = 0; i < fullPage1.length; i += 1) {
      const post = fullPage1[i];

      if (post !== undefined) {
        driftPages.set(post.url, buildDetailHtml(post, { vin: makeValidVin(i + 1) }));
      }
    }

    const driftResult = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithFloor(1),
        recording: makeRecording(Object.fromEntries(driftPages)),
      }),
    );

    assertHeldUnreadable(driftResult.finalOutcome);
  });

  test("retries transient HTTP 500 in-place and defers when 500 persists across retries", async () => {
    const post = makePost(1);
    const vin = makeValidVin(1);
    let detailAttempts = 0;

    const http = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;

      if (url === WEBERBROTHERS_CATALOG_URL) {
        return new Response(buildListingHtml([post]), {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      detailAttempts += 1;

      if (detailAttempts <= 3) {
        return new Response("Error establishing a database connection", {
          status: 500,
          headers: { "content-type": "text/html" },
        });
      }

      return new Response(buildDetailHtml(post, { vin }), {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });

    const partStore = createInMemoryPartStore();
    let clock = 10_000;

    const firstChunk = await Effect.runPromise(
      runEngineChunk({
        definition: testSourceWithFloor(1),
        day: DAY,
        runId: "transient-500-defer",
        cursor: null,
        partStore,
        transports: { adapters: new Map([["http", http]]) },
        now: () => clock,
        sleep: (ms) => Effect.sync(() => void (clock += ms)),
      }),
    );

    expect(ChunkRunOutcome.$is("Defer")(firstChunk)).toBe(true);
    expect(detailAttempts).toBe(3);

    if (!ChunkRunOutcome.$is("Defer")(firstChunk)) return;

    clock += firstChunk.deferMs;

    const secondChunk = await Effect.runPromise(
      runEngineChunk({
        definition: testSourceWithFloor(1),
        day: DAY,
        runId: "transient-500-defer",
        cursor: firstChunk.cursor,
        partStore,
        transports: { adapters: new Map([["http", http]]) },
        now: () => clock,
        sleep: (ms) => Effect.sync(() => void (clock += ms)),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(secondChunk)).toBe(true);
    expect(detailAttempts).toBe(4);
  });

  test("triggers fresh detail fetch on retitled model (Fusion -> Focus), changed listing card photo filename, and 90-day UTC cohort refresh day", async () => {
    const fusionPost = makePost(10, {
      title: "2020 FORD FOCUS SE",
      stock: "B2B201",
      url: `${WEBERBROTHERS_ORIGIN}/product/2020-ford-b2b201/`,
    });

    const photoChangedPost = makePost(11, {
      title: "2025 NISSAN MURANO SV",
      stock: "B2B202",
      url: `${WEBERBROTHERS_ORIGIN}/product/2025-nissan-murano-b2b202/`,
    });

    const cohortPost = makePost(12, {
      title: "2025 NISSAN MURANO SV",
      stock: "B2B203",
      url: `${WEBERBROTHERS_ORIGIN}/product/2025-nissan-murano-b2b203/`,
    });

    // Pick the exact UTC day where cohortPost hits its 90-day refresh bucket while fusionPost and photoChangedPost do not.
    let cohortDayMs = Date.parse("2026-12-29T06:00:00.000Z");

    while (
      !shouldRefreshWeberbrothersDetail(cohortPost.url, cohortDayMs) ||
      shouldRefreshWeberbrothersDetail(fusionPost.url, cohortDayMs) ||
      shouldRefreshWeberbrothersDetail(photoChangedPost.url, cohortDayMs)
    ) {
      cohortDayMs += 86_400_000;
    }

    // Verify cohort fires exactly 1 out of every 90 consecutive UTC days.
    let refreshDays = 0;

    for (let d = 0; d < 90; d += 1) {
      if (shouldRefreshWeberbrothersDetail(cohortPost.url, cohortDayMs + d * 86_400_000)) {
        refreshDays += 1;
      }
    }

    expect(refreshDays).toBe(1);

    const priorVin1 = makeValidVin(201);
    const freshVin1 = makeValidVin(301);
    const vin2 = makeValidVin(202);
    const vin3 = makeValidVin(203);

    const priorState: PriorRunSnapshot = {
      priorCountsByYard: new Map([[WEBERBROTHERS_YARD.code, 3]]),
      priorVehiclesByYard: new Map([
        [
          WEBERBROTHERS_YARD.code,
          [
            makePriorVehicle(fusionPost, priorVin1, {
              year: 2020,
              make: "Ford",
              sourceMake: "Ford",
              model: "Fusion SE",
              sourceModel: "FUSION SE",
            }),
            makePriorVehicle(photoChangedPost, vin2, {
              imageUrl: `https://weberbrothersauto.s3.amazonaws.com/2026/11/${photoChangedPost.stock}-1.jpg`,
            }),
            makePriorVehicle(cohortPost, vin3, {
              color: "Old Gray",
              imageUrl: `https://weberbrothersauto.s3.amazonaws.com/2026/11/${cohortPost.stock}-1.jpg`,
            }),
          ],
        ],
      ]),
    };

    const recording = makeRecording({
      [WEBERBROTHERS_CATALOG_URL]: buildListingHtml([fusionPost, photoChangedPost, cohortPost], {
        photoUrlByPostId: new Map([
          [
            fusionPost.nativePostId,
            `https://weberbrothersauto.s3.amazonaws.com/2026/11/${fusionPost.stock}-1.jpg`,
          ],
          [
            photoChangedPost.nativePostId,
            `https://weberbrothersauto.s3.amazonaws.com/2026/12/${photoChangedPost.stock}-2.jpg`,
          ],
          [
            cohortPost.nativePostId,
            `https://weberbrothersauto.s3.amazonaws.com/2026/11/${cohortPost.stock}-1.jpg`,
          ],
        ]),
      }),
      [fusionPost.url]: buildDetailHtml(fusionPost, { vin: freshVin1, color: "Red" }),
      [photoChangedPost.url]: buildDetailHtml(photoChangedPost, {
        vin: vin2,
        imageUrl: `https://weberbrothersauto.s3.amazonaws.com/2026/12/${photoChangedPost.stock}-2.jpg`,
      }),
      [cohortPost.url]: buildDetailHtml(cohortPost, { vin: vin3, color: "Pearl White" }),
    });

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithFloor(1),
        recording,
        priorState,
        baseTimeMs: cohortDayMs,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    // All 3 donors were freshly re-fetched (1 listing + 3 detail pages).
    expect(result.requestsServed).toBe(4);

    const byUrl = new Map(result.vehicles.map((e) => [e.vehicle.detailsUrl, e.vehicle]));
    // (a) Retitled Fusion -> Focus fetched the new VIN and model instead of reusing stale priorVin1.
    expect(byUrl.get(fusionPost.url)).toMatchObject({ vin: freshVin1, model: "FOCUS SE" });
    // (b) Changed card photo filename fetched the new imageUrl.
    expect(byUrl.get(photoChangedPost.url)?.imageUrl).toContain(`${photoChangedPost.stock}-2.jpg`);
    // (c) Cohort day re-read picked up the updated detail color.
    expect(byUrl.get(cohortPost.url)?.color).toBe("Pearl White");

    // On the next day (non-cohort day), cohortPost reuses priorRun with 0 detail fetch!
    const nextDayResult = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithFloor(1),
        recording: makeRecording({
          [WEBERBROTHERS_CATALOG_URL]: buildListingHtml([cohortPost], {
            photoUrlByPostId: new Map([
              [
                cohortPost.nativePostId,
                `https://weberbrothersauto.s3.amazonaws.com/2026/11/${cohortPost.stock}-1.jpg`,
              ],
            ]),
          }),
        }),
        priorState: {
          priorCountsByYard: new Map([[WEBERBROTHERS_YARD.code, 1]]),
          priorVehiclesByYard: new Map([
            [
              WEBERBROTHERS_YARD.code,
              [
                makePriorVehicle(cohortPost, vin3, {
                  color: "Old Gray",
                  imageUrl: `https://weberbrothersauto.s3.amazonaws.com/2026/11/${cohortPost.stock}-1.jpg`,
                }),
              ],
            ],
          ]),
        },
        baseTimeMs: cohortDayMs + 86_400_000,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(nextDayResult.finalOutcome)).toBe(true);
    expect(nextDayResult.requestsServed).toBe(1);
    expect(nextDayResult.vehicles[0]?.vehicle.color).toBe("Old Gray");
  });

  test("confirmed-sold detail rejection (including blank VIN) drops prior car cleanly while broken-VIN rejection preserves prior car in keptVehicles", async () => {
    const livePosts = Array.from({ length: 8 }, (_, idx) => makePost(idx + 50));
    const soldPost = makePost(60, { stock: "SOLD60" });
    const soldBlankVinPost = makePost(62, { stock: "SOLD62" });
    const brokenPost = makePost(61, { stock: "BRKN61" });
    const soldVin = makeValidVin(600);
    const soldBlankVin = makeValidVin(602);
    const brokenVin = makeValidVin(601);

    const priorVehicles = [
      ...livePosts.map((p, idx) => makePriorVehicle(p, makeValidVin(610 + idx))),
      makePriorVehicle(soldPost, soldVin),
      makePriorVehicle(soldBlankVinPost, soldBlankVin),
      makePriorVehicle(brokenPost, brokenVin),
    ];

    const pages = new Map<string, string>([
      [
        WEBERBROTHERS_CATALOG_URL,
        buildListingHtml([...livePosts, soldPost, soldBlankVinPost, brokenPost]),
      ],
      [soldPost.url, buildDetailHtml(soldPost, { vin: soldVin, comments: "Whole vehicle sold" })],
      [
        soldBlankVinPost.url,
        buildDetailHtml(soldBlankVinPost, { vin: "", comments: "Vehicle is sold" }),
      ],
      [brokenPost.url, buildDetailHtml(brokenPost, { vin: "SHORTVIN" })],
    ]);

    for (let i = 0; i < livePosts.length; i += 1) {
      const p = livePosts[i];

      if (p !== undefined) pages.set(p.url, buildDetailHtml(p, { vin: makeValidVin(610 + i) }));
    }

    // Force detail fetches for soldPost, soldBlankVinPost, and brokenPost via changed card photos.
    const listingWithChangedPhotos = buildListingHtml(
      [...livePosts, soldPost, soldBlankVinPost, brokenPost],
      {
        photoUrlByPostId: new Map([
          [
            soldPost.nativePostId,
            `https://weberbrothersauto.s3.amazonaws.com/2026/12/${soldPost.stock}-9.jpg`,
          ],
          [
            soldBlankVinPost.nativePostId,
            `https://weberbrothersauto.s3.amazonaws.com/2026/12/${soldBlankVinPost.stock}-9.jpg`,
          ],
          [
            brokenPost.nativePostId,
            `https://weberbrothersauto.s3.amazonaws.com/2026/12/${brokenPost.stock}-9.jpg`,
          ],
        ]),
      },
    );

    pages.set(WEBERBROTHERS_CATALOG_URL, listingWithChangedPhotos);

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithFloor(1),
        recording: makeRecording(Object.fromEntries(pages)),
        priorState: {
          priorCountsByYard: new Map([[WEBERBROTHERS_YARD.code, priorVehicles.length]]),
          priorVehiclesByYard: new Map([[WEBERBROTHERS_YARD.code, priorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(result.finalOutcome)) {
      const yardOutcome = result.finalOutcome.outcomes[0];
      expect(
        yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome),
      ).toBe(true);

      if (yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome)) {
        const keptVins = yardOutcome.keptVehicles.map((k) => k.vin);
        // Confirmed-sold donors (with or without VIN) are NOT kept; broken-VIN prior donor IS preserved in keptVehicles.
        expect(keptVins).not.toContain(soldVin);
        expect(keptVins).not.toContain(soldBlankVin);
        expect(keptVins).toContain(brokenVin);
      }

      const reasons = result.finalOutcome.diagnostics.rejectedDetails.map((d) => d.reason).sort();
      expect(reasons).toEqual(["inactive_donor", "inactive_donor", "invalid_required_identity"]);
    }
  });

  test("tolerates a single transient 404, 301, or 410 detail page without holding the yard, while failing closed past the cap or on directory 404/301/410", async () => {
    const runWithDetailStatus = async (status: 404 | 301 | 410, failingCount: number) => {
      const posts = Array.from({ length: 10 }, (_, idx) => makePost(idx + 80));
      const failingUrls = new Set(posts.slice(0, failingCount).map((p) => p.url));

      const detailByUrl = new Map(
        posts.map((p, idx) => [p.url, buildDetailHtml(p, { vin: makeValidVin(800 + idx) })]),
      );

      const http = createHttpTransportAdapter(async (input) => {
        const url = input instanceof URL ? input.href : input;

        if (url === WEBERBROTHERS_CATALOG_URL) {
          return new Response(buildListingHtml(posts), {
            status: 200,
            headers: { "content-type": "text/html; charset=UTF-8" },
          });
        }

        if (failingUrls.has(url)) {
          if (status === 301) {
            return new Response("", {
              status: 301,
              headers: { location: WEBERBROTHERS_CATALOG_URL },
            });
          }

          return new Response(status === 410 ? "Gone" : "Not Found", {
            status,
            headers: { "content-type": "text/html" },
          });
        }

        return new Response(detailByUrl.get(url) ?? "", {
          status: 200,
          headers: { "content-type": "text/html; charset=UTF-8" },
        });
      });

      const partStore = createInMemoryPartStore();
      let clock = 20_000;

      const outcome = await Effect.runPromise(
        runEngineChunk({
          definition: testSourceWithFloor(1),
          day: DAY,
          runId: `detail-${status}-${failingCount}`,
          cursor: null,
          partStore,
          transports: { adapters: new Map([["http", http]]) },
          now: () => clock,
          sleep: (ms) => Effect.sync(() => void (clock += ms)),
        }),
      );

      return { outcome, partStore };
    };

    // Single 404 detail page: yard completes as AcceptedYard with 9 vehicles published and 1 rejected.
    const res404 = await runWithDetailStatus(404, 1);
    expect(ChunkRunOutcome.$is("Complete")(res404.outcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res404.outcome)) {
      const yardOutcome = res404.outcome.outcomes[0];
      expect(
        yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome),
      ).toBe(true);

      if (yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome)) {
        expect(yardOutcome.observedCount).toBe(9);
        expect(yardOutcome.rejectedCount).toBe(1);
      }

      expect(res404.outcome.diagnostics.warnings.some((w) => w.includes("returned HTTP 404"))).toBe(
        true,
      );

      const progress = await Effect.runPromise(
        EngineProgress.unpackCursor(res404.outcome.cursor, res404.partStore),
      );

      const decodeState = Schema.decodeUnknownSync(
        Schema.Struct({
          pendingDetails: Schema.Record(
            Schema.String,
            Schema.Struct({ nativePostId: Schema.String }),
          ),
          missingDetailCount: Schema.Int,
        }),
      );

      const state = decodeState(progress.sourceState);
      expect(Object.keys(state.pendingDetails)).toEqual([]);
      expect(state.missingDetailCount).toBe(1);
    }

    // Single 301 detail page: yard completes as AcceptedYard with 9 vehicles published and 1 rejected.
    const res301 = await runWithDetailStatus(301, 1);
    expect(ChunkRunOutcome.$is("Complete")(res301.outcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res301.outcome)) {
      const yardOutcome = res301.outcome.outcomes[0];
      expect(
        yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome),
      ).toBe(true);

      if (yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome)) {
        expect(yardOutcome.observedCount).toBe(9);
        expect(yardOutcome.rejectedCount).toBe(1);
      }

      expect(res301.outcome.diagnostics.warnings.some((w) => w.includes("returned HTTP 301"))).toBe(
        true,
      );
    }

    // Single 410 detail page: yard completes as AcceptedYard with 9 vehicles published and 1 rejected.
    const res410 = await runWithDetailStatus(410, 1);
    expect(ChunkRunOutcome.$is("Complete")(res410.outcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res410.outcome)) {
      const yardOutcome = res410.outcome.outcomes[0];
      expect(
        yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome),
      ).toBe(true);

      if (yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome)) {
        expect(yardOutcome.observedCount).toBe(9);
        expect(yardOutcome.rejectedCount).toBe(1);
      }

      expect(res410.outcome.diagnostics.warnings.some((w) => w.includes("returned HTTP 410"))).toBe(
        true,
      );
    }

    // Exceeding the missing-detail cap (6 > 5) fails closed and holds the yard.
    const resOverCap = await runWithDetailStatus(404, 6);
    expect(ChunkRunOutcome.$is("RetryLater")(resOverCap.outcome)).toBe(true);

    if (ChunkRunOutcome.$is("RetryLater")(resOverCap.outcome)) {
      const yardOutcome = resOverCap.outcome.outcomes[0];
      expect(yardOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(yardOutcome)).toBe(
        true,
      );

      if (yardOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(yardOutcome)) {
        expect(yardOutcome.reason).toBe("transport-blocked");
      }
    }

    // Directory/listing page 404/301/410 still fails closed immediately and holds the yard.
    for (const dirStatus of [404, 301, 410] as const) {
      const dirFailHttp = createHttpTransportAdapter(async () =>
        dirStatus === 301
          ? new Response("", {
              status: 301,
              headers: { location: WEBERBROTHERS_ORIGIN },
            })
          : new Response(dirStatus === 410 ? "Gone" : "Not Found", {
              status: dirStatus,
              headers: { "content-type": "text/html" },
            }),
      );

      const dirFailOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: testSourceWithFloor(1),
          day: DAY,
          runId: `dir-${dirStatus}`,
          cursor: null,
          partStore: createInMemoryPartStore(),
          transports: { adapters: new Map([["http", dirFailHttp]]) },
          now: () => 20_000,
          sleep: () => Effect.void,
        }),
      );

      expect(ChunkRunOutcome.$is("RetryLater")(dirFailOutcome)).toBe(true);

      if (ChunkRunOutcome.$is("RetryLater")(dirFailOutcome)) {
        const yardOutcome = dirFailOutcome.outcomes[0];
        expect(yardOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(yardOutcome)).toBe(
          true,
        );

        if (yardOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(yardOutcome)) {
          expect(yardOutcome.reason).toBe("transport-blocked");
        }
      }
    }
  });

  test("preserves a prior car in keptVehicles when its detail page returns 404", async () => {
    const livePosts = Array.from({ length: 9 }, (_, idx) => makePost(idx + 90));
    const missingDetailPost = makePost(100, { stock: "MISS100" });
    const missingVin = makeValidVin(910);

    const priorVehicles = [
      ...livePosts.map((p, idx) => makePriorVehicle(p, makeValidVin(900 + idx))),
      makePriorVehicle(missingDetailPost, missingVin),
    ];

    const detailByUrl = new Map(
      livePosts.map((p, idx) => [p.url, buildDetailHtml(p, { vin: makeValidVin(900 + idx) })]),
    );

    const listingHtml = buildListingHtml([...livePosts, missingDetailPost], {
      photoUrlByPostId: new Map([
        [
          missingDetailPost.nativePostId,
          `https://weberbrothersauto.s3.amazonaws.com/2026/12/${missingDetailPost.stock}-9.jpg`,
        ],
      ]),
    });

    const http = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;

      if (url === WEBERBROTHERS_CATALOG_URL) {
        return new Response(listingHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=UTF-8" },
        });
      }

      if (url === missingDetailPost.url) {
        return new Response("Not Found", {
          status: 404,
          headers: { "content-type": "text/html" },
        });
      }

      return new Response(detailByUrl.get(url) ?? "", {
        status: 200,
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    });

    let clock = 25_000;

    const outcome = await Effect.runPromise(
      runEngineChunk({
        definition: testSourceWithFloor(1),
        day: DAY,
        runId: "prior-detail-404-kept",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", http]]) },
        priorState: {
          priorCountsByYard: new Map([[WEBERBROTHERS_YARD.code, priorVehicles.length]]),
          priorVehiclesByYard: new Map([[WEBERBROTHERS_YARD.code, priorVehicles]]),
        },
        now: () => clock,
        sleep: (ms) => Effect.sync(() => void (clock += ms)),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(outcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(outcome)) {
      expect(outcome.counts).toMatchObject({
        raw: 10,
        accepted: 9,
        rejected: 1,
        duplicates: 0,
      });

      const yardOutcome = outcome.outcomes[0];
      expect(
        yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome),
      ).toBe(true);

      if (yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome)) {
        expect(yardOutcome.observedCount).toBe(9);
        expect(yardOutcome.rejectedCount).toBe(1);
        expect(yardOutcome.keptVehicles.map((k) => k.vin)).toEqual([missingVin]);
      }

      expect(outcome.diagnostics.rejectedDetails.map((d) => d.reason)).toEqual([
        "missing_detail_page",
      ]);
    }
  });

  test("preserves cross-chunk deferral for transient network failures after adding onPageFailure", async () => {
    const post = makePost(1);
    const vin = makeValidVin(1);
    let detailAttempts = 0;

    const http = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;

      if (url === WEBERBROTHERS_CATALOG_URL) {
        return new Response(buildListingHtml([post]), {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      detailAttempts += 1;

      if (detailAttempts <= 3) {
        throw new Error("ECONNRESET");
      }

      return new Response(buildDetailHtml(post, { vin }), {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });

    const partStore = createInMemoryPartStore();
    let clock = 30_000;

    const firstChunk = await Effect.runPromise(
      runEngineChunk({
        definition: testSourceWithFloor(1),
        day: DAY,
        runId: "transient-net-defer",
        cursor: null,
        partStore,
        transports: { adapters: new Map([["http", http]]) },
        now: () => clock,
        sleep: (ms) => Effect.sync(() => void (clock += ms)),
      }),
    );

    expect(ChunkRunOutcome.$is("Defer")(firstChunk)).toBe(true);
    expect(detailAttempts).toBe(3);

    if (!ChunkRunOutcome.$is("Defer")(firstChunk)) return;

    clock += firstChunk.deferMs;

    const secondChunk = await Effect.runPromise(
      runEngineChunk({
        definition: testSourceWithFloor(1),
        day: DAY,
        runId: "transient-net-defer",
        cursor: firstChunk.cursor,
        partStore,
        transports: { adapters: new Map([["http", http]]) },
        now: () => clock,
        sleep: (ms) => Effect.sync(() => void (clock += ms)),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(secondChunk)).toBe(true);
    expect(detailAttempts).toBe(4);
  });

  test("fails closed early when priorRun has >100 live cars but warm reuse collapses (<5%), while still allowing genuine cold runs", async () => {
    const page1Posts = Array.from({ length: 30 }, (_, idx) => makePost(idx + 1));

    // 1. Broken priorRun loader: 150 prior cars with missing detailsUrl -> fails immediately on page 1 (1 request, 0 details).
    const brokenUrlPriors = Array.from({ length: 150 }, (_, idx) =>
      makePriorVehicle(makePost(idx + 1), makeValidVin(700 + idx), { detailsUrl: null }),
    );

    const brokenUrlRes = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithFloor(1),
        recording: makeRecording({ [WEBERBROTHERS_CATALOG_URL]: buildListingHtml(page1Posts) }),
        priorState: {
          priorCountsByYard: new Map([[WEBERBROTHERS_YARD.code, brokenUrlPriors.length]]),
          priorVehiclesByYard: new Map([[WEBERBROTHERS_YARD.code, brokenUrlPriors]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(brokenUrlRes.finalOutcome)).toBe(true);
    expect(brokenUrlRes.requestsServed).toBe(1);

    // 2. Broken priorRun loader: 150 prior cars with wrong sourceModel -> reuse rate 0% < 5% -> fails closed without fetching details.
    const brokenModelPriors = Array.from({ length: 150 }, (_, idx) =>
      makePriorVehicle(makePost(idx + 1), makeValidVin(700 + idx), {
        model: "WrongModel",
        sourceModel: "WRONG MODEL",
      }),
    );

    const brokenModelRes = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithFloor(1),
        recording: makeRecording({ [WEBERBROTHERS_CATALOG_URL]: buildListingHtml(page1Posts) }),
        priorState: {
          priorCountsByYard: new Map([[WEBERBROTHERS_YARD.code, brokenModelPriors.length]]),
          priorVehiclesByYard: new Map([[WEBERBROTHERS_YARD.code, brokenModelPriors]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(brokenModelRes.finalOutcome)).toBe(true);
    expect(brokenModelRes.requestsServed).toBe(1);

    // 3. Genuine cold run (priorCount === 0) succeeds normally.
    const coldPages = new Map<string, string>([
      [WEBERBROTHERS_CATALOG_URL, buildListingHtml(page1Posts)],
    ]);

    for (let i = 0; i < page1Posts.length; i += 1) {
      const p = page1Posts[i];

      if (p !== undefined) coldPages.set(p.url, buildDetailHtml(p, { vin: makeValidVin(700 + i) }));
    }

    const coldRes = await Effect.runPromise(
      replayRecordedRun({
        definition: testSourceWithFloor(1),
        recording: makeRecording(Object.fromEntries(coldPages)),
        priorState: { priorCountsByYard: new Map(), priorVehiclesByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(coldRes.finalOutcome)).toBe(true);
    expect(coldRes.vehicles).toHaveLength(30);
  });
});
