import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { PgClient } from "@effect/sql-pg";
import { ModelYardContext } from "@junkyard-index/inventory/model-detail";
import { UrlHistory, modelRoutes } from "@junkyard-index/inventory/model-route";
import { MakePages } from "@junkyard-index/inventory/make-pages";
import { projectModelDocuments } from "./project-model-documents.ts";
import { YardDirectoryCapture } from "@junkyard-index/inventory/yard-directory";
import { catalogVisibility } from "@junkyard-index/inventory/source-visibility";
import { publishModelDocuments } from "./model-publication.ts";
import { createHash } from "node:crypto";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { DirectoryPublicationFailed } from "./verified-directory-yards.ts";

const fail = (message: string) => new DirectoryPublicationFailed({ message });

const DirectoryReceipt = Schema.Struct({ sha256: Schema.String, capturedAt: Schema.Int });

class ModelDirectoryMismatch extends Schema.TaggedError<ModelDirectoryMismatch>()(
  "ModelDirectoryMismatch",
  { received: DirectoryReceipt, published: DirectoryReceipt },
) {
  override get message() {
    return `Model page seed received SHA-256 ${this.received.sha256} at ${this.received.capturedAt}. Yard contexts use published SHA-256 ${this.published.sha256} at ${this.published.capturedAt}. Retry seed:model-pages with the directory file used by seed:yard-context and verify its SHA-256.`;
  }
}

const checkedFile = Effect.fnUntraced(function* (path: string, digest: string) {
  const text = yield* Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: () => fail("Cannot read model catalog input. Check the private capture filename."),
  });

  if (createHash("sha256").update(text).digest("hex") !== digest)
    return yield* fail("Model catalog input digest differs. Check the capture before publication.");

  return text;
});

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

  const dates = new Map(facts.publications.map((p) => [p.source, p.publishedAt]));

  const confirmations = facts.yards.map((yard) => ({
    source: yard.source,
    code: yard.code,
    confirmedAt: yard.check !== null ? yard.check.at : (dates.get(yard.source) ?? null),
  }));

  const { isYardHidden } = catalogVisibility(
    facts.capturedAt,
    facts.publications,
    facts.ownerHidden,
    confirmations,
  );

  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE inventory.car_sitemap IN SHARE ROW EXCLUSIVE MODE`;
      yield* sql`LOCK TABLE inventory.yard_page_publication,inventory.yard_page_context,inventory.vehicle IN SHARE MODE`;

      const [published] = yield* Schema.decodeUnknownEffect(Schema.Array(DirectoryReceipt))(
        yield* sql`SELECT facts_sha256 AS sha256, captured_at::float8 AS "capturedAt"
          FROM inventory.yard_page_publication WHERE singleton`,
      );

      if (!published)
        return yield* fail(
          "Model pages require a published yard directory. Run seed:yard-context with the verified directory capture, then retry seed:model-pages.",
        );

      if (published.sha256 !== directorySha || published.capturedAt !== facts.capturedAt)
        return yield* new ModelDirectoryMismatch({
          received: { sha256: directorySha, capturedAt: facts.capturedAt },
          published,
        });

      const [catalog] = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ makes: Schema.NullOr(MakePages) })),
      )(
        yield* sql`SELECT make_catalog->'pages' AS makes FROM inventory.car_sitemap WHERE singleton`,
      );

      if (!catalog?.makes)
        return yield* fail(
          "Model pages require a published make catalog. Run seed:make-pages with verified inventory, then retry seed:model-pages.",
        );
      const { makes } = catalog;

      const contexts = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ context: ModelYardContext })),
      )(
        yield* sql`SELECT context FROM inventory.yard_page_context WHERE context #> '{yard,dormant}'='null'::jsonb`,
      );

      const byYard = new Map(
        contexts.map(({ context }) => [context.yard.source + ":" + context.yard.code, context]),
      );

      const pages = yield* projectModelDocuments(makes, byYard, dates, isYardHidden);
      const routes = modelRoutes(makes, history);
      yield* publishModelDocuments(facts.capturedAt, pages, routes);

      return { pages: pages.length, history: history.length };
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
