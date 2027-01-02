import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { SPARTAN_SOURCE, parseSpartanOwner, parseSpartanPage } from "./spartan.ts";

const DAY: IngestionDay = "2026-12-29";
const OWNER_URL = "https://www.spartanauto.parts/auto-catalog";
const API_URL = "https://api.spartanauto.parts/api/vehicles";

const OWNER_HTML =
  "<!doctype html><html><body><h1>Spartan Auto</h1><p>1555 Bishop Rd, Inman, SC 29349 | 864-529-9400</p></body></html>";

function makeValidVin(seq: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix = "SALGS2WF";
  const suffix = `EA${String(150000 + seq).slice(-6)}`;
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

function makePartitionPages(
  kind: "auto" | "truck",
  total: number,
  idBase: number,
): RecordedPageEntry[] {
  const lastPage = Math.ceil(total / 12);
  const pages: RecordedPageEntry[] = [];

  for (let page = 1; page <= lastPage; page += 1) {
    const from = (page - 1) * 12 + 1;
    const to = Math.min(page * 12, total);

    const data = Array.from({ length: to - from + 1 }, (_, offset) => {
      const idx = from + offset;
      const id = idBase + idx;

      return {
        id,
        type: kind,
        stock: `${kind.toUpperCase()}-${idx}`,
        vin: makeValidVin(id),
        year: 2016,
        make: "Land Rover",
        model: "Range Rover",
        color: "Silver",
        images: [`/storage/vehicles/car_${id}.jpg`],
      };
    });

    const url = `${API_URL}?type=${kind}&page=${page}`;

    pages.push({
      envelope: {
        version: 1,
        source: "spartan",
        day: DAY,
        runId: "spartan-test",
        request: { method: "GET", url },
        response: { status: 200, finalUrl: url, headers: { "content-type": "application/json" } },
      },
      bodyText: JSON.stringify({
        data,
        meta: { current_page: page, last_page: lastPage, per_page: 12, from, to, total },
      }),
    });
  }

  return pages;
}

describe("spartan unified-engine source", () => {
  test("validates Inman owner and strict Laravel pagination metadata + partition transitions", () => {
    expect(parseSpartanOwner(OWNER_HTML).ok).toBe(true);
    expect(parseSpartanOwner(OWNER_HTML.replace("Inman", "Greenville")).ok).toBe(true);
    expect(parseSpartanOwner(OWNER_HTML.replace("Spartan", "Trojan")).ok).toBe(false);

    const autoPages = makePartitionPages("auto", 14, 0);
    const firstPage = autoPages[0];
    const secondPage = autoPages[1];
    expect(firstPage).toBeDefined();
    expect(secondPage).toBeDefined();

    if (firstPage === undefined || secondPage === undefined) return;

    const p1 = parseSpartanPage(firstPage.bodyText, "auto", 1);
    expect(p1.next).toEqual({ partition: "auto", page: 2 });

    const p2 = parseSpartanPage(secondPage.bodyText, "auto", 2);
    expect(p2.next).toEqual({ partition: "truck", page: 1 });

    // Wrong partition type or wrong page number fails closed.
    expect(() => parseSpartanPage(firstPage.bodyText, "truck", 1)).toThrow();
    expect(() => parseSpartanPage(secondPage.bodyText, "auto", 1)).toThrow();
  });

  test("replays both auto and truck partitions across chunks above 323-donor floor", async () => {
    const autoPages = makePartitionPages("auto", 320, 0);
    const truckPages = makePartitionPages("truck", 10, 1000);

    const recording: RecordedRun = {
      source: "spartan",
      day: DAY,
      runId: "spartan-test",
      pages: [
        {
          envelope: {
            version: 1,
            source: "spartan",
            day: DAY,
            runId: "spartan-test",
            request: { method: "GET", url: OWNER_URL },
            response: {
              status: 200,
              finalUrl: OWNER_URL,
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: OWNER_HTML,
        },
        ...autoPages,
        ...truckPages,
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: SPARTAN_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(330);
    expect(res.chunksExecuted).toBeGreaterThanOrEqual(3);
    expect(res.requestsServed).toBe(1 + autoPages.length + truckPages.length);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }

    expect(res.vehicles[0]?.vehicle).toMatchObject({
      source: "spartan",
      locationCode: "inman",
      stateAbbr: "SC",
      detailsUrl: "https://www.spartanauto.parts/auto-catalog/1",
      imageUrl: "https://api.spartanauto.parts/storage/vehicles/car_1.jpg",
    });
  });

  test("sends browser UA + Accept-Language, defers on 403, and fails closed on mid-crawl partition drift", async () => {
    const firstReq = SPARTAN_SOURCE.start().pages[0];
    expect(firstReq?.userAgentProfile).toBe("browser");
    expect(firstReq?.extraHeaders?.["Accept-Language"]).toBe("en-US,en;q=0.9");

    const autoPages = makePartitionPages("auto", 24, 0);
    const page1 = autoPages[0];
    const page2 = autoPages[1];
    expect(page1).toBeDefined();
    expect(page2).toBeDefined();

    if (page1 === undefined || page2 === undefined) return;

    const driftedPage2: RecordedPageEntry = {
      ...page2,
      bodyText: JSON.stringify({
        data: JSON.parse(page2.bodyText).data,
        meta: { current_page: 2, last_page: 3, per_page: 12, from: 13, to: 24, total: 25 },
      }),
    };

    const driftedRes = await Effect.runPromise(
      replayRecordedRun({
        definition: SPARTAN_SOURCE,
        recording: {
          source: "spartan",
          day: DAY,
          runId: "spartan-drift",
          pages: [
            {
              envelope: {
                version: 1,
                source: "spartan",
                day: DAY,
                runId: "spartan-drift",
                request: { method: "GET", url: OWNER_URL },
                response: {
                  status: 200,
                  finalUrl: OWNER_URL,
                  headers: { "content-type": "text/html" },
                },
              },
              bodyText: OWNER_HTML,
            },
            page1,
            {
              ...page2,
              envelope: {
                ...page2.envelope,
                response: {
                  ...page2.envelope.response,
                  status: 403,
                },
              },
              bodyText: "waf",
            },
            driftedPage2,
          ],
        },
      }),
    );

    expect(driftedRes.deferCount).toBe(1);
    expect(ChunkRunOutcome.$is("Failed")(driftedRes.finalOutcome)).toBe(true);
  });
});
