import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { readSiteIndex } from "../site-snapshots/reader.ts";
import { createYardSnapshots, type SnapshotReader } from "../yard-snapshots/reader.ts";
import { outageAfter } from "./outage.ts";

const minute = 60_000;

/**
 * The sync runs every minute. One run is cut off after 15 minutes, and a release that changes the
 * snapshot format takes about as long, so an hour means several runs in a row have failed.
 */
const lateAfterMinutes = 60;

const Waiting = Schema.Tuple([Schema.Struct({ since: Schema.NullOr(Schema.Finite) })]);
const { readIndex } = createYardSnapshots();
const minutesSince = (at: number, now: number) => Math.max(0, Math.floor((now - at) / minute));

/**
 * Whether accepted publications reach the public yard pages. The index's own age says nothing: it
 * does not change on a quiet day.
 */
export const readSnapshotHealth = Effect.fnUntraced(function* (
  reader: SnapshotReader,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const { committedAt, stuck, yards } = yield* readIndex(reader);

  const [{ since }] = yield* Schema.decodeUnknownEffect(Waiting)(
    yield* sql`SELECT min(committed_at)::float8 AS since FROM inventory.crawl_publication
      WHERE committed_at > ${committedAt}`,
  );

  const minutesBehind = since === null ? 0 : minutesSince(since, now);
  const syncStopped = minutesBehind >= lateAfterMinutes;

  // Each counts from the first publication it missed.
  const yardsStuck = stuck.flatMap(({ path, since: at }) =>
    minutesSince(at, now) >= lateAfterMinutes ? [{ path, since: new Date(at).toISOString() }] : [],
  );

  const checked = Object.keys(yards).length;
  const outageAfterStuck = outageAfter(checked);

  return {
    status:
      syncStopped || yardsStuck.length >= outageAfterStuck
        ? "stale"
        : yardsStuck.length > 0
          ? "degraded"
          : "healthy",
    lateAfterMinutes,
    currentAsOf: new Date(committedAt).toISOString(),
    minutesBehind,
    syncStopped,
    checked,
    outageAfterStuck,
    yardsStuck,
  } as const;
});

/**
 * Whether the home, state, chain, make and model pages show the live release's data. The SitePages Worker
 * rebuilds them within minutes of a deploy, and until it does they serve the release before.
 */
export const readSiteHealth = Effect.fnUntraced(function* (
  reader: SnapshotReader,
  release: number,
  now: number,
) {
  const { builtAt, release: built } = yield* readSiteIndex(reader);
  const minutesBehind = built < release ? minutesSince(release, now) : 0;

  return {
    status: minutesBehind >= lateAfterMinutes ? "degraded" : "healthy",
    lateAfterMinutes,
    builtAt: new Date(builtAt).toISOString(),
    minutesBehind,
  } as const;
});
