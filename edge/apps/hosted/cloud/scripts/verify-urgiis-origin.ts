import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { Effect, Schema, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import { URGIIS_TENANTS } from "@junkyard-index/crawlers/urgiis-tenant";
import { publishedKey, publishedUrgiis } from "../src/urgiis/chunk.ts";
import { closeUrgiisOrigin } from "../src/urgiis/close.ts";
import { sha256 } from "../src/native-archive/body.ts";
import { digest, uuid } from "../src/native-archive/contract.ts";

const [directory, runId, yard, trafficFile, winnerHash] = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.NonEmptyString, uuid, Schema.NonEmptyString, Schema.NonEmptyString, digest]),
)(process.argv.slice(2));

const site = Object.values(URGIIS_TENANTS).find((t) => t.yard.code === yard);
const url = process.env.URGIIS_VERIFY_DATABASE_URL;

if (!site || !url)
  throw new Error(
    "Supply the project read-only verification database, object directory, run UUID, yard and stable ordinary.json.",
  );

const rootBytes = await readFile(resolve(directory, publishedKey(runId)));

if (sha256(rootBytes) !== winnerHash)
  throw new Error(
    "The archived manifest differs from the independent accepted source and census readback.",
  );

const root = Schema.decodeUnknownSync(Schema.fromJsonString(publishedUrgiis), {
  onExcessProperty: "error",
})(rootBytes.toString("utf8"));

if (root.runId !== runId) throw new Error("Published run identity mismatch.");

const input = await readFile(trafficFile);

const manifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      rawSha256: Schema.String,
      matchedManifests: Schema.Literal(2),
      objects: Schema.Natural,
      from: Schema.String,
      until: Schema.String,
      capturedAt: Schema.String,
    }),
  ),
)(await readFile(trafficFile + ".manifest.json", "utf8"));

const reports = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      stack: Schema.Literal("vercel"),
      from: Schema.String,
      until: Schema.String,
      reports: Schema.Array(
        Schema.Struct({
          report: Schema.Struct({
            source: Schema.String,
            stack: Schema.Literal("vercel"),
            id: Schema.String,
            rows: Schema.Array(
              Schema.Struct({
                utcDay: Schema.Int,
                host: Schema.String,
                yard: Schema.optional(Schema.String),
                outcome: Schema.Struct({
                  kind: Schema.String,
                  status: Schema.optional(Schema.Int),
                  challenge: Schema.optional(Schema.Boolean),
                }),
                count: Schema.Int.check(Schema.isGreaterThan(0)),
              }),
            ),
          }),
        }),
      ),
    }),
  ),
)(input.toString("utf8"));

const start = Date.parse(root.schedule + "T00:00:00Z"),
  end = start + 86400000;

if (
  sha256(input) !== manifest.rawSha256 ||
  reports.reports.length !== manifest.objects ||
  reports.from !== manifest.from ||
  reports.until !== manifest.until ||
  !(
    Date.parse(manifest.from) <= start &&
    Date.parse(manifest.until) >= end + 800000 &&
    Date.parse(manifest.capturedAt) >= Date.parse(manifest.until)
  ) ||
  new Set(reports.reports.map((r) => r.report.id)).size !== manifest.objects
)
  throw new Error("The stable independent traffic manifest does not cover this UTC day.");

const host = new URL(site.origin).hostname;
let sends = 0;

for (const { report } of reports.reports)
  for (const row of report.rows)
    if (
      row.utcDay === start / 86400000 &&
      row.outcome.kind !== "cached" &&
      (row.host === host || (report.source === "urgiis" && row.yard === yard))
    ) {
      if (
        report.source !== "urgiis" ||
        row.host !== host ||
        row.yard !== yard ||
        row.outcome.kind !== "response" ||
        row.outcome.status !== 200 ||
        row.outcome.challenge !== false
      )
        throw new Error(
          "Independent traffic includes an unattributed or unanswered yard dispatch.",
        );
      sends += row.count;
    }

const archive = {
  readIfSize: (key: string, size: number) =>
    Effect.tryPromise(async () => {
      const file = resolve(directory, key);

      if ((await stat(file)).size !== size) return null;

      return readFile(file);
    }),
};

const verification = closeUrgiisOrigin(
  root,
  yard,
  sends,
  new Set(
    reports.reports
      .filter(
        ({ report }) =>
          report.source === "urgiis" && report.rows.some((r) => r.utcDay === start / 86400000),
      )
      .map(({ report }) => report.id),
  ),
  archive,
);

const result = await Effect.runPromise(
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;

        return yield* verification;
      }),
    ),
  ).pipe(
    Effect.provide(PgClient.layer({ url: Redacted.make(url), maxConnections: 1, prepare: false })),
  ),
);

console.log(JSON.stringify(result));
