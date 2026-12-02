import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { compareMemberships, readMemberships } from "./yard-memberships.ts";

const receipt = Schema.fromJsonString(
  Schema.Struct({
    side: Schema.Literals(["turso", "postgres"]),
    startedAt: Schema.String,
    completedAt: Schema.String,
    rows: Schema.Int.check(Schema.isGreaterThan(0)),
    sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  }),
);

const load = Effect.fnUntraced(function* (dir: string, side: "turso" | "postgres") {
  const read = (suffix: string) =>
    Effect.tryPromise({
      try: () => readFile(join(dir, side + suffix)),
      catch: () =>
        new CaptureFailed({
          message: "Missing " + side + " input. Restore the original receipt and NDJSON snapshot.",
        }),
    });

  const metadata = yield* Schema.decodeUnknownEffect(receipt)(
    (yield* read(".json")).toString("utf8"),
  );

  const bytes = yield* read(".ndjson");
  const start = Date.parse(metadata.startedAt);
  const end = Date.parse(metadata.completedAt);
  const text = bytes.toString("utf8");

  if (
    metadata.side !== side ||
    !(start <= end) ||
    createHash("sha256").update(bytes).digest("hex") !== metadata.sha256 ||
    !text.endsWith("\n") ||
    text.split("\n").length - 1 !== metadata.rows
  )
    return yield* new CaptureFailed({
      message:
        "The " +
        side +
        " capture identity, interval, row count or digest differs. Restore its matching inputs.",
    });

  const snapshot = yield* Effect.try({
    try: () => readMemberships(text),
    catch: () =>
      new CaptureFailed({
        message:
          "The " + side + " roster is malformed, duplicated or incomplete. Repeat the capture.",
      }),
  });

  return { metadata, snapshot };
});

const judge = Effect.gen(function* () {
  const [dir, output] = process.argv.slice(2);

  if (!dir || !output)
    return yield* new CaptureFailed({
      message:
        "Pass the directory holding both snapshots and receipts, then a new report filename.",
    });
  const left = yield* load(dir, "turso");
  const right = yield* load(dir, "postgres");
  const yards = compareMemberships(left.snapshot, right.snapshot);

  const summary = {
    yards: yards.length,
    onlyTursoYards: yards.filter((y) => !y.postgres).length,
    onlyPostgresYards: yards.filter((y) => !y.turso).length,
    catalogDifferences: yards.filter(
      (y) => Boolean(y.turso?.registered) !== Boolean(y.postgres?.registered),
    ).length,
    activeTurso: yards.reduce((n, y) => n + (y.turso?.active ?? 0), 0),
    activePostgres: yards.reduce((n, y) => n + (y.postgres?.active ?? 0), 0),
    sharedAtSameYard: yards.reduce((n, y) => n + y.shared, 0),
    aboveOnePercent: yards.filter((y) => y.aboveOnePercent).length,
    equalCountDifferentVins: yards.filter((y) => y.equalCountDifferentVins).length,
    differingMemberships: yards.filter((y) => y.onlyTurso.total + y.onlyPostgres.total > 0).length,
  };

  yield* publishCapture(
    output,
    JSON.stringify({ turso: left.metadata, postgres: right.metadata, summary, yards }, null, 2) +
      "\n",
  );

  return summary;
});

console.log(JSON.stringify(await Effect.runPromise(judge)));
