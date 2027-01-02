import { describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import { createHttpTransportAdapter } from "../engine/transport.ts";
import { createInMemoryPartStore, replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { BUDGET_SOURCE } from "./budget.ts";

const BASE_TIME_MS = Date.parse("2026-12-29T06:00:00.000Z");

function validVin(seq: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix8 = "1G1ZB5ST";
  const suffix8 = `LF${String(100000 + seq).slice(-6)}`;
  const draft = `${prefix8}0${suffix8}`;
  let sum = 0;

  for (let i = 0; i < 17; i += 1) {
    const ch = draft[i] ?? "0";
    const val = /^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)]);
    sum += val * (weights[i] ?? 0);
  }

  const rem = sum % 11;

  return `${prefix8}${rem === 10 ? "X" : String(rem)}${suffix8}`;
}

function makeBudgetPageHtml(rowsHtml: string, updated = "12/28/26", fordModels = ["FOCUS"]) {
  return `<!doctype html><html><body>
    <p>Budget U Pull It 881 South 9th Street Winter Garden, Fl. 34787 407-656-4707</p>
    <p>Vehicle Inventory Updated: ${updated}</p>
    <script>var modelMap = ${JSON.stringify({ FORD: fordModels })};</script>
    <select id="makeSelect"><option value="FORD">FORD</option></select>
    <table class="resultsTable">
      <thead><tr><th>Year</th><th>Make</th><th>Model</th><th>Stock#</th><th>Row#</th><th>VIN</th><th>Yard Date</th></tr></thead>
      ${rowsHtml}
    </table>
  </body></html>`;
}

function makeFordRows(count = 540): string {
  const tbodies: string[] = [];

  for (let i = 1; i <= count; i += 1) {
    tbodies.push(
      `<tbody><tr><td data-label="Year">2015</td><td data-label="Make">FORD</td><td data-label="Model">FOCUS</td><td data-label="Stock#">B${i}</td><td data-label="Row">12</td><td data-label="Vin">${validVin(i)}</td><td data-label="Date">12.23.26</td></tr></tbody>`,
    );
  }

  return tbodies.join("");
}

function canonicalBudgetUrl(make: string): string {
  return `https://budgetupullit.com/current-inventory/?make=${encodeURIComponent(make)}&model=`;
}

function stripBudgetCacheBuster(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const make = parsed.searchParams.get("make") ?? "";

  return `${parsed.origin}${parsed.pathname}?make=${encodeURIComponent(make)}&model=`;
}

/** Directory publishes FOCUS and ESCAPE; `makePage` is the FORD page read afterwards. */
function crawlAfterDirectory(makePage: string) {
  const pages = [
    ["", makeBudgetPageHtml("", "12/28/26", ["FOCUS", "ESCAPE"])],
    ["FORD", makePage],
  ] as const;

  return Effect.runPromise(
    replayRecordedRun({
      definition: BUDGET_SOURCE,
      baseTimeMs: BASE_TIME_MS,
      wrapFetch: (base) => async (input, init) =>
        base(stripBudgetCacheBuster(input instanceof URL ? input.href : input), init),
      recording: {
        source: "budget",
        day: "2026-12-29",
        runId: "budget-sold-out",
        pages: pages.map(([make, bodyText]) => ({
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-sold-out",
            request: { method: "GET", url: canonicalBudgetUrl(make) },
            response: {
              status: 200,
              finalUrl: canonicalBudgetUrl(make),
              headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
            },
          },
          bodyText,
        })),
      },
    }),
  );
}

describe("BUDGET_SOURCE", () => {
  test("publishes the rest of a make when one model sells out after the directory read", async () => {
    const res = await crawlAfterDirectory(makeBudgetPageHtml(makeFordRows()));

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(540);
  });

  test("fails closed on a missing published model, a bad make page or a short yard", async () => {
    const pages = [
      makeBudgetPageHtml(makeFordRows(), "12/28/26", ["FOCUS", "ESCAPE"]),
      makeBudgetPageHtml(makeFordRows()).replace("</body></html>", ""),
      makeBudgetPageHtml(makeFordRows()).replace("Budget U Pull It", ""),
      "<!doctype html><html><body>Database error.</body></html>",
      makeBudgetPageHtml(makeFordRows(100)),
    ];

    for (const page of pages) {
      const res = await crawlAfterDirectory(page);

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(false);
    }
  });

  test("discovers makes with fresh ji_census + Mozilla/5.0 + no-cache headers and preserves clean detailsUrl and cursor", async () => {
    const seenHeaders: { readonly ua: string | null; readonly cc: string | null }[] = [];
    const seenCensusTokens: string[] = [];

    const recording: RecordedRun = {
      source: "budget",
      day: "2026-12-29",
      runId: "budget-unit-1",
      pages: [
        {
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-unit-1",
            request: { method: "GET", url: canonicalBudgetUrl("") },
            response: {
              status: 200,
              finalUrl: canonicalBudgetUrl(""),
              headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
            },
          },
          bodyText: makeBudgetPageHtml("", "12/28/26"),
        },
        {
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-unit-1",
            request: { method: "GET", url: canonicalBudgetUrl("FORD") },
            response: {
              status: 200,
              finalUrl: canonicalBudgetUrl("FORD"),
              headers: { "content-type": "text/html", "x-proxy-cache": "BYPASS" },
            },
          },
          bodyText: makeBudgetPageHtml(makeFordRows(), "12/28/26"),
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BUDGET_SOURCE,
        recording,
        baseTimeMs: BASE_TIME_MS,
        wrapFetch: (base) => async (input, init) => {
          const rawUrl = input instanceof URL ? input.href : input;
          const token = new URL(rawUrl).searchParams.get("ji_census");

          if (token !== null) seenCensusTokens.push(token);

          const headers = new Headers(init?.headers);
          seenHeaders.push({
            ua: headers.get("user-agent"),
            cc: headers.get("cache-control"),
          });

          return base(stripBudgetCacheBuster(rawUrl), init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(2);
    expect(res.vehicles).toHaveLength(540);
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-23");
    expect(res.vehicles[0]?.vehicle.detailsUrl).toBe(canonicalBudgetUrl("FORD"));
    expect(seenCensusTokens).toHaveLength(2);
    expect(new Set(seenCensusTokens).size).toBe(2);
    expect(seenHeaders).toEqual([
      { ua: "Mozilla/5.0", cc: "no-cache" },
      { ua: "Mozilla/5.0", cc: "no-cache" },
    ]);

    // Checkpoints retain only canonical URLs without the transport-only ji_census token.
    for (const key of res.partStore.keys().filter((k) => k.includes("cursor"))) {
      const raw = await Effect.runPromise(res.partStore.getBytes(key));

      if (raw !== null) {
        const text =
          raw[0] === 0x1f && raw[1] === 0x8b
            ? new TextDecoder().decode(gunzipSync(raw))
            : new TextDecoder().decode(raw);

        expect(text).not.toContain("ji_census");
      }
    }
  });

  test("rejects stale Ford make page whose Updated label differs from directory and never publishes stale inventory", async () => {
    const recording: RecordedRun = {
      source: "budget",
      day: "2026-12-29",
      runId: "budget-stale-updated",
      pages: [
        {
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-stale-updated",
            request: { method: "GET", url: canonicalBudgetUrl("") },
            response: {
              status: 200,
              finalUrl: canonicalBudgetUrl(""),
              headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
            },
          },
          bodyText: makeBudgetPageHtml("", "12/28/26"),
        },
        {
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-stale-updated",
            request: { method: "GET", url: canonicalBudgetUrl("FORD") },
            response: {
              status: 200,
              finalUrl: canonicalBudgetUrl("FORD"),
              headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
            },
          },
          bodyText: makeBudgetPageHtml(makeFordRows(), "12/01/26"),
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BUDGET_SOURCE,
        recording,
        baseTimeMs: BASE_TIME_MS,
        wrapFetch: (base) => (input, init) =>
          base(stripBudgetCacheBuster(input instanceof URL ? input.href : input), init),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(0);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const held = res.finalOutcome.outcomes[0];
      expect(held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

      if (held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)) {
        expect(held.detail).toContain("12/01/26");
        expect(held.detail).toContain("12/28/26");
      }
    }
  });

  test("fails closed when SiteGround persistently reports x-proxy-cache: HIT across bounded fresh ji_census retries", async () => {
    const fordTokens: string[] = [];

    const http = createHttpTransportAdapter(async (input) => {
      const rawUrl = input instanceof URL ? input.href : input;
      const parsed = new URL(rawUrl);
      const make = parsed.searchParams.get("make") ?? "";

      if (make === "") {
        return new Response(makeBudgetPageHtml("", "12/28/26"), {
          status: 200,
          headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
        });
      }

      const token = parsed.searchParams.get("ji_census");

      if (token !== null) fordTokens.push(token);

      return new Response(makeBudgetPageHtml(makeFordRows(), "12/28/26"), {
        status: 200,
        headers: { "content-type": "text/html", "x-proxy-cache": "HIT" },
      });
    });

    let clockMs = BASE_TIME_MS;

    const outcome = await Effect.runPromise(
      runEngineChunk({
        definition: BUDGET_SOURCE,
        day: "2026-12-29",
        runId: "budget-proxy-hit",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", http]]) },
        now: () => clockMs,
        sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(outcome)).toBe(true);
    // Initial attempt + 2 bounded in-place retries, each with a distinct ji_census token.
    expect(fordTokens).toHaveLength(3);
    expect(new Set(fordTokens).size).toBe(3);

    if (ChunkRunOutcome.$is("Failed")(outcome)) {
      const held = outcome.outcomes[0];
      expect(held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

      if (held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)) {
        expect(held.detail).toContain("x-proxy-cache: HIT");
      }
    }
  });

  test("generates fresh ji_census tokens across in-place retries and chunk resumes against a URL-keyed proxy cache and recovers all 1,555 cars", async () => {
    const fullFordHtml = makeBudgetPageHtml(makeFordRows(1_555), "12/28/26");
    const shortStaleHtml = makeBudgetPageHtml(makeFordRows(5), "12/01/26");
    const seenUrls = new Set<string>();
    const fordTokens: string[] = [];
    let fordCalls = 0;

    // Simulated URL-keyed SiteGround proxy cache:
    // - Any repeated exact URL returns a cached x-proxy-cache: HIT with stale HTML.
    // - First 3 Ford attempts return HTTP 500 (forcing in-place retries AND a Defer into chunk 2).
    // - Chunk 2 first Ford attempt returns x-proxy-cache: HIT (forcing an in-place fresh ji_census retry).
    // - Next Ford attempt with a brand-new ji_census token gets MISS and returns all 1,555 cars.
    const http = createHttpTransportAdapter(async (input) => {
      const rawUrl = input instanceof URL ? input.href : input;
      const parsed = new URL(rawUrl);
      const make = parsed.searchParams.get("make") ?? "";

      if (seenUrls.has(rawUrl)) {
        return new Response(shortStaleHtml, {
          status: 200,
          headers: { "content-type": "text/html", "x-proxy-cache": "HIT" },
        });
      }

      seenUrls.add(rawUrl);

      if (make === "") {
        return new Response(makeBudgetPageHtml("", "12/28/26"), {
          status: 200,
          headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
        });
      }

      const token = parsed.searchParams.get("ji_census");

      if (token !== null) fordTokens.push(token);

      fordCalls += 1;

      if (fordCalls <= 3) {
        return new Response("<html><body>Internal Server Error</body></html>", {
          status: 500,
          headers: { "content-type": "text/html" },
        });
      }

      if (fordCalls === 4) {
        return new Response(shortStaleHtml, {
          status: 200,
          headers: { "content-type": "text/html", "x-proxy-cache": "HIT" },
        });
      }

      return new Response(fullFordHtml, {
        status: 200,
        headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
      });
    });

    const partStore = createInMemoryPartStore();
    let clockMs = BASE_TIME_MS;

    const chunk1 = await Effect.runPromise(
      runEngineChunk({
        definition: BUDGET_SOURCE,
        day: "2026-12-29",
        runId: "budget-url-cache-resume",
        cursor: null,
        partStore,
        transports: { adapters: new Map([["http", http]]) },
        now: () => clockMs,
        sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
      }),
    );

    // 3x HTTP 500 in chunk 1 defers cleanly to chunk 2.
    expect(ChunkRunOutcome.$is("Defer")(chunk1)).toBe(true);

    if (!ChunkRunOutcome.$is("Defer")(chunk1)) return;

    clockMs += chunk1.deferMs;

    const chunk2 = await Effect.runPromise(
      runEngineChunk({
        definition: BUDGET_SOURCE,
        day: "2026-12-29",
        runId: "budget-url-cache-resume",
        cursor: chunk1.cursor,
        partStore,
        transports: { adapters: new Map([["http", http]]) },
        now: () => clockMs,
        sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(chunk2)).toBe(true);
    expect(fordCalls).toBe(5);
    expect(fordTokens).toHaveLength(5);
    expect(new Set(fordTokens).size).toBe(5);

    if (ChunkRunOutcome.$is("Complete")(chunk2)) {
      expect(chunk2.counts.accepted).toBe(1_555);
    }
  });

  test("rejects and retries STALE and UPDATING short Ford pages with fresh ji_census instead of accepting them", async () => {
    const shortFordHtml = makeBudgetPageHtml(makeFordRows(12), "12/28/26");
    const fullFordHtml = makeBudgetPageHtml(makeFordRows(1_555), "12/28/26");

    // 1. Attempt 1 returns STALE short page, attempt 2 returns UPDATING short page, attempt 3 returns MISS full page.
    const tokens: string[] = [];
    let fordAttempt = 0;

    const recoveringHttp = createHttpTransportAdapter(async (input) => {
      const rawUrl = input instanceof URL ? input.href : input;
      const parsed = new URL(rawUrl);
      const make = parsed.searchParams.get("make") ?? "";

      if (make === "") {
        return new Response(makeBudgetPageHtml("", "12/28/26"), {
          status: 200,
          headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
        });
      }

      const token = parsed.searchParams.get("ji_census");

      if (token !== null) tokens.push(token);

      fordAttempt += 1;

      if (fordAttempt === 1) {
        return new Response(shortFordHtml, {
          status: 200,
          headers: { "content-type": "text/html", "x-proxy-cache": "STALE" },
        });
      }

      if (fordAttempt === 2) {
        return new Response(shortFordHtml, {
          status: 200,
          headers: { "content-type": "text/html", "x-proxy-cache": "UPDATING" },
        });
      }

      return new Response(fullFordHtml, {
        status: 200,
        headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
      });
    });

    let clockMs = BASE_TIME_MS;

    const recovered = await Effect.runPromise(
      runEngineChunk({
        definition: BUDGET_SOURCE,
        day: "2026-12-29",
        runId: "budget-stale-updating-recover",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", recoveringHttp]]) },
        now: () => clockMs,
        sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(recovered)).toBe(true);
    expect(tokens).toHaveLength(3);
    expect(new Set(tokens).size).toBe(3);

    if (ChunkRunOutcome.$is("Complete")(recovered)) {
      expect(recovered.counts.accepted).toBe(1_555);
    }

    // 2. Persistent UPDATING short Ford page fails closed instead of accepting truncated inventory.
    const persistentUpdatingHttp = createHttpTransportAdapter(async (input) => {
      const parsed = new URL(input instanceof URL ? input.href : input);
      const make = parsed.searchParams.get("make") ?? "";

      if (make === "") {
        return new Response(makeBudgetPageHtml("", "12/28/26"), {
          status: 200,
          headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
        });
      }

      return new Response(shortFordHtml, {
        status: 200,
        headers: { "content-type": "text/html", "x-proxy-cache": "UPDATING" },
      });
    });

    let clock2 = BASE_TIME_MS;

    const heldRun = await Effect.runPromise(
      runEngineChunk({
        definition: BUDGET_SOURCE,
        day: "2026-12-29",
        runId: "budget-updating-fail-closed",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", persistentUpdatingHttp]]) },
        now: () => clock2,
        sleep: (ms) => Effect.sync(() => void (clock2 += ms)),
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(heldRun)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(heldRun)) {
      const held = heldRun.outcomes[0];
      expect(held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

      if (held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)) {
        expect(held.detail).toContain("x-proxy-cache: UPDATING");
      }
    }
  });
});
