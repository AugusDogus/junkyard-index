import type { IngestionSource } from "@junkyard-index/inventory/source";
import { RuntimeContext } from "alchemy";
import { Cause, Effect, type Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { OpsWebhookInput } from "../telemetry/ops-webhook.ts";
import { URGIIS_TENANT_CODES, tenantYardCodes } from "./autonomous-coordinator.ts";
import { type ChunkYardIssue, IngestionDay } from "./contracts.ts";
import { type HandoffBucket, readRunDiagnostics } from "./handoff-store.ts";
import { parseYardIssues } from "./run-diagnostics.ts";

/**
 * Tells Back Office when a yard goes quiet inside a source that still publishes.
 *
 * After a source publishes, a yard that still shows cars but has no publication
 * today was not updated. A yard the run says it gave up on (`blocked`, as URG
 * does) is reported the first time; any other after it missed two of the source's
 * publications, because a small gap can be the supplier's. It repeats daily, and
 * weekly once a yard has missed seven, which is likely one that closed.
 */
const QUIET_PUBLICATIONS = 2;
const DAILY_PUBLICATIONS = 7;
const WEEK_DAYS = 7;
const MAX_YARDS = 40;

export type UnreadYardsWebhook = Extract<
  OpsWebhookInput,
  { readonly event: "ingestion.yards_unread" }
>;

const State = Schema.Struct({
  version: Schema.Literal(1),
  /** Reported and not back yet, with the last day each was in a message. */
  reported: Schema.Record(Schema.String, IngestionDay),
});

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(State));

const QuietYard = Schema.Struct({
  yard: Schema.NonEmptyString,
  lastRead: IngestionDay,
  /** The source's publications since, today's included. */
  missed: Schema.Int,
});

/** Why the run left a yard, in the words of its own reason. The first match wins. */
const CAUSES: ReadonlyArray<readonly [RegExp, string]> = [
  [/closing graph drift/iu, "inventory changed while reading"],
  [/kept vehicles \(/iu, "read, but held: too many of its cars could not be confirmed"],
  [/circuit breaker tripped/iu, "not tried, because the first yards did not open"],
  [/replies of \d+ chunks were lost/iu, "lost replies"],
  [/no room for a browser/iu, "Kernel busy"],
  [/Kernel cap of|spending cap/iu, "spending cap reached"],
  [/ledger/iu, "spending ledger down"],
  [/Kernel closed its browser/iu, "Kernel closed its browser"],
  [
    /already stopped earlier|Cloudflare check|cf-mitigated=challenge|HTTP ?403|blocked\/timed out/iu,
    "check refused",
  ],
];

export const unreadCause = (reason: string): string =>
  CAUSES.find(([pattern]) => pattern.test(reason))?.[1] ?? "read failed";

/** Read, but its cars fell so far that the drop guard holds it for a day or two.
 * `ingestion.yard_drop_preserved` has already said so. */
const heldByDropGuard = (issue: ChunkYardIssue | undefined) =>
  issue !== undefined && /\bdropped from \d+ to \d+ vehicles\b/iu.test(issue.reason);

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

/** A run names a URG yard by its tenant, which can hold more than one yard. */
const yardsOfIssue = (source: IngestionSource, code: string): readonly string[] => {
  const tenant =
    source === "urgiis" ? URGIIS_TENANT_CODES.find((known) => known === code) : undefined;

  return tenant === undefined ? [code] : tenantYardCodes(tenant);
};

const list = (yards: readonly string[]) => yards.join(", ");

const summarize = (source: string, data: Omit<UnreadYardsWebhook["data"], "summary">): string => {
  const byCause = new Map<string, string[]>();

  for (const { yard, cause, lastRead } of data.unread) {
    const key = `${cause}, cars from ${lastRead}`;
    byCause.set(key, [...(byCause.get(key) ?? []), yard]);
  }

  return [
    ...(data.unread.length > 0
      ? [
          `${data.total} ${source} ${data.total === 1 ? "yard" : "yards"} not updated on ${data.day}${
            data.total > data.unread.length ? `, the first ${data.unread.length} being` : ""
          }: ${[...byCause]
            .map(([cause, yards]) => `${list(yards)} (${cause})`)
            .join("; ")}. The site still shows those cars.`,
        ]
      : []),
    ...(data.back.length > 0 ? [`Updated again: ${list(data.back)}.`] : []),
  ].join(" ");
};

interface ReportParams {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId?: string;
  readonly bucket: HandoffBucket;
  readonly send: (input: UnreadYardsWebhook) => Effect.Effect<boolean>;
  /** Yard codes currently queued for a same-day hourly retry; held back from
   * unread reporting until retries succeed or all retries fail. */
  readonly skipYards?: ReadonlySet<string>;
}

const report = Effect.fnUntraced(function* ({
  source,
  day,
  runId,
  bucket,
  send,
  skipYards,
}: ReportParams) {
  const key = `unread-yards/v1/${source}.json`;
  const sql = yield* SqlClient.SqlClient;

  // The source's publication index twice, then one index probe for each yard
  // that was not published today.
  const quiet = yield* Schema.decodeUnknownEffect(Schema.Array(QuietYard))(
    yield* sql`WITH days AS (SELECT DISTINCT day FROM inventory.crawl_publication
        WHERE source = ${source} AND day <= ${day}::date)
      SELECT last.yard, last.day::text AS "lastRead",
        (SELECT count(*) FROM days WHERE days.day > last.day)::int AS missed
      FROM (SELECT yard, max(day) AS day FROM inventory.crawl_publication
        WHERE source = ${source} GROUP BY yard) last
      WHERE last.day < ${day}::date AND EXISTS (SELECT 1 FROM inventory.vehicle v
        WHERE v.source = ${source} AND v.location_code = last.yard AND v.missing_since_at IS NULL)
      ORDER BY last.yard`,
  );

  const runDiagnostics = yield* readRunDiagnostics(bucket, day, source, runId);

  const issues = new Map(
    (runDiagnostics === null ? [] : parseYardIssues(runDiagnostics)).flatMap((issue) =>
      yardsOfIssue(source, issue.code).map((yard) => [yard, issue] as const),
    ),
  );

  // When a retry run ends without writing its own diagnostics (or without
  // recording issues for quiet yards), fall back to the main run's diagnostics
  // so missed yards are still reported cleanly.
  if (
    runId !== undefined &&
    (runDiagnostics === null ||
      quiet.some(({ yard }) => !skipYards?.has(yard) && !issues.has(yard)))
  ) {
    const latestDiagnostics = yield* readRunDiagnostics(bucket, day, source);

    if (latestDiagnostics !== null) {
      for (const issue of parseYardIssues(latestDiagnostics)) {
        for (const yard of yardsOfIssue(source, issue.code)) {
          if (!issues.has(yard)) issues.set(yard, issue);
        }
      }
    }
  }

  const stored = yield* bucket.get(key);
  const before = stored === null ? Option.none() : decodeState(yield* stored.text());
  const reported = Option.isSome(before) ? before.value.reported : {};

  const due = quiet.flatMap(({ yard, lastRead, missed }) => {
    if (skipYards?.has(yard)) return [];

    const issue = issues.get(yard);
    const reportedOn = reported[yard];

    if (heldByDropGuard(issue)) return [];

    if (issue?.disposition !== "blocked" && missed < QUIET_PUBLICATIONS) return [];

    // A second publication on the same day repeats nothing.
    if (
      reportedOn !== undefined &&
      daysBetween(reportedOn, day) < (missed > DAILY_PUBLICATIONS ? WEEK_DAYS : 1)
    )
      return [];

    const cause = issue === undefined ? "no reason recorded" : unreadCause(issue.reason);

    return [{ yard, lastRead, missed, cause }];
  });

  const stillQuiet = new Set(quiet.map(({ yard }) => yard));
  const settled = Object.keys(reported).filter((yard) => !stillQuiet.has(yard));

  // The rest of `settled` shows no cars any more, so there is nothing to say.
  const back =
    settled.length === 0
      ? []
      : (yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ yard: Schema.NonEmptyString })),
        )(
          yield* sql`SELECT yard FROM inventory.crawl_publication
            WHERE source = ${source} AND day = ${day}::date ORDER BY yard`,
        )).flatMap(({ yard }) => (settled.includes(yard) ? [yard] : []));

  if (due.length === 0 && back.length === 0) return false;

  const next: typeof State.Type = {
    version: 1,
    reported: {
      ...Object.fromEntries(Object.entries(reported).filter(([yard]) => stillQuiet.has(yard))),
      ...Object.fromEntries(due.map(({ yard }) => [yard, day])),
    },
  };

  const data = { source, day, total: due.length, unread: due.slice(0, MAX_YARDS), back };

  const delivered = yield* send({
    event: "ingestion.yards_unread",
    key: `${source}:${day}`,
    data: { ...data, summary: summarize(source, data) },
  });

  // Saved only once it arrived, so a message that failed is sent again.
  if (delivered)
    yield* bucket.put(key, JSON.stringify(next), {
      httpMetadata: { contentType: "application/json" },
    });

  return delivered;
});

/**
 * Runs after a source published, in the lane that goes on to the next source. So
 * whatever goes wrong here, a crash or a database that cannot be reached
 * included, is logged and ends only this.
 */
export const reportUnreadYards = <E>(
  params: ReportParams & { readonly database: Layer.Layer<SqlClient.SqlClient, E> },
): Effect.Effect<boolean> =>
  report(params).pipe(
    Effect.provide(params.database),
    Effect.provide(RuntimeContext.phantom),
    Effect.timeout("10 seconds"),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Could not report unread yards", {
            source: params.source,
            day: params.day,
            cause: Cause.pretty(cause).slice(0, 500),
          }).pipe(Effect.as(false)),
    ),
  );
