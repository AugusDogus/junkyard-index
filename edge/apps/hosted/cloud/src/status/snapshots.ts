import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createYardSnapshots, type SnapshotReader } from "../yard-snapshots/reader.ts";

const minute = 60_000;

/**
 * The sync runs every minute. One run is cut off after 15 minutes, and a release that changes the
 * snapshot format takes about as long, so an hour means several runs in a row have failed.
 */
const snapshotsStaleAfterMinutes = 60;

const Waiting = Schema.Tuple([Schema.Struct({ since: Schema.NullOr(Schema.Finite) })]);
const { readIndex } = createYardSnapshots();

/**
 * How long the oldest accepted publication has waited to reach the public pages. The index's own
 * age says nothing: it does not change on a quiet day.
 */
export const readSnapshotHealth = Effect.fnUntraced(function* (
  reader: SnapshotReader,
  now: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const { committedAt } = yield* readIndex(reader);

  const [{ since }] = yield* Schema.decodeUnknownEffect(Waiting)(
    yield* sql`SELECT min(committed_at)::float8 AS since FROM inventory.crawl_publication
      WHERE committed_at > ${committedAt}`,
  );

  const minutesBehind = since === null ? 0 : Math.max(0, Math.floor((now - since) / minute));

  return {
    fresh: minutesBehind < snapshotsStaleAfterMinutes,
    staleAfterMinutes: snapshotsStaleAfterMinutes,
    minutesBehind,
    currentAsOf: new Date(committedAt).toISOString(),
  };
});
