import { partsGalore, partsGaloreHost } from "../partsgalore/day.ts";
import { urgiisCeiling, urgiisReceiptTenant } from "../urgiis/route.ts";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { Admission, Completion, Stack } from "./protocol.ts";
import { retryAfterDate } from "./protocol.ts";

import { dispatchDeadline, type BristolDispatch } from "../bristol/dispatch-window.ts";
import { resolveRoute, bindNative } from "./native-route.ts";
import { availableUpstream, finishUpstream } from "./upstream.ts";
import { databaseTime } from "./clock.ts";
import { bindPypAttempt, pypBookingUntil, pypScopes } from "./pyp-admission.ts";
import { isPypAlias, pypHostScope, type PypAdmission } from "./pyp-protocol.ts";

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
  ownerDay?: string,
  pyp: PypAdmission | null = null,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { destination } = request;

    if (isPypAlias(destination.url.hostname) !== (pyp !== null))
      return { decision: "defer" } as const;

    const host = pyp ? pypHostScope : `host:${destination.url.hostname}`;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const route = pyp
          ? { yards: pypScopes(pyp.yard), upstream: null, native: null }
          : yield* resolveRoute(request, host);

        if (!route || (!pyp && route.yards.some((yard) => yard.startsWith("yard:pyp:"))))
          return { decision: "defer" } as const;
        const ids = [host, ...route.yards];
        const scopes = yield* lockScopes(ids);

        if (route.upstream !== null)
          yield* sql`SELECT id FROM crawl_budget.upstream WHERE id=${route.upstream} FOR UPDATE`;
        const ms = yield* time;
        const at = new Date(ms).toISOString();
        const day = at.slice(0, 10);

        if (ownerDay !== undefined && day !== ownerDay) return { decision: "defer" } as const;

        if (
          request.source === "partsgalore" ||
          destination.url.hostname.replace(/\.$/, "").replace(/^www\./, "") === partsGaloreHost
        ) {
          if (
            stack !== "cloudflare" ||
            request.source !== "partsgalore" ||
            destination.url.hostname !== partsGaloreHost ||
            !ownerDay ||
            !("native" in request) ||
            request.destination.url.href !== partsGalore.url ||
            request.destination.method !== "GET" ||
            request.destination.localYards.length !== 1 ||
            request.destination.localYards[0] !== partsGalore.yard.code ||
            route.yards.length !== 1 ||
            route.yards[0] !== "yard:partsgalore:PG-DETROIT"
          )
            return { decision: "defer" } as const;

          const policy = yield* sql`SELECT id FROM crawl_budget.scope WHERE id IN ${sql.in(ids)}
            AND daily_limit=1 AND vercel_reserve=0 AND pacing_ms>=1100 AND block_ms>0
            AND (usage_day IS NULL OR usage_day<${day}::date OR used=0)`;

          const owner = yield* sql`SELECT 1 FROM crawl_budget.partsgalore_day
            WHERE day=${day}::date AND run_id=${request.native.runId}::uuid
            AND attempt_id=${request.id}::uuid AND drained_at<=${at}::timestamptz FOR SHARE`;

          if (policy.length !== ids.length || owner.length !== 1)
            return { decision: "defer" } as const;
        }

        if (request.source === "army") {
          if (
            stack !== "cloudflare" ||
            !ownerDay ||
            !route.native ||
            host !== "host:armysauto.com" ||
            route.yards.length !== 1 ||
            route.yards[0] !== "yard:army:lima"
          )
            return { decision: "defer" } as const;

          const policy = yield* sql`SELECT id FROM crawl_budget.scope WHERE id IN ${sql.in(ids)}
            AND daily_limit=1 AND vercel_reserve=0 AND pacing_ms>=1600`;

          if (policy.length !== ids.length) return { decision: "defer" } as const;
        }

        if (request.source === "urgiis" && "native" in request) {
          const site = urgiisReceiptTenant({
            source: request.source,
            ...request.destination,
            url: request.destination.url.href,
          });

          if (
            !site ||
            !ownerDay ||
            route.yards.length !== 1 ||
            (site.code === "lambert" && route.upstream !== "urg:66.42.115.19")
          )
            return { decision: "defer" } as const;

          const policy = yield* sql`SELECT id FROM crawl_budget.scope WHERE id IN ${sql.in(ids)}
            AND daily_limit <= ${urgiisCeiling[site.code]} AND pacing_ms >= ${Math.max(3500, site.pacingMs)}`;

          if (policy.length !== ids.length) return { decision: "defer" } as const;
        }

        const pypEnd = pyp ? yield* pypBookingUntil(pyp, ms) : null;

        if (pyp && (pypEnd === null || ms >= pypEnd)) return { decision: "defer" } as const;

        const available = yield* sql`SELECT id FROM crawl_budget.scope
      WHERE id IN ${sql.in(ids)} AND pending_group IS NULL AND next_send_at <= ${at}::timestamptz
        AND (usage_day IS NULL OR usage_day <= ${day}::date)
        AND CASE WHEN usage_day = ${day}::date THEN used ELSE 0 END < daily_limit
        AND (${stack === "vercel" || mode?.kind === "paired"} OR
          CASE WHEN usage_day = ${day}::date THEN candidate_used ELSE 0 END < daily_limit - vercel_reserve)
        AND (${mode?.kind !== "paired"} OR CASE WHEN usage_day=${day}::date THEN used-candidate_used ELSE 0 END < vercel_reserve)`;

        if (scopes.length !== ids.length || available.length !== scopes.length) {
          if (pypEnd !== null && scopes.length === ids.length) {
            const [hold] = yield* Schema.decodeUnknownEffect(
              Schema.Array(Schema.Struct({ until: Schema.NullOr(Schema.Int) })),
            )(
              yield* sql`SELECT CASE WHEN isfinite(max(next_send_at))
                THEN (extract(epoch FROM max(next_send_at)) * 1000)::float8 END AS until
              FROM crawl_budget.scope WHERE id IN ${sql.in(ids)}`,
            );

            const until = hold?.until;

            if (until && until > ms && until < pypEnd)
              return { decision: "defer", waitMs: until - ms } as const;
          }

          return { decision: "defer" } as const;
        }

        if (route.native && route.yards.length) {
          // A pending legacy attempt may predate grouped admission and may
          // have entered through another host that maps to the same yard.
          const pending = yield* sql`SELECT 1 FROM crawl_budget.attempt
            WHERE finished_at IS NULL AND yard_scope IN ${sql.in(route.yards)} LIMIT 1`;

          if (pending.length) return { decision: "defer" } as const;
        }

        if (route.upstream !== null && !(yield* availableUpstream(route.upstream, at)))
          return { decision: "defer" } as const;

        const end = pypEnd ?? (yield* dispatchDeadline(request, mode, day));

        if (end === null || ms >= end) return { decision: "defer" } as const;

        // Permanent attempt IDs prevent a lost grant response from authorizing a second send.
        // The partial unique indexes also refuse any outstanding attempt on either scope.
        const charged =
          yield* sql`INSERT INTO crawl_budget.attempt (id, stack, host_scope, yard_scope, admitted_at)
      VALUES (${request.id}, ${stack}, ${host}, ${route.yards.length === 1 ? route.yards[0] : null}, ${at}::timestamptz)
      ON CONFLICT DO NOTHING RETURNING id`;

        if (charged.length === 0) return { decision: "defer" } as const;

        if (pyp) yield* bindPypAttempt(pyp);
        else yield* bindNative(route);
        yield* sql`UPDATE crawl_budget.scope SET
      used = CASE WHEN usage_day = ${day}::date THEN used ELSE 0 END + 1,
      candidate_used = CASE WHEN usage_day = ${day}::date THEN candidate_used ELSE 0 END + ${Number(stack === "cloudflare" && mode?.kind !== "paired")},
      usage_day = ${day}::date WHERE id IN ${sql.in(ids)}`;

        return { decision: "send", validForMs: Math.min(1000, end - ms) } as const;
      }),
    );
  });

export const admit = (stack: Stack, request: Admission, time = databaseTime, ownerDay?: string) =>
  charge(stack, request, time, null, ownerDay);

export const admitPyp = (request: PypAdmission, time = databaseTime) =>
  charge(
    "vercel",
    {
      source: "pyp",
      id: request.id,
      destination:
        request.yard === null
          ? { kind: "discovery", method: "GET", url: request.url }
          : { kind: "inventory", localYard: request.yard, url: request.url },
    },
    time,
    null,
    undefined,
    request,
  );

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
