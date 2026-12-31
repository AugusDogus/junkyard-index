import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { htpListingUrl, htpSliceUrl, htpStoreUrl } from "../platforms/heavytruckparts.ts";
import { replayRecordedRun, type RecordedPageEntry } from "../testing/replay.ts";
import { CSTRUCK_SOURCE } from "./cstruck.ts";

const DAY: IngestionDay = "2026-12-29";
const REF = { supplier: "7131988", store: "1" } as const;

function validVin(seq: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix8 = "1FUJGLDR";
  const suffix8 = `HL${String(200000 + seq).slice(-6)}`;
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

function rec(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "cstruck",
      day: DAY,
      runId: "cstruck-source-test",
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

function csCard(
  id: string,
  year: string,
  make: string,
  model: string,
  vin: string,
  description = "CAB &amp; CHASSIS",
): string {
  return [
    '<div class="product">',
    `<a href="/item/${make}/${model}/Vehicle-For-Sale/7131988/1/${id}"></a>`,
    `<h3><a href="/item/${make}/${model}/Vehicle-For-Sale/7131988/1/${id}">${year} ${make} ${model} Vehicle For Sale</a></h3>`,
    `<button onclick="create_estimate(7131988, ${id}, 1, 9000, '${make}', '${model}', 'empty')">E</button>`,
    `<span class="prod-attrib">VIN #: ${vin}</span>`,
    '<span class="prod-attrib">Engine: C15</span>',
    '<p class="product-price">Please Call</p>',
    '<p class="location">Sold by: C&amp;amp;S Truck Sales Location: Pukwana SD</p>',
    `<p>${description}</p>`,
    "</div>",
  ].join("");
}

describe("C&S Truck Sales source module", () => {
  test("quarantines verified mismatch VIN 3C63RRGL9LG210160 and TRAILER rows while accepting 19+ valid trucks", async () => {
    expect(CSTRUCK_SOURCE.site.sharedOriginGroup).toBe("heavytruckparts");
    expect(CSTRUCK_SOURCE.site.limits?.spacingMs?.value).toBe(1_500);

    // 19 valid trucks (meets initialMinimumCount = 19) + 2 quarantined/rejected rows = 21 total
    const cards: string[] = [
      csCard("8249", "2020", "UD", "2600", "3C63RRGL9LG210160"),
      csCard("6130", "2010", "TRAILER", "FLATBED", "1TTE5320641074484", "FLATBED"),
    ];

    for (let i = 1; i <= 19; i += 1) {
      cards.push(csCard(String(7000 + i), "2017", "Volvo", "VNL", validVin(i)));
    }

    const storeHtml = [
      "<!doctype html><html><body>",
      "C&amp;S Truck Sales | 605-894-4100 | 24988 350th Ave | Pukwana, SD 57370 USA",
      `<a href="${htpListingUrl(REF, 1)}">Complete Vehicle - 21</a>`,
      "</body></html>",
    ].join("");

    const listingHtml = `<!doctype html><html><body><div class="search_result_div">${cards.join("")}</div></body></html>`;
    const slice1 = `<!doctype html><html><body><div class="search_result_div">${cards.slice(1).join("")}</div></body></html>`;
    const slice2 = `<!doctype html><html><body><div class="search_result_div">${cards[0]}</div></body></html>`;

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: CSTRUCK_SOURCE,
        recording: {
          source: "cstruck",
          day: DAY,
          runId: "cstruck-quarantine",
          pages: [
            rec(htpStoreUrl(REF), storeHtml),
            rec(htpListingUrl(REF, 1), listingHtml),
            rec(htpSliceUrl(REF, { start: 1000, end: 2019, make: null }, 1), slice1),
            rec(htpSliceUrl(REF, { start: 2020, end: 9999, make: null }, 1), slice2),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(19);
    expect(res.vehicles[0]?.vehicle.engine).toBe("C15");
    expect(res.rejectedDetails.map((r) => [r.vin, r.reason])).toEqual([
      ["3C63RRGL9LG210160", "verified-native-VIN-mismatch"],
      ["1TTE5320641074484", "required-vehicle-identity"],
    ]);
  });

  test("holds yard when C&S native donor description drifts from CAB & CHASSIS", async () => {
    const storeHtml = [
      "<!doctype html><html><body>",
      "C&amp;S Truck Sales | 605-894-4100 | 24988 350th Ave | Pukwana, SD 57370 USA",
      `<a href="${htpListingUrl(REF, 1)}">Complete Vehicle - 1</a>`,
      "</body></html>",
    ].join("");

    const badDescHtml = `<!doctype html><html><body><div class="search_result_div">${csCard("7001", "2017", "Volvo", "VNL", validVin(1), "RETAIL SLEEPER")}</div></body></html>`;

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: CSTRUCK_SOURCE,
        recording: {
          source: "cstruck",
          day: DAY,
          runId: "cstruck-bad-desc",
          pages: [rec(htpStoreUrl(REF), storeHtml), rec(htpListingUrl(REF, 1), badDescHtml)],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(res.finalOutcome)) return;

    const out = res.finalOutcome.outcomes?.[0];
    expect(out !== undefined && VerifiedYardOutcomes.$is("KeptYard")(out)).toBe(true);
    expect(res.vehicles).toHaveLength(0);
  });
});
