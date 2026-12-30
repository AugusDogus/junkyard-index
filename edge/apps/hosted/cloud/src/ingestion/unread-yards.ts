import type { IngestionSource } from "@junkyard-index/inventory/source";
import { RuntimeContext } from "alchemy";
import { Cause, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { OpsWebhookInput } from "../telemetry/ops-webhook.ts";
import { URGIIS_TENANT_CODES, tenantYardCodes } from "./autonomous-coordinator.ts";
import { type ChunkYardIssue, IngestionDay } from "./contracts.ts";
import type { HandoffBucket } from "./handoff-store.ts";

/**
 * Tells Back Office when a yard goes quiet inside a source that still publishes.
 *
 * After a source publishes, a yard that still shows cars but has no publication
 * today was not read. A yard the run says it gave up on is reported the first
 * night; any other yard after two, because a small gap can be the supplier's.
 * One message a source and day lists them all, and one says when they are back.
 */
const QUIET_NIGHTS = 2;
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
  nights: Schema.Int,
});

/** Why the run left a yard, in the words of its own reason. The first match wins. */
const CAUSES: ReadonlyArray<readonly [RegExp, string]> = [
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
          `${data.unread.length} ${source} yards not read on ${data.day}: ${[...byCause]
            .map(([cause, yards]) => `${list(yards)} (${cause})`)
            .join("; ")}. They keep their cars.`,
        ]
      : []),
    ...(data.back.length > 0 ? [`Read again: ${list(data.back)}.`] : []),
  ].join(" ");
};

export const reportUnreadYards = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly issues: readonly ChunkYardIssue[];
  readonly bucket: HandoffBucket;
  readonly send: (input: UnreadYardsWebhook) => Effect.Effect<boolean>;
}) {
  const { source, day, bucket } = params;
  const key = `unread-yards/v1/${source}.json`;

  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // One index range for the source, then one index probe for each yard that
    // was not published today.
    const quiet = yield* Schema.decodeUnknownEffect(Schema.Array(QuietYard))(
      yield* sql`SELECT last.yard, last.day::text AS "lastRead", (${day}::date - last.day)::int AS nights
        FROM (SELECT yard, max(day) AS day FROM inventory.crawl_publication
          WHERE source = ${source} GROUP BY yard) last
        WHERE last.day < ${day}::date AND EXISTS (SELECT 1 FROM inventory.vehicle v
          WHERE v.source = ${source} AND v.location_code = last.yard AND v.missing_since_at IS NULL)
        ORDER BY last.yard`,
    );

    const reasons = new Map(
      params.issues.flatMap((issue) =>
        yardsOfIssue(source, issue.code).map((yard) => [yard, issue] as const),
      ),
    );

    const unread = quiet.flatMap(({ yard, lastRead, nights }) => {
      const issue = reasons.get(yard);

      if (issue?.disposition !== "blocked" && nights < QUIET_NIGHTS) return [];

      return [
        {
          yard,
          lastRead,
          nights,
          cause: issue === undefined ? "no reason recorded" : unreadCause(issue.reason),
          reason: issue?.reason.slice(0, 240) ?? "",
        },
      ];
    });

    const stored = yield* bucket.get(key);
    const before = stored === null ? Option.none() : decodeState(yield* stored.text());
    const reported = Option.isSome(before) ? before.value.reported : {};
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

    // A second publication on the same day repeats nothing.
    if (back.length === 0 && unread.every(({ yard }) => reported[yard] === day)) return false;

    const next: typeof State.Type = {
      version: 1,
      reported: {
        ...Object.fromEntries(Object.entries(reported).filter(([yard]) => stillQuiet.has(yard))),
        ...Object.fromEntries(unread.map(({ yard }) => [yard, day])),
      },
    };

    const data = { source, day, total: unread.length, unread: unread.slice(0, MAX_YARDS), back };

    const delivered = yield* params.send({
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
  }).pipe(
    Effect.provide(RuntimeContext.phantom),
    Effect.timeout("10 seconds"),
    // The source has published: an alert must never undo or delay that.
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("Could not report unread yards", {
            source,
            day,
            cause: Cause.pretty(cause).slice(0, 500),
          }).pipe(Effect.as(false)),
    ),
  );
});
