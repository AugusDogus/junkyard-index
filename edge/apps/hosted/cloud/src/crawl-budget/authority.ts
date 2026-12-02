import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { Admission, Completion, Stack } from "./protocol.ts";
import { retryAfterDate } from "./protocol.ts";

import { dispatchDeadline, type BristolDispatch } from "../bristol/dispatch-window.ts";
import { resolveRoute, bindNative } from "./native-route.ts";
import { availableUpstream, finishUpstream } from "./upstream.ts";
import { databaseTime } from "./clock.ts";

// Both operations lock exactly the same scope rows in exactly the same order.
const lockScopes = (ids: readonly string[]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`SELECT id FROM crawl_budget.scope WHERE id IN ${sql.in(ids)}
    ORDER BY id FOR UPDATE`;
  });

type Pair = { day: string; ordinal: number; workerStart: number };

const charge = (
  stack: Stack,
  request: Admission,
  time: typeof databaseTime,
  mode: BristolDispatch | null,
  jointDay?: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { destination } = request;
    const host = `host:${destination.url.hostname}`;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // Claim the calendar policy before any scope lock, including legacy admissions.
        // Installing a pair requires a new day with no independent admission.
        const policyDay =
          request.source === "pullapart" ? new Date(yield* time).toISOString().slice(0, 10) : null;

        if (policyDay !== null) {
          const day = policyDay;

          if (!jointDay)
            yield* sql`INSERT INTO crawl_budget.pullapart_day(day,mode) VALUES(${day}::date,'independent') ON CONFLICT DO NOTHING`;

          const [policy] = yield* sql<{
            mode: string;
          }>`SELECT mode FROM crawl_budget.pullapart_day WHERE day=${day}::date FOR UPDATE`;

          if (
            jointDay
              ? jointDay !== day || policy?.mode !== "paired"
              : policy?.mode !== "independent"
          )
            return { decision: "defer" } as const;

          if (jointDay) {
            if (!("native" in request) || stack !== "cloudflare")
              return { decision: "defer" } as const;

            const held =
              yield* sql`SELECT 1 FROM crawl_budget.pullapart_slot s JOIN crawl_budget.pullapart_day d USING(day)
              WHERE s.day=${jointDay}::date AND s.logical_key=${request.native.logicalKeySha256}
                AND s.attempt_id=${request.id}::uuid AND d.worker_run=${request.native.runId}::uuid
                AND d.ordinary_run IS NOT NULL AND s.ordinary_checkpoint IS NOT NULL AND s.worker_demand AND s.accepted IS NULL`;

            if (!held.length) return { decision: "defer" } as const;
          }
        } else if (jointDay) return { decision: "defer" } as const;
        const route = yield* resolveRoute(request, host);

        if (!route) return { decision: "defer" } as const;
        const ids = [host, ...route.yards];
        const scopes = yield* lockScopes(ids);

        if (route.upstream !== null)
          yield* sql`SELECT id FROM crawl_budget.upstream WHERE id=${route.upstream} FOR UPDATE`;
        const ms = yield* time;
        const at = new Date(ms).toISOString();
        const day = at.slice(0, 10);

        const paired = mode?.kind === "paired" || jointDay !== undefined;

        if (policyDay !== null && policyDay !== day) return { decision: "defer" } as const;

        const available = yield* sql`SELECT id FROM crawl_budget.scope
      WHERE id IN ${sql.in(ids)} AND pending_group IS NULL AND next_send_at <= ${at}::timestamptz
        AND (usage_day IS NULL OR usage_day <= ${day}::date)
        AND CASE WHEN usage_day = ${day}::date THEN used ELSE 0 END < daily_limit
        AND (${stack === "vercel" || paired} OR
          CASE WHEN usage_day = ${day}::date THEN candidate_used ELSE 0 END < daily_limit - vercel_reserve)
        AND (${!paired} OR CASE WHEN usage_day=${day}::date THEN used-candidate_used ELSE 0 END < vercel_reserve)`;

        if (scopes.length !== ids.length || available.length !== scopes.length)
          return { decision: "defer" } as const;

        if (route.native && route.yards.length) {
          // A pending legacy attempt may predate grouped admission and may
          // have entered through another host that maps to the same yard.
          const pending = yield* sql`SELECT 1 FROM crawl_budget.attempt
            WHERE finished_at IS NULL AND yard_scope IN ${sql.in(route.yards)} LIMIT 1`;

          if (pending.length) return { decision: "defer" } as const;
        }

        if (route.upstream !== null && !(yield* availableUpstream(route.upstream, at)))
          return { decision: "defer" } as const;

        const end = yield* dispatchDeadline(request, mode, day);

        if (end === null || ms >= end) return { decision: "defer" } as const;

        // Permanent attempt IDs prevent a lost grant response from authorizing a second send.
        // The partial unique indexes also refuse any outstanding attempt on either scope.
        const charged =
          yield* sql`INSERT INTO crawl_budget.attempt (id, stack, host_scope, yard_scope, admitted_at)
      VALUES (${request.id}, ${stack}, ${host}, ${route.yards.length === 1 ? route.yards[0] : null}, ${at}::timestamptz)
      ON CONFLICT DO NOTHING RETURNING id`;

        if (charged.length === 0) return { decision: "defer" } as const;

        yield* bindNative(route);
        yield* sql`UPDATE crawl_budget.scope SET
      used = CASE WHEN usage_day = ${day}::date THEN used ELSE 0 END + 1,
      candidate_used = CASE WHEN usage_day = ${day}::date THEN candidate_used ELSE 0 END + ${Number(stack === "cloudflare" && !paired)},
      usage_day = ${day}::date WHERE id IN ${sql.in(ids)}`;

        return { decision: "send", validForMs: Math.min(1000, end - ms) } as const;
      }),
    );
  });

export const admit = (stack: Stack, request: Admission, time = databaseTime) =>
  charge(stack, request, time, null);

export const admitPullapartPair = (request: Admission, day: string, time = databaseTime) =>
  charge("cloudflare", request, time, null, day);

export const admitBristolPair = (request: Admission, pair: Pair, time = databaseTime) =>
  charge("cloudflare", request, time, { ...pair, kind: "paired" });

export const admitBristolFallback = (
  request: Admission,
  day: string,
  runId: string,
  time = databaseTime,
) => charge("vercel", request, time, { day, runId, kind: "fallback" });

export const finish = (stack: Stack, request: Completion, time = databaseTime) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outcome = JSON.stringify(request.outcome);

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // Membership is immutable. Acquire the same scope locks as admission
        // before deciding whether this is the first terminal observation.
        const scopes = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ id: Schema.String })),
        )(
          yield* sql`SELECT host_scope AS id FROM crawl_budget.attempt WHERE id=${request.id} AND stack=${stack}
          UNION SELECT yard_scope FROM crawl_budget.attempt WHERE id=${request.id} AND stack=${stack} AND yard_scope IS NOT NULL
          UNION SELECT y.yard_scope FROM crawl_budget.attempt_yard y JOIN crawl_budget.attempt a ON a.id=y.attempt_id
            WHERE a.id=${request.id} AND a.stack=${stack}`,
        );

        if (!scopes.length) return false;
        const ids = scopes.map((row) => row.id);
        yield* lockScopes(ids);

        const [{ matches }] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ matches: Schema.NullOr(Schema.Boolean) })]),
        )(
          yield* sql`SELECT outcome=${outcome}::jsonb AS matches FROM crawl_budget.attempt WHERE id=${request.id}`,
        );

        if (matches !== null) return matches;
        const ms = yield* time;
        const at = new Date(ms).toISOString();
        const observation = request.outcome;

        const blocked =
          observation.kind === "response" &&
          (observation.status === 403 || observation.status === 429 || observation.challenge);

        const retryAt = blocked ? retryAfterDate(observation.retryAfter, ms) : at;

        yield* finishUpstream(request, at, blocked, retryAt);
        yield* sql`UPDATE crawl_budget.scope SET pending_group=NULL, next_send_at = greatest(next_send_at,
      ${at}::timestamptz + pacing_ms * interval '1 millisecond',
      ${at}::timestamptz + CASE WHEN ${blocked} THEN block_ms ELSE 0 END * interval '1 millisecond',
      ${retryAt}::timestamptz) WHERE id IN ${sql.in(ids)}`;
        yield* sql`UPDATE crawl_budget.attempt SET outcome = ${outcome}::jsonb, finished_at = ${at}::timestamptz
      WHERE id = ${request.id}`;

        return true;
      }),
    );
  });
