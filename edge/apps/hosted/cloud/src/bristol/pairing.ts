import { ALSHNED_CONTACT, isBristolDestination } from "@junkyard-index/crawlers/alshned";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { databaseTime } from "../crawl-budget/clock.ts";

const epoch = Schema.Natural;

export const BristolDemand = Schema.Struct({
  day: Schema.String.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/),
    Schema.makeFilter(
      (d) =>
        Number.isFinite(Date.parse(d + "T00:00:00Z")) &&
        new Date(Date.parse(d + "T00:00:00Z")).toISOString().slice(0, 10) === d,
    ),
  ),
  runId: Schema.String.check(Schema.isUUID(4)),
  ordinal: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 26000 })),
  url: Schema.String.check(Schema.isMaxLength(1000), Schema.makeFilter(isBristolDestination)),
});

export type BristolDemand = typeof BristolDemand.Type;

const dayState = Schema.Struct({
  mode: Schema.Literals(["paired", "vercel-only", "independent"]),
  ordinary: Schema.NullOr(Schema.String),
  worker: Schema.NullOr(epoch),
  opened: Schema.NullOr(epoch),
  quarantine: Schema.NullOr(Schema.String),
  sealed: Schema.NullOr(Schema.Int),
});

const slotState = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  ordinary: Schema.Boolean,
  worker: Schema.Boolean,
  sha256: Schema.NullOr(Schema.String),
  bytes: Schema.NullOr(Schema.Natural),
});

type Peer = { side: "vercel"; runId: string } | { side: "cloudflare"; startedAt: number };

const pairDeadline = (day: string, opened: number, worker: number | null) =>
  Math.min(
    opened + 7200000,
    (worker ?? opened) + 7200000,
    Date.parse(day + "T00:00:00Z") + 86400000,
  );

export function registerBristolDemand(
  day: string,
  ordinal: number,
  url: string,
  peer: Peer,
  time = databaseTime,
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const unavailable = { state: "fenced" } as const;

    if (
      !Number.isInteger(ordinal) ||
      ordinal < 0 ||
      ordinal > 26000 ||
      !isBristolDestination(url) ||
      (ordinal === 0) !== (url === ALSHNED_CONTACT)
    )
      return unavailable;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const ms = yield* time;

        if (new Date(ms).toISOString().slice(0, 10) !== day) return unavailable;

        const [r] = yield* Schema.decodeUnknownEffect(Schema.Array(dayState))(
          yield* sql`SELECT mode,ordinary_run::text AS ordinary,worker_start::float8 AS worker,opened_at::float8 AS opened,quarantine,sealed_documents AS sealed FROM crawl_budget.bristol_day WHERE day=${day}::date FOR UPDATE`,
        );

        if (!r || r.mode !== "paired" || r.quarantine) return unavailable;

        const reject = (message: string) =>
          sql`UPDATE crawl_budget.bristol_day SET quarantine=${message} WHERE day=${day}::date AND sealed_documents IS NULL`.pipe(
            Effect.as(unavailable),
          );

        const ordinary = peer.side === "vercel" ? peer.runId : r.ordinary;
        const worker = peer.side === "cloudflare" ? peer.startedAt : r.worker;

        if ((r.ordinary && ordinary !== r.ordinary) || (r.worker !== null && worker !== r.worker))
          return unavailable;

        if (worker !== null && (new Date(worker).toISOString().slice(0, 10) !== day || worker > ms))
          return unavailable;
        const opened = r.opened ?? ms;
        const end = pairDeadline(day, opened, worker);

        if (ms >= end) return yield* reject("Bristol paired evidence window expired.");

        if (r.sealed !== null && ordinal >= r.sealed) return unavailable;

        if (
          ordinal > 0 &&
          !(yield* sql`SELECT FROM crawl_budget.bristol_slot WHERE day=${day}::date AND ordinal=${ordinal - 1} AND sha256 IS NOT NULL`)
            .length
        )
          return { state: "waiting" } as const;
        yield* sql`UPDATE crawl_budget.bristol_day SET ordinary_run=${ordinary}::uuid,worker_start=${worker},opened_at=${opened} WHERE day=${day}::date AND (ordinary_run IS DISTINCT FROM ${ordinary}::uuid OR worker_start IS DISTINCT FROM ${worker}::bigint OR opened_at IS NULL)`;

        const [s] = yield* Schema.decodeUnknownEffect(Schema.Tuple([slotState]))(
          yield* sql`INSERT INTO crawl_budget.bristol_slot AS s(day,ordinal,url,ordinary_demand,worker_demand)
        VALUES(${day}::date,${ordinal},${url},${peer.side === "vercel"},${peer.side === "cloudflare"})
        ON CONFLICT(day,ordinal) DO UPDATE SET ordinary_demand=s.ordinary_demand OR excluded.ordinary_demand,worker_demand=s.worker_demand OR excluded.worker_demand
        RETURNING attempt::text AS id,url,ordinary_demand AS ordinary,worker_demand AS worker,sha256,bytes`,
        );

        if (s.url !== url)
          return yield* reject("Bristol peers discovered different URLs for the same ordinal.");

        if (!s.ordinary || !s.worker || !ordinary || worker === null)
          return { state: "waiting" } as const;

        return {
          state: "paired",
          id: s.id,
          ordinaryRun: ordinary,
          workerStart: worker,
          expiresAt: end,
          sha256: s.sha256,
          bytes: s.bytes,
        } as const;
      }),
    );
  });
}
