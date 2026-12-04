import { expect, test } from "bun:test";
import { PICKAPARTVA_CATALOG } from "@junkyard-index/crawlers/pickapartva-yard";
import { Effect, Result } from "effect";
import { sha256 } from "../native-archive/body.ts";
import {
  matchPickapartvaClosure,
  pickapartvaDocumentsDigest,
  type PickapartvaAcceptance,
} from "./closure.ts";

const card = (vin: string, stock: string, location: string) =>
  `<div class="card card-price" id="${stock}"><div class="car-details-uPull"><b>Stock:</b> ${stock}<br><b>Year:</b> 2010<br><b>Make/Model :</b> FORD FOCUS<br><b>Vin :</b> ${vin}<br><b>Location:</b> ${location}<br><b>Set Date:</b> 2026-12-01<br></div></div>`;

const north = "1FAHP3FN0AW100000";
const south = "1FAHP3FN0AW100001";

const body = `<html><body>
<h1>Search Our Vehicles</h1><h2>U-Pull-It Inventory</h2>
<p>Vehicles listed in rows 700 - 799, rows 900 &#8211; 999 and rows 1-99 are not U-Pick vehicles.</p>
<select class="upullsimpleMake"><option value="ANY">ANY</option><option value="FORD">FORD</option></select>
<select class="upullsimpleLocation"><option value="ANY" selected>ANY</option><option value="TT87">Fredericksburg</option><option value="UU81">Stafford</option></select>
<form action="/inventory/ANY/ANY/" class="iis-upull-search-form" method="get"><input name="k" value="1"><input name="id" value="ANY"><input name="search" value=""></form>
<ul class="pagination"><li class="page-item active"><a class="page-link" href="/inventory/ANY/ANY/?k=1&amp;id=ANY&amp;pagenum=1">1</a></li></ul>
${card(north, "PAP100000", "Fredericksburg")}${card(south, "PAP100001", "Stafford")}
<footer>Pick-A-Part Recycled Auto Parts Our Locations Fredericksburg 540-693-1028 9001 Patriot Hwy Fredericksburg, VA 22407 Stafford 540-659-6800 164 Norman Rd. Stafford, VA 22554</footer>
<script>var iisupullurgid = 'TT87,UU81';</script>
</body></html>`;

const runId = "2cf5963e-0e89-40e8-b1cf-8314f9114053";
const time = Date.parse("2026-12-02T07:00:00Z");

const opening = {
  attemptId: "aed11282-8726-4196-951f-a02fac2e1747",
  url: PICKAPARTVA_CATALOG,
  sha256: sha256(body),
  logicalKeySha256: sha256("first"),
  bytes: Buffer.byteLength(body),
};

const closing = {
  ...opening,
  attemptId: "0a713e41-600e-4c6e-88eb-420e781d340b",
  logicalKeySha256: sha256("last"),
};

const expected = {
  source: "pickapartva",
  day: "2026-12-02",
  runId,
  sourceRunId: runId + ":pickapartva",
  status: "success",
  acceptanceStatus: "accepted",
  phase: "complete",
  documentSha256: pickapartvaDocumentsDigest([opening, closing]),
  startedAt: time,
  completedAt: time + 10,
  commitStartedAt: time + 20,
  publishedAt: time + 30,
  publicationSequence: 1,
  pages: 1,
  processed: 2,
  unique: 2,
  rejected: 0,
  duplicates: 0,
  yards: [
    { code: "TT87", accepted: 1, vinSha256: sha256(JSON.stringify([north])) },
    { code: "UU81", accepted: 1, vinSha256: sha256(JSON.stringify([south])) },
  ],
} as const satisfies typeof PickapartvaAcceptance.Type;

const manifest = { version: 1, acceptance: expected, documents: [opening, closing] } as const;

const load = (input: { attemptId: string }) =>
  Effect.succeed(
    input.attemptId === opening.attemptId
      ? { body, sentAt: time + 1, finishedAt: time + 2 }
      : { body, sentAt: time + 3, finishedAt: time + 4 },
  );

test("stages both yards only after original controls and per-yard VINs match", async () => {
  const result = await Effect.runPromise(matchPickapartvaClosure(manifest, expected, load));

  expect(
    result.parts.map((part) => part.vehicles.map(({ vin, locationCode }) => [vin, locationCode])),
  ).toEqual([
    [
      [north, "TT87"],
      [south, "UU81"],
    ],
  ]);
  expect(result.parts[0]?.yards.map((yard) => yard.code)).toEqual(["TT87", "UU81"]);
});

test("rejects equal-count yard VIN swaps and missing closing controls", async () => {
  const swap = {
    ...expected,
    yards: [
      { ...expected.yards[0], vinSha256: expected.yards[1].vinSha256 },
      { ...expected.yards[1], vinSha256: expected.yards[0].vinSha256 },
    ],
  } as const;

  for (const bad of [
    { ...manifest, acceptance: swap },
    { ...manifest, documents: [opening] } as const,
    { ...manifest, documents: [opening, opening] } as const,
    {
      ...manifest,
      documents: [opening, { ...closing, sha256: opening.logicalKeySha256 }],
    } as const,
  ]) {
    const actual = await Effect.runPromise(
      Effect.result(
        matchPickapartvaClosure(
          {
            ...bad,
            acceptance: {
              ...bad.acceptance,
              documentSha256: pickapartvaDocumentsDigest(bad.documents),
            },
          },
          { ...bad.acceptance, documentSha256: pickapartvaDocumentsDigest(bad.documents) },
          load,
        ),
      ),
    );

    expect(Result.isFailure(actual)).toBe(true);
  }
});

test("the winning terminal cursor must pin the ordered physical observations", async () => {
  const actual = await Effect.runPromise(
    Effect.result(
      matchPickapartvaClosure({ ...manifest, documents: [closing, opening] }, expected, load),
    ),
  );

  expect(Result.isFailure(actual)).toBe(true);
});

test("each yard retains the update time captured by its accepted checkpoint", async () => {
  const acceptance = {
    ...expected,
    yards: [
      { ...expected.yards[0], updatedAt: time + 5 },
      { ...expected.yards[1], updatedAt: time + 6 },
    ],
  } as const;

  const result = await Effect.runPromise(
    matchPickapartvaClosure({ ...manifest, acceptance }, acceptance, load),
  );

  expect(
    result.parts.flatMap((part) => part.yards.map((yard) => [yard.code, yard.updatedAt])),
  ).toEqual([
    ["TT87", time + 5],
    ["UU81", time + 6],
  ]);

  const expired = {
    ...acceptance,
    yards: [{ ...acceptance.yards[0], updatedAt: time - 1 }, acceptance.yards[1]],
  } as const;

  const rejected = await Effect.runPromise(
    Effect.result(matchPickapartvaClosure({ ...manifest, acceptance: expired }, expired, load)),
  );

  expect(Result.isFailure(rejected)).toBe(true);
});
