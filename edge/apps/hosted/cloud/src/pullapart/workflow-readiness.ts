import { pullapartRequest } from "@junkyard-index/crawlers/pullapart-request";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { pullapartYardIds } from "./workflow-roster.ts";
import { workflowError } from "./workflow-run.ts";

// This is a point-in-time coverage check. Only the shared per-attempt authority can grant a send.
export const checkPullapartRoutes = Effect.fnUntraced(function* (day: string) {
  const sql = yield* SqlClient.SqlClient;
  const directory = pullapartRequest.locations().url;
  const host = (url: string) => "host:" + new URL(url).hostname;
  const inventoryHost = host(pullapartRequest.makes(1).url);
  const imageHost = host(pullapartRequest.image({ locID: 1, ticketID: 1, lineID: 1 }).url);
  const geo = pullapartRequest.geo("00000").url;
  const geoPrefix = geo.slice(0, -5);

  const rows = yield* sql`WITH roster AS (
    SELECT r.code, left(trim(y.postal_code),5) AS zip
    FROM jsonb_array_elements_text(${JSON.stringify(pullapartYardIds)}::jsonb) r(code)
    LEFT JOIN inventory.yard y ON y.source='pullapart' AND y.code=r.code
  ), required AS (
    SELECT h.host,r.yard_scope AS yard,r.yard_scope IS NOT NULL AS mapped FROM roster
    CROSS JOIN (VALUES (${inventoryHost}::text),(${imageHost}::text)) h(host)
    LEFT JOIN crawl_budget.inventory_route r
      ON r.source='pullapart' AND r.host_scope=h.host AND r.local_yard=roster.code
    UNION ALL
    SELECT d.host,NULL::text,r.target_sha256 IS NOT NULL FROM (
      SELECT ${host(directory)}::text AS host,${directory}::text AS url
      UNION SELECT ${host(geo)}::text,${geoPrefix} || zip FROM roster WHERE zip ~ '^[0-9]{5}$'
    ) d LEFT JOIN crawl_budget.native_route r ON r.source='pullapart' AND r.host_scope=d.host AND r.method='GET' AND r.target_sha256=encode(sha256(convert_to(d.url,'UTF8')),'hex') AND cardinality(r.local_yards)=0 AND r.request_body_sha256=encode(sha256(''::bytea),'hex')
  ), scopes AS (
    SELECT host AS id FROM required UNION SELECT yard FROM required WHERE yard IS NOT NULL
  ) SELECT (SELECT worker_run::text FROM crawl_budget.pullapart_day WHERE day=${day}::date AND mode='paired' AND sealed_at IS NULL) AS worker, (SELECT bool_and(coalesce(zip ~ '^[0-9]{5}$',false)) FROM roster)
    AND (SELECT bool_and(mapped) FROM required)
    AND (SELECT bool_and(coalesce(s.vercel_reserve>0 AND s.daily_limit>=s.vercel_reserve
      AND (s.usage_day IS NULL OR s.usage_day<=${day}::date)
      AND (s.usage_day IS DISTINCT FROM ${day}::date OR
           (s.used<s.daily_limit AND s.used-s.candidate_used<s.vercel_reserve))
      AND s.next_send_at<((${day}::date+1)::timestamp AT TIME ZONE 'UTC'),false))
      FROM scopes LEFT JOIN crawl_budget.scope s USING(id)) AS ready`;

  const [{ ready, worker }] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([
      Schema.Struct({
        ready: Schema.NullOr(Schema.Boolean),
        worker: Schema.NullOr(Schema.String.check(Schema.isUUID(4))),
      }),
    ]),
  )(rows);

  if (!ready || !worker)
    return yield* workflowError(
      "Pull-A-Part route coverage or shared request capacity is incomplete. Check all yard, discovery and ZIP budget scopes before dispatch.",
    );

  return worker;
});
