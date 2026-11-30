import { RegionPages } from "@junkyard-index/inventory/region-directory";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { DirectoryPublicationFailed } from "./verified-directory-yards.ts";

const Receipt = Schema.Struct({
  capturedAt: Schema.Natural,
  factsSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
});

export type RegionReceipt = typeof Receipt.Type;

const Stored = Schema.Struct({
  initialized: Schema.Boolean,
  samePages: Schema.Boolean,
  samePaths: Schema.Boolean,
  publication: Schema.NullOr(Receipt),
  yardPublication: Schema.NullOr(Receipt),
});

const fail = (message: string) => new DirectoryPublicationFailed({ message });

// Call inside the transaction holding the directory publication lock.
export const regionPublicationAction = Effect.fnUntraced(function* (
  pages: typeof RegionPages.Type,
  incoming: RegionReceipt,
) {
  const sql = yield* SqlClient.SqlClient;
  const paths = pages.regions.map((region) => "/junkyards/" + region.slug).sort();

  const [stored] = yield* Schema.decodeUnknownEffect(Schema.Array(Stored))(
    yield* sql`SELECT d.region_pages IS NOT NULL AS initialized,
      (d.region_pages - 'publication') IS NOT DISTINCT FROM ${JSON.stringify(pages)}::jsonb AS "samePages",
      (SELECT coalesce(jsonb_agg(e->>'path' ORDER BY e->>'path' COLLATE "C"),'[]'::jsonb)
       FROM jsonb_array_elements(d.entries) e WHERE e->>'path' ~ '^/junkyards/[^/]+$')
       = ${JSON.stringify(paths)}::jsonb AS "samePaths",
      d.region_pages->'publication' AS publication,
      CASE WHEN y.singleton THEN jsonb_build_object('capturedAt',y.captured_at,'factsSha256',y.facts_sha256) END AS "yardPublication"
      FROM inventory.directory_sitemap d LEFT JOIN inventory.yard_page_publication y ON y.singleton
      WHERE d.kind='hubs'`,
  );

  if (!stored?.samePaths)
    return yield* fail(
      "Region paths differ from the hubs sitemap. Reconcile sitemap membership before publication.",
    );

  if (!stored.initialized) return "publish";

  if (!stored.publication) {
    if (
      !stored.samePages ||
      stored.yardPublication?.capturedAt !== incoming.capturedAt ||
      stored.yardPublication.factsSha256 !== incoming.factsSha256
    )
      return yield* fail(
        "Region pages lack a publication clock. Replay the original directory file and digest bound to the yard-page publication before advancing.",
      );

    return "adopt";
  }

  if (incoming.capturedAt < stored.publication.capturedAt)
    return yield* fail(
      `Region capture at ${incoming.capturedAt} predates the stored publication at ${stored.publication.capturedAt}. Retry with the latest verified directory capture.`,
    );

  if (incoming.capturedAt > stored.publication.capturedAt) return "publish";

  if (stored.publication.factsSha256 === incoming.factsSha256 && stored.samePages)
    return "duplicate";

  return yield* fail(
    `Region pages have different input or page content at the same publication time ${incoming.capturedAt}. Compare the stored digest with the original capture.`,
  );
});

export const storeRegionPublication = Effect.fnUntraced(function* (
  pages: typeof RegionPages.Type,
  publication: RegionReceipt,
) {
  const sql = yield* SqlClient.SqlClient;
  const document = JSON.stringify({ ...pages, publication });

  const [receipt] = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ identical: Schema.Boolean })),
  )(
    yield* sql`UPDATE inventory.directory_sitemap SET region_pages=${document}::jsonb
      WHERE kind='hubs' RETURNING region_pages=${document}::jsonb AS identical`,
  );

  if (!receipt?.identical)
    return yield* fail(
      "Region publication readback failed. Inspect the hubs sitemap before retrying.",
    );
});
