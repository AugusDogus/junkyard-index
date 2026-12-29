import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import { createHttpTransportAdapter, type TransportRegistry } from "../engine/transport.ts";
import {
  createInMemoryPartStore,
  replayRecordedRun,
  type RecordedPageEntry,
  type RecordedRun,
} from "../testing/replay.ts";
import { PYP_SOURCE, parsePypVehicleTitle } from "./pyp.ts";

const DAY: IngestionDay = "2026-12-28";

const RIVERSIDE_LOCATION_JSON = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../src/server/ingestion/pyp-test-fixtures/riverside-location.json",
  ),
  "utf8",
);

const RIVERSIDE_PAGE_HTML = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../src/server/ingestion/pyp-test-fixtures/riverside-page.html",
  ),
  "utf8",
);

const RawLocationSchema = Schema.Struct({
  gyant_iid: Schema.String,
  gyant_id: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  public_name: Schema.String,
  slug: Schema.String,
  address: Schema.optionalKey(Schema.NullOr(Schema.String)),
  city: Schema.String,
  state: Schema.String,
  postal_code: Schema.optionalKey(Schema.NullOr(Schema.String)),
  latitude: Schema.Number,
  longitude: Schema.Number,
  phone: Schema.optionalKey(Schema.NullOr(Schema.String)),
  dba: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const decodeRawLocationFixtures = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(RawLocationSchema)),
);

type RawLocationInput = typeof RawLocationSchema.Type;

interface RawCardInput {
  readonly title?: string;
  readonly images?: readonly string[];
  readonly color?: string | null;
  readonly stockNumber?: string | null;
  readonly section?: string | null;
  readonly row?: string | null;
  readonly space?: string | null;
  readonly vin: string;
  readonly availableDate?: string | null;
  readonly url?: string | null;
  readonly partsHref?: string | null;
}

function makeRawLocation(
  index: number,
  overrides: Partial<RawLocationInput> = {},
): RawLocationInput {
  const code = String(1265 + index);

  return {
    gyant_iid: code,
    gyant_id: 500 + index,
    public_name: index === 0 ? "Anaheim" : `Yard ${index}`,
    slug: index === 0 ? "1235-s-beach-boulevard" : `yard-${code}`,
    address: "1235 S Beach Boulevard",
    city: "Anaheim",
    state: "CA",
    postal_code: "92804-4804",
    latitude: 33.816039,
    longitude: -117.994843,
    phone: "(800) 962-2277",
    dba: `${code} PICK YOUR PART`,
    ...overrides,
  };
}

function makeLocations(count = 20, firstOverrides?: Partial<RawLocationInput>): RawLocationInput[] {
  return Array.from({ length: count }, (_, idx) =>
    makeRawLocation(idx, idx === 0 ? firstOverrides : undefined),
  );
}

function makeValidVin(seq: number): string {
  return `2HGFC2F84LH${String(500000 + seq).slice(-6)}`;
}

function escapeAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
}

function renderCardHtml(slug: string, card: RawCardInput): string {
  const encodedSlug = encodeURIComponent(slug);

  const payload = JSON.stringify({
    title: card.title ?? "2020 HONDA CIVIC",
    images: card.images ?? [
      "https://cdn.pypapps.com/carbuy/CAR-FRONT-LEFT_1_front_left_corner.jpg?w=500&h=500",
    ],
    color: card.color === undefined ? "Blue" : card.color,
    stockNumber: card.stockNumber === undefined ? "1265-1" : card.stockNumber,
    section: card.section === undefined ? "CARS" : card.section,
    row: card.row === undefined ? "6" : card.row,
    space: card.space === undefined ? "11" : card.space,
    vin: card.vin,
    availableDate: card.availableDate === undefined ? "12/21/2026" : card.availableDate,
    url:
      card.url === undefined
        ? `https://www.pyp.com/yard-inventory/${encodedSlug}/2020-honda-civic/${card.vin}`
        : card.url,
  });

  const partsAnchor =
    card.partsHref === null
      ? ""
      : `<a href="${escapeAttr(card.partsHref ?? `/yard-inventory/find-parts/${encodedSlug}?year=2020&make=HONDA&model=CIVIC`)}">Find Parts</a>`;

  return `<article class="vehicle-card" data-vehicle="${escapeAttr(payload)}">${partsAnchor}</article>`;
}

function renderInventoryHtml(
  slug: string,
  pageNumber: number,
  options: {
    readonly cards?: readonly RawCardInput[];
    readonly hasNextPage?: boolean;
    readonly nextHrefOverride?: string;
    readonly emptyLocation?: boolean;
  } = {},
): string {
  const encodedSlug = encodeURIComponent(slug);
  const cardsHtml = (options.cards ?? []).map((card) => renderCardHtml(slug, card)).join("");

  const statusHtml = options.emptyLocation
    ? `<div class="yard-vehicle-inventory__status">No vehicle inventory available for this location</div>`
    : "";

  const nextLink =
    options.hasNextPage === true
      ? `<a href="${escapeAttr(options.nextHrefOverride ?? `/yard-inventory/${encodedSlug}?page=${pageNumber + 1}`)}" rel="next" data-next-page>More vehicles</a>`
      : "";

  return `<!DOCTYPE html><html lang="en"><body><div id="yard-vehicle-results">${statusHtml}<div data-vehicle-grid>${cardsHtml}</div>${nextLink}</div></body></html>`;
}

function makePage(
  url: string,
  bodyText: string,
  options: {
    readonly status?: number;
    readonly contentType?: string;
    readonly headers?: Readonly<Record<string, string>>;
  } = {},
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "pyp",
      day: DAY,
      runId: "pyp-unit-test",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: options.status ?? 200,
        finalUrl: url,
        headers: {
          "content-type": options.contentType ?? "text/html; charset=UTF-8",
          "cf-cache-status": "DYNAMIC",
          ...options.headers,
        },
      },
    },
    bodyText,
  };
}

function makeDirectoryPage(locations: readonly RawLocationInput[]): RecordedPageEntry {
  return makePage("https://www.pyp.com/api/locations", JSON.stringify(locations), {
    contentType: "application/json",
  });
}

function makeFullRecording(
  locations: readonly RawLocationInput[],
  pageEntriesBySlug: ReadonlyMap<string, readonly RecordedPageEntry[]>,
): RecordedRun {
  const pages: RecordedPageEntry[] = [makeDirectoryPage(locations)];

  for (const loc of locations) {
    const encodedSlug = encodeURIComponent(loc.slug);
    const custom = pageEntriesBySlug.get(loc.slug);

    if (custom !== undefined) {
      pages.push(...custom);
    } else {
      pages.push(
        makePage(
          `https://www.pyp.com/yard-inventory/${encodedSlug}?page=1`,
          renderInventoryHtml(loc.slug, 1, { emptyLocation: true }),
        ),
      );
    }
  }

  return {
    source: "pyp",
    day: DAY,
    runId: "pyp-unit-test",
    pages,
  };
}

function samplePriorVehicle(yardCode: string, vin: string): CensusVehicle {
  return {
    source: "pyp",
    vin,
    year: 2015,
    make: "Ford",
    model: "FOCUS",
    color: "Red",
    stockNumber: `${yardCode}-99999`,
    imageUrl: null,
    availableDate: "2026-12-01T00:00:00.000Z",
    locationCode: yardCode,
    locationName: "Pick Your Part - Anaheim",
    locationCity: "Anaheim",
    state: "California",
    stateAbbr: "CA",
    lat: 33.816039,
    lng: -117.994843,
    section: "CARS",
    row: "1",
    space: "1",
    detailsUrl: `https://www.pyp.com/yard-inventory/1235-s-beach-boulevard/2015-ford-focus/${vin}`,
    partsUrl:
      "https://www.pyp.com/yard-inventory/find-parts/1235-s-beach-boulevard?year=2015&make=Ford&model=FOCUS",
    pricesUrl: "https://www.pyp.com/yard-inventory/prices/1235-s-beach-boulevard",
    engine: null,
    trim: null,
    transmission: null,
  };
}

describe("PYP unified-engine source", () => {
  test("replays pinned Riverside fixture with exact vehicle and yard metadata parity", async () => {
    const riversideLocations = decodeRawLocationFixtures(RIVERSIDE_LOCATION_JSON);
    const locations = [...riversideLocations, ...makeLocations(19)];

    const pageEntries = new Map<string, readonly RecordedPageEntry[]>([
      [
        "3760-pyrite-street",
        [
          makePage(
            "https://www.pyp.com/yard-inventory/3760-pyrite-street?page=1",
            RIVERSIDE_PAGE_HTML,
          ),
        ],
      ],
    ]);

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: PYP_SOURCE,
        recording: makeFullRecording(locations, pageEntries),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    expect(result.requestsServed).toBe(21);
    expect(result.finalOutcome.outcomes).toHaveLength(20);

    const riversideOutcome = result.finalOutcome.outcomes.find(
      (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "1290",
    );

    expect(
      riversideOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(riversideOutcome),
    ).toBe(true);

    if (
      riversideOutcome !== undefined &&
      VerifiedYardOutcomes.$is("AcceptedYard")(riversideOutcome)
    ) {
      expect(riversideOutcome.observedCount).toBe(2);
      expect(riversideOutcome.keptVehicles).toEqual([]);
      expect(riversideOutcome.yard).toEqual({
        code: "1290",
        name: "Pick Your Part - Riverside",
        operator: "LKQ Pick Your Part",
        address: "3760 Pyrite Street",
        city: "Riverside",
        state: "CA",
        stateName: "California",
        postalCode: "92509-1103",
        lat: 34.023209,
        lng: -117.464104,
        websiteUrl: "https://www.pyp.com/locations/ca/riverside/3760-pyrite-street",
        phone: "(800) 962-2277",
        email: null,
        service: { kind: "self_service" },
        initialMinimumCount: 0,
      });
    }

    const civic = result.vehicles.find((e) => e.vehicle.vin === "JHMES96644S020762")?.vehicle;
    const acura = result.vehicles.find((e) => e.vehicle.vin === "19UUA56823A028973")?.vehicle;

    expect(civic).toEqual({
      source: "pyp",
      vin: "JHMES96644S020762",
      year: 2004,
      make: "Honda",
      model: "CIVIC",
      color: "Silver",
      stockNumber: "1290-41201",
      imageUrl:
        "https://cdn.pypapps.com/carbuy/CAR-FRONT-LEFT_27013067_front_left_corner.jpg?w=500&h=500",
      availableDate: "2026-12-21T00:00:00.000Z",
      locationCode: "1290",
      locationName: "Pick Your Part - Riverside",
      locationCity: "Riverside",
      state: "California",
      stateAbbr: "CA",
      lat: 34.023209,
      lng: -117.464104,
      section: "LEVEL 1",
      row: "23",
      space: "5",
      detailsUrl:
        "https://www.pyp.com/yard-inventory/3760-pyrite-street/2004-honda-civic/JHMES96644S020762",
      partsUrl:
        "https://www.pyp.com/yard-inventory/find-parts/3760-pyrite-street?year=2004&make=HONDA&model=CIVIC",
      pricesUrl: "https://www.pyp.com/yard-inventory/prices/3760-pyrite-street",
      engine: null,
      trim: null,
      transmission: null,
    });

    expect(acura).toMatchObject({
      vin: "19UUA56823A028973",
      imageUrl: null,
      section: null,
      row: null,
      space: null,
    });
  });

  test("handles exact multiple-of-10 trailing HTTP 404 (re-requested once) cleanly across empty and departed priors", async () => {
    const locations = makeLocations(20);
    const slug = "1235-s-beach-boulevard";

    const page1Cards = Array.from({ length: 10 }, (_, i) => ({ vin: makeValidVin(i + 1) }));
    const page2Cards = Array.from({ length: 10 }, (_, i) => ({ vin: makeValidVin(i + 11) }));

    const recording = makeFullRecording(
      locations,
      new Map([
        [
          slug,
          [
            makePage(
              `https://www.pyp.com/yard-inventory/${slug}?page=1`,
              renderInventoryHtml(slug, 1, { cards: page1Cards, hasNextPage: true }),
            ),
            makePage(
              `https://www.pyp.com/yard-inventory/${slug}?page=2`,
              renderInventoryHtml(slug, 2, { cards: page2Cards, hasNextPage: true }),
            ),
            makePage(`https://www.pyp.com/yard-inventory/${slug}?page=3`, "Not Found", {
              status: 404,
            }),
            makePage(`https://www.pyp.com/yard-inventory/${slug}?page=3`, "Not Found", {
              status: 404,
            }),
          ],
        ],
      ]),
    );

    const departedVin = "1FADP3F29FL123456";
    const departedPrior = samplePriorVehicle("1265", departedVin);

    // 1. Empty prior
    const emptyRes = await Effect.runPromise(
      replayRecordedRun({ definition: PYP_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(emptyRes.finalOutcome)).toBe(true);
    expect(emptyRes.vehicles).toHaveLength(20);
    expect(emptyRes.requestsServed).toBe(24);

    // 2. Prior containing a departed vehicle: departed car must NOT be kept or published
    const departedRes = await Effect.runPromise(
      replayRecordedRun({
        definition: PYP_SOURCE,
        recording,
        priorState: {
          priorCountsByYard: new Map([["1265", 1]]),
          priorVehiclesByYard: new Map([["1265", [departedPrior]]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(departedRes.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(departedRes.finalOutcome)) return;

    const yard1265 = departedRes.finalOutcome.outcomes.find(
      (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "1265",
    );

    expect(yard1265 !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yard1265)).toBe(true);

    if (yard1265 !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yard1265)) {
      expect(yard1265.observedCount).toBe(20);
      expect(yard1265.keptVehicles).toEqual([]);
    }

    expect(departedRes.vehicles.some((v) => v.vehicle.vin === departedVin)).toBe(false);
  });

  test("re-requests a stray mid-yard HTTP 404 once and continues crawling remaining pages when it recovers", async () => {
    const locations = makeLocations(20);
    const slug = "1235-s-beach-boulevard";
    const page1Cards = Array.from({ length: 10 }, (_, i) => ({ vin: makeValidVin(i + 1) }));
    const page2Cards = Array.from({ length: 3 }, (_, i) => ({ vin: makeValidVin(i + 11) }));

    const recording = makeFullRecording(
      locations,
      new Map([
        [
          slug,
          [
            makePage(
              `https://www.pyp.com/yard-inventory/${slug}?page=1`,
              renderInventoryHtml(slug, 1, { cards: page1Cards, hasNextPage: true }),
            ),
            makePage(`https://www.pyp.com/yard-inventory/${slug}?page=2`, "Stray 404", {
              status: 404,
            }),
            makePage(
              `https://www.pyp.com/yard-inventory/${slug}?page=2`,
              renderInventoryHtml(slug, 2, { cards: page2Cards, hasNextPage: false }),
            ),
          ],
        ],
      ]),
    );

    const res = await Effect.runPromise(replayRecordedRun({ definition: PYP_SOURCE, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(13);
    expect(res.requestsServed).toBe(23);
  });

  test("fails closed on cut-off HTML, full 10-card page missing next link, partial page with next link, or page-1 404", async () => {
    const locations = makeLocations(20);
    const slug0 = "1235-s-beach-boulevard";
    const slug1 = "yard-1266";
    const slug2 = "yard-1267";
    const slug3 = "yard-1268";
    const fullCards = Array.from({ length: 10 }, (_, i) => ({ vin: makeValidVin(i + 1) }));

    const recording = makeFullRecording(
      locations,
      new Map([
        [
          slug0,
          [
            makePage(
              `https://www.pyp.com/yard-inventory/${slug0}?page=1`,
              renderInventoryHtml(slug0, 1, {
                cards: [{ vin: makeValidVin(1) }],
                hasNextPage: true,
              }),
            ),
          ],
        ],
        [
          slug1,
          [
            makePage(`https://www.pyp.com/yard-inventory/${slug1}?page=1`, "Not Found", {
              status: 404,
            }),
          ],
        ],
        [
          slug2,
          [
            makePage(
              `https://www.pyp.com/yard-inventory/${slug2}?page=1`,
              renderInventoryHtml(slug2, 1, { cards: fullCards, hasNextPage: false }),
            ),
          ],
        ],
        [
          slug3,
          [
            makePage(
              `https://www.pyp.com/yard-inventory/${slug3}?page=1`,
              renderInventoryHtml(slug3, 1, { cards: [{ vin: makeValidVin(50) }] }).replace(
                "</html>",
                "",
              ),
            ),
          ],
        ],
      ]),
    );

    const res = await Effect.runPromise(replayRecordedRun({ definition: PYP_SOURCE, recording }));
    const finalOutcome = res.finalOutcome;
    expect(ChunkRunOutcome.$is("Complete")(finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(finalOutcome)) return;

    const reasonOf = (code: string) => {
      const found = finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === code,
      );

      return found !== undefined && VerifiedYardOutcomes.$is("KeptYard")(found)
        ? found.reason
        : null;
    };

    expect(reasonOf("1265")).toBe("unreadable-opening");
    expect(reasonOf("1266")).toBe("transport-blocked");
    expect(reasonOf("1267")).toBe("unreadable-opening");
    expect(reasonOf("1268")).toBe("unreadable-opening");
  });

  test("rejects directories with fewer than 20 valid locations or duplicate store codes", async () => {
    const tooFewRes = await Effect.runPromise(
      replayRecordedRun({
        definition: PYP_SOURCE,
        recording: {
          source: "pyp",
          day: DAY,
          runId: "pyp-too-few",
          pages: [makeDirectoryPage(makeLocations(19))],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(tooFewRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(tooFewRes.finalOutcome)) {
      expect(tooFewRes.finalOutcome.reason).toContain("expected at least 20");
    }

    const dupLocations = makeLocations(20);
    dupLocations[1] = makeRawLocation(1, { gyant_iid: "1265" });

    const dupRes = await Effect.runPromise(
      replayRecordedRun({
        definition: PYP_SOURCE,
        recording: {
          source: "pyp",
          day: DAY,
          runId: "pyp-dup-codes",
          pages: [makeDirectoryPage(dupLocations)],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(dupRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(dupRes.finalOutcome)) {
      expect(dupRes.finalOutcome.reason).toContain("duplicate store codes");
    }
  });

  test("holds yards on Cloudflare challenge HTML, mismatched card slug, invalid next-page href, or unconfirmed empty page", async () => {
    const locations = makeLocations(20);

    const recording = makeFullRecording(
      locations,
      new Map([
        [
          "1235-s-beach-boulevard",
          [
            makePage(
              "https://www.pyp.com/yard-inventory/1235-s-beach-boulevard?page=1",
              "<title>Just a moment...</title>",
            ),
          ],
        ],
        [
          "yard-1266",
          [
            makePage(
              "https://www.pyp.com/yard-inventory/yard-1266?page=1",
              renderInventoryHtml("yard-1266", 1, {
                cards: [
                  {
                    vin: makeValidVin(100),
                    url: `https://www.pyp.com/yard-inventory/other-yard/2020-honda-civic/${makeValidVin(100)}`,
                  },
                ],
              }),
            ),
          ],
        ],
        [
          "yard-1267",
          [
            makePage(
              "https://www.pyp.com/yard-inventory/yard-1267?page=1",
              renderInventoryHtml("yard-1267", 1, {
                cards: [{ vin: makeValidVin(101) }],
                hasNextPage: true,
                nextHrefOverride: "/yard-inventory/yard-1267?page=99",
              }),
            ),
          ],
        ],
        [
          "yard-1268",
          [
            makePage(
              "https://www.pyp.com/yard-inventory/yard-1268?page=1",
              renderInventoryHtml("yard-1268", 1, { cards: [], emptyLocation: false }),
            ),
          ],
        ],
      ]),
    );

    const res = await Effect.runPromise(replayRecordedRun({ definition: PYP_SOURCE, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    for (const code of ["1265", "1266", "1267", "1268"]) {
      const kept = res.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === code,
      );

      expect(kept !== undefined && VerifiedYardOutcomes.$is("KeptYard")(kept)).toBe(true);

      if (kept !== undefined && VerifiedYardOutcomes.$is("KeptYard")(kept)) {
        expect(kept.reason).toBe("unreadable-opening");
      }
    }
  });

  test("encodes slugs with spaces, normalizes fallback URLs, dates, colors, yard positions, and rejects invalid VINs", async () => {
    const locations = makeLocations(20, {
      gyant_iid: "1217",
      public_name: "Pick Your Part - Chattanooga",
      slug: "400 Workman Road",
      city: "Chattanooga",
      state: "TN",
    });

    const encodedSlug = "400%20Workman%20Road";

    const recording = makeFullRecording(
      locations,
      new Map([
        [
          "400 Workman Road",
          [
            makePage(
              `https://www.pyp.com/yard-inventory/${encodedSlug}?page=1`,
              renderInventoryHtml("400 Workman Road", 1, {
                cards: [
                  {
                    title: "2011 BMW 328I",
                    vin: "WBAKE5C58BE123456",
                    color: "[BLACK]",
                    stockNumber: "1217-99999",
                    section: " LEVEL 1 ",
                    row: " N/A ",
                    space: "<b>5</b>",
                    availableDate: "01/15/2026",
                    images: [],
                    url: "",
                    partsHref: null,
                  },
                  {
                    title: "2015 FORD FOCUS",
                    vin: "1FADP3F29FL123456",
                    color: "unknown",
                    stockNumber: "",
                    section: "A & B",
                    row: "12/13",
                    space: "A".repeat(41),
                    availableDate: "2026-01-15T10:00:00Z",
                    images: ["javascript:alert(1)", "https://cdn.pypapps.com/ok.jpg"],
                    url: "https://evil.example/yard-inventory/x",
                    partsHref: null,
                  },
                  {
                    title: "2012 FORD FUSION",
                    vin: "3FAHPOJAXCR405105", // ISO 3779 check-digit verified O->0 repair
                    partsHref: null,
                  },
                  {
                    title: "2012 DODGE DURANGO",
                    vin: "IC4RDHAGXCC266764", // ISO 3779 check-digit verified I->1 repair
                    partsHref: null,
                  },
                  {
                    title: "2012 FORD FUSION",
                    vin: "3FAHPOJAXCR405106", // I/O/Q typo failing ISO 3779 check digit
                    partsHref: null,
                  },
                  {
                    title: "2009 TOYOTA CAMRY",
                    vin: "4T1BK46K89U58890", // truncated 16 chars
                    partsHref: null,
                  },
                  {
                    title: "1974 CHEVROLET NOVA",
                    vin: "1X27D4W123456", // valid pre-1981 serial
                    partsHref: null,
                  },
                  { title: "2018 HONDA ACCORD", vin: makeValidVin(201), partsHref: null },
                  { title: "2019 HONDA CR-V", vin: makeValidVin(202), partsHref: null },
                ],
              }),
            ),
          ],
        ],
      ]),
    );

    const res = await Effect.runPromise(replayRecordedRun({ definition: PYP_SOURCE, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const yard1217 = res.finalOutcome.outcomes.find(
      (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "1217",
    );

    expect(yard1217 !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yard1217)).toBe(true);

    if (yard1217 !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yard1217)) {
      expect(yard1217.yard.name).toBe("Pick Your Part - Chattanooga");
      expect(yard1217.yard.websiteUrl).toBe(
        "https://www.pyp.com/locations/tn/chattanooga/400%20Workman%20Road",
      );
      expect(yard1217.observedCount).toBe(7);
    }

    expect(res.rejectedDetails).toHaveLength(2);
    expect(res.vehicles.some((v) => v.vehicle.vin === "3FAHP0JAXCR405105")).toBe(true);
    expect(res.vehicles.some((v) => v.vehicle.vin === "1C4RDHAGXCC266764")).toBe(true);

    const bmw = res.vehicles.find((v) => v.vehicle.vin === "WBAKE5C58BE123456")?.vehicle;
    expect(bmw).toMatchObject({
      year: 2011,
      make: "BMW",
      model: "328I",
      color: "Black",
      section: "LEVEL 1",
      row: null,
      space: null,
      availableDate: "2026-01-15T00:00:00.000Z",
      imageUrl: null,
      detailsUrl:
        "https://www.pyp.com/yard-inventory/400%20Workman%20Road/2011-bmw-328i/WBAKE5C58BE123456",
      partsUrl:
        "https://www.pyp.com/yard-inventory/find-parts/400%20Workman%20Road?year=2011&make=BMW&model=328I",
      pricesUrl: "https://www.pyp.com/yard-inventory/prices/400%20Workman%20Road",
    });

    const focus = res.vehicles.find((v) => v.vehicle.vin === "1FADP3F29FL123456")?.vehicle;
    expect(focus).toMatchObject({
      color: null,
      stockNumber: null,
      section: "A & B",
      row: "12/13",
      space: null,
      availableDate: "2026-01-15T10:00:00.000Z",
      imageUrl: "https://cdn.pypapps.com/ok.jpg",
      detailsUrl:
        "https://www.pyp.com/yard-inventory/400%20Workman%20Road/2015-ford-focus/1FADP3F29FL123456",
    });

    const nova = res.vehicles.find((v) => v.vehicle.vin === "1X27D4W123456")?.vehicle;
    expect(nova).toMatchObject({ year: 1974, make: "Chevrolet", model: "NOVA" });
  });

  test("defers Cloudflare 403 challenges with 5m doubling without giving up after 3 tries, and retries/defers Cloudflare 523/527/530", async () => {
    const locations = makeLocations(20);
    const slug = "1235-s-beach-boulevard";

    // Four consecutive 403 Cloudflare challenges followed by recovery (proves >3 tries without holding yard)
    const challengeRecording = makeFullRecording(
      locations,
      new Map([
        [
          slug,
          [
            makePage(`https://www.pyp.com/yard-inventory/${slug}?page=1`, "challenge 1", {
              status: 403,
              headers: { "cf-mitigated": "challenge" },
            }),
            makePage(`https://www.pyp.com/yard-inventory/${slug}?page=1`, "challenge 2", {
              status: 403,
              headers: { "cf-mitigated": "challenge" },
            }),
            makePage(`https://www.pyp.com/yard-inventory/${slug}?page=1`, "challenge 3", {
              status: 403,
              headers: { "cf-mitigated": "challenge" },
            }),
            makePage(`https://www.pyp.com/yard-inventory/${slug}?page=1`, "challenge 4", {
              status: 403,
              headers: { "cf-mitigated": "challenge" },
            }),
            makePage(
              `https://www.pyp.com/yard-inventory/${slug}?page=1`,
              renderInventoryHtml(slug, 1, { cards: [{ vin: makeValidVin(77) }] }),
            ),
          ],
        ],
      ]),
    );

    const startMs = Date.parse(`${DAY}T06:00:00.000Z`);
    const chunkStarts: number[] = [];

    const challengeRes = await Effect.runPromise(
      replayRecordedRun({
        definition: PYP_SOURCE,
        recording: challengeRecording,
        baseTimeMs: startMs,
        maxTransientAdvances: 5,
        onBeforeChunk: (_idx, clk) => {
          chunkStarts.push(clk);

          return clk;
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(challengeRes.finalOutcome)).toBe(true);
    expect(challengeRes.deferCount).toBe(4);
    expect(challengeRes.vehicles).toHaveLength(1);
    // Verify 5m -> 10m -> 20m -> 40m doubling between deferred chunks
    expect((chunkStarts[1] ?? 0) - (chunkStarts[0] ?? 0)).toBeGreaterThanOrEqual(5 * 60_000);
    expect((chunkStarts[2] ?? 0) - (chunkStarts[1] ?? 0)).toBeGreaterThanOrEqual(10 * 60_000);
    expect((chunkStarts[3] ?? 0) - (chunkStarts[2] ?? 0)).toBeGreaterThanOrEqual(20 * 60_000);
    expect((chunkStarts[4] ?? 0) - (chunkStarts[3] ?? 0)).toBeGreaterThanOrEqual(40 * 60_000);

    // Sustained 523/527/530 outage: 3 in-place attempts + 1 chunk defer + recovery
    const cf5xxRecording = makeFullRecording(
      locations,
      new Map([
        [
          slug,
          [
            makePage(`https://www.pyp.com/yard-inventory/${slug}?page=1`, "523", { status: 523 }),
            makePage(`https://www.pyp.com/yard-inventory/${slug}?page=1`, "527", { status: 527 }),
            makePage(`https://www.pyp.com/yard-inventory/${slug}?page=1`, "530", { status: 530 }),
            makePage(
              `https://www.pyp.com/yard-inventory/${slug}?page=1`,
              renderInventoryHtml(slug, 1, { cards: [{ vin: makeValidVin(78) }] }),
            ),
          ],
        ],
      ]),
    );

    const cf5xxRes = await Effect.runPromise(
      replayRecordedRun({ definition: PYP_SOURCE, recording: cf5xxRecording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(cf5xxRes.finalOutcome)).toBe(true);
    expect(cf5xxRes.deferCount).toBe(1);
    expect(cf5xxRes.vehicles).toHaveLength(1);
  });

  test("requires the curl transport adapter instead of silently using http fetch", async () => {
    expect(PYP_SOURCE.site.transport).toBe("curl");

    const httpOnly: TransportRegistry = {
      adapters: new Map([
        ["http", createHttpTransportAdapter(async () => new Response("{}", { status: 200 }))],
      ]),
    };

    const outcome = await Effect.runPromise(
      runEngineChunk({
        definition: PYP_SOURCE,
        day: DAY,
        runId: "pyp-http-only-check",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: httpOnly,
        now: () => Date.parse(`${DAY}T06:00:00.000Z`),
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("RetryLater")(outcome)).toBe(true);

    if (ChunkRunOutcome.$is("RetryLater")(outcome)) {
      expect(outcome.reason).toContain('No adapter for "curl"');
    }
  });

  test("falls back to /yard-inventory websiteUrl when state is unknown, rejects reserved slugs, and rejects malformed card payloads", async () => {
    const locations = makeLocations(20, {
      gyant_iid: "1265",
      slug: "custom-yard-slug",
      state: "ZZ",
    });

    locations[1] = makeRawLocation(1, {
      gyant_iid: "1266",
      slug: "prices",
      state: "",
    });

    const recording = makeFullRecording(
      locations,
      new Map([
        [
          "custom-yard-slug",
          [
            makePage(
              "https://www.pyp.com/yard-inventory/custom-yard-slug?page=1",
              renderInventoryHtml("custom-yard-slug", 1, {
                cards: [
                  { title: "2015 FORD", vin: makeValidVin(301), partsHref: null },
                  { title: "2016 HONDA CIVIC", vin: makeValidVin(302), partsHref: null },
                  { title: "2017 HONDA ACCORD", vin: makeValidVin(303), partsHref: null },
                  { title: "2018 TOYOTA CAMRY", vin: makeValidVin(304), partsHref: null },
                ],
              }),
            ),
          ],
        ],
        [
          "yard-1267",
          [
            makePage(
              "https://www.pyp.com/yard-inventory/yard-1267?page=1",
              `<html><body><div id="yard-vehicle-results"><article class="vehicle-card">No payload</article></div></body></html>`,
            ),
          ],
        ],
        [
          "yard-1268",
          [
            makePage(
              "https://www.pyp.com/yard-inventory/yard-1268?page=1",
              `<html><body><div id="yard-vehicle-results"><article class="vehicle-card" data-vehicle="{bad json"></article></div></body></html>`,
            ),
          ],
        ],
        [
          "yard-1269",
          [
            makePage(
              "https://www.pyp.com/yard-inventory/yard-1269?page=1",
              `<html><body><div id="yard-vehicle-results"><a data-next-page>Next</a></div></body></html>`,
            ),
          ],
        ],
      ]),
    );

    const res = await Effect.runPromise(replayRecordedRun({ definition: PYP_SOURCE, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const yard1265 = res.finalOutcome.outcomes.find(
      (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "1265",
    );

    const yard1266 = res.finalOutcome.outcomes.find(
      (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "1266",
    );

    expect(yard1265 !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yard1265)).toBe(true);
    expect(yard1266 !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yard1266)).toBe(true);

    if (yard1265 !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yard1265)) {
      expect(yard1265.yard.websiteUrl).toBe("https://www.pyp.com/yard-inventory/custom-yard-slug");
      expect(yard1265.observedCount).toBe(3);
    }

    if (yard1266 !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yard1266)) {
      expect(yard1266.yard.websiteUrl).toBeNull();
    }

    expect(res.rejectedDetails.some((d) => d.reason === "Missing model.")).toBe(true);

    for (const code of ["1267", "1268", "1269"]) {
      const kept = res.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === code,
      );

      expect(kept !== undefined && VerifiedYardOutcomes.$is("KeptYard")(kept)).toBe(true);
    }
  });

  test.each([
    ["2010 MERCEDES-BENZ E350", { year: "2010", make: "Mercedes-Benz", model: "E350" }],
    [
      "2014 LAND ROVER RANGE ROVER EVOQUE",
      { year: "2014", make: "Land Rover", model: "RANGE ROVER EVOQUE" },
    ],
    ["2019 ALFA ROMEO GIULIA", { year: "2019", make: "Alfa Romeo", model: "GIULIA" }],
    ["2009 CHEVROLET EXPRESS 2500", { year: "2009", make: "Chevrolet", model: "EXPRESS 2500" }],
    ["2014 CHRYSLER TOWN & COUNTRY", { year: "2014", make: "Chrysler", model: "TOWN & COUNTRY" }],
  ])("parsePypVehicleTitle parses %s cleanly", (title, expected) => {
    expect(parsePypVehicleTitle(title)).toEqual(expected);
  });
});
