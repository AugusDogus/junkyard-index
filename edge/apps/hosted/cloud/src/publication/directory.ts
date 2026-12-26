import { CarCount, yardTaxonomy } from "@junkyard-index/inventory/car-catalog";
import { projectDirectory, YardMakeCount } from "@junkyard-index/inventory/directory-catalog";
import { YardContext, YardContextInput } from "@junkyard-index/inventory/yard-context";
import { YardDirectoryCapture } from "@junkyard-index/inventory/yard-directory";
import { YardPath } from "@junkyard-index/inventory/yard-path";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { readSourcePublicationFacts } from "../search-visibility.ts";
import { DirectoryPublicationFailed } from "../verified-directory-yards.ts";
import { YardTaxon } from "../yard/stored-context.ts";
import { refreshDirectoryInputs, type DirectoryChange } from "./directory-inputs.ts";

export const publishYardDirectory = Effect.fnUntraced(function* (change: DirectoryChange) {
  const sql = yield* SqlClient.SqlClient;

  if (Option.isNone(yield* Effect.serviceOption(sql.transactionService)))
    return yield* new DirectoryPublicationFailed({
      message: "Directory publication requires the inventory writer transaction.",
    });

  const [prior] = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ inputs: Schema.Array(YardContextInput), at: Schema.Int })),
  )(
    yield* sql`SELECT n.inputs,coalesce(n.committed_at,p.captured_at)::float8 AS at
    FROM inventory.native_yard_directory n JOIN inventory.yard_page_publication p USING(singleton) FOR UPDATE OF n`,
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

  const visibility = { ...facts, publications };

  // Production migrations run apart from the Worker deploy, so the counts may not exist yet.
  const [{ counted }] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ counted: Schema.Boolean })]),
  )(yield* sql`SELECT to_regclass('inventory.live_model_count') IS NOT NULL AS counted`);

  const live = counted
    ? sql`inventory.live_model_count WHERE vehicles > 0`
    : sql`(SELECT source,location_code,make,model,1 AS vehicles FROM inventory.vehicle WHERE missing_since_at IS NULL) v`;

  const makes = yield* Schema.decodeUnknownEffect(Schema.Array(YardMakeCount))(
    yield* sql`SELECT source,location_code AS code,make,sum(vehicles)::int AS count FROM ${live} GROUP BY source,location_code,make ORDER BY source COLLATE "C",location_code COLLATE "C",make COLLATE "C"`,
  );

  const counts = new Map<string, number>();

  for (const row of makes) {
    const key = YardPath.key(row);
    counts.set(key, (counts.get(key) ?? 0) + row.count);
  }

  const inputs = yield* refreshDirectoryInputs(prior.inputs, counts, change);
  const contexts = YardContext.contexts(inputs, visibility);
  const catalog = projectDirectory({ ...visibility, yards: inputs, counts: makes });

  const models = yield* Schema.decodeUnknownEffect(Schema.Array(CarCount))(
    yield* sql`SELECT source,location_code AS "locationCode",make,model,sum(vehicles)::int AS count FROM ${live} GROUP BY source,location_code,make,model ORDER BY source COLLATE "C",location_code COLLATE "C",make COLLATE "C",model COLLATE "C"`,
  );

  const excluded = new Set([...facts.hidden, "upullitne", "brandywine"]);

  const taxa = yield* Schema.decodeUnknownEffect(Schema.Array(YardTaxon))(
    yardTaxonomy(models, excluded, facts.hiddenYardKeys),
  );

  // Remove vanished and reassigned paths first, including both sides of a
  // collision. Unchanged contexts retain their physical PostgreSQL rows.
  const keys = contexts.map(({ yard }) => ({
    path: yard.path.href,
    source: yard.source,
    code: yard.code,
  }));

  yield* sql`DELETE FROM inventory.native_yard_context c WHERE NOT EXISTS (
    SELECT FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) k(path text,source text,code text)
    WHERE (k.path,k.source,k.code)=(c.path,c.source,c.code))`;
  yield* sql`INSERT INTO inventory.native_yard_context AS c(path,source,code,context)
    SELECT v #>> '{yard,path,href}',v #>> '{yard,source}',v #>> '{yard,code}',v
    FROM jsonb_array_elements(${JSON.stringify(contexts)}::jsonb) v
    ON CONFLICT(path) DO UPDATE SET context=excluded.context WHERE c.context IS DISTINCT FROM excluded.context`;

  const values = sql`${JSON.stringify(inputs)}::jsonb,${change.committedAt},
    ${JSON.stringify(taxa)}::jsonb,${JSON.stringify(catalog)}::jsonb`;

  yield* sql`UPDATE inventory.native_yard_directory SET (inputs,committed_at,taxonomy,catalog)=(${values})
    WHERE singleton AND (inputs,committed_at,taxonomy,catalog) IS DISTINCT FROM (${values})`;
});
