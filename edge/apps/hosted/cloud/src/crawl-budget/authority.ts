import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { Admission, Completion, Dispatch, Stack } from "./protocol.ts";
import { retryAfterDate } from "./protocol.ts";

import { dispatchDeadline } from "../bristol/dispatch-window.ts";
import { tulsaDispatchDeadline } from "../tulsa/dispatch-window.ts";
import { databaseTime } from "./clock.ts";

// Both operations lock exactly the same scope rows in exactly the same order.
const lockScopes = (host: string, yard: string | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`SELECT id FROM crawl_budget.scope WHERE id IN (${host}, ${yard})
    ORDER BY id FOR UPDATE`;
  });

type Pair = { day: string; ordinal: number; workerStart: number };

const charge = (
  stack: Stack,
  request: Admission,
  time: typeof databaseTime,
  mode: Dispatch | null,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { destination } = request;
    const host = `host:${destination.url.hostname}`;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const route =
          destination.kind === "discovery"
            ? yield* sql`SELECT NULL::text AS yard FROM crawl_budget.discovery_route
          WHERE source = ${request.source} AND host_scope = ${host} AND url = ${destination.url.href} FOR SHARE`
            : yield* sql`SELECT yard_scope AS yard FROM crawl_budget.inventory_route
          WHERE source = ${request.source} AND host_scope = ${host} AND local_yard = ${destination.localYard} FOR SHARE`;

        if (route.length === 0) return { decision: "defer" } as const;

        const [{ yard }] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ yard: Schema.NullOr(Schema.String) })]),
        )(route);

        const scopes = yield* lockScopes(host, yard);
        const ms = yield* time;
        const at = new Date(ms).toISOString();
        const day = at.slice(0, 10);

        const available = yield* sql`SELECT id FROM crawl_budget.scope
      WHERE id IN (${host}, ${yard}) AND next_send_at <= ${at}::timestamptz
        AND (usage_day IS NULL OR usage_day <= ${day}::date)
        AND CASE WHEN usage_day = ${day}::date THEN used ELSE 0 END < daily_limit
        AND (${stack === "vercel" || mode?.kind === "paired"} OR
          CASE WHEN usage_day = ${day}::date THEN candidate_used ELSE 0 END < daily_limit - vercel_reserve)
        AND (${mode?.kind !== "paired"} OR CASE WHEN usage_day=${day}::date THEN used-candidate_used ELSE 0 END < vercel_reserve)`;

        if (scopes.length !== (yard === null ? 1 : 2) || available.length !== scopes.length)
          return { decision: "defer" } as const;

        const tulsa = destination.url.hostname === "chasencarsauto.com";

        if (mode && (mode.yard === "tulsa") !== tulsa) return { decision: "defer" } as const;

        const end = yield* tulsa
          ? tulsaDispatchDeadline(request, mode, day, yard)
          : dispatchDeadline(request, mode, day);

        if (end === null || ms >= end) return { decision: "defer" } as const;

        // Permanent attempt IDs prevent a lost grant response from authorizing a second send.
        // The partial unique indexes also refuse any outstanding attempt on either scope.
        const charged =
          yield* sql`INSERT INTO crawl_budget.attempt (id, stack, host_scope, yard_scope, admitted_at)
      VALUES (${request.id}, ${stack}, ${host}, ${yard}, ${at}::timestamptz)
      ON CONFLICT DO NOTHING RETURNING id`;

        if (charged.length === 0) return { decision: "defer" } as const;

        yield* sql`UPDATE crawl_budget.scope SET
      used = CASE WHEN usage_day = ${day}::date THEN used ELSE 0 END + 1,
      candidate_used = CASE WHEN usage_day = ${day}::date THEN candidate_used ELSE 0 END + ${Number(stack === "cloudflare" && mode?.kind !== "paired")},
      usage_day = ${day}::date WHERE id IN (${host}, ${yard})`;

        return { decision: "send", validForMs: Math.min(1000, end - ms) } as const;
      }),
    );
  });

export const admit = (stack: Stack, request: Admission, time = databaseTime) =>
  charge(stack, request, time, null);

export const admitBristolPair = (request: Admission, pair: Pair, time = databaseTime) =>
  charge("cloudflare", request, time, { ...pair, kind: "paired", yard: "bristol" });

export const admitBristolFallback = (
  request: Admission,
  day: string,
  runId: string,
  time = databaseTime,
) => charge("vercel", request, time, { day, runId, kind: "fallback", yard: "bristol" });

export const admitTulsaPair = (request: Admission, pair: Pair, time = databaseTime) =>
  charge("cloudflare", request, time, { ...pair, kind: "paired", yard: "tulsa" });

export const admitTulsaFallback = (
  request: Admission,
  day: string,
  runId: string,
  time = databaseTime,
) => charge("vercel", request, time, { day, runId, kind: "fallback", yard: "tulsa" });

export const finish = (stack: Stack, request: Completion, time = databaseTime) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const outcome = JSON.stringify(request.outcome);

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql`SELECT host_scope AS host, yard_scope AS yard,
        outcome = ${outcome}::jsonb AS matches
      FROM crawl_budget.attempt WHERE id = ${request.id} AND stack = ${stack} FOR UPDATE`;

        if (rows.length === 0) return false;

        const [attempt] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([
            Schema.Struct({
              host: Schema.String,
              yard: Schema.NullOr(Schema.String),
              matches: Schema.NullOr(Schema.Boolean),
            }),
          ]),
        )(rows);

        if (attempt.matches !== null) return attempt.matches;
        yield* lockScopes(attempt.host, attempt.yard);
        const ms = yield* time;
        const at = new Date(ms).toISOString();
        const observation = request.outcome;

        const blocked =
          observation.kind === "response" &&
          (observation.status === 403 || observation.status === 429 || observation.challenge);

        const retryAt = blocked ? retryAfterDate(observation.retryAfter, ms) : at;

        yield* sql`UPDATE crawl_budget.scope SET next_send_at = greatest(next_send_at,
      ${at}::timestamptz + pacing_ms * interval '1 millisecond',
      ${at}::timestamptz + CASE WHEN ${blocked} THEN block_ms ELSE 0 END * interval '1 millisecond',
      ${retryAt}::timestamptz) WHERE id IN (${attempt.host}, ${attempt.yard})`;
        yield* sql`UPDATE crawl_budget.attempt SET outcome = ${outcome}::jsonb, finished_at = ${at}::timestamptz
      WHERE id = ${request.id}`;

        return true;
      }),
    );
  });
