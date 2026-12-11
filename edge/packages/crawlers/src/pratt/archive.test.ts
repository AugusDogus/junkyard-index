import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import {
  ordinaryArchivePrefix,
  ordinaryDocumentPath,
  ordinarySha256,
} from "../ordinary-document.ts";
import { type PrattOrdinaryRelease, PrattError, replayPrattArchive } from "./archive.ts";
import { PRATT_ARRIVALS, PRATT_MAKES, PRATT_ORIGIN } from "./html.ts";

const html = (body: string, title = "") =>
  `<!doctype html><html><head><title>${title}</title></head><body>${body}<script>var urgid="AR18";</script></body></html>`;

const region = (body: string) => `<div id="iiscont">${body}</div>`;

const link = (path: string, title: string, count: number) =>
  `<a href="${path}">${title} <span class="badge">${count}</span></a>`;

const code = (number: number) => String(number).padStart(6, "0");
const folds = Array.from({ length: 5 }, (_, index) => "FOCUS" + index);
const empty = `<h3>No Results Found. Try Browsing Our Parts Or Search Again</h3>`;

const body = (model: string, index: number) =>
  html(
    region(
      `<div class="card-deck">${Array.from({ length: 400 }, (_, offset) => {
        const stock = code(index * 400 + offset);
        const vin = "1FAHP3FN0AW" + stock;

        return `<div class="card-price"><div class="car-details"><b>Year</b> 2010<br>
      <b>Make/Model</b> FORD ${model}<br><b>VIN</b> ${vin}<br>
      </div><a href="/parts/FORD/${model}/${stock}/2010">See Parts</a>
      <button data-vehicle="2010 FORD ${model} - VIN ${vin}">Inquiry</button></div>`;
      }).join("")}</div>`,
    ),
  );

function fixture() {
  const urls = [
    [PRATT_ORIGIN + "/", html("Pratt's Auto Salvage 170 Industrial Dr Hoxie 72433")],
    [PRATT_ARRIVALS, html(empty, "Latest Arrivals | Pratt's Auto Salvage")],
    [
      PRATT_MAKES,
      html(region(`<div class="iisMakesMenu">${link("/parts/FORD/", "FORD", 2000)}</div>`)),
    ],
    [
      PRATT_ORIGIN + "/parts/FORD/",
      html(
        region(
          `<div id="menumodellist">${folds.map((model) => link("/parts/FORD/" + model + "/", model, 400)).join("")}</div>`,
        ),
      ),
    ],
    ...folds.map((model, index) => [
      PRATT_ORIGIN + "/parts/FORD/" + model + "/",
      body(model, index),
    ]),
  ];

  return urls.map(([url, html]) => {
    if (!url || !html) throw new Error("Expected a complete synthetic donor document.");

    const bytes = new TextEncoder().encode(html);

    return {
      bytes,
      receipt: { url, sha256: ordinarySha256(bytes), bytes: bytes.byteLength },
    };
  });
}

const legacyRunId = "2cf5963e-0e89-40e8-b1cf-8314f9114053";
const candidateRunId = "aed11282-8726-4196-951f-a02fac2e1747";
const priorRunId = "0a713e41-600e-4c6e-88eb-420e781d340b";
const ts = Date.parse("2026-12-02T07:00:00.000Z");

function prepare(
  source = fixture(),
  expectedVins = Array.from({ length: 2000 }, (_, index) => "1FAHP3FN0AW" + code(index)),
) {
  const documents = source.map(({ receipt }) => receipt);

  const manifest = {
    source: "pratt",
    legacyRunId,
    sourceRunId: legacyRunId + ":pratt",
    candidateRunId,
    day: "2026-12-02",
    startedAt: ts,
    completedAt: ts + 5,
    ordinaryClock: { commitStartedAt: ts + 6, publishedAt: ts + 7 },
    previous: {
      runId: priorRunId,
      sourceRunId: priorRunId + ":pratt",
      accepted: 2000,
      publishedAt: ts - 1,
    },
    publicationSequence: 1,
    cursorSha256: ordinarySha256("synthetic winning cursor"),
    ordinarySnapshotSha256: ordinarySha256(
      JSON.stringify([expectedVins.map((vin) => JSON.stringify([vin, "hoxie"])), []]),
    ),
    documentsSha256: ordinarySha256(
      JSON.stringify(documents.map(({ url, sha256, bytes }) => [url, sha256, bytes])),
    ),
    requests: documents.length,
    bytes: documents.reduce((sum, doc) => sum + doc.bytes, 0),
    accepted: 2000,
    recordsProcessed: 2000,
    recordsRejected: 0,
    duplicateVehicles: 0,
    activeVinSha256: ordinarySha256(JSON.stringify(expectedVins)),
    documents,
  };

  const bytes = new TextEncoder().encode(JSON.stringify(manifest));

  const release = {
    legacyRunId,
    candidateRunId,
    day: "2026-12-02",
    manifestSha256: ordinarySha256(bytes),
  } satisfies PrattOrdinaryRelease;

  const prefix = ordinaryArchivePrefix("pratt", release);

  const documentsByKey = new Map(
    source.map((row) => [prefix + ordinaryDocumentPath(row.receipt), row.bytes]),
  );

  return replayPrattArchive(release, bytes, (key) => {
    const body = documentsByKey.get(key);

    return body
      ? Effect.succeed(body)
      : Effect.fail(
          new PrattError({ operation: "synthetic archive", message: "Missing document." }),
        );
  });
}

test("replays all five models and matches the accepted Hoxie VIN roster", async () => {
  const { result } = await Effect.runPromise(prepare());

  expect(result.yards[0]?.code).toBe("hoxie");
  expect(result.vehicles).toHaveLength(2000);
  expect(result.evidence).toMatchObject({ requests: 9, makes: 1, models: 5 });
});

test("holds a wrong VIN snapshot, unsequenced body, or badged empty control", async () => {
  const source = fixture();
  const last = source.at(-1);

  if (!last) throw new Error("Synthetic native graph did not include a final model.");

  const missing = source.slice(0, -1);
  const bytes = new TextEncoder().encode(html(region(empty)));

  const badgedEmpty = {
    bytes,
    receipt: { ...last.receipt, sha256: ordinarySha256(bytes), bytes: bytes.byteLength },
  };

  for (const candidate of [
    prepare(source, []),
    prepare([last, ...missing]),
    prepare([...missing, badgedEmpty]),
  ]) {
    const result = await Effect.runPromise(Effect.result(candidate));

    expect(Result.isFailure(result)).toBe(true);
  }
});
