import { createHash, randomUUID } from "node:crypto";
import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { PgClient } from "@effect/sql-pg";
import { effectiveLastSeenAtSql } from "@junkyard-index/inventory/effective-last-seen";
import { Config, Effect, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";

const EXPECTED = 776;

const franklin = {
  source: Schema.Literal("alsauto"),
  location_code: Schema.Literal("franklin"),
};

const Snapshot = Schema.Struct({
  retiredAt: Schema.Int,
  vehicles: Schema.Array(
    Schema.Struct({
      ...franklin,
      vin: Schema.String.check(
        Schema.isPattern(/^[A-HJ-NPR-Z0-9]{17}$/u),
        Schema.makeFilter((vin) => /^(.)\1+$/u.test(vin) === false),
      ),
      missing_since_at: Schema.Null,
    }),
  ).check(Schema.isBetweenLength(EXPECTED, EXPECTED)),
  observations: Schema.Array(Schema.Struct({ vin: Schema.String, observed_at: Schema.Natural })),
  baseline: Schema.Struct({ ...franklin, established_at: Schema.Int }),
});

const Backup = Schema.Struct({ snapshot: Snapshot, sha256: Schema.String });

class CutoverRefused extends Schema.TaggedError<CutoverRefused>()("CutoverRefused", {
  message: Schema.String,
}) {}

function digest(value: typeof Snapshot.Type) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function readBackup(path: string) {
  const backup: unknown = JSON.parse(readFileSync(path, "utf8"));

  // Validate without decoding away columns that this script never edits.
  if (Schema.is(Backup)(backup) && backup.sha256 === digest(backup.snapshot)) {
    const { vehicles, observations } = backup.snapshot;
    const vins = new Set(vehicles.map((row) => row.vin));

    if (vins.size === EXPECTED && observations.every((row) => vins.delete(row.vin)))
      return backup.snapshot;
  }

  throw new CutoverRefused({ message: "Invalid Franklin backup. Check the original file." });
}

function saveBackup(path: string, snapshot: typeof Snapshot.Type, force: boolean) {
  const sha256 = digest(snapshot);
  const temporary = `${path}.${randomUUID()}.tmp`;

  try {
    writeFileSync(temporary, JSON.stringify({ snapshot, sha256 }), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });

    if (force) renameSync(temporary, path);
    else linkSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }

  if (digest(readBackup(path)) === sha256) return;
  throw new CutoverRefused({ message: "Backup readback differed. Check the destination file." });
}

type Command = { mode: "retire"; path: string; force: boolean } | { mode: "undo"; path: string };

const undo = Effect.fnUntraced(function* (path: string) {
  const snapshot = yield* Effect.try({
    try: () => readBackup(path),
    catch: () =>
      new CutoverRefused({
        message: "Cannot verify the backup. Use the original Franklin backup.",
      }),
  });

  const sql = yield* SqlClient.SqlClient;

  const baseline = yield* sql`SELECT 1 FROM inventory.yard_arrival_baseline WHERE source='alsauto'`;

  const live = yield* sql`SELECT 1 FROM inventory.vehicle
    WHERE source='alsauto' AND missing_since_at IS NULL LIMIT 1`;

  if (live.length || baseline.length)
    return yield* new CutoverRefused({
      message:
        "Franklin has active inventory or an arrival baseline. Check for a later publish before restoring.",
    });

  yield* sql`INSERT INTO inventory.yard_arrival_baseline(source,location_code,established_at)
    VALUES ('alsauto','franklin',${snapshot.baseline.established_at})`;

  // Only reverse this retirement. A changed or reassigned VIN rolls back the whole restore.
  const restored = yield* sql`UPDATE inventory.vehicle v SET
      missing_since_at=NULL, missing_run_count=b.missing_run_count,
      last_seen_at=b.last_seen_at, kept_last_seen_at=b.kept_last_seen_at
    FROM jsonb_populate_recordset(NULL::inventory.vehicle,${JSON.stringify(snapshot.vehicles)}::jsonb) b
    JOIN inventory.yard y ON (y.source,y.code)=(b.source,b.location_code)
    WHERE v.source='alsauto' AND v.vin=b.vin
      AND NOT EXISTS (SELECT 1 FROM inventory.vehicle_observation o WHERE o.vin=v.vin)
      AND to_jsonb(v) = to_jsonb(b) || jsonb_build_object(
        'missing_since_at',${snapshot.retiredAt}::bigint,'missing_run_count',1,
        'last_seen_at',${effectiveLastSeenAtSql(sql, "b", "y")},'kept_last_seen_at',NULL)
    RETURNING v.vin`;

  if (restored.length < EXPECTED)
    return yield* new CutoverRefused({
      message: "Retired rows differ from the backup. Check for changes before restoring.",
    });

  // The vehicle update fires the release trigger, so restore observations last.
  yield* sql`INSERT INTO inventory.vehicle_observation(vin,observed_at)
    SELECT vin,observed_at FROM jsonb_populate_recordset(
      NULL::inventory.vehicle_observation,${JSON.stringify(snapshot.observations)}::jsonb)`;
});

const retire = Effect.fnUntraced(function* (path: string, force: boolean) {
  const sql = yield* SqlClient.SqlClient;

  const baselines = yield* sql<{
    row: unknown;
  }>`SELECT to_jsonb(b) AS row FROM inventory.yard_arrival_baseline b
    WHERE source='alsauto'`;

  const rows = yield* sql<{ row: unknown }>`SELECT to_jsonb(v) AS row FROM inventory.vehicle v
    WHERE source='alsauto' AND missing_since_at IS NULL ORDER BY vin`;

  const observations = yield* sql<{ row: unknown }>`SELECT to_jsonb(o) AS row
    FROM inventory.vehicle_observation o JOIN inventory.vehicle v USING(vin)
    WHERE v.source='alsauto' AND v.missing_since_at IS NULL ORDER BY vin`;

  const [clock] = yield* sql<{
    ms: number;
  }>`SELECT floor(extract(epoch FROM clock_timestamp())*1000)::float8 AS ms`;

  const snapshot = {
    retiredAt: clock?.ms,
    vehicles: rows.map((r) => r.row),
    observations: observations.map((r) => r.row),
    baseline: baselines[0]?.row,
  };

  if (baselines.length === 1 && Schema.is(Snapshot)(snapshot)) {
    yield* Effect.try({
      try: () => saveBackup(path, snapshot, force),
      catch: () =>
        new CutoverRefused({
          message:
            "Could not save and verify the backup. Choose a new writable path or explicitly replace a previous backup with --force.",
        }),
    });

    const cleared = yield* sql`DELETE FROM inventory.yard_arrival_baseline
      WHERE source='alsauto' AND location_code='franklin' RETURNING source`;

    const retired = yield* sql`UPDATE inventory.vehicle v SET
        last_seen_at=${effectiveLastSeenAtSql(sql)}, kept_last_seen_at=NULL,
        missing_since_at=${snapshot.retiredAt}, missing_run_count=1
      FROM inventory.yard y WHERE v.source='alsauto' AND v.location_code='franklin'
        AND (y.source,y.code)=(v.source,v.location_code) AND v.missing_since_at IS NULL RETURNING v.vin`;

    if (retired.length === EXPECTED && cleared.length === 1) return;

    return yield* new CutoverRefused({
      message: "Retirement count changed. Recheck the paused yard.",
    });
  }

  return yield* new CutoverRefused({
    message: `Expected 776 active Franklin VINs and one arrival baseline. Found ${rows.length} active rows and ${baselines.length} baselines. Recheck the paused yard.`,
  });
});

export const runAlsautoCutover = Effect.fnUntraced(function* (args: readonly string[]) {
  const [mode, path, option] = args;
  let command: Command;

  if (path === undefined || path.trim().length === 0 || path.startsWith("--"))
    return yield* new CutoverRefused({
      message: "Specify a backup path with --retire FILE or --undo FILE.",
    });

  if (mode === "--undo" && args.length === 2) command = { mode: "undo", path };
  else if (
    mode === "--retire" &&
    (args.length === 2 || (args.length === 3 && option === "--force"))
  )
    command = { mode: "retire", path, force: option === "--force" };
  else return yield* new CutoverRefused({ message: "Use --retire FILE [--force] or --undo FILE." });

  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET LOCAL lock_timeout='5s'`;
      yield* sql`SELECT pg_advisory_xact_lock(hashtext('inventory.source_census'),hashtext('alsauto'))`;

      // Follow the publisher's lock order and keep the trigger's inputs stable.
      yield* sql`LOCK TABLE inventory.yard_arrival_baseline,inventory.vehicle,
        inventory.vehicle_observation IN SHARE ROW EXCLUSIVE MODE`;

      if (command.mode === "undo") yield* undo(command.path);
      else yield* retire(command.path, command.force);
    }),
  );
});

if (import.meta.main) {
  const program = Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");
    yield* runAlsautoCutover(process.argv.slice(2)).pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
    );
  });

  const result = await Effect.runPromise(Effect.result(program));

  if (Result.isFailure(result)) {
    console.error(
      result.failure instanceof CutoverRefused
        ? `${result.failure.message} No database changes committed.`
        : "Cutover failed. Keep the backup and verify the database state and PG_MIGRATION_URL before retrying.",
    );
    process.exitCode = 1;
  } else console.log("Franklin transaction committed for 776 vehicles.");
}
