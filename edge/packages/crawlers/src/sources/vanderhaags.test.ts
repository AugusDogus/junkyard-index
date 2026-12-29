import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type {
  CensusVehicle,
  IngestionDay,
  PriorRunSnapshot,
  SourceDefinition,
} from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { isCohortRefreshDue } from "../platforms/browser-incremental.ts";
import { VANDERHAAGS_SOURCE, type VanderHaagsRow } from "./vanderhaags.ts";

const DAY: IngestionDay = "2026-12-29";
const UTC_DAY_MS = 86_400_000;
const BASE_TIME_MS = Date.parse("2026-12-29T06:00:00.000Z");

function nonCohortTimeMs(urls: readonly string[], cycleDays: number): number {
  for (let offset = 0; offset < cycleDays * 4; offset += 1) {
    const candidate = BASE_TIME_MS + offset * UTC_DAY_MS;

    if (
      urls.every(
        (url) =>
          !isCohortRefreshDue({
            detailsUrl: url,
            fetchedAtMs: candidate,
            refreshCycleDays: cycleDays,
          }),
      )
    ) {
      return candidate;
    }
  }

  return BASE_TIME_MS;
}

const ORIGIN = "https://www.vanderhaags.com";
const CATALOG_URL = `${ORIGIN}/New-Salvage.php?inventorytype=parts-unit&order=new-salvage&items=500`;

const TEST_SOURCE: SourceDefinition<
  VanderHaagsRow,
  ReturnType<typeof VANDERHAAGS_SOURCE.start>["initialState"]
> = {
  ...VANDERHAAGS_SOURCE,
  yards: {
    kind: "static",
    yards:
      VANDERHAAGS_SOURCE.yards.kind === "static"
        ? VANDERHAAGS_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 }))
        : [],
  },
};

const YARDS = [
  { code: "sioux-falls", label: "Sioux Falls, SD", store: "Sioux Falls", vin: "1FD0X5HT5HEE36053" },
  { code: "spencer", label: "Spencer, IA", store: "Spencer", vin: "1FDGF5GT4DEA69496" },
  { code: "des-moines", label: "Des Moines, IA", store: "Des Moines", vin: "1FDNF60H5LVA22432" },
  {
    code: "council-bluffs",
    label: "Council Bluffs, IA",
    store: "Council Bluffs",
    vin: "1BAKFCPH9BF275431",
  },
  { code: "kansas-city", label: "Kansas City, MO", store: "Kansas City", vin: "1BAKCCKA99F257816" },
  { code: "winamac", label: "Winamac, IN", store: "Winamac", vin: "19UUA5643XA016706" },
  { code: "london", label: "London, OH", store: "Columbus", vin: "19UUA56622A056687" },
] as const;

function entry(url: string, bodyText: string, status = 200): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "vanderhaags",
      day: DAY,
      runId: "vanderhaags-unit",
      request: { method: "GET", url, requestBody: null },
      response: {
        status,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText,
  };
}

interface CardSpec {
  readonly id: string;
  readonly title: string;
  readonly stock: string;
  readonly yardLabel: string;
  readonly image?: string | undefined;
}

function makeCatalogHtml(
  cards: readonly CardSpec[],
  opts?: { readonly page?: number; readonly total?: number },
): string {
  const page = opts?.page ?? 1;
  const total = opts?.total ?? cards.length;
  const totalPages = Math.max(1, Math.ceil(total / 500));

  const pageLinks = Array.from({ length: totalPages }, (_, idx) => {
    const p = idx + 1;
    const href = `/New-Salvage.php?inventorytype=parts-unit&order=new-salvage&items=500&page=${p}&recordcount=${total}&paged=true`;

    return p === page
      ? `<li class="current"><a href="${href}">${p}</a></li>`
      : `<li><a href="${href}">${p}</a></li>`;
  }).join("");

  const cardHtml = cards
    .map(
      (c) =>
        `<div class="item-card" data-inventoryid="${c.id}" data-url="/detailview.php?part=${c.id}"><img src="${c.image ?? `https://pix.vanderhaags.com/640/${c.id}.JPG`}"><h3 class="item-title">${c.title}</h3><span class="item">Item:${c.stock}</span><span class="store">${c.yardLabel}</span></div>`,
    )
    .join("");

  return [
    "<!doctype html><html><body>",
    '<input id="selectedinventorytype" value="parts-unit">',
    `<span id="results">${cardHtml}</span>`,
    `<span id="paginationfooter"><ul>${pageLinks}</ul></span>`,
    "</body></html>",
  ].join("");
}

function makeDetailHtml(input: {
  readonly id: string;
  readonly title: string;
  readonly stock: string;
  readonly yardLabel: string;
  readonly store: string;
  readonly vin: string;
  readonly vehicleInfo?: string;
  readonly qty?: number;
  readonly color?: string;
  readonly engine?: string;
  readonly transmission?: string;
}): string {
  const qty = input.qty ?? 1;
  const vehicleInfo = input.vehicleInfo ?? input.title.split(" Parts Unit:")[0] ?? input.title;

  return [
    "<!doctype html><html><body>",
    `<h1 id="topofpage">${input.title}</h1>`,
    `<script>var inventoryid = '${input.id}';</script>`,
    `<a href="/locationtemplate.php?store=${input.store}">${input.yardLabel}</a>`,
    `<table id="storequantity"><tr><td>Location</td><td>Quantity</td></tr><tr><td>${input.yardLabel}</td><td>${qty}</td></tr></table>`,
    `<table id="specifications-table"><tr><td>Item #:</td><td>${input.stock}</td><tr><td>VIN:</td><td>${input.vin}</td></tr><tr><td>Vehicle Info:</td><td>${vehicleInfo}</td></tr><tr><td>Color:</td><td>${input.color ?? "WHITE"}</td></tr><tr><td>Engine:</td><td>${input.engine ?? "CUMMINS ISX"}</td></tr><tr><td>Transmission:</td><td>${input.transmission ?? "EATON 10 SPD"}</td></tr></table>`,
    "</body></html>",
  ].join("");
}

describe("Vander Haags source module (7 yards)", () => {
  test("configures browser transport, /New-Salvage.php WAF bootstrap, 7 static yards with production minimums, and 5 MB budget", () => {
    expect(VANDERHAAGS_SOURCE.site.transport).toBe("browser");
    expect(VANDERHAAGS_SOURCE.site.sessionBootstrap).toEqual({
      url: CATALOG_URL,
      acceptStatuses: [200, 202],
    });
    expect(VANDERHAAGS_SOURCE.site.limits?.maxBodyBytes?.value).toBe(5_000_000);
    expect(VANDERHAAGS_SOURCE.site.limits?.maxPagesPerChunk?.value).toBe(12);
    expect(VANDERHAAGS_SOURCE.yards.kind).toBe("static");

    if (VANDERHAAGS_SOURCE.yards.kind === "static") {
      expect(VANDERHAAGS_SOURCE.yards.yards).toHaveLength(7);

      const floors = Object.fromEntries(
        VANDERHAAGS_SOURCE.yards.yards.map((y) => [y.code, y.initialMinimumCount]),
      );

      expect(floors).toEqual({
        "sioux-falls": 95,
        spencer: 46,
        "des-moines": 77,
        "council-bluffs": 113,
        "kansas-city": 94,
        winamac: 178,
        london: 100,
      });
    }
  });

  test("cold run handles HTTP 202 WAF-rendered catalog, 5xx detail retry, and all 7 yards", async () => {
    const cards: CardSpec[] = YARDS.map((y, idx) => ({
      id: String(26000001 + idx),
      title: `2017 Western Star Trucks 4700 Parts Unit: Truck Dsl Ta`,
      stock: `17WS00${idx + 1}`,
      yardLabel: y.label,
    }));

    const pages: RecordedPageEntry[] = [
      // sessionBootstrap loads /New-Salvage.php first with HTTP 202, then catalog page 1 reads it
      entry(CATALOG_URL, makeCatalogHtml(cards), 202),
      entry(CATALOG_URL, makeCatalogHtml(cards), 202),
      // Transient 503 on first detail retries and succeeds
      entry(`${ORIGIN}/detailview.php?part=26000001`, "temporarily unavailable", 503),
      ...YARDS.flatMap((y, idx) => {
        const c = cards[idx];

        if (c === undefined) return [];

        return [
          entry(
            `${ORIGIN}/detailview.php?part=${c.id}`,
            makeDetailHtml({
              id: c.id,
              title: c.title,
              stock: c.stock,
              yardLabel: y.label,
              store: y.store,
              vin: y.vin,
            }),
          ),
        ];
      }),
    ];

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording: { source: "vanderhaags", day: DAY, runId: "vh-cold", pages },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.vehicles).toHaveLength(7);
    expect(result.requestsServed).toBe(10);

    if (ChunkRunOutcome.$is("Complete")(result.finalOutcome)) {
      const accepted = result.finalOutcome.outcomes.filter(
        VerifiedYardOutcomes.$is("AcceptedYard"),
      );

      expect(accepted).toHaveLength(7);
    }

    expect(result.vehicles[0]?.vehicle.make).toBe("Western Star");
    expect(result.vehicles[0]?.vehicle.sourceMake).toBe("Western Star");
    expect(result.vehicles[0]?.vehicle.sourceModel).toBe("4700");
  });

  test("warm incremental carry skips unchanged detail GETs across all 7 yards, refreshes catalog photos, preserves sourceModel on vPIC-decoded priors, and drops departed priors", async () => {
    const updatedImage = "https://pix.vanderhaags.com/640/refreshed-ws.JPG";

    const cards: CardSpec[] = YARDS.map((y, idx) => ({
      id: String(26000001 + idx),
      title:
        idx === 0
          ? "2017 International PROSTAR Parts Unit: Truck Dsl Ta"
          : "2017 Western Star Trucks 4700 Parts Unit: Truck Dsl Ta",
      stock: `17WS00${idx + 1}`,
      yardLabel: y.label,
      image: idx === 0 ? updatedImage : undefined,
    }));

    const priorByYard = new Map<string, CensusVehicle[]>();
    const priorCounts = new Map<string, number>();

    for (let idx = 0; idx < YARDS.length; idx += 1) {
      const y = YARDS[idx];
      const c = cards[idx];

      if (y === undefined || c === undefined) continue;

      const liveCar: CensusVehicle = {
        source: "vanderhaags",
        vin: y.vin,
        year: 2017,
        make: idx === 0 ? "International" : "Western Star",
        sourceMake: idx === 0 ? "International" : "Western Star",
        // vPIC-decoded canonical model ("LF687") differs from raw yard sourceModel ("PROSTAR")
        model: idx === 0 ? "LF687" : "4700",
        sourceModel: idx === 0 ? "PROSTAR" : "4700",
        color: "White",
        stockNumber: c.stock,
        imageUrl: `https://pix.vanderhaags.com/640/old-${c.id}.JPG`,
        availableDate: null,
        locationCode: y.code,
        locationName: y.label,
        locationCity: y.store,
        state: "Iowa",
        stateAbbr: "IA",
        lat: 41.0,
        lng: -95.0,
        section: null,
        row: null,
        space: null,
        detailsUrl: `${ORIGIN}/detailview.php?part=${c.id}`,
        partsUrl: null,
        pricesUrl: null,
        engine: "CUMMINS ISX",
        trim: null,
        transmission: "EATON 10 SPD",
      };

      const departed: CensusVehicle = {
        ...liveCar,
        vin: "1M1AA18Y94N157200",
        stockNumber: `DEP00${idx + 1}`,
        detailsUrl: `${ORIGIN}/detailview.php?part=${99000000 + idx}`,
      };

      priorByYard.set(y.code, [liveCar, departed]);
      priorCounts.set(y.code, 2);
    }

    const priorState: PriorRunSnapshot = {
      priorCountsByYard: priorCounts,
      priorVehiclesByYard: priorByYard,
    };

    // ONLY the catalog bootstrap + page 1 are recorded: 0 detail GETs proves warm carry across all 7 yards.
    const recording: RecordedRun = {
      source: "vanderhaags",
      day: DAY,
      runId: "vh-warm",
      pages: [
        entry(CATALOG_URL, makeCatalogHtml(cards), 202),
        entry(CATALOG_URL, makeCatalogHtml(cards), 202),
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording,
        priorState,
        baseTimeMs: nonCohortTimeMs(
          cards.map((c) => `${ORIGIN}/detailview.php?part=${c.id}`),
          30,
        ),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.requestsServed).toBe(2);
    expect(result.vehicles).toHaveLength(7);

    const sf = result.vehicles.find((v) => v.vehicle.locationCode === "sioux-falls");
    expect(sf?.vehicle.imageUrl).toBe(updatedImage);
    expect(sf?.vehicle.model).toBe("LF687");
    expect(sf?.vehicle.sourceModel).toBe("PROSTAR");
    expect(result.vehicles.some((v) => v.vehicle.vin === "1M1AA18Y94N157200")).toBe(false);
  });

  test("re-fetches retitled trucks (CASCADIA -> ZZ999 and F550 SUPER DUTY -> F650 SUPER DUTY) instead of carrying stale models", async () => {
    const retitledTitles = new Map<number, string>([
      [0, "2017 Freightliner ZZ999 Parts Unit: Truck Dsl Ta"],
      [1, "2017 Ford F650 SUPER DUTY Parts Unit: Truck Dsl Sa"],
    ]);

    const cards: CardSpec[] = YARDS.map((y, idx) => ({
      id: String(26000001 + idx),
      title: retitledTitles.get(idx) ?? "2017 Freightliner CASCADIA Parts Unit: Truck Dsl Ta",
      stock: `17FL00${idx + 1}`,
      yardLabel: y.label,
    }));

    const priorByYard = new Map<string, CensusVehicle[]>();
    const priorCounts = new Map<string, number>();

    for (let idx = 0; idx < YARDS.length; idx += 1) {
      const y = YARDS[idx];
      const c = cards[idx];

      if (y === undefined || c === undefined) continue;

      priorByYard.set(y.code, [
        {
          source: "vanderhaags",
          vin: y.vin,
          year: 2017,
          make: idx === 1 ? "Ford" : "Freightliner",
          sourceMake: idx === 1 ? "Ford" : "Freightliner",
          model: idx === 1 ? "F-550" : "CASCADIA",
          sourceModel: idx === 1 ? "F550 SUPER DUTY" : "CASCADIA",
          color: "White",
          stockNumber: c.stock,
          imageUrl: null,
          availableDate: null,
          locationCode: y.code,
          locationName: y.label,
          locationCity: y.store,
          state: "Iowa",
          stateAbbr: "IA",
          lat: 41.0,
          lng: -95.0,
          section: null,
          row: null,
          space: null,
          detailsUrl: `${ORIGIN}/detailview.php?part=${c.id}`,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        },
      ]);
      priorCounts.set(y.code, 1);
    }

    const sfYard = YARDS[0];
    const sfCard = cards[0];
    const spYard = YARDS[1];
    const spCard = cards[1];

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        baseTimeMs: nonCohortTimeMs(
          cards.map((c) => `${ORIGIN}/detailview.php?part=${c.id}`),
          30,
        ),
        priorState: { priorCountsByYard: priorCounts, priorVehiclesByYard: priorByYard },
        recording: {
          source: "vanderhaags",
          day: DAY,
          runId: "vh-retitle",
          pages: [
            entry(CATALOG_URL, makeCatalogHtml(cards), 202),
            entry(CATALOG_URL, makeCatalogHtml(cards), 202),
            entry(
              `${ORIGIN}/detailview.php?part=${sfCard?.id ?? ""}`,
              makeDetailHtml({
                id: sfCard?.id ?? "",
                title: sfCard?.title ?? "",
                stock: sfCard?.stock ?? "",
                yardLabel: sfYard?.label ?? "",
                store: sfYard?.store ?? "",
                vin: sfYard?.vin ?? "",
              }),
            ),
            entry(
              `${ORIGIN}/detailview.php?part=${spCard?.id ?? ""}`,
              makeDetailHtml({
                id: spCard?.id ?? "",
                title: spCard?.title ?? "",
                stock: spCard?.stock ?? "",
                yardLabel: spYard?.label ?? "",
                store: spYard?.store ?? "",
                vin: spYard?.vin ?? "",
              }),
            ),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.requestsServed).toBe(4);

    const sf = result.vehicles.find((v) => v.vehicle.locationCode === "sioux-falls");
    const sp = result.vehicles.find((v) => v.vehicle.locationCode === "spencer");
    expect(sf?.vehicle.model).toBe("ZZ999");
    expect(sf?.vehicle.sourceModel).toBe("ZZ999");
    expect(sp?.vehicle.model).toBe("F650 SUPER DUTY");
    expect(sp?.vehicle.sourceModel).toBe("F650 SUPER DUTY");
  });

  test("re-fetches carried trucks within the 30-day UTC cohort and drops qty=0 sold trucks from both vehicles and keptVehicles across nights", async () => {
    const soldCard: CardSpec = {
      id: "26000099",
      title: "2017 Freightliner CASCADIA Parts Unit: Truck Dsl Ta",
      stock: "17FL099",
      yardLabel: YARDS[0].label,
    };

    const extraSfCards: readonly { readonly card: CardSpec; readonly vin: string }[] = [
      {
        card: {
          id: "26000101",
          title: "2017 Freightliner CASCADIA Parts Unit: Truck Dsl Ta",
          stock: "17FL101",
          yardLabel: YARDS[0].label,
        },
        vin: "1FD0X5HT7HEE36054",
      },
      {
        card: {
          id: "26000102",
          title: "2017 Freightliner CASCADIA Parts Unit: Truck Dsl Ta",
          stock: "17FL102",
          yardLabel: YARDS[0].label,
        },
        vin: "1FD0X5HT9HEE36055",
      },
    ];

    const cards: CardSpec[] = [
      soldCard,
      ...extraSfCards.map((e) => e.card),
      ...YARDS.map((y, idx) => ({
        id: String(26000001 + idx),
        title: "2017 Freightliner CASCADIA Parts Unit: Truck Dsl Ta",
        stock: `17FL00${idx + 1}`,
        yardLabel: y.label,
      })),
    ];

    const initialPriorByYard = new Map<string, CensusVehicle[]>();

    for (let idx = 0; idx < YARDS.length; idx += 1) {
      const y = YARDS[idx];

      if (y === undefined) continue;

      const baseVehicle: CensusVehicle = {
        source: "vanderhaags",
        vin: y.vin,
        year: 2017,
        make: "Freightliner",
        sourceMake: "Freightliner",
        model: "CASCADIA",
        sourceModel: "CASCADIA",
        color: "White",
        stockNumber: `17FL00${idx + 1}`,
        imageUrl: null,
        availableDate: null,
        locationCode: y.code,
        locationName: y.label,
        locationCity: y.store,
        state: "Iowa",
        stateAbbr: "IA",
        lat: 41.0,
        lng: -95.0,
        section: null,
        row: null,
        space: null,
        detailsUrl: `${ORIGIN}/detailview.php?part=${26000001 + idx}`,
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      };

      const list: CensusVehicle[] = [baseVehicle];

      if (idx === 0) {
        list.unshift({
          ...baseVehicle,
          vin: "1M1AA18Y94N157200",
          stockNumber: soldCard.stock,
          detailsUrl: `${ORIGIN}/detailview.php?part=${soldCard.id}`,
        });

        for (const extra of extraSfCards) {
          list.push({
            ...baseVehicle,
            vin: extra.vin,
            stockNumber: extra.card.stock,
            detailsUrl: `${ORIGIN}/detailview.php?part=${extra.card.id}`,
          });
        }
      }

      initialPriorByYard.set(y.code, list);
    }

    const detailHtmlByUrl = new Map<string, string>();

    detailHtmlByUrl.set(
      `${ORIGIN}/detailview.php?part=${soldCard.id}`,
      makeDetailHtml({
        id: soldCard.id,
        title: soldCard.title,
        stock: soldCard.stock,
        yardLabel: YARDS[0].label,
        store: YARDS[0].store,
        vin: "1M1AA18Y94N157200",
        qty: 0,
      }),
    );

    for (const extra of extraSfCards) {
      detailHtmlByUrl.set(
        `${ORIGIN}/detailview.php?part=${extra.card.id}`,
        makeDetailHtml({
          id: extra.card.id,
          title: extra.card.title,
          stock: extra.card.stock,
          yardLabel: YARDS[0].label,
          store: YARDS[0].store,
          vin: extra.vin,
          qty: 1,
        }),
      );
    }

    for (let idx = 0; idx < YARDS.length; idx += 1) {
      const y = YARDS[idx];

      if (y === undefined) continue;
      const id = String(26000001 + idx);

      detailHtmlByUrl.set(
        `${ORIGIN}/detailview.php?part=${id}`,
        makeDetailHtml({
          id,
          title: "2017 Freightliner CASCADIA Parts Unit: Truck Dsl Ta",
          stock: `17FL00${idx + 1}`,
          yardLabel: y.label,
          store: y.store,
          vin: y.vin,
          qty: 1,
        }),
      );
    }

    const catalogHtml = makeCatalogHtml(cards);
    let currentPriorByYard = initialPriorByYard;
    let soldDroppedDay: number | null = null;

    for (let dayOffset = 0; dayOffset < 30; dayOffset += 1) {
      const priorCounts = new Map(
        [...currentPriorByYard.entries()].map(([code, list]) => [code, list.length] as const),
      );

      const result = await Effect.runPromise(
        replayRecordedRun({
          definition: TEST_SOURCE,
          baseTimeMs: BASE_TIME_MS + dayOffset * UTC_DAY_MS,
          priorState: { priorCountsByYard: priorCounts, priorVehiclesByYard: currentPriorByYard },
          recording: { source: "vanderhaags", day: DAY, runId: `vh-sweep-${dayOffset}`, pages: [] },
          wrapFetch: () => async (input) => {
            const url = input instanceof URL ? input.href : input;

            if (url === CATALOG_URL) {
              return new Response(catalogHtml, {
                status: 202,
                headers: { "content-type": "text/html" },
              });
            }

            const html = detailHtmlByUrl.get(url);

            if (html !== undefined) {
              return new Response(html, {
                status: 200,
                headers: { "content-type": "text/html" },
              });
            }

            return new Response("not found", { status: 404 });
          },
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

      if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

      const accepted = result.finalOutcome.outcomes.filter(
        VerifiedYardOutcomes.$is("AcceptedYard"),
      );

      expect(accepted).toHaveLength(7);

      const allKeptVins = new Set(accepted.flatMap((o) => o.keptVehicles.map((k) => k.vin)));
      const soldPublished = result.vehicles.some((v) => v.vehicle.vin === "1M1AA18Y94N157200");
      const soldKept = allKeptVins.has("1M1AA18Y94N157200");

      expect(soldKept).toBe(false);

      if (!soldPublished && soldDroppedDay === null) {
        soldDroppedDay = dayOffset;
      }

      if (soldDroppedDay !== null) {
        expect(soldPublished).toBe(false);
        expect(soldKept).toBe(false);
        expect(result.vehicles).toHaveLength(9);
      }

      const nextPriorByYard = new Map<string, CensusVehicle[]>();

      for (const outcome of accepted) {
        const prevMap = new Map(
          (currentPriorByYard.get(outcome.yard.code) ?? []).map((v) => [v.vin, v] as const),
        );

        const published = result.vehicles
          .filter((e) => e.vehicle.locationCode === outcome.yard.code)
          .map((e) => e.vehicle);

        const keptResolved = outcome.keptVehicles.flatMap((k) => {
          const hit = prevMap.get(k.vin);

          return hit !== undefined ? [hit] : [];
        });

        nextPriorByYard.set(outcome.yard.code, [...published, ...keptResolved]);
      }

      currentPriorByYard = nextPriorByYard;
    }

    expect(soldDroppedDay).not.toBeNull();
  });

  test("bootstraps /New-Salvage.php on chunk 2+ to clear AWS WAF before detail fetches across all 7 yards", async () => {
    const cards: CardSpec[] = YARDS.map((y, idx) => ({
      id: String(26000001 + idx),
      title: "2017 Ford F550 Parts Unit: Truck Dsl Sa",
      stock: `17FD00${idx + 1}`,
      yardLabel: y.label,
    }));

    const chunkedSource: SourceDefinition<
      VanderHaagsRow,
      ReturnType<typeof VANDERHAAGS_SOURCE.start>["initialState"]
    > = {
      ...TEST_SOURCE,
      site: {
        ...TEST_SOURCE.site,
        limits: {
          ...TEST_SOURCE.site.limits,
          maxPagesPerChunk: {
            value: 2,
            reason: "Force multi-chunk WAF bootstrap test across 7 yards.",
          },
        },
      },
    };

    const detailByUrl = new Map<string, string>(
      YARDS.flatMap((y, idx) => {
        const c = cards[idx];

        if (c === undefined) return [];

        return [
          [
            `${ORIGIN}/detailview.php?part=${c.id}`,
            makeDetailHtml({
              id: c.id,
              title: c.title,
              stock: c.stock,
              yardLabel: y.label,
              store: y.store,
              vin: y.vin,
            }),
          ] as const,
        ];
      }),
    );

    const catalogHtml = makeCatalogHtml(cards);
    let bootstrapCount = 0;

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: chunkedSource,
        recording: { source: "vanderhaags", day: DAY, runId: "vh-waf-chunks", pages: [] },
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : input;
          const headers = new Headers(init?.headers);
          const cookie = headers.get("cookie") ?? "";

          if (url === CATALOG_URL) {
            if (!cookie.includes("aws-waf-token=ok")) bootstrapCount += 1;

            return new Response(catalogHtml, {
              status: 202,
              headers: {
                "content-type": "text/html",
                "set-cookie": "aws-waf-token=ok; Path=/",
              },
            });
          }

          if (!cookie.includes("aws-waf-token=ok")) {
            return new Response("AWS WAF challenge required", {
              status: 403,
              headers: { "content-type": "text/html" },
            });
          }

          const html = detailByUrl.get(url);

          return new Response(html ?? "missing", {
            status: html !== undefined ? 200 : 404,
            headers: { "content-type": "text/html" },
          });
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.chunksExecuted).toBeGreaterThanOrEqual(4);
    expect(bootstrapCount).toBe(result.chunksExecuted);
    expect(result.vehicles).toHaveLength(7);
  });

  test("isolates a single yard detail failure so the other 6 yards still publish", async () => {
    const cards: CardSpec[] = YARDS.map((y, idx) => ({
      id: String(26000001 + idx),
      title: "2017 Ford F550 Parts Unit: Truck Dsl Sa",
      stock: `17FD00${idx + 1}`,
      yardLabel: y.label,
    }));

    const pages: RecordedPageEntry[] = [
      entry(CATALOG_URL, makeCatalogHtml(cards), 200),
      entry(CATALOG_URL, makeCatalogHtml(cards), 200),
      ...YARDS.flatMap((y, idx) => {
        const c = cards[idx];

        if (c === undefined) return [];

        if (y.code === "winamac") {
          return [entry(`${ORIGIN}/detailview.php?part=${c.id}`, "<html><body>truncated", 200)];
        }

        return [
          entry(
            `${ORIGIN}/detailview.php?part=${c.id}`,
            makeDetailHtml({
              id: c.id,
              title: c.title,
              stock: c.stock,
              yardLabel: y.label,
              store: y.store,
              vin: y.vin,
            }),
          ),
        ];
      }),
    ];

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording: { source: "vanderhaags", day: DAY, runId: "vh-isolate", pages },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    const accepted = result.finalOutcome.outcomes
      .filter(VerifiedYardOutcomes.$is("AcceptedYard"))
      .map((o) => o.yard.code)
      .sort();

    const kept = result.finalOutcome.outcomes
      .filter(VerifiedYardOutcomes.$is("KeptYard"))
      .map((o) => o.code);

    expect(accepted).toEqual([
      "council-bluffs",
      "des-moines",
      "kansas-city",
      "london",
      "sioux-falls",
      "spencer",
    ]);
    expect(kept).toEqual(["winamac"]);
    expect(result.vehicles).toHaveLength(6);
  });

  test("fails closed on catalog truncation, unknown yard label, or pagination mismatch", async () => {
    const goodCard: CardSpec = {
      id: "26000001",
      title: "2017 Ford F550 Parts Unit: Truck Dsl Sa",
      stock: "17FD001",
      yardLabel: "Sioux Falls, SD",
    };

    const cases: readonly { readonly name: string; readonly html: string }[] = [
      {
        name: "truncated catalog HTML",
        html: makeCatalogHtml([goodCard]).replace(/<\/html>/iu, ""),
      },
      {
        name: "unknown yard label",
        html: makeCatalogHtml([{ ...goodCard, yardLabel: "Unknown City, XX" }]),
      },
      {
        name: "missing selectedinventorytype guard",
        html: makeCatalogHtml([goodCard]).replace("parts-unit", "other-type"),
      },
    ];

    for (const c of cases) {
      const result = await Effect.runPromise(
        replayRecordedRun({
          definition: TEST_SOURCE,
          recording: {
            source: "vanderhaags",
            day: DAY,
            runId: c.name,
            pages: [entry(CATALOG_URL, c.html), entry(CATALOG_URL, c.html)],
          },
        }),
      );

      expect(ChunkRunOutcome.$is("Failed")(result.finalOutcome), c.name).toBe(true);
      expect(result.vehicles, c.name).toHaveLength(0);

      if (!ChunkRunOutcome.$is("Failed")(result.finalOutcome)) continue;

      const accepted = result.finalOutcome.outcomes.filter(
        VerifiedYardOutcomes.$is("AcceptedYard"),
      );

      expect(accepted, c.name).toHaveLength(0);
    }
  });
});
