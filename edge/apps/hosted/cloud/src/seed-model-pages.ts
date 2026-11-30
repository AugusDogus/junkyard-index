import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { PgClient } from "@effect/sql-pg";
import {
  ModelYardContext,
  modelDetail,
  vehicleModelKey,
} from "@junkyard-index/inventory/model-detail";
import { UrlHistory, modelRoutes } from "@junkyard-index/inventory/model-route";
import { MakePages } from "@junkyard-index/inventory/make-pages";
import { Vehicle } from "@junkyard-index/inventory";
import { YardDirectoryCapture } from "@junkyard-index/inventory/yard-directory";
import { catalogVisibility } from "@junkyard-index/inventory/source-visibility";
import { createHash } from "node:crypto";
import { Config, Effect, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { DirectoryPublicationFailed } from "./verified-directory-yards.ts";

const fail = (message: string) => new DirectoryPublicationFailed({ message });

const checkedFile = Effect.fnUntraced(function* (path: string, digest: string) {
  const text = yield* Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: () => fail("Cannot read model catalog input. Check the private capture filename."),
  });

  if (createHash("sha256").update(text).digest("hex") !== digest)
    return yield* fail("Model catalog input digest differs. Check the capture before publication.");

  return text;
});

const vehicleRows = Schema.Array(Schema.Struct({ doc: Vehicle }));

const seed = Effect.gen(function* () {
  const [directory, directorySha, historyFile, historySha] = process.argv.slice(2);

  if (!directory || !directorySha || !historyFile || !historySha)
    return yield* fail(
      "Pass the yard directory capture, its SHA-256, the model URL history and its SHA-256.",
    );

  const facts = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(YardDirectoryCapture))(
    yield* checkedFile(directory, directorySha),
  );

  const history = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(UrlHistory))(
    yield* checkedFile(historyFile, historySha),
  );

  const { hidden } = catalogVisibility(facts.capturedAt, facts.publications, facts.ownerHidden);
  const dates = new Map(facts.publications.map((p) => [p.source, p.publishedAt]));
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE inventory.car_sitemap IN SHARE ROW EXCLUSIVE MODE`;
      yield* sql`LOCK TABLE inventory.yard_page_publication,inventory.yard_page_context,inventory.vehicle IN SHARE MODE`;

      const [{ makes }] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ makes: MakePages })]),
      )(
        yield* sql`SELECT make_catalog->'pages' AS makes FROM inventory.car_sitemap
       JOIN inventory.yard_page_publication p ON p.facts_sha256=${directorySha} AND p.captured_at=${facts.capturedAt}`,
      );

      const contexts = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ context: ModelYardContext })),
      )(
        yield* sql`SELECT context FROM inventory.yard_page_context WHERE context #> '{yard,dormant}'='null'::jsonb`,
      );

      const byYard = new Map(
        contexts.map(({ context }) => [context.yard.source + ":" + context.yard.code, context]),
      );

      const groups = new Map<string, (typeof Vehicle.Type)[]>();

      const vehicles = sql`SELECT to_jsonb(v) AS doc FROM inventory.vehicle v
        WHERE missing_since_at IS NULL`;

      yield* Stream.runForEachArray(vehicles.stream, (batch) =>
        Effect.gen(function* () {
          const chunk = yield* Schema.decodeUnknownEffect(vehicleRows)(batch);

          for (const { doc } of chunk) {
            if (hidden.has(doc.source) || doc.source === "upullitne" || doc.source === "brandywine")
              continue;
            const key = vehicleModelKey(doc);

            if (!key) continue;
            const group = groups.get(key);

            if (group) group.push(doc);
            else groups.set(key, [doc]);
          }
        }),
      );

      const pages = [];

      for (const make of makes)
        for (const entry of make.models) {
          const key = vehicleModelKey({ make: make.name, model: entry.name });
          const rows = key && groups.get(key);
          const page = rows && modelDetail(make, entry, rows, byYard, dates);

          if (!page || !key)
            return yield* fail(
              "Parallel vehicles differ from the published inventory for /cars/" +
                make.slug +
                "/" +
                entry.slug +
                ". Refresh the make projection before publishing model pages.",
            );
          pages.push(page);
          groups.delete(key);
        }

      if (groups.size)
        return yield* fail(
          "Parallel inventory contains models absent from the published make catalog. Refresh the make projection before publishing model pages.",
        );

      const routes = modelRoutes(makes, history);
      const body = JSON.stringify({ capturedAt: facts.capturedAt, pages, routes });

      const result =
        yield* sql`WITH incoming AS (SELECT ${body}::jsonb AS doc) UPDATE inventory.car_sitemap SET model_catalog=incoming.doc FROM incoming
      WHERE model_catalog IS NULL OR model_catalog=incoming.doc OR (model_catalog->>'capturedAt')::bigint<${facts.capturedAt}
      RETURNING model_catalog=incoming.doc AS verified`;

      if (result.length !== 1 || result[0]?.verified !== true)
        return yield* fail(
          "Model publication conflicts with an equal or newer catalog. Check the directory snapshot before retrying.",
        );

      return { pages: pages.length, history: history.length, bytes: Buffer.byteLength(body) };
    }),
  );
});

NodeRuntime.runMain(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const receipt = yield* seed.pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
    );

    yield* Effect.logInfo("Published model inventory", receipt);
  }),
);
