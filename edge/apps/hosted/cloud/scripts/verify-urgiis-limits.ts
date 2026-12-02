import assert from "node:assert/strict";
import { URGIIS_TENANTS } from "@junkyard-index/crawlers/urgiis-tenant";
import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import type { CensusPart, CensusPlan, CensusVehicle } from "../src/publication/contracts.ts";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  seedSourceCensusBaseline,
  stageSourceCensusPart,
} from "../src/publication/source.ts";

export const verifyUrgiisLimits = Effect.fnUntraced(function* (sample: CensusVehicle) {
  const sql = yield* SqlClient.SqlClient;

  const first = URGIIS_TENANTS.eagle,
    second = URGIIS_TENANTS.higgins;

  const start = Date.parse("2026-08-11T09:00:00Z");
  yield* seedSourceCensusBaseline({
    source: "urgiis",
    runId: "limits-prior",
    publishedAt: start - 1,
    sha256: "0".repeat(64),
    accepted: 985,
    yards: [{ code: second.yard.code, accepted: 985 }],
  });

  for (const fixture of ["overlap", "drift"] as const) {
    const parts = [first, second].map((t, ordinal): CensusPart => {
      const count = t.minimumInventory + (t === first ? 1 : 0);

      const vehicles = Array.from({ length: count }, (_, i) => ({
        ...sample,
        source: t.yard.source,
        locationCode: t.yard.code,
        availableDate: null,
        vin: fixture === "overlap" && i === 0 ? "shared" : t.code + i,
      }));

      return {
        ordinal,
        yards: [t.yard],
        vehicles,
        observed: vehicles.map(({ vin, locationCode }) => ({ vin, locationCode })),
        raw: count,
        processed: count,
        rejected: 0,
      };
    });

    const count = parts.reduce((n, p) => n + p.processed, 0);
    const prior = fixture === "drift" ? 985 : 0;

    if (prior) {
      yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES('urgiis','higgins','prior','city','CA',1)`;
      yield* sql`INSERT INTO inventory.vehicle(vin,source,year,make,model,location_code,location_name,state,state_abbr,lat,lng,first_seen_at,last_seen_at)
        SELECT 'prior-'||i,'urgiis',2000,'Ford','Focus','higgins','old','California','CA',36,-119,1,1 FROM generate_series(1,${prior}::integer) i`;
    }

    const [firstPart, ...rest] = parts;
    assert(firstPart);

    const plan: CensusPlan = {
      source: "urgiis",
      runId: fixture,
      day: "2026-08-11",
      startedAt: start,
      priorAccepted: prior,
      closureSha256: censusPartDigest(fixture),
      parts: [censusPartDigest(firstPart), ...rest.map(censusPartDigest)],
      yards: [
        { code: first.yard.code, disposition: "accepted" },
        { code: second.yard.code, disposition: "accepted" },
        ...Object.values(URGIIS_TENANTS)
          .filter((t) => t !== first && t !== second)
          .map((t) => ({ code: t.yard.code, disposition: "preserved" as const })),
      ],
      expected: {
        raw: count,
        processed: count,
        unique: count - (fixture === "overlap" ? 1 : 0),
        rejected: 0,
      },
    };

    yield* openSourceCensus(plan);

    const identity = {
      source: plan.source,
      day: plan.day,
      runId: plan.runId,
      closureSha256: plan.closureSha256,
    };

    for (const p of parts) yield* stageSourceCensusPart(identity, p);
    const rejected = yield* Effect.result(publishSourceCensus(identity));
    assert(Result.isFailure(rejected));

    const wanted =
      fixture === "overlap"
        ? "491 distinct donors after deduplication, a floor of 492 and 0 prior"
        : "492 distinct donors after deduplication, a floor of 492 and 985 prior";

    assert(rejected.failure.message.includes(wanted), rejected.failure.message);
    assert.deepEqual(
      yield* sql`SELECT count(*)::integer AS n FROM inventory.vehicle WHERE source='urgiis'`,
      [{ n: prior }],
    );
    assert.deepEqual(
      yield* sql`SELECT receipt FROM inventory.source_census WHERE source='urgiis' AND receipt IS NOT NULL`,
      [],
    );
  }
});
