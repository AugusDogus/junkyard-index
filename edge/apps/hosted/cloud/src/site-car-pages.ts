import { MakeBoard } from "@junkyard-index/inventory/car-catalog";
import {
  MakeCapture,
  MakePages,
  boardFromMakePages,
  makePages,
} from "@junkyard-index/inventory/make-pages";
import { MakeRoutes, makeRoutes } from "@junkyard-index/inventory/make-route";
import type { ModelYardContext } from "@junkyard-index/inventory/model-detail";
import { ModelRoutes, modelRoutesFromRetired } from "@junkyard-index/inventory/model-route";
import { YardDirectoryCapture, yardDirectory } from "@junkyard-index/inventory/yard-directory";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { readMakeRollups } from "./make-rollups.ts";
import { readModelBuildInput } from "./model-publication.ts";
import { projectModelDocuments } from "./project-model-documents.ts";
import type { readSourcePublicationFacts } from "./search-visibility.ts";
import type { SiteYard } from "./site-yards.ts";
import { DirectoryPublicationFailed } from "./verified-directory-yards.ts";

// Model HTML changes at the 36-hour stale threshold and at subsequent whole days.
// Repeated plans between those transitions must identify the same immutable build input.
function labelClock(at: number | null, now: number) {
  if (at === null || now - at <= 36 * 3_600_000) return 0;
  const day = 86_400_000;

  return at + Math.max(36 * 3_600_000 + 1, Math.floor((now - at) / day) * day);
}

export const readSiteCarPages = Effect.fnUntraced(function* (
  facts: Effect.Success<ReturnType<typeof readSourcePublicationFacts>>,
  yards: readonly (typeof SiteYard.Type)[],
) {
  const sql = yield* SqlClient.SqlClient;

  if (facts.acceptedAt === null) {
    const [seed] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([
        Schema.Struct({
          board: MakeBoard,
          makes: Schema.Struct({ pages: MakePages, routes: MakeRoutes }),
        }),
      ]),
    )(
      yield* sql`SELECT make_board AS board,make_catalog AS makes FROM inventory.car_sitemap WHERE singleton`,
    );

    return { ...seed, modelCatalog: yield* readModelBuildInput };
  }

  const [history] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([
      Schema.Struct({
        makes: Schema.NullOr(MakeCapture.fields.history),
        models: ModelRoutes.fields.retired,
        at: Schema.Int,
      }),
    ]),
  )(
    yield* sql`SELECT c.make_catalog->'history' AS makes,m.routes->'retired' AS models,
    m.captured_at::float8 AS at FROM inventory.car_sitemap c JOIN inventory.model_publication m USING(singleton)`,
  );

  if (history.makes === null)
    return yield* new DirectoryPublicationFailed({
      message:
        "Native make pages require the original redirect history. Run seed:make-pages --history-only with the verified make capture and its SHA-256.",
    });
  let capturedAt = Math.max(history.at, facts.baselineAt, facts.acceptedAt);

  if (capturedAt > facts.capturedAt)
    return yield* new DirectoryPublicationFailed({
      message:
        "A catalog publication is dated in the future. Verify the database and build clocks.",
    });

  const directory = yield* Schema.decodeUnknownEffect(YardDirectoryCapture)({ ...facts, yards });

  const pages = yield* Schema.decodeUnknownEffect(MakePages)(
    makePages(directory, yield* readMakeRollups),
  );

  const dates = new Map<string, number | null>(
    facts.publications.map((p) => [p.source, p.publishedAt]),
  );

  const byYard = new Map<string, typeof ModelYardContext.Type>();

  for (const yard of yardDirectory(directory).routed) {
    const { source, code, headline, city, state, path } = yard;
    const publishedAt = dates.get(source) ?? null;
    const checkedAt = yard.check ? yard.check.at : publishedAt;
    const { name, country } = path.region;

    byYard.set(source + ":" + code, {
      yard: {
        source,
        code,
        headline,
        city,
        state,
        path: { href: path.href, region: { name, country } },
      },
      checkedAt,
      checkUnknown: yard.check?.at === null,
    });
    capturedAt = Math.max(
      capturedAt,
      labelClock(publishedAt, facts.capturedAt),
      labelClock(checkedAt, facts.capturedAt),
    );
  }

  const models = yield* projectModelDocuments(pages, byYard, dates, facts.hidden);

  return {
    board: boardFromMakePages(pages),
    makes: { pages, routes: makeRoutes(pages, history.makes) },
    modelCatalog: JSON.stringify({
      capturedAt,
      pages: models,
      routes: modelRoutesFromRetired(pages, history.models),
    }),
  };
});
