import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import {
  createTruckPartsInventorySource,
  tpiLooseText,
  type TpiSourceConfig,
} from "./truckpartsinventory.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://tpi-demo.example";

function makeTpiConfig(overrides?: Partial<TpiSourceConfig>): TpiSourceConfig {
  return {
    source: "whitebradstreet",
    label: "Demo TPI",
    baseUrl: ORIGIN,
    listPath: "/trucks/",
    detailPath: "/truck-description/",
    photoAccount: "28272",
    filterMode: "salvage-only",
    requireDetailControl: true,
    verifyOwnership: (html) =>
      tpiLooseText(html).includes("100 Demo Road, Demo, ME 04330") ? null : "Owner changed.",
    normalizeStock: (raw) => raw?.trim() || null,
    normalizeEngine: (raw) => raw?.trim() || null,
    isMissingMakeOrModel: (v) => /^(?:n\/?a|unknown|other|-)?$/iu.test(v.trim()),
    yard: {
      code: "augusta",
      name: "Demo TPI Yard",
      operator: "Demo TPI Yard",
      address: "100 Demo Road",
      city: "Demo",
      state: "ME",
      postalCode: "04330",
      phone: "207-555-0100",
      email: null,
      lat: 44.34,
      lng: -69.66,
      websiteUrl: `${ORIGIN}/trucks/?f-condition=nw`,
      minimum: 1,
    },
    ...overrides,
  };
}

interface TpiCardInput {
  readonly id: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly lot?: string | undefined;
  readonly condition?: "Salvage" | "Complete" | undefined;
  readonly engine?: string | undefined;
  readonly photo?: string | undefined;
}

function renderTpiCard(c: TpiCardInput): string {
  const detail = `/truck-description/?truck=${c.id}`;

  const img =
    c.photo !== undefined
      ? `<img data-src="${c.photo}" alt="truck" />`
      : `<img data-src="https://images.truckpartsinventory.com/trucks/28272/${c.id}.jpg" alt="truck" />`;

  return [
    '<div class="list-item">',
    `  <a href="${detail}">${img}</a>`,
    `  <h2><a href="${detail}">${c.year} ${c.make} ${c.model}</a></h2>`,
    `  <div><h6>Truck Make:</h6></div><div><p>${c.make}</p></div>`,
    `  <div><h6>Truck Model:</h6></div><div><p>${c.model}</p></div>`,
    `  <div><h6>Vin Number:</h6></div><div><p>${c.vin}</p></div>`,
    `  <div><h6>Lot Number:</h6></div><div><p>${c.lot ?? `LOT-${c.id}`}</p></div>`,
    `  <div><h6>Condition:</h6></div><div><p>${c.condition ?? "Salvage"}</p></div>`,
    `  <div><h6>Engine Model:</h6></div><div><p>${c.engine ?? "ISX15"}</p></div>`,
    `  <a href="${detail}">View</a>`,
    "</div>",
  ].join("");
}

function renderSalvagePage(
  page: number,
  total: number,
  cards: readonly TpiCardInput[],
  opts?: { readonly extraFilter?: boolean | undefined; readonly omitOwner?: boolean | undefined },
): string {
  const lastPage = Math.ceil(total / 25);
  const start = (page - 1) * 25 + 1;
  const end = Math.min(page * 25, total);

  const navLinks =
    page < lastPage
      ? `<a href="${ORIGIN}/trucks/?f-condition=nw&page_number=${page + 1}">Next Page</a>` +
        `<a href="${ORIGIN}/trucks/?f-condition=nw&page_number=${lastPage}">Last Page</a>`
      : "";

  const pager = `<ul class="pagination"><span class="pagination-info">${start}-${end} of ${total}</span><li class="active">${page}</li>${navLinks}</ul>`;
  const owner = opts?.omitOwner === true ? "Other Yard" : "100 Demo Road, Demo, ME 04330";

  const filterHtml =
    opts?.extraFilter === true
      ? '<div class="filter-title">Current Filters</div><div class="filter-list">Condition: Salvage</div><div class="filter-list">Make: Ford</div><div class="well"></div>'
      : '<div class="filter-title">Current Filters</div><div class="filter-list">Condition: Salvage <a href="/trucks/">x</a></div><div class="well"></div>';

  return `<!doctype html><html><body><footer>${owner}</footer>${filterHtml}${pager}${cards.map(renderTpiCard).join("")}${pager}</body></html>`;
}

function renderControlDetail(c: TpiCardInput, heading?: string): string {
  return [
    "<!doctype html><html><body>",
    "<footer>100 Demo Road, Demo, ME 04330</footer>",
    `<h1>${heading ?? `Lot #${c.lot ?? `LOT-${c.id}`} - Now Wrecking`}</h1>`,
    `<div class="detail-title">VIN</div><div class="detail-description">${c.vin}</div>`,
    `<div class="detail-title">Year</div><div class="detail-description">${c.year}</div>`,
    `<div class="detail-title">Make</div><div class="detail-description">${c.make}</div>`,
    `<div class="detail-title">Model</div><div class="detail-description">${c.model}</div>`,
    `<div class="detail-title">Lot Number</div><div class="detail-description">${c.lot ?? `LOT-${c.id}`}</div>`,
    "</body></html>",
  ].join("");
}

function rec(
  url: string,
  bodyText: string,
  status = 200,
  headers?: Readonly<Record<string, string>>,
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "whitebradstreet",
      day: DAY,
      runId: "tpi-platform-test",
      request: { method: "GET", url },
      response: {
        status,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8", ...headers },
      },
    },
    bodyText,
  };
}

describe("TruckPartsInventory platform", () => {
  test("reads salvage-only listing + detail control, handles benign duplicates without leaking departed priors", async () => {
    const source = createTruckPartsInventorySource(makeTpiConfig());

    const c1: TpiCardInput = {
      id: "1001",
      year: "2017",
      make: "Freightliner",
      model: "Cascadia",
      vin: "3AKJGLD55HSHT1001",
      lot: "A100",
    };

    const c2Dup: TpiCardInput = {
      id: "1002",
      year: "2017",
      make: "Freightliner",
      model: "Cascadia",
      vin: "3AKJGLD55HSHT1001",
      lot: "A100",
    };

    const c3: TpiCardInput = {
      id: "1003",
      year: "2018",
      make: "Kenworth",
      model: "T680",
      vin: "1XKYDP9X2JJ100003",
      lot: "A103",
    };

    const recording: RecordedRun = {
      source: "whitebradstreet",
      day: DAY,
      runId: "tpi-dup-test",
      pages: [
        rec(`${ORIGIN}/trucks/?f-condition=nw`, renderSalvagePage(1, 3, [c1, c2Dup, c3])),
        rec(`${ORIGIN}/truck-description/?truck=1001`, renderControlDetail(c1)),
      ],
    };

    const departedPrior: CensusVehicle = {
      source: "whitebradstreet",
      vin: "1G1ZB5ST3LF900001",
      year: 2016,
      make: "Volvo",
      model: "VNL",
      color: null,
      stockNumber: "OLD-1",
      imageUrl: null,
      availableDate: null,
      locationCode: "augusta",
      locationName: "Demo TPI Yard",
      locationCity: "Demo",
      state: "Maine",
      stateAbbr: "ME",
      lat: 44.34,
      lng: -69.66,
      section: null,
      row: null,
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording,
        priorState: {
          priorCountsByYard: new Map([["augusta", 1]]),
          priorVehiclesByYard: new Map([["augusta", [departedPrior]]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const outcome = res.finalOutcome.outcomes[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

    if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
      expect(outcome.observedCount).toBe(2);
      expect(outcome.keptVehicles).toHaveLength(0);
    }
  });

  test("defers and resumes cleanly on HTTP 429 with Retry-After via unified engine", async () => {
    const source = createTruckPartsInventorySource(
      makeTpiConfig({ pacingProfile: "end-to-start-4s" }),
    );

    const c1: TpiCardInput = {
      id: "1001",
      year: "2017",
      make: "Freightliner",
      model: "Cascadia",
      vin: "3AKJGLD55HSHT1001",
    };

    const recording: RecordedRun = {
      source: "whitebradstreet",
      day: DAY,
      runId: "tpi-rate-limit",
      pages: [
        rec(`${ORIGIN}/trucks/?f-condition=nw`, "Rate limited", 429, { "retry-after": "120" }),
        rec(`${ORIGIN}/trucks/?f-condition=nw`, renderSalvagePage(1, 1, [c1])),
        rec(`${ORIGIN}/truck-description/?truck=1001`, renderControlDetail(c1)),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: source, recording }));
    expect(res.deferCount).toBeGreaterThanOrEqual(1);
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(1);
  });

  test("holds yard as owner-or-config-changed when detail control loses Now Wrecking heading", async () => {
    const source = createTruckPartsInventorySource(makeTpiConfig());

    const c1: TpiCardInput = {
      id: "1001",
      year: "2017",
      make: "Freightliner",
      model: "Cascadia",
      vin: "3AKJGLD55HSHT1001",
    };

    const recording: RecordedRun = {
      source: "whitebradstreet",
      day: DAY,
      runId: "tpi-control-fail",
      pages: [
        rec(`${ORIGIN}/trucks/?f-condition=nw`, renderSalvagePage(1, 1, [c1])),
        rec(
          `${ORIGIN}/truck-description/?truck=1001`,
          renderControlDetail(c1, "Lot #LOT-1001 - For Sale"),
        ),
      ],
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

  test("fails closed when an additional active filter appears on a salvage-only page", async () => {
    const source = createTruckPartsInventorySource(makeTpiConfig());

    const c1: TpiCardInput = {
      id: "1001",
      year: "2017",
      make: "Freightliner",
      model: "Cascadia",
      vin: "3AKJGLD55HSHT1001",
    };

    const recording: RecordedRun = {
      source: "whitebradstreet",
      day: DAY,
      runId: "tpi-extra-filter",
      pages: [
        rec(
          `${ORIGIN}/trucks/?f-condition=nw`,
          renderSalvagePage(1, 1, [c1], { extraFilter: true }),
        ),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: source, recording }));
    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(res.finalOutcome)) return;

    const outcome = res.finalOutcome.outcomes?.[0];
    expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);
    expect(res.vehicles).toHaveLength(0);
  });

  test("retries cleanly on mid-crawl advertised total drift (1615 -> 1616) instead of failing permanently, and bounds persistent drift", async () => {
    const source = createTruckPartsInventorySource(makeTpiConfig({ requireDetailControl: false }));

    const makeCards = (startId: number, count: number): TpiCardInput[] =>
      Array.from({ length: count }, (_, idx) => {
        const n = startId + idx;

        return {
          id: String(n),
          year: "2018",
          make: "Freightliner",
          model: "Cascadia",
          vin: `3AKJGLD55HSHT${String(1000 + n).slice(-4)}`,
          lot: `L${n}`,
        };
      });

    // 1. Mid-crawl total change on page 2 (1615 -> 1616) triggers RetryLater (fresh restart) and recovers cleanly.
    const page1Drift = makeCards(1001, 25);
    const page2Drift = makeCards(1026, 25);
    const page1Clean = makeCards(2001, 25);
    const page2Clean = makeCards(2026, 1);

    const driftRecoverRec: RecordedRun = {
      source: "whitebradstreet",
      day: DAY,
      runId: "tpi-drift-recover",
      pages: [
        // Attempt 1: page 1 advertises 1615, page 2 advertises 1616 -> retryable census-drift!
        rec(`${ORIGIN}/trucks/?f-condition=nw`, renderSalvagePage(1, 1615, page1Drift)),
        rec(
          `${ORIGIN}/trucks/?f-condition=nw&page_number=2`,
          renderSalvagePage(2, 1616, page2Drift),
        ),
        // Attempt 2 (fresh restart from page 1): consistent 26-item catalog completes cleanly.
        rec(`${ORIGIN}/trucks/?f-condition=nw`, renderSalvagePage(1, 26, page1Clean)),
        rec(`${ORIGIN}/trucks/?f-condition=nw&page_number=2`, renderSalvagePage(2, 26, page2Clean)),
      ],
    };

    const recovered = await Effect.runPromise(
      replayRecordedRun({ definition: source, recording: driftRecoverRec }),
    );

    expect(recovered.retryLaterCount).toBe(1);
    expect(ChunkRunOutcome.$is("Complete")(recovered.finalOutcome)).toBe(true);
    expect(recovered.vehicles).toHaveLength(26);

    // 2. Persistent mid-crawl drift across all attempts terminates cleanly at maxRetryLaterAttempts (no infinite loop).
    const persistentDriftPages: RecordedPageEntry[] = [];

    for (let attempt = 0; attempt < 4; attempt += 1) {
      persistentDriftPages.push(
        rec(`${ORIGIN}/trucks/?f-condition=nw`, renderSalvagePage(1, 1615 + attempt, page1Drift)),
        rec(
          `${ORIGIN}/trucks/?f-condition=nw&page_number=2`,
          renderSalvagePage(2, 1616 + attempt, page2Drift),
        ),
      );
    }

    const exhausted = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording: {
          source: "whitebradstreet",
          day: DAY,
          runId: "tpi-drift-exhaust",
          pages: persistentDriftPages,
        },
        maxTransientAdvances: 10,
      }),
    );

    expect(exhausted.retryLaterCount).toBe(3);
    expect(ChunkRunOutcome.$is("Failed")(exhausted.finalOutcome)).toBe(true);

    // 3. Shrinking past a page boundary (51 -> 50 before page 3) triggers retryable census-drift and recovers.
    const page1Of51 = makeCards(3001, 25);
    const page2Of51 = makeCards(3026, 25);

    const shrunkPage3Html = [
      "<!doctype html><html><body><footer>100 Demo Road, Demo, ME 04330</footer>",
      '<div class="filter-title">Current Filters</div><div class="filter-list">Condition: Salvage <a href="/trucks/">x</a></div><div class="well"></div>',
      '<ul class="pagination"><span class="pagination-info">51-50 of 50</span><li class="active">3</li></ul>',
      '<ul class="pagination"><span class="pagination-info">51-50 of 50</span><li class="active">3</li></ul>',
      "</body></html>",
    ].join("");

    const shrinkRec: RecordedRun = {
      source: "whitebradstreet",
      day: DAY,
      runId: "tpi-shrink-page-boundary",
      pages: [
        rec(`${ORIGIN}/trucks/?f-condition=nw`, renderSalvagePage(1, 51, page1Of51)),
        rec(`${ORIGIN}/trucks/?f-condition=nw&page_number=2`, renderSalvagePage(2, 51, page2Of51)),
        rec(`${ORIGIN}/trucks/?f-condition=nw&page_number=3`, shrunkPage3Html),
        // Retry attempt: consistent 50-item catalog across 2 pages succeeds cleanly.
        rec(`${ORIGIN}/trucks/?f-condition=nw`, renderSalvagePage(1, 50, page1Of51)),
        rec(`${ORIGIN}/trucks/?f-condition=nw&page_number=2`, renderSalvagePage(2, 50, page2Of51)),
      ],
    };

    const shrinkRecovered = await Effect.runPromise(
      replayRecordedRun({ definition: source, recording: shrinkRec }),
    );

    expect(shrinkRecovered.retryLaterCount).toBe(1);
    expect(ChunkRunOutcome.$is("Complete")(shrinkRecovered.finalOutcome)).toBe(true);
    expect(shrinkRecovered.vehicles).toHaveLength(50);
  });
});
