import { expect, test } from "bun:test";
import { PgClient } from "@effect/sql-pg";
import { tritownArchiveFixture } from "@junkyard-index/crawlers/tritown-test-support";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { userInfo } from "node:os";
import {
  openSourceCensus,
  publishSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { prepareTritownPublication, tritownPublicationId } from "./publication.ts";

const socket = process.env.TEST_PG_SOCKET;

test.skipIf(!socket)(
  "publishes the verified TriTown census once into inventory and buyer search",
  async () => {
    if (!socket || !/^\/tmp\/jyi-postgres\.[A-Za-z0-9]+$/.test(socket))
      throw Error("Use the disposable Postgres test wrapper.");

    const url = Redacted.make(
      "postgresql://" + userInfo().username + "@localhost/postgres?host=" + socket,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const fixture = tritownArchiveFixture();
        const args = fixture.inputs();
        const { manifest, parts } = yield* prepareTritownPublication(160, ...args);
        const key = tritownPublicationId(args[0]);
        yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,0) ON CONFLICT DO NOTHING`;
        yield* seedSourceCensusBaseline({
          source: "tritown",
          runId: fixture.manifest.previous.runId,
          publishedAt: fixture.manifest.previous.publishedAt,
          accepted: 160,
          sha256: key.closureSha256,
          yards: [{ code: "mount-joy", accepted: 160 }],
        });
        yield* openSourceCensus(manifest);

        for (const part of parts) yield* stageSourceCensusPart(key, part);
        const receipt = yield* publishSourceCensus(key);
        expect([receipt.accepted, receipt.observed, receipt.yards]).toEqual([159, 160, 1]);
        expect(yield* publishSourceCensus(key)).toEqual(receipt);
        expect(
          yield* sql`SELECT count(*)::integer AS n FROM inventory.vehicle v JOIN search.vehicle s USING(vin) WHERE v.source='tritown' AND s.source=v.source AND s.location_code='mount-joy' AND v.first_seen_at=${fixture.manifest.ordinaryClock.commitStartedAt}`,
        ).toEqual([{ n: 159 }]);
      }).pipe(Effect.provide(PgClient.layer({ url, maxConnections: 2 }))),
    );
  },
  30_000,
);
