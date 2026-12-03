import { expect, test } from "bun:test";
import { userInfo } from "node:os";
import { gunzipSync } from "node:zlib";
import { PgClient } from "@effect/sql-pg";
import { autoRecyclerDigest as hash } from "@junkyard-index/crawlers/autorecycler-archive";
import {
  arioOwner,
  decodeArioDirectory,
  decodeArioGroup,
} from "@junkyard-index/crawlers/autorecycler-ario";
import { assessArioYard, splitArioWindow } from "@junkyard-index/crawlers/autorecycler-census";
import {
  arioScopedCodes,
  arioVinDigest,
  InvalidArioOrdinary,
  replayArioOrdinary,
} from "@junkyard-index/crawlers/autorecycler-ordinary";
import {
  autoRecyclerDestination,
  nativeAutoRecyclerRequest,
} from "@junkyard-index/crawlers/autorecycler-request";
import { arioLocationCode, ARIO_CUSTOMER_YARDS } from "@junkyard-index/crawlers/autorecycler-yards";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import {
  openSourceCensus,
  publishSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { arioPublicationIdentity, prepareArioOrdinaryPublication } from "./ordinary-publication.ts";

const legacyRunId = "10000000-0000-4000-8000-000000000001";
const runId = "10000000-0000-4000-8000-000000000002";
const day = "2026-11-15";
const asOf = Date.parse(day + "T12:00:00Z");

const fixture = (name: string) =>
  Bun.file(
    new URL("../../../../../../src/server/ingestion/fixtures/ario/" + name, import.meta.url),
  );

async function recordReplay(early = false, lostClosing = false) {
  const configs = ARIO_CUSTOMER_YARDS.filter((yard) =>
    arioScopedCodes.includes(arioLocationCode(yard)),
  );

  const ids = new Set<string>(configs.map(({ id }) => id));

  const directory = decodeArioDirectory(await fixture("yards.json").json()).filter(({ id }) =>
    ids.has(id),
  );

  const yards = await Promise.all(
    configs.map(async (yard) => {
      const raw = JSON.parse(
        gunzipSync(await fixture(yard.slug + ".json.gz").bytes()).toString("utf8"),
      );

      const opening = decodeArioGroup(raw["0"]);

      const windows = [];

      for (let offset = 0; offset < opening.total; offset += 100) {
        const [page] = splitArioWindow([yard], offset, decodeArioGroup(raw[String(offset)]));

        if (!page) throw Error("Missing historical rank window.");
        windows.push(page);
      }

      const [closing] = splitArioWindow([yard], 0, decodeArioGroup(raw.closing));

      if (!closing) throw Error("Missing original fixture closing.");

      const code = arioLocationCode(yard);
      const actual = assessArioYard(yard, arioOwner(yard, directory), windows, closing, null, asOf);

      if (lostClosing) delete raw.closing;

      return {
        slug: yard.slug,
        changed: false,
        windows: raw,
        total: opening.total,
        oracle: {
          code,
          accepted: actual.vehicles.length,
          vinSha256: arioVinDigest(actual.vehicles),
        },
      };
    }),
  );

  type RankCursor = { offset: number; closing: boolean; retryAt: number | null };

  const records = new Map<string, Uint8Array>();
  const encode = <A>(value: A) => Buffer.from(JSON.stringify(value));

  const seal = <A>(value: A) => {
    const bytes = encode(value);
    const digest = hash(bytes);
    records.set(digest, bytes);

    return digest;
  };

  const bootstrap = "https://ario.autorecycler.io/";
  let sequence = 0;

  let before: RankCursor & { phase: "ario-read"; sha256: string } = {
    phase: "ario-read" as const,
    sha256: hash("opening"),
    offset: 0,
    closing: false,
    retryAt: null,
  };

  let clock = asOf + 2000;
  let pages = 0;
  let requests = 0;

  const get = (url: string, status = 200) => {
    const sentAt = clock;
    clock += 2300;
    requests++;

    return {
      method: "GET",
      url,
      sentAt,
      receivedAt: sentAt + 20,
      finishedAt: sentAt + 21,
      status,
      challenge: false,
      requestSha256: hash(""),
      yards: [],
      offset: null,
    };
  };

  const recordsInOrder: string[] = [];

  function checkpoint(
    next: RankCursor | { closed: true },
    attempts: readonly object[],
    accepted: number,
  ) {
    const sha256 = hash("fixture-cursor-" + ++sequence);

    const after =
      "closed" in next
        ? { phase: "ario" as const, sha256, yardIndex: 0 }
        : { phase: "ario-read" as const, sha256, ...next };

    recordsInOrder.push(
      seal({
        version: 1,
        step: { runId: legacyRunId, stepId: "fixture-" + sequence, attempt: 1 },
        asOf,
        before,
        after,
        pagesBefore: pages,
        pagesAfter: pages + accepted,
        retryAt: "closed" in next ? null : next.retryAt,
        physical: attempts,
        closed:
          "closed" in next
            ? {
                directory,
                yards: yards.map(({ slug, changed, windows }) => ({ slug, changed, windows })),
                requests,
              }
            : null,
      }),
    );
    pages += accepted;

    if (after.phase === "ario-read") before = after;
  }

  const limited = get(bootstrap, 429);
  const retryAt = limited.receivedAt + 3600000;
  checkpoint({ offset: 0, closing: false, retryAt }, [limited], 0);
  clock = retryAt + (early ? -1 : 1);

  const opening = [
    { ...get(bootstrap, 429), challenge: true },
    get(bootstrap + "assets/index-fixture.js"),
    get(autoRecyclerDestination({ kind: "directory" }).url),
  ];

  const maximum = Math.max(...yards.map(({ total }) => total));

  const rank = (offset: number, closing: boolean) => {
    const scope =
      closing || offset === 0
        ? configs
        : configs.filter((yard) =>
            yards.some(({ slug, total }) => slug === yard.slug && total > offset),
          );

    const { method, url, init } = nativeAutoRecyclerRequest(
      {
        kind: "ranks",
        phase: closing ? "closing" : offset ? "continuation" : "opening",
        offset,
        yards: scope,
      },
      "sb_publishable_fixture",
      clock,
    );

    const receipt = get(url);

    return {
      ...receipt,
      method,
      requestSha256: hash(init.body ?? ""),
      yards: scope.map(({ slug }) => slug),
      offset,
    };
  };

  for (let offset = 0; offset < maximum; offset += 100) {
    const next = offset + 100;
    checkpoint(
      { offset: next, closing: next >= maximum, retryAt: null },
      [...(offset === 0 ? opening : []), rank(offset, false)],
      1,
    );
  }

  checkpoint({ closed: true }, [rank(0, true)], 1);

  const manifest = encode({
    day,
    legacyRunId,
    sourceRunId: legacyRunId + ":autorecycler",
    startedAt: asOf,
    publishedAt: clock,
    checkpoints: recordsInOrder,
    yards: yards.map(({ oracle }) => oracle),
  });

  const release = { day, runId, legacyRunId, manifest: hash(manifest) };

  const replay = await Effect.runPromise(
    replayArioOrdinary(release, manifest, (key) => {
      const bytes = records.get(key);

      return bytes
        ? Effect.succeed(bytes)
        : Effect.fail(new InvalidArioOrdinary({ message: "Fixture lacks ordinary checkpoint." }));
    }),
  );

  return { release, replay };
}

test("replays archived original Ario windows after the ordinary persisted 429 wait", async () => {
  const { replay: result } = await recordReplay();
  expect(result.rateLimited).toBe(1);
  expect(result.http429Responses).toBe(2);
  expect(result.yards.length).toBe(2);
  expect(result.yards.every(({ vehicles }) => vehicles.length > 300)).toBe(true);
});

test("holds an early wire retry and a missing original closing checkpoint", async () => {
  await expect(recordReplay(true)).rejects.toThrow("ordinary wait");
  await expect(recordReplay(false, true)).rejects.toThrow();
});

const postgres = process.env.TEST_PG_SOCKET;

test.skipIf(!postgres)(
  "projects only the Ario pilot yards and preserves an unqualified yard",
  async () => {
    if (!postgres) throw Error("Expected the disposable Postgres socket.");
    const { release, replay } = await recordReplay();
    const unchanged = "ordinary-unqualified";
    const untouchedVin = "1234567890123";
    const counts = replay.yards.map(({ code, vehicles }) => ({ code, accepted: vehicles.length }));
    const accepted = counts.reduce((n, row) => n + row.accepted, 0);

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,0)`;
        yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
      VALUES ('autorecycler',${unchanged},'Unqualified','Dallas','TX',1)`;
        yield* sql`INSERT INTO inventory.vehicle(vin,source,location_code,year,make,model,location_name,location_city,state,state_abbr,lat,lng,first_seen_at,last_seen_at)
      VALUES (${untouchedVin},'autorecycler',${unchanged},1980,'Ford','Ranger','Unqualified','Dallas','Texas','TX',32,-96,1,1)`;

        yield* seedSourceCensusBaseline({
          source: "autorecycler",
          runId: "fixture-predecessor",
          publishedAt: asOf - 86_400_000,
          accepted: accepted + 1,
          sha256: hash("ordinary predecessor"),
          yards: [...counts, { code: unchanged, accepted: 1 }],
        });
        const { plan, parts } = yield* prepareArioOrdinaryPublication(release, replay);
        expect(plan.yards.find(({ code }) => code === unchanged)?.disposition).toBe("preserved");

        yield* openSourceCensus(plan);
        const id = arioPublicationIdentity(release);

        for (const part of parts) yield* stageSourceCensusPart(id, part);
        const receipt = yield* publishSourceCensus(id);

        expect(receipt.accepted).toBe(accepted);
        expect(receipt.yards).toBe(2);
        expect(yield* publishSourceCensus(id)).toEqual(receipt);

        const projected = yield* sql<{
          code: string;
          count: number;
        }>`SELECT location_code AS code, count(*)::int AS count FROM search.vehicle
      WHERE source='autorecycler' GROUP BY location_code ORDER BY location_code`;

        expect(projected).toEqual(
          counts
            .toSorted((a, b) => a.code.localeCompare(b.code))
            .map(({ code, accepted }) => ({ code, count: accepted })),
        );

        const preserved = yield* sql<{
          vin: string;
        }>`SELECT vin FROM inventory.vehicle WHERE source='autorecycler'
      AND location_code=${unchanged} AND missing_since_at IS NULL`;

        expect(preserved).toEqual([{ vin: untouchedVin }]);
        console.info(
          JSON.stringify({
            accepted,
            counts,
            preserved: 1,
            historicalFixture: true,
            supplierRequests: 0,
          }),
        );
      }).pipe(
        Effect.provide(
          PgClient.layer({
            url: Redacted.make(
              `postgresql://${encodeURIComponent(userInfo().username)}@localhost/postgres?host=${encodeURIComponent(postgres)}`,
            ),
            prepare: false,
            maxConnections: 1,
          }),
        ),
      ),
    );
  },
);
