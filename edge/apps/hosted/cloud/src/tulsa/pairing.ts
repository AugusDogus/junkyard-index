import { TulsaControlUrls } from "@junkyard-index/crawlers/tulsa-transcript";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { databaseTime } from "../crawl-budget/clock.ts";
import { UtcBudgetDay } from "../crawl-budget/protocol.ts";

export const TulsaDemand = Schema.Struct({
  day: UtcBudgetDay,
  ordinal: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
  url: Schema.String,
}).check(Schema.makeFilter(({ ordinal, url }) => TulsaControlUrls[ordinal] === url));

export type TulsaDemand = typeof TulsaDemand.Type;

export const TulsaPeer = Schema.Union([
  Schema.Struct({ side: Schema.Literal("vercel"), runId: Schema.String.check(Schema.isUUID(4)) }),
  Schema.Struct({
    side: Schema.Literal("cloudflare"),
    startedAt: Schema.Natural,
    runId: Schema.optional(Schema.String.check(Schema.isUUID(4))),
  }),
]);

export type TulsaPeer = typeof TulsaPeer.Type;

const dayState = Schema.Struct({
  mode: Schema.String,
  ordinary: Schema.NullOr(Schema.String),
  worker: Schema.NullOr(Schema.Natural),
  opened: Schema.NullOr(Schema.Natural),
  quarantine: Schema.NullOr(Schema.String),
});

const slot = Schema.Struct({
  attempt: Schema.String,
  ordinary: Schema.Boolean,
  worker: Schema.Boolean,
  bytes: Schema.NullOr(Schema.Natural),
  sha256: Schema.NullOr(Schema.String),
});

export function tulsaDeadline(day: string, opened: number, worker: number | null) {
  return Math.min(
    Date.parse(day + "T00:00:00Z") + 86_400_000,
    Math.min(opened, worker ?? opened) + 180_000,
  );
}

export function registerTulsaDemand(input: TulsaDemand, peer: TulsaPeer, time = databaseTime) {
  return Effect.gen(function* () {
    const { day, ordinal, url } = yield* Schema.decodeUnknownEffect(TulsaDemand)(input);
    const identity = yield* Schema.decodeUnknownEffect(TulsaPeer)(peer);
    const sql = yield* SqlClient.SqlClient;
    const fenced = { state: "fenced" } as const;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* time;

        if (new Date(now).toISOString().slice(0, 10) !== day) return fenced;

        const [r] = yield* Schema.decodeUnknownEffect(Schema.Array(dayState))(
          yield* sql`SELECT mode,ordinary_run::text AS ordinary,worker_start::float8 AS worker,opened_at::float8 AS opened,quarantine FROM crawl_budget.tulsa_day WHERE day=${day}::date FOR UPDATE`,
        );

        if (!r || r.mode !== "paired" || r.quarantine !== null) return fenced;

        if (
          identity.side === "cloudflare" &&
          identity.runId !== undefined &&
          identity.runId !== r.ordinary
        )
          return fenced;
        const ordinary = identity.side === "vercel" ? identity.runId : r.ordinary;
        const worker = identity.side === "cloudflare" ? identity.startedAt : r.worker;

        if (
          (r.ordinary !== null && ordinary !== r.ordinary) ||
          (r.worker !== null && worker !== r.worker)
        )
          return fenced;

        if (worker !== null && (worker > now || worker < Date.parse(day + "T00:00:00Z")))
          return fenced;
        const opened = r.opened ?? now;
        const expiresAt = tulsaDeadline(day, opened, worker);

        if (now >= expiresAt) return fenced;

        if (
          ordinal > 0 &&
          !(yield* sql`SELECT FROM crawl_budget.tulsa_slot WHERE day=${day}::date AND ordinal=${ordinal - 1} AND sha256 IS NOT NULL`)
            .length
        )
          return { state: "waiting" } as const;
        yield* sql`UPDATE crawl_budget.tulsa_day SET ordinary_run=${ordinary}::uuid,worker_start=${worker},opened_at=${opened} WHERE day=${day}::date AND (ordinary_run IS DISTINCT FROM ${ordinary}::uuid OR worker_start IS DISTINCT FROM ${worker}::bigint OR opened_at IS NULL)`;

        const [s] = yield* Schema.decodeUnknownEffect(Schema.Tuple([slot]))(
          yield* sql`INSERT INTO crawl_budget.tulsa_slot AS s(day,ordinal,url,ordinary_demand,worker_demand) VALUES(${day}::date,${ordinal},${url},${identity.side === "vercel"},${identity.side === "cloudflare"}) ON CONFLICT(day,ordinal) DO UPDATE SET ordinary_demand=s.ordinary_demand OR excluded.ordinary_demand,worker_demand=s.worker_demand OR excluded.worker_demand RETURNING attempt::text,ordinary_demand AS ordinary,worker_demand AS worker,bytes,sha256`,
        );

        if (!s.ordinary || !s.worker || !ordinary || worker === null)
          return { state: "waiting" } as const;

        return {
          state: "paired",
          attempt: s.attempt,
          ordinaryRun: ordinary,
          workerStart: worker,
          expiresAt,
          bytes: s.bytes,
          sha256: s.sha256,
        } as const;
      }),
    );
  });
}
