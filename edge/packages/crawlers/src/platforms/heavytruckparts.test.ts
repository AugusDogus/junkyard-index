import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { documentedOverride, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import type { EngineCursorEnvelope } from "../engine/progress.ts";
import { createHttpTransportAdapter } from "../engine/transport.ts";
import {
  createInMemoryPartStore,
  replayRecordedRun,
  type RecordedPageEntry,
  type RecordedRun,
} from "../testing/replay.ts";
import { DUTCHERS_SOURCE } from "../sources/dutchers.ts";
import { HEAVYTRUCKPARTS_SOURCE } from "../sources/heavytruckparts.ts";
import {
  HTP_ORIGIN,
  createHeavyTruckPartsSource,
  htpListingUrl,
  htpSliceUrl,
  htpStoreTolerance,
  htpStoreUrl,
  isHtpChallengeHtml,
  type HtpSliceQuery,
  type HtpSupplierConfig,
} from "./heavytruckparts.ts";

const DAY: IngestionDay = "2026-12-29";
const REF = { supplier: "9999999", store: "1" } as const;

function makeTestSupplier(overrides?: Partial<HtpSupplierConfig>): HtpSupplierConfig {
  return {
    code: "testyard",
    label: "Test HTP",
    supplier: REF.supplier,
    store: REF.store,
    itemCategory: "Complete-Vehicle",
    title: "Complete Vehicle",
    location: "Sold by: Test Truck Parts Location: TESTVILLE KY",
    attributes: "marketplace",
    maxStoreCount: 2_000,
    requireVinCheckDigit: true,
    maxYearMode: "2100",
    storeClaims: ["Test Truck Parts", "100 Main St", "TESTVILLE, KY 40001"],
    yard: {
      name: "Test Truck Parts",
      operator: "Test Truck Parts",
      address: "100 Main St",
      city: "Testville",
      state: "KY",
      postalCode: "40001",
      phone: "+18005551234",
      email: null,
      lat: 38.0,
      lng: -85.0,
      websiteUrl: htpStoreUrl(REF),
      minimum: 1,
    },
    ...overrides,
  };
}

function makeValidVin(seq: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix8 = "1FUJGLDR";
  const suffix8 = `HL${String(100000 + seq).slice(-6)}`;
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

interface CardInput {
  readonly id: string;
  readonly year: string;
  readonly make: string;
  readonly makeSlug?: string | undefined;
  readonly model: string;
  readonly vin: string;
  readonly price?: string | undefined;
  readonly description?: string | undefined;
}

function renderCard(c: CardInput, supplier: HtpSupplierConfig = makeTestSupplier()): string {
  const makeSlug = c.makeSlug ?? c.make.replace(/\s+/gu, "-");
  const modelSlug = c.model.replace(/\s+/gu, "-");
  const path = `/item/${makeSlug}/${modelSlug}/${supplier.itemCategory}/${supplier.supplier}/${supplier.store}/${c.id}`;

  return [
    '<div class="product">',
    `  <a href="${path}"><img src="https://webp.heavytruckparts.net/image/${makeSlug}_${modelSlug}_${supplier.itemCategory}_${supplier.supplier}_${supplier.store}_${c.id}_1.webp" /></a>`,
    `  <h3><a href="${path}">${c.year} ${c.make} ${c.model} ${supplier.title}</a></h3>`,
    `  <a href="${path}?inquiry=true">Request Info</a>`,
    `  <button onclick="create_estimate(${supplier.supplier}, ${c.id}, ${supplier.store}, 9000, '${c.make}', '${c.model}', 'empty')">Est</button>`,
    `  <span class="prod-attrib">VIN #: ${c.vin}</span>`,
    `  <p class="product-price">${c.price ?? "Please Call"}</p>`,
    `  <p class="location">${supplier.location}</p>`,
    `  <p>${c.description ?? "SALVAGE PARTS UNIT"}</p>`,
    "</div>",
  ].join("");
}

function renderStoreHtml(total: number, supplier: HtpSupplierConfig = makeTestSupplier()): string {
  const href = htpListingUrl(supplier, 1);

  return [
    "<!doctype html><html><body>",
    `<p>${supplier.storeClaims.join(" | ")}</p>`,
    `<a href="${href}">Complete Vehicle - ${total}</a>`,
    "</body></html>",
  ].join("");
}

function renderSearchHtml(
  cards: readonly string[],
  nav?: { readonly nextUrl?: string | undefined; readonly lastUrl?: string | undefined },
): string {
  const body =
    cards.length > 0
      ? cards.join("\n")
      : '<span class="bigtitle">Sorry, no matches were found for: .</span>';

  const links = [
    nav?.nextUrl !== undefined ? `<a href="${nav.nextUrl}">Next</a>` : "",
    nav?.lastUrl !== undefined ? `<a href="${nav.lastUrl}">Last</a>` : "",
  ].join("");

  return `<!doctype html><html><body><div class="search_result_div">${links}${body}${links}</div></body></html>`;
}

function recPage(url: string, bodyText: string, status = 200): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "heavytruckparts",
      day: DAY,
      runId: "htp-platform-test",
      request: { method: "GET", url },
      response: {
        status,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText,
  };
}

describe("HeavyTruckParts platform", () => {
  test("detects <= 16 KiB Client Challenge interstitials, defers boundedly, and holds yard as transport-blocked on exhaustion", async () => {
    const challengeHtml =
      "<html><head><title>Client Challenge</title></head><body>Please enable JavaScript.</body></html>";

    expect(isHtpChallengeHtml(challengeHtml)).toBe(true);
    expect(isHtpChallengeHtml(`${challengeHtml}${"x".repeat(20_000)}`)).toBe(false);

    const source = createHeavyTruckPartsSource({
      source: "heavytruckparts",
      suppliers: [makeTestSupplier()],
    });

    const recording: RecordedRun = {
      source: "heavytruckparts",
      day: DAY,
      runId: "htp-challenge",
      pages: Array.from({ length: 12 }, () => recPage(htpStoreUrl(REF), challengeHtml)),
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: source, recording, maxTransientAdvances: 20 }),
    );

    expect(res.deferCount).toBe(8);
    expect(res.retryLaterCount).toBe(3);
    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(res.finalOutcome)) return;

    const outcome = res.finalOutcome.outcomes?.[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

    if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
      expect(outcome.reason).toBe("transport-blocked");
    }
  });

  test("holds yard as owner-or-config-changed when store claims disappear", async () => {
    const source = createHeavyTruckPartsSource({
      source: "heavytruckparts",
      suppliers: [makeTestSupplier()],
    });

    const wrongStore = `<!doctype html><html><body><p>Other Dealer</p><a href="${htpListingUrl(REF, 1)}">Complete Vehicle - 2</a></body></html>`;

    const recording: RecordedRun = {
      source: "heavytruckparts",
      day: DAY,
      runId: "htp-owner-mismatch",
      pages: [recPage(htpStoreUrl(REF), wrongStore)],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: source, recording }));
    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(res.finalOutcome)) return;

    const outcome = res.finalOutcome.outcomes?.[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

    if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
      expect(outcome.reason).toBe("owner-or-config-changed");
    }
  });

  test("recovers items skipped by unstable unsorted offset pagination via year, make, and two-year probe slices", async () => {
    const supplier = makeTestSupplier();

    const source = createHeavyTruckPartsSource({
      source: "heavytruckparts",
      suppliers: [supplier],
    });

    // 26 distinct items in 2016: 25 Freightliner + 1 Kenworth.
    // Unsorted listing page 1 has 1..25 (Freightliner), page 2 repeats item 1 instead of showing item 26 (Kenworth)!
    // Year slice 2016-2016 page 1 has 1..25, page 2 ALSO repeats item 1 (26 rows, only 25 distinct seen).
    // Make slice Freightliner has 25 items (page 1 full + empty page 2).
    // Check sees 25 < 26, triggers 2-year probe windows 2015-2016 and 2016-2017; probe 2015-2016 surfaces item 26!
    const items: CardInput[] = [];

    for (let i = 1; i <= 25; i += 1) {
      items.push({
        id: String(100 + i),
        year: "2016",
        make: "Freightliner",
        model: "Cascadia",
        vin: makeValidVin(i),
      });
    }

    const hiddenItem: CardInput = {
      id: "200",
      year: "2016",
      make: "Kenworth",
      model: "T680",
      vin: makeValidVin(26),
    };

    const qAll1: HtpSliceQuery = { start: 1000, end: 2015, make: null };
    const q2016: HtpSliceQuery = { start: 2016, end: 2016, make: null };
    const q2016Fl: HtpSliceQuery = { start: 2016, end: 2016, make: "Freightliner" };
    const qProbePrev: HtpSliceQuery = { start: 2015, end: 2016, make: null };
    const qProbeNext: HtpSliceQuery = { start: 2016, end: 2017, make: null };
    const qTail: HtpSliceQuery = { start: 2017, end: 9999, make: null };

    const first25 = items.map((c) => renderCard(c, supplier));
    const firstCard = first25[0];
    const lastCard = first25[24];

    if (firstCard === undefined || lastCard === undefined) {
      throw new Error("Expected 25 generated cards.");
    }

    const repeatedFirst = [firstCard];

    const recording: RecordedRun = {
      source: "heavytruckparts",
      day: DAY,
      runId: "htp-probe-recovery",
      pages: [
        recPage(htpStoreUrl(REF), renderStoreHtml(26, supplier)),
        recPage(
          htpListingUrl(REF, 1),
          renderSearchHtml(first25, {
            nextUrl: htpListingUrl(REF, 2),
            lastUrl: htpListingUrl(REF, 2),
          }),
        ),
        recPage(htpListingUrl(REF, 2), renderSearchHtml(repeatedFirst)),
        recPage(htpSliceUrl(REF, qAll1, 1), renderSearchHtml([])),
        recPage(
          htpSliceUrl(REF, q2016, 1),
          renderSearchHtml(first25, {
            nextUrl: htpSliceUrl(REF, q2016, 2),
            lastUrl: htpSliceUrl(REF, q2016, 2),
          }),
        ),
        recPage(htpSliceUrl(REF, q2016, 2), renderSearchHtml(repeatedFirst)),
        recPage(
          htpSliceUrl(REF, q2016Fl, 1),
          renderSearchHtml(first25, {
            nextUrl: htpSliceUrl(REF, q2016Fl, 2),
          }),
        ),
        recPage(htpSliceUrl(REF, q2016Fl, 2), renderSearchHtml([])),
        recPage(
          htpSliceUrl(REF, qProbePrev, 1),
          renderSearchHtml([renderCard(hiddenItem, supplier), ...first25.slice(0, 24)], {
            nextUrl: htpSliceUrl(REF, qProbePrev, 2),
          }),
        ),
        recPage(htpSliceUrl(REF, qProbePrev, 2), renderSearchHtml([lastCard])),
        recPage(
          htpSliceUrl(REF, qProbeNext, 1),
          renderSearchHtml(first25, {
            nextUrl: htpSliceUrl(REF, qProbeNext, 2),
          }),
        ),
        recPage(
          htpSliceUrl(REF, qProbeNext, 2),
          renderSearchHtml([renderCard(hiddenItem, supplier)]),
        ),
        recPage(htpSliceUrl(REF, qTail, 1), renderSearchHtml([])),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: source, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const outcome = res.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    expect(res.vehicles).toHaveLength(26);
    expect(res.vehicles.some((v) => v.vehicle.make === "Kenworth")).toBe(true);
    expect(res.cursorExceededSoftLimit).toBe(false);
  });

  test("fails closed when listing differs from store counter beyond storeTolerance", async () => {
    expect(htpStoreTolerance(100)).toBe(5);
    expect(htpStoreTolerance(500)).toBe(10);

    const supplier = makeTestSupplier();

    const source = createHeavyTruckPartsSource({
      source: "heavytruckparts",
      suppliers: [supplier],
    });

    const card: CardInput = {
      id: "101",
      year: "2018",
      make: "Freightliner",
      model: "Cascadia",
      vin: makeValidVin(1),
    };

    const recording: RecordedRun = {
      source: "heavytruckparts",
      day: DAY,
      runId: "htp-store-mismatch",
      pages: [
        // Store claims 20, listing only returns 1 (delta 19 > tolerance 5).
        recPage(htpStoreUrl(REF), renderStoreHtml(20, supplier)),
        recPage(htpListingUrl(REF, 1), renderSearchHtml([renderCard(card, supplier)])),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: source, recording }));
    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(res.finalOutcome)) return;

    const outcome = res.finalOutcome.outcomes?.[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);
    expect(res.vehicles).toHaveLength(0);
  });

  test("isolates per-yard failures without blocking sibling yards", async () => {
    const s1 = makeTestSupplier({ code: "broken", supplier: "1111111" });

    const s2 = makeTestSupplier({
      code: "healthy",
      supplier: "2222222",
      location: "Sold by: Healthy Truck Parts Location: GOOD KY",
      storeClaims: ["Healthy Truck Parts", "200 Oak St", "GOOD, KY 40002"],
    });

    const source = createHeavyTruckPartsSource({
      source: "heavytruckparts",
      suppliers: [s1, s2],
    });

    const card: CardInput = {
      id: "501",
      year: "2019",
      make: "Volvo",
      model: "VNL",
      vin: makeValidVin(99),
    };

    const challengeHtml =
      "<html><head><title>Client Challenge</title></head><body>JS</body></html>";

    const recording: RecordedRun = {
      source: "heavytruckparts",
      day: DAY,
      runId: "htp-isolation",
      pages: [
        recPage(htpStoreUrl(s1), challengeHtml),
        recPage(htpStoreUrl(s1), challengeHtml),
        recPage(htpStoreUrl(s1), challengeHtml),
        recPage(htpStoreUrl(s2), renderStoreHtml(1, s2)),
        recPage(htpListingUrl(s2, 1), renderSearchHtml([renderCard(card, s2)])),
        recPage(
          htpSliceUrl(s2, { start: 1000, end: 9999, make: null }, 1),
          renderSearchHtml([renderCard(card, s2)]),
        ),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: source, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    expect(res.finalOutcome.outcomes).toHaveLength(2);
    const brokenOutcome = res.finalOutcome.outcomes[0];
    const healthyOutcome = res.finalOutcome.outcomes[1];

    expect(brokenOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(brokenOutcome)).toBe(
      true,
    );
    expect(
      healthyOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(healthyOutcome),
    ).toBe(true);
    expect(res.vehicles).toHaveLength(1);
    expect(res.vehicles[0]?.vehicle.locationCode).toBe("healthy");
    expect(HTP_ORIGIN).toBe("https://www.heavytruckparts.net");
  });

  test("defers and resumes on a single HTTP 503 or 500 on West Side page 11 and publishes all 5 HTP yards", async () => {
    for (const transientStatus of [503, 500] as const) {
      const suppliers: readonly {
        readonly code: string;
        readonly supplier: string;
        readonly itemCategory: string;
        readonly title: string;
        readonly location: string;
        readonly claims: readonly string[];
        readonly count: number;
      }[] = [
        {
          code: "rydemore",
          supplier: "4594927",
          itemCategory: "Complete-Vehicle",
          title: "Complete Vehicle",
          location: "Sold by: Rydemore Heavy Duty Truck Parts Inc Location: FITCHBURG MA",
          claims: [
            "Rydemore Heavy Duty Truck Parts Inc",
            "88 BENSON STREET",
            "FITCHBURG, MA 01420",
          ],
          count: 2,
        },
        {
          code: "westside",
          supplier: "7641244",
          itemCategory: "Complete-Vehicle",
          title: "Complete Vehicle",
          location: "Sold by: West Side Truck Parts Location: OWENSBORO KY",
          claims: ["West Side Truck Parts", "1120 Crabtree ave.", "OWENSBORO, KY 42301"],
          count: 260,
        },
        {
          code: "allcounty",
          supplier: "7712369",
          itemCategory: "Complete-Vehicle",
          title: "Complete Vehicle",
          location: "Sold by: All County Truck Parts Location: Chattanooga TN",
          claims: ["All County Truck Parts", "1073 Hooker Rd", "Chattanooga, TN 37407"],
          count: 13,
        },
        {
          code: "crest",
          supplier: "2251343",
          itemCategory: "Complete-Vehicle",
          title: "Complete Vehicle",
          location: "Sold by: crest truck parts Location: CARTERSVILLE GA",
          claims: ["crest truck parts", "640 Joe Frank Harris Parkway", "CARTERSVILLE, GA 30120"],
          count: 72,
        },
        {
          code: "american",
          supplier: "3857491",
          itemCategory: "Vehicle-For-Sale",
          title: "Vehicle For Sale",
          location: "Sold by: American Truck Salvage Location: Phoenix AZ",
          claims: ["American Truck Salvage", "2850 West Broadway Road", "Phoenix, AZ 85041"],
          count: 1,
        },
      ];

      let vinSeq = 1;
      const cardsBySupplier = new Map<string, { readonly card: string; readonly year: number }[]>();

      for (const s of suppliers) {
        const cfg = makeTestSupplier({
          code: s.code,
          supplier: s.supplier,
          store: "1",
          itemCategory: s.itemCategory,
          title: s.title,
          location: s.location,
          storeClaims: s.claims,
        });

        const list: { readonly card: string; readonly year: number }[] = [];

        for (let i = 0; i < s.count; i += 1) {
          // Spread across distinct years so each seeded year slice stays <= 20 items (1 page per slice).
          const year = 1995 + Math.floor(i / 10);

          const card = renderCard(
            {
              id: String(10000 + vinSeq),
              year: String(year),
              make: "Freightliner",
              model: "Cascadia",
              vin: makeValidVin(vinSeq),
              description: "SALVAGE PARTS TRUCK",
            },
            cfg,
          );

          list.push({ card, year });
          vinSeq += 1;
        }

        cardsBySupplier.set(s.supplier, list);
      }

      const westsidePage11Url = htpListingUrl({ supplier: "7641244", store: "1" }, 11);
      let westsidePage11Hits = 0;
      let westsidePage1Hits = 0;

      const fetchImpl = async (input: string | URL) => {
        const url = input instanceof URL ? input.href : input;
        const parsed = new URL(url);
        const supId = parsed.searchParams.get("fltpc") ?? "";
        const sup = suppliers.find((s) => s.supplier === supId);

        if (sup === undefined) return new Response("Not found", { status: 404 });

        const list = cardsBySupplier.get(supId) ?? [];

        if (parsed.pathname === "/search.php") {
          const cfg = makeTestSupplier({
            code: sup.code,
            supplier: sup.supplier,
            store: "1",
            storeClaims: sup.claims,
          });

          return new Response(renderStoreHtml(list.length, cfg), {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }

        if (url === westsidePage11Url) {
          westsidePage11Hits += 1;

          if (westsidePage11Hits === 1) {
            return new Response("Upstream error", {
              status: transientStatus,
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
        }

        if (url === htpListingUrl({ supplier: "7641244", store: "1" }, 1)) {
          westsidePage1Hits += 1;
        }

        const page = Number(parsed.searchParams.get("page") ?? "1");
        const yStart = parsed.searchParams.get("year_start");
        const yEnd = parsed.searchParams.get("year_end");

        const filtered =
          yStart !== null && yEnd !== null
            ? list.filter((e) => e.year >= Number(yStart) && e.year <= Number(yEnd))
            : list;

        const slice = filtered.slice((page - 1) * 25, page * 25).map((e) => e.card);
        const totalPages = Math.max(1, Math.ceil(filtered.length / 25));
        const hasNext = page < totalPages || (page === totalPages && slice.length === 25);

        const urlFor = (p: number) =>
          yStart !== null && yEnd !== null
            ? htpSliceUrl(
                { supplier: sup.supplier, store: "1" },
                { start: Number(yStart), end: Number(yEnd), make: null },
                p,
              )
            : htpListingUrl({ supplier: sup.supplier, store: "1" }, p);

        const html = renderSearchHtml(slice, {
          nextUrl: hasNext ? urlFor(page + 1) : undefined,
          lastUrl: hasNext && page !== totalPages ? urlFor(totalPages) : undefined,
        });

        return new Response(html, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      };

      const store = createInMemoryPartStore();
      const http = createHttpTransportAdapter(fetchImpl);
      let cursor: EngineCursorEnvelope | null = null;
      let clockMs = Date.parse(`${DAY}T06:00:00.000Z`);
      let deferCount = 0;
      let finalOut: ChunkRunOutcome | null = null;

      for (let i = 0; i < 40; i += 1) {
        const out: ChunkRunOutcome = await Effect.runPromise(
          runEngineChunk({
            definition: HEAVYTRUCKPARTS_SOURCE,
            day: DAY,
            runId: `htp-westside-${transientStatus}`,
            cursor,
            partStore: store,
            transports: { adapters: new Map([["http", http]]) },
            now: () => clockMs,
            sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
          }),
        );

        if (ChunkRunOutcome.$is("Continue")(out)) {
          cursor = out.cursor;
          continue;
        }

        if (ChunkRunOutcome.$is("Defer")(out)) {
          deferCount += 1;
          clockMs += out.deferMs;
          cursor = out.cursor;
          continue;
        }

        finalOut = out;
        break;
      }

      expect(deferCount).toBe(1);
      expect(westsidePage11Hits).toBe(2);
      expect(westsidePage1Hits).toBe(1);
      expect(finalOut !== null && ChunkRunOutcome.$is("Complete")(finalOut)).toBe(true);

      if (finalOut !== null && ChunkRunOutcome.$is("Complete")(finalOut)) {
        expect(finalOut.outcomes).toHaveLength(5);

        for (const outcome of finalOut.outcomes) {
          expect(VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
        }
      }
    }
  });

  test("retries cleanly on a one-off HTTP 200 Client Challenge on Dutchers and recovers", async () => {
    const dutchersRef = { supplier: "3987345", store: "1" } as const;
    const scopeUrl = "https://dutchersinc.com/fresh-heavy-duty-parts-vehicles/";

    const scopeHtml = [
      "<!doctype html><html><body>",
      "<h1>Fresh Heavy Duty vehicles purchased for Parts. Contact us with your needs or wants</h1>",
      "<p>Dutcher's Inc. Automotive & Heavy Truck Parts</p>",
      "<p>4495 Cramer Road, Morrisville, NY 13408</p>",
      `<a href="${htpStoreUrl(dutchersRef)}">Search for Heavy Truck Parts</a>`,
      '<h2 data-title="FOR SALE. $95,000 2020 Freightliner M2 106 4X4, clean">Retail</h2>',
      '<h2 data-title="2024 Cat 306 with only 165 hours time for a rebuild runs and drives">Rebuild</h2>',
      "</body></html>",
    ].join("");

    const dutcherSupplier = makeTestSupplier({
      code: "morrisville-heavy",
      label: "Dutcher",
      supplier: dutchersRef.supplier,
      store: dutchersRef.store,
      attributes: "vin-only",
      location: "Sold by: Dutchers Inc Heavy Truck Div NY Location: MORRISVILLE NY",
      storeClaims: [
        "Dutchers Inc Heavy Truck Div NY",
        "4495 Cramer rd",
        "MORRISVILLE, NY 13408",
        "315-684-9212",
        "dedicated to our heavy truck parts division",
      ],
    });

    const cards: { readonly card: string; readonly year: number }[] = [];

    for (let i = 1; i <= 193; i += 1) {
      const year = 1995 + Math.floor((i - 1) / 10);

      cards.push({
        year,
        card: renderCard(
          {
            id: String(7000 + i),
            year: String(year),
            make: "Freightliner",
            model: "Cascadia",
            vin: makeValidVin(500 + i),
          },
          dutcherSupplier,
        ),
      });
    }

    const challengeHtml =
      "<html><head><title>Client Challenge</title></head><body>Please enable JavaScript.</body></html>";

    const page3Url = htpListingUrl(dutchersRef, 3);
    let page3Hits = 0;

    const fetchImpl = async (input: string | URL) => {
      const url = input instanceof URL ? input.href : input;

      if (url === scopeUrl) {
        return new Response(scopeHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      const parsed = new URL(url);

      if (parsed.pathname === "/search.php") {
        return new Response(renderStoreHtml(cards.length, dutcherSupplier), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      if (url === page3Url) {
        page3Hits += 1;

        if (page3Hits === 1) {
          return new Response(challengeHtml, {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
      }

      const page = Number(parsed.searchParams.get("page") ?? "1");
      const yStart = parsed.searchParams.get("year_start");
      const yEnd = parsed.searchParams.get("year_end");

      const filtered =
        yStart !== null && yEnd !== null
          ? cards.filter((e) => e.year >= Number(yStart) && e.year <= Number(yEnd))
          : cards;

      const slice = filtered.slice((page - 1) * 25, page * 25).map((e) => e.card);
      const totalPages = Math.max(1, Math.ceil(filtered.length / 25));
      const hasNext = page < totalPages || (page === totalPages && slice.length === 25);

      const urlFor = (p: number) =>
        yStart !== null && yEnd !== null
          ? htpSliceUrl(dutchersRef, { start: Number(yStart), end: Number(yEnd), make: null }, p)
          : htpListingUrl(dutchersRef, p);

      const html = renderSearchHtml(slice, {
        nextUrl: hasNext ? urlFor(page + 1) : undefined,
        lastUrl: hasNext && page !== totalPages ? urlFor(totalPages) : undefined,
      });

      return new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    };

    const store = createInMemoryPartStore();
    const http = createHttpTransportAdapter(fetchImpl);
    let cursor: EngineCursorEnvelope | null = null;
    let clockMs = Date.parse(`${DAY}T06:00:00.000Z`);
    let deferCount = 0;
    let finalOut: ChunkRunOutcome | null = null;

    for (let i = 0; i < 20; i += 1) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: DUTCHERS_SOURCE,
          day: DAY,
          runId: "dutchers-one-off-challenge",
          cursor,
          partStore: store,
          transports: { adapters: new Map([["http", http]]) },
          now: () => clockMs,
          sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
        }),
      );

      if (ChunkRunOutcome.$is("Continue")(out)) {
        cursor = out.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("Defer")(out)) {
        deferCount += 1;
        clockMs += out.deferMs;
        cursor = out.cursor;
        continue;
      }

      finalOut = out;
      break;
    }

    expect(deferCount).toBe(1);
    expect(page3Hits).toBe(2);
    expect(finalOut !== null && ChunkRunOutcome.$is("Complete")(finalOut)).toBe(true);

    if (finalOut !== null && ChunkRunOutcome.$is("Complete")(finalOut)) {
      const out = finalOut.outcomes[0];
      expect(out !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(out)).toBe(true);

      if (out !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(out)) {
        expect(out.observedCount).toBe(193);
      }
    }
  });

  test("emits an explicit warning when listing count differs from store count within tolerance", async () => {
    const supplier = makeTestSupplier();

    const source = createHeavyTruckPartsSource({
      source: "heavytruckparts",
      suppliers: [supplier],
    });

    const cards: CardInput[] = [
      { id: "301", year: "2018", make: "Freightliner", model: "Cascadia", vin: makeValidVin(301) },
      { id: "302", year: "2019", make: "Kenworth", model: "T680", vin: makeValidVin(302) },
    ];

    const rendered = cards.map((c) => renderCard(c, supplier));

    const recording: RecordedRun = {
      source: "heavytruckparts",
      day: DAY,
      runId: "htp-count-warning",
      pages: [
        // Store claims 3, listing holds 2 (delta 1 <= tolerance 5).
        recPage(htpStoreUrl(REF), renderStoreHtml(3, supplier)),
        recPage(htpListingUrl(REF, 1), renderSearchHtml(rendered)),
        recPage(
          htpSliceUrl(REF, { start: 1000, end: 9999, make: null }, 1),
          renderSearchHtml(rendered),
        ),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: source, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(2);
    expect(
      res.warnings.some(
        (w) =>
          w.includes("store page counts 3 items, but the listing holds 2") &&
          w.includes("accepted within the 5-item store count tolerance"),
      ),
    ).toBe(true);
  });

  test("treats a changed VIN on an already-seen item ID as retryable mid-crawl drift and recovers on retry", async () => {
    const supplier = makeTestSupplier();

    const source = createHeavyTruckPartsSource({
      source: "heavytruckparts",
      suppliers: [supplier],
    });

    const cardV1: CardInput = {
      id: "401",
      year: "2018",
      make: "Freightliner",
      model: "Cascadia",
      vin: makeValidVin(401),
    };

    const cardV2: CardInput = {
      id: "401",
      year: "2018",
      make: "Freightliner",
      model: "Cascadia",
      vin: makeValidVin(402),
    };

    const qAll: HtpSliceQuery = { start: 1000, end: 9999, make: null };

    const recording: RecordedRun = {
      source: "heavytruckparts",
      day: DAY,
      runId: "htp-vin-drift",
      pages: [
        // Attempt 1: listing sees item 401 with VIN 401, slice sees item 401 with VIN 402 -> census-drift!
        recPage(htpStoreUrl(REF), renderStoreHtml(1, supplier)),
        recPage(htpListingUrl(REF, 1), renderSearchHtml([renderCard(cardV1, supplier)])),
        recPage(htpSliceUrl(REF, qAll, 1), renderSearchHtml([renderCard(cardV2, supplier)])),
        // Attempt 2: consistent VIN 402 across listing and slice -> recovers cleanly!
        recPage(htpStoreUrl(REF), renderStoreHtml(1, supplier)),
        recPage(htpListingUrl(REF, 1), renderSearchHtml([renderCard(cardV2, supplier)])),
        recPage(htpSliceUrl(REF, qAll, 1), renderSearchHtml([renderCard(cardV2, supplier)])),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: source, recording }));
    expect(res.retryLaterCount).toBe(1);
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(1);
    expect(res.vehicles[0]?.vehicle.vin).toBe(cardV2.vin);
  });

  test("honors strict 4,000 ms end-to-start spacing on HTP after a 3s response and across chunk boundaries", async () => {
    const supplier = makeTestSupplier();

    const baseSource = createHeavyTruckPartsSource({
      source: "heavytruckparts",
      suppliers: [supplier],
    });

    const card: CardInput = {
      id: "601",
      year: "2020",
      make: "Volvo",
      model: "VNL",
      vin: makeValidVin(601),
    };

    const qAll: HtpSliceQuery = { start: 1000, end: 9999, make: null };

    for (const chunkSize of [1, 5] as const) {
      const chunkedSource = {
        ...baseSource,
        site: {
          ...baseSource.site,
          limits: {
            ...baseSource.site.limits,
            maxPagesPerChunk: documentedOverride(
              chunkSize,
              "Verify 4s end-to-start spacing across chunk boundaries.",
            ),
          },
        },
      };

      const startTimes: number[] = [];
      const finishTimes: number[] = [];
      let clockMs = Date.parse(`${DAY}T06:00:00.000Z`);

      const http = createHttpTransportAdapter(async (input) => {
        const url = input instanceof URL ? input.href : input;
        startTimes.push(clockMs);
        clockMs += 3_000;
        finishTimes.push(clockMs);

        const body =
          url === htpStoreUrl(REF)
            ? renderStoreHtml(1, supplier)
            : url === htpListingUrl(REF, 1) || url === htpSliceUrl(REF, qAll, 1)
              ? renderSearchHtml([renderCard(card, supplier)])
              : "";

        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      });

      const store = createInMemoryPartStore();
      let cursor: EngineCursorEnvelope | null = null;
      let chunks = 0;

      for (;;) {
        const out: ChunkRunOutcome = await Effect.runPromise(
          runEngineChunk({
            definition: chunkedSource,
            day: DAY,
            runId: `htp-spacing-${chunkSize}`,
            cursor,
            partStore: store,
            transports: { adapters: new Map([["http", http]]) },
            now: () => clockMs,
            sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
          }),
        );

        chunks += 1;

        if (ChunkRunOutcome.$is("Continue")(out)) {
          cursor = out.cursor;
          continue;
        }

        expect(ChunkRunOutcome.$is("Complete")(out)).toBe(true);
        break;
      }

      expect(chunks).toBe(chunkSize === 1 ? 3 : 1);
      expect(startTimes).toHaveLength(3);

      for (let i = 1; i < startTimes.length; i += 1) {
        const prevFinish = finishTimes[i - 1];
        const nextStart = startTimes[i];

        if (prevFinish !== undefined && nextStart !== undefined) {
          expect(nextStart - prevFinish).toBeGreaterThanOrEqual(4_000);
        }
      }
    }
  });

  test("defers and recovers on a single socket reset or HTTP 520 on West Side page 11 and publishes all 5 HTP yards", async () => {
    for (const faultKind of ["socket-reset", "http-520"] as const) {
      const suppliers: readonly {
        readonly code: string;
        readonly supplier: string;
        readonly itemCategory: string;
        readonly title: string;
        readonly location: string;
        readonly claims: readonly string[];
        readonly count: number;
      }[] = [
        {
          code: "rydemore",
          supplier: "4594927",
          itemCategory: "Complete-Vehicle",
          title: "Complete Vehicle",
          location: "Sold by: Rydemore Heavy Duty Truck Parts Inc Location: FITCHBURG MA",
          claims: [
            "Rydemore Heavy Duty Truck Parts Inc",
            "88 BENSON STREET",
            "FITCHBURG, MA 01420",
          ],
          count: 2,
        },
        {
          code: "westside",
          supplier: "7641244",
          itemCategory: "Complete-Vehicle",
          title: "Complete Vehicle",
          location: "Sold by: West Side Truck Parts Location: OWENSBORO KY",
          claims: ["West Side Truck Parts", "1120 Crabtree ave.", "OWENSBORO, KY 42301"],
          count: 260,
        },
        {
          code: "allcounty",
          supplier: "7712369",
          itemCategory: "Complete-Vehicle",
          title: "Complete Vehicle",
          location: "Sold by: All County Truck Parts Location: Chattanooga TN",
          claims: ["All County Truck Parts", "1073 Hooker Rd", "Chattanooga, TN 37407"],
          count: 13,
        },
        {
          code: "crest",
          supplier: "2251343",
          itemCategory: "Complete-Vehicle",
          title: "Complete Vehicle",
          location: "Sold by: crest truck parts Location: CARTERSVILLE GA",
          claims: ["crest truck parts", "640 Joe Frank Harris Parkway", "CARTERSVILLE, GA 30120"],
          count: 72,
        },
        {
          code: "american",
          supplier: "3857491",
          itemCategory: "Vehicle-For-Sale",
          title: "Vehicle For Sale",
          location: "Sold by: American Truck Salvage Location: Phoenix AZ",
          claims: ["American Truck Salvage", "2850 West Broadway Road", "Phoenix, AZ 85041"],
          count: 1,
        },
      ];

      let vinSeq = 1;
      const cardsBySupplier = new Map<string, { readonly card: string; readonly year: number }[]>();

      for (const s of suppliers) {
        const cfg = makeTestSupplier({
          code: s.code,
          supplier: s.supplier,
          store: "1",
          itemCategory: s.itemCategory,
          title: s.title,
          location: s.location,
          storeClaims: s.claims,
        });

        const list: { readonly card: string; readonly year: number }[] = [];

        for (let i = 0; i < s.count; i += 1) {
          const year = 1995 + Math.floor(i / 10);

          const card = renderCard(
            {
              id: String(20000 + vinSeq),
              year: String(year),
              make: "Freightliner",
              model: "Cascadia",
              vin: makeValidVin(vinSeq),
              description: "SALVAGE PARTS TRUCK",
            },
            cfg,
          );

          list.push({ card, year });
          vinSeq += 1;
        }

        cardsBySupplier.set(s.supplier, list);
      }

      const westsidePage11Url = htpListingUrl({ supplier: "7641244", store: "1" }, 11);
      let westsidePage11Hits = 0;
      let westsidePage1Hits = 0;

      const fetchImpl = async (input: string | URL) => {
        const url = input instanceof URL ? input.href : input;
        const parsed = new URL(url);
        const supId = parsed.searchParams.get("fltpc") ?? "";
        const sup = suppliers.find((s) => s.supplier === supId);

        if (sup === undefined) return new Response("Not found", { status: 404 });

        const list = cardsBySupplier.get(supId) ?? [];

        if (parsed.pathname === "/search.php") {
          const cfg = makeTestSupplier({
            code: sup.code,
            supplier: sup.supplier,
            store: "1",
            storeClaims: sup.claims,
          });

          return new Response(renderStoreHtml(list.length, cfg), {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }

        if (url === westsidePage11Url) {
          westsidePage11Hits += 1;

          if (westsidePage11Hits === 1) {
            if (faultKind === "socket-reset") throw new Error("ECONNRESET");

            return new Response("Cloudflare origin error", {
              status: 520,
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
        }

        if (url === htpListingUrl({ supplier: "7641244", store: "1" }, 1)) {
          westsidePage1Hits += 1;
        }

        const page = Number(parsed.searchParams.get("page") ?? "1");
        const yStart = parsed.searchParams.get("year_start");
        const yEnd = parsed.searchParams.get("year_end");

        const filtered =
          yStart !== null && yEnd !== null
            ? list.filter((e) => e.year >= Number(yStart) && e.year <= Number(yEnd))
            : list;

        const slice = filtered.slice((page - 1) * 25, page * 25).map((e) => e.card);
        const totalPages = Math.max(1, Math.ceil(filtered.length / 25));
        const hasNext = page < totalPages || (page === totalPages && slice.length === 25);

        const urlFor = (p: number) =>
          yStart !== null && yEnd !== null
            ? htpSliceUrl(
                { supplier: sup.supplier, store: "1" },
                { start: Number(yStart), end: Number(yEnd), make: null },
                p,
              )
            : htpListingUrl({ supplier: sup.supplier, store: "1" }, p);

        return new Response(
          renderSearchHtml(slice, {
            nextUrl: hasNext ? urlFor(page + 1) : undefined,
            lastUrl: hasNext && page !== totalPages ? urlFor(totalPages) : undefined,
          }),
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      };

      const store = createInMemoryPartStore();
      const http = createHttpTransportAdapter(fetchImpl);
      let cursor: EngineCursorEnvelope | null = null;
      let clockMs = Date.parse(`${DAY}T06:00:00.000Z`);
      let deferCount = 0;
      let finalOut: ChunkRunOutcome | null = null;

      for (let i = 0; i < 40; i += 1) {
        const out: ChunkRunOutcome = await Effect.runPromise(
          runEngineChunk({
            definition: HEAVYTRUCKPARTS_SOURCE,
            day: DAY,
            runId: `htp-westside-${faultKind}`,
            cursor,
            partStore: store,
            transports: { adapters: new Map([["http", http]]) },
            now: () => clockMs,
            sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
          }),
        );

        if (ChunkRunOutcome.$is("Continue")(out)) {
          cursor = out.cursor;
          continue;
        }

        if (ChunkRunOutcome.$is("Defer")(out)) {
          deferCount += 1;
          clockMs += out.deferMs;
          cursor = out.cursor;
          continue;
        }

        finalOut = out;
        break;
      }

      expect(deferCount).toBe(1);
      expect(westsidePage11Hits).toBe(2);
      expect(westsidePage1Hits).toBe(1);
      expect(finalOut !== null && ChunkRunOutcome.$is("Complete")(finalOut)).toBe(true);

      if (finalOut !== null && ChunkRunOutcome.$is("Complete")(finalOut)) {
        expect(finalOut.outcomes).toHaveLength(5);

        for (const outcome of finalOut.outcomes) {
          expect(VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
        }
      }
    }
  });

  test("isolates permanently drifting American yard after drift retries exhaust while publishing the other 4 healthy HTP yards", async () => {
    const suppliers: readonly {
      readonly code: string;
      readonly supplier: string;
      readonly itemCategory: string;
      readonly title: string;
      readonly location: string;
      readonly claims: readonly string[];
      readonly count: number;
    }[] = [
      {
        code: "rydemore",
        supplier: "4594927",
        itemCategory: "Complete-Vehicle",
        title: "Complete Vehicle",
        location: "Sold by: Rydemore Heavy Duty Truck Parts Inc Location: FITCHBURG MA",
        claims: ["Rydemore Heavy Duty Truck Parts Inc", "88 BENSON STREET", "FITCHBURG, MA 01420"],
        count: 2,
      },
      {
        code: "westside",
        supplier: "7641244",
        itemCategory: "Complete-Vehicle",
        title: "Complete Vehicle",
        location: "Sold by: West Side Truck Parts Location: OWENSBORO KY",
        claims: ["West Side Truck Parts", "1120 Crabtree ave.", "OWENSBORO, KY 42301"],
        count: 188,
      },
      {
        code: "allcounty",
        supplier: "7712369",
        itemCategory: "Complete-Vehicle",
        title: "Complete Vehicle",
        location: "Sold by: All County Truck Parts Location: Chattanooga TN",
        claims: ["All County Truck Parts", "1073 Hooker Rd", "Chattanooga, TN 37407"],
        count: 13,
      },
      {
        code: "crest",
        supplier: "2251343",
        itemCategory: "Complete-Vehicle",
        title: "Complete Vehicle",
        location: "Sold by: crest truck parts Location: CARTERSVILLE GA",
        claims: ["crest truck parts", "640 Joe Frank Harris Parkway", "CARTERSVILLE, GA 30120"],
        count: 72,
      },
      {
        code: "american",
        supplier: "3857491",
        itemCategory: "Vehicle-For-Sale",
        title: "Vehicle For Sale",
        location: "Sold by: American Truck Salvage Location: Phoenix AZ",
        claims: ["American Truck Salvage", "2850 West Broadway Road", "Phoenix, AZ 85041"],
        count: 12,
      },
    ];

    let vinSeq = 1;
    const cardsBySupplier = new Map<string, { readonly card: string; readonly year: number }[]>();
    let americanCfg: HtpSupplierConfig | null = null;

    for (const s of suppliers) {
      const cfg = makeTestSupplier({
        code: s.code,
        supplier: s.supplier,
        store: "1",
        itemCategory: s.itemCategory,
        title: s.title,
        location: s.location,
        storeClaims: s.claims,
      });

      if (s.code === "american") americanCfg = cfg;

      const list: { readonly card: string; readonly year: number }[] = [];

      for (let i = 0; i < s.count; i += 1) {
        const year = 1995 + Math.floor(i / 10);

        const card = renderCard(
          {
            id: String(30000 + vinSeq),
            year: String(year),
            make: "Freightliner",
            model: "Cascadia",
            vin: makeValidVin(vinSeq),
            description: "SALVAGE PARTS TRUCK",
          },
          cfg,
        );

        list.push({ card, year });
        vinSeq += 1;
      }

      cardsBySupplier.set(s.supplier, list);
    }

    const fetchImpl = async (input: string | URL) => {
      const url = input instanceof URL ? input.href : input;
      const parsed = new URL(url);
      const supId = parsed.searchParams.get("fltpc") ?? "";
      const sup = suppliers.find((s) => s.supplier === supId);

      if (sup === undefined) return new Response("Not found", { status: 404 });

      const list = cardsBySupplier.get(supId) ?? [];

      if (parsed.pathname === "/search.php") {
        const cfg = makeTestSupplier({
          code: sup.code,
          supplier: sup.supplier,
          store: "1",
          storeClaims: sup.claims,
        });

        return new Response(renderStoreHtml(list.length, cfg), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      const page = Number(parsed.searchParams.get("page") ?? "1");
      const yStart = parsed.searchParams.get("year_start");
      const yEnd = parsed.searchParams.get("year_end");

      // Inject permanent mid-crawl VIN drift on American's year slice read.
      if (sup.code === "american" && yStart !== null && americanCfg !== null) {
        const driftedCards = list.map((entry, idx) =>
          idx === 0
            ? renderCard(
                {
                  id: String(30000 + vinSeq - 12),
                  year: String(entry.year),
                  make: "Freightliner",
                  model: "Cascadia",
                  vin: makeValidVin(9000),
                  description: "SALVAGE PARTS TRUCK",
                },
                americanCfg,
              )
            : entry.card,
        );

        return new Response(renderSearchHtml(driftedCards), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      const filtered =
        yStart !== null && yEnd !== null
          ? list.filter((e) => e.year >= Number(yStart) && e.year <= Number(yEnd))
          : list;

      const slice = filtered.slice((page - 1) * 25, page * 25).map((e) => e.card);
      const totalPages = Math.max(1, Math.ceil(filtered.length / 25));
      const hasNext = page < totalPages || (page === totalPages && slice.length === 25);

      const urlFor = (p: number) =>
        yStart !== null && yEnd !== null
          ? htpSliceUrl(
              { supplier: sup.supplier, store: "1" },
              { start: Number(yStart), end: Number(yEnd), make: null },
              p,
            )
          : htpListingUrl({ supplier: sup.supplier, store: "1" }, p);

      return new Response(
        renderSearchHtml(slice, {
          nextUrl: hasNext ? urlFor(page + 1) : undefined,
          lastUrl: hasNext && page !== totalPages ? urlFor(totalPages) : undefined,
        }),
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    };

    const store = createInMemoryPartStore();
    const http = createHttpTransportAdapter(fetchImpl);
    let cursor: EngineCursorEnvelope | null = null;
    let clockMs = Date.parse(`${DAY}T06:00:00.000Z`);
    let retryLaterCount = 0;
    let finalOut: ChunkRunOutcome | null = null;

    for (let i = 0; i < 60; i += 1) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: HEAVYTRUCKPARTS_SOURCE,
          day: DAY,
          runId: "htp-american-drift-isolation",
          cursor,
          partStore: store,
          transports: { adapters: new Map([["http", http]]) },
          now: () => clockMs,
          sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
        }),
      );

      if (ChunkRunOutcome.$is("Continue")(out)) {
        cursor = out.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("RetryLater")(out)) {
        retryLaterCount += 1;
        clockMs += out.retryAfterMs;
        cursor = out.cursor;
        continue;
      }

      finalOut = out;
      break;
    }

    expect(retryLaterCount).toBe(3);
    expect(finalOut !== null && ChunkRunOutcome.$is("Complete")(finalOut)).toBe(true);

    if (finalOut !== null && ChunkRunOutcome.$is("Complete")(finalOut)) {
      expect(finalOut.outcomes).toHaveLength(5);

      const acceptedCodes = finalOut.outcomes
        .filter((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o))
        .map((o) => (VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : ""));

      const keptCodes = finalOut.outcomes
        .filter((o) => VerifiedYardOutcomes.$is("KeptYard")(o))
        .map((o) => (VerifiedYardOutcomes.$is("KeptYard")(o) ? o.code : ""));

      expect(acceptedCodes).toEqual(["rydemore", "westside", "allcounty", "crest"]);
      expect(keptCodes).toEqual(["american"]);
    }
  });
});
