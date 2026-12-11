import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect, Schema } from "effect";
import { invalidNorthwest, runNorthwestCensus } from "./census.ts";
import { northwestHash, parseNorthwestDirectory, parseNorthwestModel } from "./documents.ts";
import {
  type NorthwestOrdinaryManifest,
  northwestDocumentKey,
  northwestInventoryDigest,
  northwestPredecessorKey,
  replayNorthwestOrdinary,
} from "./ordinary.ts";
import {
  NORTHWEST_CENSUS_CONTRACT,
  NORTHWEST_DAY_MS,
  northwestModelKey,
  northwestTerminalCensus,
} from "./predecessor.ts";
import { NORTHWEST_MAKES, NORTHWEST_ROOT } from "./yard.ts";

const saved = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      evidenceKind: Schema.Literal("browserDOM-with-rawHTTP-witnesses"),
      models: Schema.Array(
        Schema.Struct({
          url: Schema.String,
          model: Schema.String,
          count: Schema.Number,
          raw: Schema.NullOr(Schema.String),
          heading: Schema.NullOr(Schema.String),
          rows: Schema.Array(
            Schema.Struct({
              html: Schema.String,
              inquiryNativeLabel: Schema.NullOr(Schema.String),
              destinations: Schema.Array(
                Schema.Struct({
                  literal: Schema.NullOr(Schema.String),
                  href: Schema.String,
                  text: Schema.String,
                }),
              ),
            }),
          ),
        }),
      ),
      rawCaptures: Schema.Array(Schema.Struct({ url: Schema.String, raw: Schema.String })),
    }),
  ),
)(
  gunzipSync(
    readFileSync(
      new URL(
        "../../../../../src/server/ingestion/northwest-test-fixtures/qualified-census.json.gz",
        import.meta.url,
      ),
    ),
    { maxOutputLength: 32 * 1024 * 1024 },
  ).toString("utf8"),
);

const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const rawByUrl = new Map(saved.rawCaptures.map((c) => [c.url, c.raw]));
const directoryRaw = rawByUrl.get(NORTHWEST_MAKES);

if (!directoryRaw) throw new Error("Missing actual Northwest make-directory response");

const makes = parseNorthwestDirectory(directoryRaw, "makes");

// Browser observations retained original row HTML, native links and inquiry claims.
// Only the surrounding test document/card envelopes are reconstructed. They are
// not represented as raw HTTP evidence; separate real responses test that boundary.
const envelope = (content: string) =>
  `<!doctype html><html><head><script>var urgid = 'AK01'; var iisHomeUrl = 'northwestautoparts.com';</script></head><body>${content}<footer>Northwest Auto Parts 5700 Camelot Drive Anchorage, AK 99504 907-333-6531</footer></body></html>`;

const pages = new Map(rawByUrl);

for (const make of makes) {
  const url = "https://northwestautoparts.com" + make.path;

  if (!pages.has(url))
    pages.set(
      url,
      envelope(
        saved.models
          .filter((m) => new URL(m.url).pathname.startsWith(make.path + "/"))
          .map(
            (m) =>
              `<a class="iis-center-block" href="${escape(m.url)}">${escape(m.model)} <span class="badge">${m.count}</span></a>`,
          )
          .join(""),
      ),
    );
}

for (const model of saved.models) {
  pages.set(
    model.url,
    model.raw ??
      envelope(
        `<h1>${escape(model.heading ?? "")}</h1>` +
          (model.rows.length
            ? model.rows
                .map(
                  (row) =>
                    `<div class="card card-price"><div class="car-details">${row.html}</div>${row.destinations.map((d) => `<a href="${escape(d.literal ?? d.href)}">${escape(d.text)}</a>`).join("")}${row.inquiryNativeLabel === null ? "" : `<button data-vehicle="${escape(row.inquiryNativeLabel)}">Inquire</button>`}</div>`,
                )
                .join("")
            : "<h3>No Results Found. Try Browsing Our Parts Or Search Again</h3>"),
      ),
  );
}

const day = Math.floor(Date.parse("2026-11-14") / 86_400_000);

const independentlyReviewedMembership =
  "2a3f6f2ea8ae6f6cee8e6e035e7629c747e258d820950ecdabd93b97340b94b2";

test("replays all opening and closing controls in the historical browser-DOM census", async () => {
  const urls: string[] = [];

  const result = await Effect.runPromise(
    runNorthwestCensus(day, null, (ordinal, url) => {
      const body = pages.get(url);
      expect(ordinal).toBe(urls.length);
      urls.push(url);

      return body === undefined
        ? Effect.fail(invalidNorthwest("Missing historical witness " + url))
        : Effect.succeed(body);
    }),
  );

  expect(urls.slice(0, 2)).toEqual([NORTHWEST_ROOT, NORTHWEST_MAKES]);
  expect(urls.slice(372, 374)).toEqual([NORTHWEST_ROOT, NORTHWEST_MAKES]);
  expect(result.evidence).toEqual({
    requests: 380,
    makes: 36,
    models: 334,
    modelConfirmations: 6,
    missingDonors: 26,
    advertised: 6960,
    covered: 6934,
    replayReference: 0,
    replayCovered: 0,
  });
  expect(result.accounting).toEqual({
    recordsProcessed: 6934,
    recordsRejected: 246,
    duplicateVehicles: 0,
  });
  expect(result.vehicles).toHaveLength(6688);
  expect(result.vehicles.filter((v) => v.imageUrl)).toHaveLength(138);
  expect(northwestHash(result.vehicles.map((v) => v.vin).sort())).toBe(
    independentlyReviewedMembership,
  );
});

test("fails a wrong AK01 owner and a model whose closing response changed", async () => {
  for (const [target, replacement, reason] of [
    [0, (raw: string) => raw.replaceAll("AK01", "AR18"), /AK01 supplier/],
    [
      374,
      (raw: string) => raw.replace('class="card card-price"', 'class="card broken"'),
      /closing model changed|donor universe/,
    ],
  ] as const) {
    const run = runNorthwestCensus(day, null, (ordinal, url) => {
      const body = pages.get(url);

      if (body === undefined)
        return Effect.fail(invalidNorthwest("Missing historical witness " + url));

      return Effect.succeed(ordinal === target ? replacement(body) : body);
    });

    const failure = await Effect.runPromise(Effect.flip(run));
    expect(failure.message).toMatch(reason);
  }
});

function fixtureBody(url: string) {
  const raw = pages.get(url);

  if (raw === undefined) throw new Error("Missing Northwest historical witness " + url);

  return raw;
}

test("matches each repeated URL by winning ordinal and rejects a tampered archive", async () => {
  // Synthetic receipt timings over the archived DOM corpus exercise the archive
  // contract. They are not an ordinary capture or proof of browser dispatch.
  const baseline = {
    source: "northwest",
    version: 1,
    phase: "complete",
    census: {
      contract: NORTHWEST_CENSUS_CONTRACT,
      day: day - 1,
      models: makes.flatMap((make) =>
        parseNorthwestDirectory(
          fixtureBody("https://northwestautoparts.com" + make.path),
          "models",
          make,
        ).map((model) => {
          const page = parseNorthwestModel(
            fixtureBody("https://northwestautoparts.com" + model.path),
            make,
            model,
          );

          return {
            key: northwestModelKey(make, model),
            count: model.count,
            readDay: day - 1,
            expected: Math.max(model.count, page.records.length),
            lowSince: null,
            lowCount: null,
            lowRise: null,
            ceiling: null,
            ceilingSince: null,
            recheck: false,
            surplusConfirmed: true,
            confirmed: page.records.length < model.count,
            page,
          };
        }),
      ),
    },
  };

  const cursor = Buffer.from(JSON.stringify(baseline));
  const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const startedAt = day * NORTHWEST_DAY_MS + 60_000;
  const sourceRun = "57f1468f-f7bf-4a74-ae32-62b79bc7fa66";
  const previousRun = "57f1468f-f7bf-4a74-ae32-62b79bc7fa67";
  const candidateRunId = "57f1468f-f7bf-4a74-ae32-62b79bc7fa68";
  const documents: NorthwestOrdinaryManifest["documents"][number][] = [];
  const bodies = new Map<number, Uint8Array>();

  const initial = await Effect.runPromise(
    runNorthwestCensus(day, northwestTerminalCensus(cursor.toString()), (ordinal, url) => {
      const raw = fixtureBody(url);
      const bytes = Buffer.from(raw);
      const sentAt = startedAt + ordinal * 10;
      documents.push({
        ordinal,
        url,
        browserRequestId: "fixture-session:" + ordinal,
        sentAt,
        receivedAt: sentAt + 1,
        finishedAt: sentAt + 2,
        status: 200,
        mimeType: "text/html",
        method: "GET",
        bytes: bytes.length,
        sha256: sha(bytes),
      });
      bodies.set(ordinal, bytes);

      return Effect.succeed(raw);
    }),
  );

  expect(initial.evidence.requests).toBe(374);
  expect(initial.evidence.modelConfirmations).toBe(0);
  expect(initial.evidence.replayCovered).toBe(6934);
  expect(documents[372]?.url).toBe(documents[0]?.url);

  const manifest = {
    source: "northwest",
    evidenceKind: "ordinary-browser-response",
    legacyRunId: sourceRun,
    sourceRunId: sourceRun + ":northwest",
    day: "2026-11-14",
    startedAt,
    completedAt: startedAt + 10_000,
    ordinaryClock: { commitStartedAt: startedAt + 20_000, publishedAt: startedAt + 30_000 },
    predecessor: {
      runId: previousRun,
      sourceRunId: previousRun + ":northwest",
      publishedAt: startedAt - NORTHWEST_DAY_MS,
      accepted: 6688,
      cursor: { bytes: cursor.length, sha256: sha(cursor) },
    },
    requests: 374,
    accepted: 6688,
    ...initial.accounting,
    inventorySha256: northwestInventoryDigest(initial.vehicles),
    modelsSha256: initial.modelsSha256,
    documents,
  } satisfies NorthwestOrdinaryManifest;

  const raw = Buffer.from(JSON.stringify(manifest));

  const release = {
    candidateRunId,
    legacyRunId: sourceRun,
    day: manifest.day,
    manifestSha256: sha(raw),
  };

  const objects = new Map([[northwestPredecessorKey(release, manifest), cursor]]);

  for (const document of documents) {
    const body = bodies.get(document.ordinal);

    if (body) objects.set(northwestDocumentKey(release, document), Buffer.from(body));
  }

  const read = (key: string) => {
    const body = objects.get(key);

    return body === undefined
      ? Effect.fail(invalidNorthwest("Missing archive object " + key))
      : Effect.succeed(body);
  };

  const replay = replayNorthwestOrdinary(release, raw, read);
  expect((await Effect.runPromise(replay)).result.vehicles).toHaveLength(6688);

  const repeated = documents[372];

  if (!repeated) throw new Error("Missing closing root");
  objects.set(northwestDocumentKey(release, repeated), Buffer.from("tampered"));
  expect((await Effect.runPromise(Effect.flip(replay))).message).toMatch(/sealed length or digest/);
});
