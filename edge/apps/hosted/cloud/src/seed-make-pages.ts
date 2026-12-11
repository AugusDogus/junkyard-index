import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { PgClient } from "@effect/sql-pg";
import { ChainCapture } from "@junkyard-index/inventory/chain-directory";
import {
  MakeCapture,
  MakePages,
  boardFromMakePages,
  makePages,
} from "@junkyard-index/inventory/make-pages";
import { makeRoutes } from "@junkyard-index/inventory/make-route";
import { readMakeRollups } from "./make-rollups.ts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { DirectoryPublicationFailed, verifiedDirectoryYards } from "./verified-directory-yards.ts";

const failure = (message: string) => new DirectoryPublicationFailed({ message });

const readInput = Effect.fnUntraced(function* (file: string, checksum: string) {
  const body = yield* Effect.tryPromise({
    try: () => Bun.file(file).text(),
    catch: () => failure("Could not read the private inventory capture."),
  });

  if (createHash("sha256").update(body).digest("hex") !== checksum)
    return yield* failure(
      "Inventory capture checksum mismatch. Verify the source file before publishing.",
    );

  return body;
});

const seed = Effect.gen(function* () {
  const [yardFile, yardHash, makeFile, makeHash] = process.argv.slice(2);

  if (yardFile === "--history-only" && yardHash && makeFile && !makeHash) {
    const captured = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(MakeCapture))(
      yield* readInput(yardHash, makeFile),
    );

    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [catalog] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ pages: MakePages })]),
        )(
          yield* sql`SELECT make_catalog->'pages' AS pages FROM inventory.car_sitemap WHERE singleton FOR UPDATE`,
        );

        const routes = JSON.stringify(makeRoutes(catalog.pages, captured.history));
        const history = JSON.stringify(captured.history);

        const saved = yield* sql`UPDATE inventory.car_sitemap
        SET make_catalog=jsonb_set(make_catalog,'{history}',${history}::jsonb)
        WHERE singleton AND make_catalog->'routes'=${routes}::jsonb
          AND (NOT (make_catalog ? 'history') OR make_catalog->'history'=${history}::jsonb)
        RETURNING singleton`;

        if (saved.length !== 1)
          return yield* failure(
            "Make redirect history differs from the existing publication. Verify the original make capture and its SHA-256.",
          );

        return { history: captured.history.length };
      }),
    );
  }

  if (!yardFile || !yardHash || !makeFile || !makeHash)
    return yield* failure(
      "Pass the private yard directory and make-page captures, each followed by its SHA-256.",
    );

  const directory = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ChainCapture))(
    yield* readInput(yardFile, yardHash),
  );

  const captured = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(MakeCapture))(
    yield* readInput(makeFile, makeHash),
  );

  const expected = makePages(directory, captured.rollups);
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`LOCK TABLE inventory.car_sitemap IN SHARE ROW EXCLUSIVE MODE`;
      yield* sql`LOCK TABLE inventory.vehicle, inventory.yard IN SHARE MODE`;
      const yards = yield* verifiedDirectoryYards(directory);

      const pages = yield* Schema.decodeUnknownEffect(MakePages)(
        makePages({ ...directory, yards }, yield* readMakeRollups),
      );

      if (!isDeepStrictEqual(pages, expected))
        return yield* failure(
          "Make pages differ from the Turso rollups. Compare counts, year ranges, yard rankings and visibility before publishing.",
        );
      const routes = makeRoutes(pages, captured.history);
      const json = JSON.stringify({ pages, routes, history: captured.history });

      const paths = pages
        .filter((page) => page.indexable)
        .flatMap((page) => {
          const href = "/cars/" + page.slug;

          return [
            href,
            ...page.models
              .filter((model) => model.indexable)
              .map((model) => href + "/" + model.slug),
          ];
        })
        .sort();

      const board = boardFromMakePages(pages);

      const result = yield* sql`UPDATE inventory.car_sitemap SET make_catalog=${json}::jsonb
      WHERE make_board=${JSON.stringify(board)}::jsonb AND to_jsonb(paths)=${JSON.stringify(paths)}::jsonb
      AND (make_catalog IS NULL OR make_catalog=${json}::jsonb OR
        make_catalog=(${json}::jsonb - 'history'))
      RETURNING make_catalog=${json}::jsonb AS matched`;

      if (result.length !== 1 || result[0]?.matched !== true)
        return yield* failure(
          "Make catalog publication disagrees with the existing board, sitemap, or stored catalog. Reconcile before retrying.",
        );

      return {
        makes: pages.length,
        models: pages.reduce((n, p) => n + p.models.length, 0),
        history: captured.history.length,
        sitemap: paths.length,
        bytes: Buffer.byteLength(json),
      };
    }),
  );
});

NodeRuntime.runMain(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const receipt = yield* seed.pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
    );

    yield* Effect.logInfo("Verified make catalog publication", receipt);
  }),
);
