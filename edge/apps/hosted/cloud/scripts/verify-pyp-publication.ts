import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { PypDailyError, type PypDayManifest } from "@junkyard-index/crawlers/pyp-daily";
import { Config, Effect, Redacted, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { type PypArchiveStore, replayPypArchive } from "../src/pyp/archive.ts";
import {
  openPypArchive,
  preparePypCensus,
  pypCensusIdentity,
  PypPublication,
} from "../src/pyp/publication.ts";
import {
  openSourceCensus,
  publishSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "../src/publication/source.ts";
import { PypFilterResponse, PypLocation } from "@junkyard-index/crawlers/pyp-native";

const fixtures = new URL("../../../../../src/server/ingestion/pyp-test-fixtures/", import.meta.url);

const locations = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(PypLocation)))(
  await Bun.file(new URL("riverside-location.json", fixtures)).text(),
);

const filter = Schema.decodeUnknownSync(Schema.fromJsonString(PypFilterResponse))(
  await Bun.file(new URL("riverside-filter.json", fixtures)).text(),
);

const day = "2026-08-11";
const start = Date.parse(day + "T07:00:00Z");
const runId = randomUUID();
const prefix = "archive/pyp/" + day + "/" + runId;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function nativeFixture() {
  const directory = locations[0];
  const sample = filter.ResponseData.Vehicles[0];
  assert(directory && sample);
  const objects = new Map<string, string>();
  let at = start;

  function body(data: typeof locations | typeof filter) {
    const text = JSON.stringify(data);
    const sha256 = hash(text);
    objects.set(prefix + "/bodies/" + sha256, text);

    return { sha256, bytes: Buffer.byteLength(text), attemptId: randomUUID(), receivedAt: ++at };
  }

  const roster = Array.from({ length: 20 }, (_, i) => ({
    ...directory,
    LocationCode: String(1200 + i),
  }));

  const chunks = [roster.slice(0, 10), roster.slice(10)].map((group) => ({
    directory: body(roster),
    pages: group.map(({ LocationCode: yard }) => {
      const rows = Array.from({ length: yard === "1219" ? 0 : 270 }, (_, i) => ({
        ...sample,
        YardCode: yard,
        Vin: "VIN" + yard + "-" + i,
        InYardDate: day,
      }));

      if (yard === "1201")
        rows.push({ ...sample, YardCode: yard, Vin: "VIN1200-0", InYardDate: day });

      if (yard === "1202") rows.push({ ...sample, YardCode: yard, Vin: "", InYardDate: day });

      const data = {
        ...filter,
        ResponseData: {
          ...filter.ResponseData,
          Request: { ...filter.ResponseData.Request, YardCode: [yard] },
          Vehicles: rows,
        },
      };

      return { yard, page: 0, body: body(data) };
    }),
  }));

  const manifest: PypDayManifest = {
    version: 1,
    source: "pyp",
    day,
    runId,
    startedAt: start,
    closedAt: at,
    chunks,
  };

  const text = JSON.stringify(manifest);
  const manifestSha256 = hash(text);
  objects.set(prefix + "/manifest/" + manifestSha256, text);

  const store: PypArchiveStore = {
    read: (key, max) =>
      Effect.gen(function* () {
        const text = objects.get(key);

        if (text === undefined || Buffer.byteLength(text) > max)
          return yield* new PypDailyError({ message: "Fixture object missing or oversized." });

        return new TextEncoder().encode(text);
      }),
    create: (key, body) =>
      Effect.sync(() => {
        if (objects.has(key)) return false;
        objects.set(key, body);

        return true;
      }),
  };

  return { objects, store, input: { day, runId, manifestSha256 } };
}

const exercise = Effect.gen(function* () {
  const { input, store, objects } = nativeFixture();

  const replay = yield* replayPypArchive(
    input,
    "pyp-" + day + "-" + runId,
    store,
    (_name, work) => work,
  );

  const release = yield* Schema.decodeUnknownEffect(PypPublication)({
    ...input,
    candidateRunId: randomUUID(),
    resultSha256: replay.result.sha256,
    startedAt: start,
    ordinaryClock: { commitStartedAt: start + 600000, publishedAt: start + 610000 },
    predecessor: { publishedAt: start - 86400000, accepted: 5130 },
    accepted: 5130,
    processed: 5131,
    rejected: 0,
    duplicates: 1,
    pages: 20,
  });

  assert.equal(replay.raw, 5132);
  assert(
    Result.isFailure(
      yield* Effect.result(
        openPypArchive({ ...release, resultSha256: "f".repeat(64) }, store.read),
      ),
    ),
  );
  assert(
    Result.isFailure(
      yield* Effect.result(openPypArchive({ ...release, duplicates: 0 }, store.read)),
    ),
  );
  const archive = yield* openPypArchive(release, store.read);
  const plan = yield* preparePypCensus(release, archive);
  const id = pypCensusIdentity(release);
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,0)`;
  yield* seedSourceCensusBaseline({
    source: "pyp",
    runId: "previous",
    publishedAt: release.predecessor.publishedAt,
    accepted: release.predecessor.accepted,
    sha256: "b".repeat(64),
    yards: archive.codes.map((code) => ({ code, accepted: code === "1219" ? 0 : 270 })),
  });
  yield* openSourceCensus(plan);
  const pageKey = "staging/pyp/" + day + "/" + runId + "/pages/3.json";
  const original = objects.get(pageKey);
  assert(original);
  objects.set(pageKey, original.replace("VIN1203-0", "VIN1203-X"));
  assert(Result.isFailure(yield* Effect.result(archive.part(3))));
  objects.set(pageKey, original);

  for (let i = release.pages - 1; i > 0; i--)
    yield* stageSourceCensusPart(id, yield* archive.part(i));
  assert(Result.isFailure(yield* Effect.result(publishSourceCensus(id))));
  assert.deepEqual(yield* sql`SELECT count(*)::integer n FROM inventory.vehicle`, [{ n: 0 }]);
  yield* stageSourceCensusPart(id, yield* archive.part(0));
  yield* sql`UPDATE inventory.source_census_baseline SET published_at=published_at+1 WHERE source='pyp'`;
  assert(Result.isFailure(yield* Effect.result(publishSourceCensus(id))));
  yield* sql`UPDATE inventory.source_census_baseline SET published_at=published_at-1 WHERE source='pyp'`;
  const receipt = yield* publishSourceCensus(id);
  assert.equal(receipt.accepted, 5130);
  assert.equal(receipt.observed, 5130);
  assert.equal(receipt.yards, 20);
  assert.deepEqual(yield* publishSourceCensus(id), receipt);
  assert.deepEqual(yield* sql`SELECT location_code FROM inventory.vehicle WHERE vin='VIN1200-0'`, [
    { location_code: "1200" },
  ]);
  assert.deepEqual(yield* sql`SELECT count(*)::integer n FROM search.vehicle WHERE source='pyp'`, [
    { n: 5130 },
  ]);
  assert.deepEqual(
    yield* sql`SELECT accepted FROM inventory.source_census_published_yard WHERE code='1219'`,
    [{ accepted: 0 }],
  );
  yield* Effect.logInfo(
    "Verified native PYP replay through Postgres, 5,130 vehicles in 20 yards, damaged-page rejection, incomplete-stage rollback and idempotent publication.",
  );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const socket = yield* Config.schema(
      Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/u)),
      "TEST_PG_SOCKET",
    );

    const user = yield* Config.String("USER");
    yield* exercise.pipe(
      Effect.provide(
        PgClient.layer({
          url: Redacted.make(
            "postgresql://" + user + "@localhost/postgres?host=" + encodeURIComponent(socket),
          ),
          maxConnections: 1,
          prepare: false,
        }),
      ),
    );
  }),
);
