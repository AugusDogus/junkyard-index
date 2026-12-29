import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry } from "../testing/replay.ts";
import { RMMDTP_SOURCE } from "./rmmdtp.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://rmmdtp.com";

const HEADER = [
  "<head><title>Rocky Mountain Medium Duty Truck Parts - Trucks</title></head>",
  "<body>",
  '<div class="tpi_theme_address1">2715 North Mule Ranch Circle, Corinne, Utah</div>',
  '<p class="tpi_theme_address1">2715 North Mule Ranch Circle, Corinne, Utah</p>',
  "<p>801-781-1015</p>",
].join("");

function rec(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "rmmdtp",
      day: DAY,
      runId: "rmmdtp-source-test",
      request: { method: "GET", url },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText,
  };
}

function rmCard(
  id: string,
  title: string,
  make: string,
  model: string,
  vin: string,
  condition: "Salvage" | "Complete",
  photo = `https://images.truckpartsinventory.com/trucks/372/${id}.jpg`,
): string {
  const detail = `/truck-description/?truck=${id}`;

  return [
    '<div class="list-item">',
    `<a href="${detail}"><img data-src="${photo}" /></a>`,
    `<h2><a href="${detail}">${title}</a></h2>`,
    `<div><h6>Truck Make:</h6></div><div><p>${make}</p></div>`,
    `<div><h6>Truck Model:</h6></div><div><p>${model}</p></div>`,
    `<div><h6>Vin Number:</h6></div><div><p>${vin}</p></div>`,
    `<div><h6>Lot Number:</h6></div><div><p>LOT-${id}</p></div>`,
    `<div><h6>Condition:</h6></div><div><p>${condition}</p></div>`,
    `<div><h6>Engine Model:</h6></div><div><p>4HK1</p></div>`,
    `<a href="${detail}">View</a>`,
    "</div>",
  ].join("");
}

describe("RMMDTP source module", () => {
  test("reads unfiltered condition census, excludes Complete units, rejects placeholder photos and title/YMM mismatches", async () => {
    const cards: string[] = [];

    // 34 valid Salvage units to satisfy initialMinimumCount = 34
    for (let i = 1; i <= 34; i += 1) {
      const id = String(1000 + i);
      const vin = `JALE5W165G790${String(1000 + i).slice(-4)}`;

      const photo =
        i === 1
          ? "https://images.truckpartsinventory.com/trucks/372/placeholder.jpg"
          : `https://images.truckpartsinventory.com/trucks/372/${id}.jpg`;

      cards.push(rmCard(id, "2016 Isuzu NPR", "Isuzu", "NPR", vin, "Salvage", photo));
    }

    // 1 Complete unit (excluded) + 1 title/YMM mismatch Salvage unit (rejected)
    cards.push(
      rmCard("2001", "2007 Isuzu NPR-HD", "Isuzu", "NPR-HD", "4KLC4B1U17J804486", "Complete"),
    );
    cards.push(
      rmCard("2002", "2015 Other Other", "Other", "Other", "5XYKUDA72FG599485", "Salvage"),
    );

    const page1Cards = cards.slice(0, 25);
    const page2Cards = cards.slice(25);

    const makePage = (pageNum: number, pageCards: readonly string[]) => {
      const start = (pageNum - 1) * 25 + 1;
      const end = start + pageCards.length - 1;

      const facetBase =
        pageNum === 1 ? `${ORIGIN}/trucks/?` : `${ORIGIN}/trucks/?page_number=${pageNum}&`;

      const nav =
        pageNum === 1
          ? `<a href="${ORIGIN}/trucks/?page_number=2">Next Page</a><a href="${ORIGIN}/trucks/?page_number=2">Last Page</a>`
          : "";

      const pager = `<ul class="pagination"><span class="pagination-info">${start}-${end} of 36</span><li class="active">${pageNum}</li>${nav}</ul>`;

      return [
        `<!doctype html><html>${HEADER}`,
        `<div id="truck-filters"><div class="filter-list"></div><div class="well"></div></div>`,
        `<div id="conditionFilter"><a href="${facetBase}f-condition=nw">Salvage 35</a><a href="${facetBase}f-condition=c">Complete 1</a></div>`,
        `${pager}${pageCards.join("")}${pager}</body></html>`,
      ].join("");
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: RMMDTP_SOURCE,
        recording: {
          source: "rmmdtp",
          day: DAY,
          runId: "rmmdtp-full",
          pages: [
            rec(`${ORIGIN}/trucks/`, makePage(1, page1Cards)),
            rec(`${ORIGIN}/trucks/?page_number=2`, makePage(2, page2Cards)),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

    const out = res.finalOutcome.outcomes[0];
    expect(out !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(out)).toBe(true);
    expect(res.vehicles).toHaveLength(34);
    expect(res.vehicles[0]?.vehicle.imageUrl).toBeNull();
    expect(res.vehicles[1]?.vehicle.imageUrl).toBe(
      "https://images.truckpartsinventory.com/trucks/372/1002.jpg",
    );
    expect(res.rejectedDetails).toHaveLength(1);
    expect(res.rejectedDetails[0]?.vin).toBe("5XYKUDA72FG599485");
  });

  test("holds yard when Corinne contact address changes", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: RMMDTP_SOURCE,
        recording: {
          source: "rmmdtp",
          day: DAY,
          runId: "rmmdtp-owner-fail",
          pages: [
            rec(
              `${ORIGIN}/trucks/`,
              "<!doctype html><html><head><title>Other</title></head><body>Moved</body></html>",
            ),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(res.finalOutcome)) return;

    const out = res.finalOutcome.outcomes?.[0];
    expect(out !== undefined && VerifiedYardOutcomes.$is("KeptYard")(out)).toBe(true);

    if (out !== undefined && VerifiedYardOutcomes.$is("KeptYard")(out)) {
      expect(out.reason).toBe("owner-or-config-changed");
    }
  });

  test("quarantines Complete and Salvage VIN conflicts, publishes the remaining 101 valid trucks, preserves conflicting prior VIN, and sends bot User-Agent", async () => {
    expect(RMMDTP_SOURCE.site.pacing).toBe("end-to-start");
    expect(RMMDTP_SOURCE.site.limits?.spacingMs?.value).toBe(1_600);
    expect(RMMDTP_SOURCE.realVinConflictPolicy).toBe("quarantine-on-identity-mismatch");

    const conflictVin = "JALE5W165G7909999";
    const departedVin = "1G1ZB5ST3LF900001";

    const makePriorVehicle = (vin: string): CensusVehicle => ({
      source: "rmmdtp",
      vin,
      year: 2016,
      make: "Isuzu",
      model: "NPR",
      color: null,
      stockNumber: "PRIOR-1",
      imageUrl: null,
      availableDate: null,
      locationCode: "corinne",
      locationName: "Rocky Mountain Medium Duty Truck Parts",
      locationCity: "Corinne",
      state: "Utah",
      stateAbbr: "UT",
      lat: 41.5556051,
      lng: -112.12348,
      section: null,
      row: null,
      space: null,
      detailsUrl: `${ORIGIN}/truck-description/?truck=9999`,
      partsUrl: null,
      pricesUrl: null,
      engine: "4HK1",
      trim: null,
      transmission: null,
    });

    for (const order of ["salvage-first", "complete-first"] as const) {
      const validCards: string[] = [];

      for (let i = 1; i <= 101; i += 1) {
        const id = String(1000 + i);
        const vin = `JALE5W165G790${String(1000 + i).slice(-4)}`;
        validCards.push(rmCard(id, "2016 Isuzu NPR", "Isuzu", "NPR", vin, "Salvage"));
      }

      const salvageConflict = rmCard(
        "5001",
        "2016 Isuzu NPR",
        "Isuzu",
        "NPR",
        conflictVin,
        "Salvage",
      );

      const completeConflict = rmCard(
        "5002",
        "2016 Isuzu NPR",
        "Isuzu",
        "NPR",
        conflictVin,
        "Complete",
      );

      // Put one conflicting row on page 1 and the other on page 5 so cross-page quarantine is verified in both orders.
      const allCards =
        order === "salvage-first"
          ? [salvageConflict, ...validCards, completeConflict]
          : [completeConflict, ...validCards, salvageConflict];

      // 102 Salvage + 1 Complete = 103 total across 5 pages.
      const total = allCards.length;
      const lastPage = Math.ceil(total / 25);
      const pages: RecordedPageEntry[] = [];

      for (let p = 1; p <= lastPage; p += 1) {
        const slice = allCards.slice((p - 1) * 25, p * 25);
        const start = (p - 1) * 25 + 1;
        const end = start + slice.length - 1;
        const facetBase = p === 1 ? `${ORIGIN}/trucks/?` : `${ORIGIN}/trucks/?page_number=${p}&`;

        const nav =
          p < lastPage
            ? `<a href="${ORIGIN}/trucks/?page_number=${p + 1}">Next Page</a><a href="${ORIGIN}/trucks/?page_number=${lastPage}">Last Page</a>`
            : "";

        const pager = `<ul class="pagination"><span class="pagination-info">${start}-${end} of ${total}</span><li class="active">${p}</li>${nav}</ul>`;
        const url = p === 1 ? `${ORIGIN}/trucks/` : `${ORIGIN}/trucks/?page_number=${p}`;

        pages.push(
          rec(
            url,
            [
              `<!doctype html><html>${HEADER}`,
              `<div id="truck-filters"><div class="filter-list"></div><div class="well"></div></div>`,
              `<div id="conditionFilter"><a href="${facetBase}f-condition=nw">Salvage 102</a><a href="${facetBase}f-condition=c">Complete 1</a></div>`,
              `${pager}${slice.join("")}${pager}</body></html>`,
            ].join(""),
          ),
        );
      }

      const seenUserAgents: string[] = [];

      const res = await Effect.runPromise(
        replayRecordedRun({
          definition: RMMDTP_SOURCE,
          recording: {
            source: "rmmdtp",
            day: DAY,
            runId: `rmmdtp-conflict-${order}`,
            pages,
          },
          priorState: {
            priorCountsByYard: new Map([["corinne", 2]]),
            priorVehiclesByYard: new Map([
              ["corinne", [makePriorVehicle(conflictVin), makePriorVehicle(departedVin)]],
            ]),
          },
          wrapFetch: (base) => async (input, init) => {
            seenUserAgents.push(new Headers(init?.headers).get("user-agent") ?? "");

            return base(input, init);
          },
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
      expect(seenUserAgents.length).toBe(5);
      expect(seenUserAgents.every((ua) => ua === "JunkyardIndex/1.0")).toBe(true);

      if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

      const out = res.finalOutcome.outcomes[0];
      expect(out !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(out)).toBe(true);

      if (out !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(out)) {
        expect(out.observedCount).toBe(101);
        expect(res.vehicles).toHaveLength(101);
        expect(res.vehicles.some((v) => v.vehicle.vin === conflictVin)).toBe(false);
        expect(res.rejectedDetails.length).toBeGreaterThanOrEqual(1);
        expect(out.keptVehicles.map((k) => k.vin)).toEqual([conflictVin]);
      }
    }
  });

  test("holds conflicting VIN in both row orders (accepted-then-invalid vs invalid-then-accepted)", async () => {
    const conflictVin = "JALE5W165G7908888";
    const departedVin = "1G1ZB5ST3LF900002";

    const makePriorVehicle = (vin: string): CensusVehicle => ({
      source: "rmmdtp",
      vin,
      year: 2016,
      make: "Isuzu",
      model: "NPR",
      color: null,
      stockNumber: "PRIOR-2",
      imageUrl: null,
      availableDate: null,
      locationCode: "corinne",
      locationName: "Rocky Mountain Medium Duty Truck Parts",
      locationCity: "Corinne",
      state: "Utah",
      stateAbbr: "UT",
      lat: 41.5556051,
      lng: -112.12348,
      section: null,
      row: null,
      space: null,
      detailsUrl: `${ORIGIN}/truck-description/?truck=8888`,
      partsUrl: null,
      pricesUrl: null,
      engine: "4HK1",
      trim: null,
      transmission: null,
    });

    for (const order of ["accepted-then-invalid", "invalid-then-accepted"] as const) {
      const validCards: string[] = [];

      for (let i = 1; i <= 50; i += 1) {
        const id = String(2000 + i);
        const vin = `JALE5W165G791${String(1000 + i).slice(-4)}`;
        validCards.push(rmCard(id, "2016 Isuzu NPR", "Isuzu", "NPR", vin, "Salvage"));
      }

      const acceptedConflict = rmCard(
        "6001",
        "2016 Isuzu NPR",
        "Isuzu",
        "NPR",
        conflictVin,
        "Salvage",
      );

      // Invalid Salvage row with the same VIN (title disagrees with structured YMM).
      const invalidConflict = rmCard(
        "6002",
        "2017 Hino 268",
        "Isuzu",
        "NPR",
        conflictVin,
        "Salvage",
      );

      const allCards =
        order === "accepted-then-invalid"
          ? [acceptedConflict, ...validCards, invalidConflict]
          : [invalidConflict, ...validCards, acceptedConflict];

      const total = allCards.length;
      const lastPage = Math.ceil(total / 25);
      const pages: RecordedPageEntry[] = [];

      for (let p = 1; p <= lastPage; p += 1) {
        const slice = allCards.slice((p - 1) * 25, p * 25);
        const start = (p - 1) * 25 + 1;
        const end = start + slice.length - 1;
        const facetBase = p === 1 ? `${ORIGIN}/trucks/?` : `${ORIGIN}/trucks/?page_number=${p}&`;

        const nav =
          p < lastPage
            ? `<a href="${ORIGIN}/trucks/?page_number=${p + 1}">Next Page</a><a href="${ORIGIN}/trucks/?page_number=${lastPage}">Last Page</a>`
            : "";

        const pager = `<ul class="pagination"><span class="pagination-info">${start}-${end} of ${total}</span><li class="active">${p}</li>${nav}</ul>`;
        const url = p === 1 ? `${ORIGIN}/trucks/` : `${ORIGIN}/trucks/?page_number=${p}`;

        pages.push(
          rec(
            url,
            [
              `<!doctype html><html>${HEADER}`,
              `<div id="truck-filters"><div class="filter-list"></div><div class="well"></div></div>`,
              `<div id="conditionFilter"><a href="${facetBase}f-condition=nw">Salvage ${total}</a><a href="${facetBase}f-condition=c">Complete 0</a></div>`,
              `${pager}${slice.join("")}${pager}</body></html>`,
            ].join(""),
          ),
        );
      }

      const res = await Effect.runPromise(
        replayRecordedRun({
          definition: RMMDTP_SOURCE,
          recording: {
            source: "rmmdtp",
            day: DAY,
            runId: `rmmdtp-row-order-${order}`,
            pages,
          },
          priorState: {
            priorCountsByYard: new Map([["corinne", 2]]),
            priorVehiclesByYard: new Map([
              ["corinne", [makePriorVehicle(conflictVin), makePriorVehicle(departedVin)]],
            ]),
          },
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

      if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) return;

      const out = res.finalOutcome.outcomes[0];
      expect(out !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(out)).toBe(true);

      if (out !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(out)) {
        expect(out.observedCount).toBe(50);
        expect(res.vehicles).toHaveLength(50);
        expect(res.vehicles.some((v) => v.vehicle.vin === conflictVin)).toBe(false);
        expect(out.keptVehicles.map((k) => k.vin)).toEqual([conflictVin]);
      }
    }
  });
});
