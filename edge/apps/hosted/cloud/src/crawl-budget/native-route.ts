import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { Admission, GroupAdmission } from "./protocol.ts";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const emptyBody = digest("");
const strings = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ yard: Schema.String })));

type Resolved = {
  yards: readonly string[];
  upstream: string | null;
  native: { request: GroupAdmission; target: string; localYards: readonly string[] } | null;
};

export const resolveRoute = (request: Admission, host: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const policy = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ upstream: Schema.NullOr(Schema.String) })),
    )(
      yield* sql`SELECT upstream FROM crawl_budget.native_host WHERE source=${request.source}
        AND host_scope=${host} FOR SHARE`,
    );

    const [nativeHost] = policy;

    if ("native" in request) {
      const { method, localYards, url } = request.destination;

      if (!nativeHost || (method === "GET" && request.native.requestBodySha256 !== emptyBody))
        return null;
      const target = digest(url.href);
      const sorted = [...localYards].sort();

      // Compare the complete set with independently provisioned policy. A
      // known yard or a proper subset is insufficient for a grouped POST.
      const route = yield* sql`SELECT 1 FROM crawl_budget.native_route
        WHERE source=${request.source} AND host_scope=${host} AND method=${method}
          AND target_sha256=${target} AND request_body_sha256=${request.native.requestBodySha256}
          AND local_yards=ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(sorted)}::jsonb))
        FOR SHARE`;

      if (!route.length || new Set(sorted).size !== sorted.length) return null;

      const rows = sorted.length
        ? yield* strings(
            yield* sql`SELECT yard_scope AS yard FROM crawl_budget.inventory_route
          WHERE source=${request.source} AND host_scope=${host} AND local_yard IN ${sql.in(sorted)}
          ORDER BY local_yard FOR SHARE`,
          )
        : [];

      if (rows.length !== sorted.length) return null;

      return {
        yards: [...new Set(rows.map((row) => row.yard))],
        upstream: nativeHost.upstream,
        native: { request, target, localYards: sorted },
      };
    }

    // An enrolled source/host cannot bypass body, yard or rolling limits by
    // changing its destination kind to an older protocol variant.
    if (nativeHost) return null;
    const destination = request.destination;

    if (destination.kind === "discovery") {
      const rows = yield* sql`SELECT 1 FROM crawl_budget.discovery_route
        WHERE source=${request.source} AND host_scope=${host} AND url=${destination.url.href} FOR SHARE`;

      return rows.length ? { yards: [], upstream: null, native: null } : null;
    }

    const rows = yield* strings(
      yield* sql`SELECT yard_scope AS yard FROM crawl_budget.inventory_route
      WHERE source=${request.source} AND host_scope=${host} AND local_yard=${destination.localYard} FOR SHARE`,
    );

    return rows.length ? { yards: rows.map((r) => r.yard), upstream: null, native: null } : null;
  });

export const bindNative = (route: Resolved) =>
  Effect.gen(function* () {
    if (!route.native) return;
    const sql = yield* SqlClient.SqlClient;
    const { request, localYards, target } = route.native;
    const { id, source, destination, native } = request;
    yield* sql`INSERT INTO crawl_budget.native_attempt
      (attempt_id,source,method,target_sha256,request_body_sha256,local_yards,run_id,logical_key_sha256,upstream)
      VALUES (${id},${source},${destination.method},${target},${native.requestBodySha256},
        ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(localYards)}::jsonb)),
        ${native.runId},${native.logicalKeySha256},${route.upstream})`;

    if (route.yards.length) {
      yield* sql`INSERT INTO crawl_budget.attempt_yard(attempt_id,yard_scope)
        SELECT ${id},id FROM crawl_budget.scope WHERE id IN ${sql.in(route.yards)}`;
      yield* sql`UPDATE crawl_budget.scope SET pending_group=${id} WHERE id IN ${sql.in(route.yards)}`;
    }

    if (route.upstream !== null)
      yield* sql`UPDATE crawl_budget.upstream SET pending=${id} WHERE id=${route.upstream}`;
  });
