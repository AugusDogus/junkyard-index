import type { PullapartRequest } from "@junkyard-index/crawlers/pullapart-request";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { admit, finish } from "../crawl-budget/authority.ts";
import type { Admission, Completion } from "../crawl-budget/protocol.ts";
import { databaseTime } from "../crawl-budget/clock.ts";
import { failure, PullapartDocumentError } from "./receipt.ts";

export class PullapartBudgetDeferred extends Schema.TaggedError<PullapartBudgetDeferred>()(
  "PullapartBudgetDeferred",
  { retryAt: Schema.Int, pacingMs: Schema.Int },
) {}

export function admissionFor(id: string, request: PullapartRequest): Admission {
  const url = new URL(request.url);

  return {
    id,
    source: "pullapart",
    destination:
      request.yard === null
        ? { kind: "discovery", method: "GET", url }
        : { kind: "inventory", localYard: request.yard, url },
  };
}

// These read-only diagnostics never grant permission. A wake-up must return to the
// central authority with the same permanent ID. A previously charged ID cannot be sent again.
const deferred = Effect.fnUntraced(function* (attempt: Admission, day: string, now: number) {
  const sql = yield* SqlClient.SqlClient;
  const host = "host:" + attempt.destination.url.hostname;
  const dest = attempt.destination;

  if (dest.kind === "group")
    return yield* failure("Pull-A-Part independent diagnostics require a single route.");

  const route =
    dest.kind === "discovery"
      ? sql`SELECT NULL::text AS yard FROM crawl_budget.discovery_route
         WHERE source=${attempt.source} AND url=${dest.url.href} AND host_scope=${host}`
      : sql`SELECT yard_scope AS yard FROM crawl_budget.inventory_route
         WHERE source=${attempt.source} AND local_yard=${dest.localYard} AND host_scope=${host}`;

  const [state] = yield* sql<{
    charged: boolean;
    configured: boolean;
    capacity: boolean;
    pacing: number | null;
    retry: number | null;
  }>`
    WITH route AS (${route}), scopes AS (SELECT s.* FROM crawl_budget.scope s,route r WHERE s.id IN (${host},r.yard)),
      clock AS (SELECT to_timestamp(${now}/1000.0) AS now)
    SELECT EXISTS(SELECT 1 FROM crawl_budget.attempt WHERE id=${attempt.id}) AS charged,
      EXISTS(SELECT 1 FROM route WHERE (SELECT count(*) FROM scopes)=CASE WHEN yard IS NULL THEN 1 ELSE 2 END) AS configured,
      COALESCE((SELECT bool_and((usage_day IS NULL OR usage_day<=${day}::date) AND
        CASE WHEN usage_day=${day}::date THEN used ELSE 0 END < daily_limit AND
        CASE WHEN usage_day=${day}::date THEN candidate_used ELSE 0 END < daily_limit-vercel_reserve) FROM scopes),false) AS capacity,
      (SELECT max(pacing_ms) FROM scopes) AS pacing,
      CASE WHEN isfinite(greatest(now + interval '1 second',(SELECT max(next_send_at) FROM scopes))) THEN
        ceil(1000*extract(epoch FROM greatest(now+interval '1 second',(SELECT max(next_send_at) FROM scopes))))::float8 END AS retry
    FROM clock`;

  if (!state || state.charged)
    return yield* failure(
      "Pull-A-Part attempt may have dispatched without a receipt. Reconcile the permanent charge before another send.",
    );

  if (!state.configured || state.pacing === null)
    return yield* failure(
      "Shared budget has no configured Pull-A-Part route or scope for this host and yard. Retain the previous inventory.",
    );

  if (!state.capacity)
    return yield* failure(
      "Shared Pull-A-Part host or yard budget has exhausted its daily candidate allowance.",
    );

  if (state.retry === null || new Date(state.retry).toISOString().slice(0, 10) !== day)
    return yield* failure(
      "Pull-A-Part cooldown extends beyond the crawl day. Preserve its existing inventory.",
    );

  return yield* new PullapartBudgetDeferred({ retryAt: state.retry, pacingMs: state.pacing });
});

export const reserve = (attempt: Admission, day: string, time = databaseTime) =>
  admit("cloudflare", attempt, time).pipe(
    Effect.mapError(() =>
      failure(
        "Unconfirmed Pull-A-Part budget admission. Reconcile the permanent attempt before retrying.",
      ),
    ),
    Effect.flatMap((grant) =>
      grant.decision === "send"
        ? Effect.succeed(grant.validForMs)
        : time.pipe(
            Effect.flatMap((now) => deferred(attempt, day, now)),
            Effect.mapError((error) =>
              error instanceof PullapartBudgetDeferred || error instanceof PullapartDocumentError
                ? error
                : failure("Unable to diagnose the shared Pull-A-Part budget deferral."),
            ),
          ),
    ),
  );

export const complete = (receipt: Completion, time = databaseTime) =>
  finish("cloudflare", receipt, time).pipe(
    Effect.mapError(() =>
      failure(
        "Unconfirmed Pull-A-Part budget completion. Replay the captured response to reconcile the charge.",
      ),
    ),
  );
