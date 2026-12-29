import type { IngestionSource } from "@junkyard-index/inventory/source";
import { YardContext, YardContextInput } from "@junkyard-index/inventory/yard-context";
import { YardDirectoryCapture } from "@junkyard-index/inventory/yard-directory";
import { YardPath } from "@junkyard-index/inventory/yard-path";
import { YardPathRedirect } from "@junkyard-index/inventory/yard-path-redirect";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { readSourcePublicationFacts } from "../search-visibility.ts";
import { DirectoryPublicationFailed } from "../verified-directory-yards.ts";
import { refreshDirectoryInputs, type DirectoryChange } from "./directory-inputs.ts";

const YardCounts = Schema.Array(
  Schema.Struct({
    source: Schema.NonEmptyString,
    code: Schema.NonEmptyString,
    count: Schema.Natural,
  }),
);

/** Yards that publish their own cars with Yard OS have no directory entry or page yet. */
export const unlistedSource = "yard_os" satisfies IngestionSource;

/**
 * How many live cars each yard has. A save knows every yard it touched, and the rest keep the
 * count the directory already has for them.
 */
const readCounts = Effect.fnUntraced(function* (
  previous: readonly (typeof YardContextInput.Type)[],
  { affected, recount }: DirectoryChange,
) {
  const sql = yield* SqlClient.SqlClient;

  const counted = yield* Schema.decodeUnknownEffect(YardCounts)(
    recount === "every-yard"
      ? yield* sql`SELECT source, location_code AS code, count(*)::int AS count
          FROM inventory.vehicle WHERE missing_since_at IS NULL AND source <> ${unlistedSource}
          GROUP BY 1, 2`
      : yield* sql`SELECT k.source, k.code, (SELECT count(*)::int FROM inventory.vehicle v
            WHERE (v.source, v.location_code) = (k.source, k.code) AND v.missing_since_at IS NULL
          ) AS count FROM jsonb_to_recordset(${JSON.stringify(affected)}::jsonb) k(source text, code text)`,
  );

  const counts = new Map(
    recount === "every-yard" ? [] : previous.map((yard) => [YardPath.key(yard), yard.count]),
  );

  for (const yard of counted) counts.set(YardPath.key(yard), yard.count);

  return new Map([...counts].filter(([, count]) => count > 0));
});

export const publishYardDirectory = Effect.fnUntraced(function* (saved: DirectoryChange) {
  const sql = yield* SqlClient.SqlClient;

  // A crawl that lists a car taken over by a Yard OS yard touches that yard too.
  const change = {
    ...saved,
    affected: saved.affected.filter((yard) => yard.source !== unlistedSource),
  };

  if (Option.isNone(yield* Effect.serviceOption(sql.transactionService)))
    return yield* new DirectoryPublicationFailed({
      message: "Directory publication requires the inventory writer transaction.",
    });

  const [prior] = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ inputs: Schema.Array(YardContextInput), at: Schema.Int })),
  )(
    yield* sql`SELECT inputs,coalesce(committed_at,0)::float8 AS at
    FROM inventory.native_yard_directory FOR UPDATE`,
  );

  if (!prior) {
    const bootstrapped = yield* sql`SELECT 1 FROM inventory.yard_page_publication
      UNION ALL SELECT 1 FROM inventory.directory_sitemap LIMIT 1`;

    if (bootstrapped.length)
      return yield* new DirectoryPublicationFailed({
        message:
          "The directory bootstrap lacks its raw yard history. Run seed:yard-context with its original verified captures before publishing.",
      });

    return;
  }

  if (prior.at > change.committedAt)
    return yield* new DirectoryPublicationFailed({
      message:
        "The yard directory is newer than the census commit. Check the publication clock before retrying.",
    });
  const facts = yield* readSourcePublicationFacts(change.committedAt);

  const publications = yield* Schema.decodeUnknownEffect(YardDirectoryCapture.fields.publications)(
    facts.publications,
  );

  const counts = yield* readCounts(prior.inputs, change);
  const inputs = yield* refreshDirectoryInputs(prior.inputs, counts, change);
  const contexts = YardContext.contexts(inputs, { ...facts, publications });

  // Remove vanished and reassigned paths first, including both sides of a
  // collision. Unchanged contexts retain their physical PostgreSQL rows.
  const keys = contexts.map(({ yard }) => ({
    path: yard.path.href,
    source: yard.source,
    code: yard.code,
  }));

  const [{ hasRedirectTable }] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ hasRedirectTable: Schema.Boolean })]),
  )(
    yield* sql`SELECT to_regclass('inventory.yard_path_redirect') IS NOT NULL AS "hasRedirectTable"`,
  );

  if (hasRedirectTable) {
    const existing = yield* Schema.decodeUnknownEffect(
      Schema.Array(
        Schema.Struct({ path: Schema.String, source: Schema.String, code: Schema.String }),
      ),
    )(yield* sql`SELECT path, source, code FROM inventory.native_yard_context`);

    const renamed = YardPathRedirect.moved(existing, keys);

    if (renamed.length > 0) {
      yield* sql`INSERT INTO inventory.yard_path_redirect (old_path, source, code, recorded_at)
        SELECT r.path, r.source, r.code, ${change.committedAt}
        FROM jsonb_to_recordset(${JSON.stringify(renamed)}::jsonb) r(path text, source text, code text)
        ON CONFLICT (old_path) DO UPDATE
        SET source = excluded.source, code = excluded.code, recorded_at = excluded.recorded_at`;
    }

    if (keys.length > 0) {
      yield* sql`DELETE FROM inventory.yard_path_redirect r WHERE EXISTS (
        SELECT FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) k(path text)
        WHERE k.path = r.old_path)`;
    }
  }

  yield* sql`DELETE FROM inventory.native_yard_context c WHERE NOT EXISTS (
    SELECT FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) k(path text,source text,code text)
    WHERE (k.path,k.source,k.code)=(c.path,c.source,c.code))`;
  yield* sql`INSERT INTO inventory.native_yard_context AS c(path,source,code,context)
    SELECT v #>> '{yard,path,href}',v #>> '{yard,source}',v #>> '{yard,code}',v
    FROM jsonb_array_elements(${JSON.stringify(contexts)}::jsonb) v
    ON CONFLICT(path) DO UPDATE SET context=excluded.context WHERE c.context IS DISTINCT FROM excluded.context`;

  // The yard sync works out names and sitemaps from the stored yards. Their columns keep what was
  // last written here, because a committed directory may not leave them empty.
  const values = sql`${JSON.stringify(inputs)}::jsonb,${change.committedAt}`;

  yield* sql`UPDATE inventory.native_yard_directory SET (inputs,committed_at)=(${values}),
      taxonomy=coalesce(taxonomy,'[]'),
      catalog=coalesce(catalog,'{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}')
    WHERE singleton AND (inputs,committed_at) IS DISTINCT FROM (${values})`;
});
