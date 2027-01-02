import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { RTP_SOURCE } from "./rtp.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://upullandsave.com";

const LOCATIONS = [
  {
    code: "595",
    home: `${ORIGIN}/lexington-ky/rtp-pick-a-part/`,
    city: "Lexington",
    state: "KY",
    zip: "40511",
    lat: "38.06",
    lng: "-84.49",
  },
  {
    code: "1189",
    home: `${ORIGIN}/maiden-nc/rtp-pick-a-part/`,
    city: "Maiden",
    state: "NC",
    zip: "28650",
    lat: "35.57",
    lng: "-81.21",
  },
  {
    code: "232",
    home: `${ORIGIN}/hebron-ky/rtp-pick-a-part/`,
    city: "Hebron",
    state: "KY",
    zip: "41048",
    lat: "39.06",
    lng: "-84.70",
  },
  {
    code: "265",
    home: `${ORIGIN}/louisville-ky/rtp-pick-a-part/`,
    city: "Louisville",
    state: "KY",
    zip: "40219",
    lat: "38.14",
    lng: "-85.68",
  },
  {
    code: "298",
    home: `${ORIGIN}/savannah-tn/raceway-pik-a-part/`,
    city: "Savannah",
    state: "TN",
    zip: "38372",
    lat: "35.22",
    lng: "-88.24",
  },
] as const;

function contextHtml(yardCode: string): string {
  const themeOptions = {
    locations: LOCATIONS.map((l) => ({
      options: { active: true },
      label: { long_label: `RTP ${l.city}`, short_label: "RTP" },
      address: {
        street_address: "100 Yard Rd",
        city: l.city,
        state: l.state,
        zip: l.zip,
        latitude: l.lat,
        longitude: l.lng,
      },
      contact: { phone: "555-123-4567", email: "info@upullandsave.com" },
      links: { home: l.home, inventory: `${l.home}inventory/` },
      integrations: { yardsmart: { use_yardsmart: true, yard_id: l.code } },
    })),
  };

  return [
    "<!doctype html><html><body>",
    `<input class="search-form-yard-id" value="${yardCode}" />`,
    `<script>$rtp.o.theme_options = ${JSON.stringify(themeOptions)};`,
    `$rtp.o.ajax = { url: '${ORIGIN}/wp-admin/admin-ajax.php', nonce: 'nonce${yardCode}', actions: ["inventory"] };</script>`,
    "</body></html><!-- trailing cache note -->",
  ].join("");
}

function ajaxBody(yardCode: string, offset = 0): string {
  const draw = offset / 100 + 1;

  return new URLSearchParams({
    action: "inventory",
    api_call: "getInventoryDatatablesArray",
    _ajax_nonce: `nonce${yardCode}`,
    draw: String(draw),
    start: String(offset),
    length: "100",
    "params[yard_id]": yardCode,
    "params[year]": "false",
    "params[make]": "false",
    "params[model]": "false",
    "params[log]": "false",
    "search[value]": "",
    "search[regex]": "false",
    "order[0][column]": "5",
    "order[0][dir]": "asc",
    "columns[5][data]": "stock_number",
  }).toString();
}

const MINIMUM_BY_YARD = new Map<string, number>([
  ["595", 124],
  ["1189", 267],
  ["232", 372],
  ["265", 89],
  ["298", 148],
]);

describe("rtp unified-engine source", () => {
  test("discovers all 5 yards with per-yard minimums, publishes healthy yards, and holds an empty YardSmart sync (5764046c2)", async () => {
    expect(RTP_SOURCE.site.userAgentProfile).toBe("bot");

    const pages: RecordedPageEntry[] = [];

    for (const [idx, loc] of LOCATIONS.entries()) {
      pages.push({
        envelope: {
          version: 1,
          source: "rtp",
          day: DAY,
          runId: "rtp-test",
          request: { method: "GET", url: `${loc.home}inventory/`, requestBody: null },
          response: {
            status: 200,
            finalUrl: `${loc.home}inventory/`,
            headers: { "content-type": "text/html; charset=UTF-8" },
          },
        },
        bodyText: contextHtml(loc.code),
      });

      if (loc.code === "298") {
        // Simulate yard 298 hitting an empty YardSmart sync window (recordsTotal=0 on offset 0).
        pages.push({
          envelope: {
            version: 1,
            source: "rtp",
            day: DAY,
            runId: "rtp-test",
            request: {
              method: "POST",
              url: `${ORIGIN}/wp-admin/admin-ajax.php`,
              requestBody: ajaxBody(loc.code, 0),
            },
            response: {
              status: 200,
              finalUrl: `${ORIGIN}/wp-admin/admin-ajax.php`,
              headers: { "content-type": "text/html; charset=UTF-8" },
            },
          },
          bodyText: JSON.stringify({ draw: "1", recordsTotal: 0, recordsFiltered: 0, data: [] }),
        });
        continue;
      }

      const count = MINIMUM_BY_YARD.get(loc.code) ?? 100;

      for (let offset = 0; offset < count; offset += 100) {
        const batchLen = Math.min(100, count - offset);
        const draw = offset / 100 + 1;

        const data = Array.from({ length: batchLen }, (_, j) => {
          const seq = offset + j;

          return {
            id: String(10000 + idx * 1000 + seq),
            yard_id: loc.code,
            stock_number: `2026${String(idx).padStart(2, "0")}${String(seq).padStart(6, "0")}`,
            year: "2015",
            make: "Honda",
            model: "CR-V/EX",
            color: "DARK BLUE",
            vin: `1HGCM8263${idx}A${String(100000 + seq).slice(-6)}`,
            yard_row: "A12",
            date_set: "2026-12-28 09:15:00",
            active: "1",
            status: "set",
            images: [{ full: `${ORIGIN}/yardsmart/${loc.code}/${10000 + idx * 1000 + seq}/1.jpg` }],
          };
        });

        pages.push({
          envelope: {
            version: 1,
            source: "rtp",
            day: DAY,
            runId: "rtp-test",
            request: {
              method: "POST",
              url: `${ORIGIN}/wp-admin/admin-ajax.php`,
              requestBody: ajaxBody(loc.code, offset),
            },
            response: {
              status: 200,
              finalUrl: `${ORIGIN}/wp-admin/admin-ajax.php`,
              headers: { "content-type": "text/html; charset=UTF-8" },
            },
          },
          bodyText: JSON.stringify({
            draw: String(draw),
            recordsTotal: count,
            recordsFiltered: count,
            data,
          }),
        });
      }
    }

    const recording: RecordedRun = { source: "rtp", day: DAY, runId: "rtp-test", pages };

    const res = await Effect.runPromise(replayRecordedRun({ definition: RTP_SOURCE, recording }));

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(124 + 267 + 372 + 89);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const accepted = res.finalOutcome.outcomes.filter(VerifiedYardOutcomes.$is("AcceptedYard"));
      const kept = res.finalOutcome.outcomes.filter(VerifiedYardOutcomes.$is("KeptYard"));

      expect(accepted.length).toBe(4);
      expect(kept.length).toBe(1);
      expect(kept[0]?.code).toBe("298");
      expect(kept[0]?.reason).toBe("unreadable-opening");

      for (const acc of accepted) {
        expect(acc.yard.initialMinimumCount).toBe(MINIMUM_BY_YARD.get(acc.yard.code) ?? -1);
      }

      // The site's address is reported and never replaces ours.
      expect(accepted[0]?.yard.address).toBe("351 E 7th St.");
      expect(res.finalOutcome.contactChecks[0]?.changes).toContainEqual({
        field: "address",
        ours: "351 E 7th St.",
        theirs: "100 Yard Rd",
      });
      expect(res.finalOutcome.contactChecks.map((c) => c.yard)).not.toContain("298");
    }

    const lex = res.vehicles.find((v) => v.vehicle.locationCode === "595")?.vehicle;

    expect(lex?.detailsUrl).toBe(
      `${ORIGIN}/lexington-ky/rtp-pick-a-part/inventory/2015/Honda/CR-V_F_EX/`,
    );
    expect(lex?.availableDate).toBe("2026-12-28T00:00:00.000Z");
    expect(lex?.color).toBe("Dark Blue");
  });
});
