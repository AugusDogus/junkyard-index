import { MakeHistory } from "@junkyard-index/inventory/make-pages";
import { DirectoryEntry } from "@junkyard-index/inventory/directory-catalog";
import { SourcePublications } from "@junkyard-index/inventory/source-visibility";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { LandingYardInput } from "@junkyard-index/inventory/landing-page";
import { YardDirectoryCapture } from "@junkyard-index/inventory/yard-directory";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { readSourcePublicationFacts } from "../search-visibility.ts";

const timestamp = Schema.Finite;

const SiteYard = Schema.Struct({
  ...LandingYardInput.fields,
  check: YardDirectoryCapture.fields.yards.value.fields.check,
});

/**
 * Everything the site-wide pages need that is not a car, read in the same transaction as the
 * yards. A page built from an index therefore never mixes two publications.
 */
export const SiteDirectory = Schema.Struct({
  publications: SourcePublications,
  ownerHidden: Schema.Array(IngestionSource),
  /** When each source was last captured or accepted, for the pages' own dates. */
  baselineAt: timestamp,
  acceptedAt: Schema.NullOr(timestamp),
  /** Yards with live cars, in display order. */
  yards: Schema.Array(
    Schema.Struct({
      ...SiteYard.fields,
      confirmedAt: Schema.NullOr(timestamp),
      /** Cars first seen after this are arrivals. Null until the yard's first census. */
      arrivalsSince: Schema.NullOr(timestamp),
    }),
  ),
  /** Former car page URLs. */
  retired: Schema.Struct({
    capturedAt: timestamp,
    makes: Schema.NullOr(Schema.Array(MakeHistory)),
    models: Schema.Record(Schema.String, Schema.String),
  }),
  carsPublishedAt: Schema.NullOr(timestamp),
});

export type SiteDirectory = typeof SiteDirectory.Type;

/** Null when this list was never published. Only a request for it fails. */
const entries = Schema.NullOr(Schema.Array(DirectoryEntry));

/** The yard, chain and yard-make sitemaps, and where old Pick Your Part links lead. */
export const DirectorySitemaps = Schema.Struct({
  hubs: entries,
  makes: entries,
  chains: entries,
  legacyPypPaths: Schema.NullOr(
    Schema.Record(
      Schema.String,
      Schema.String.check(Schema.isPattern(/^\/junkyards\/[a-z0-9-]+\/[a-z0-9-]+$/u)),
    ),
  ),
});

export const readSiteDirectory = Effect.fnUntraced(function* (now: number) {
  const sql = yield* SqlClient.SqlClient;
  const facts = yield* readSourcePublicationFacts(now);

  // The publish step has already counted each yard and picked the car that names it, and
  // refuses to commit when its count differs from the live cars.
  const yards = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({ ...SiteYard.fields, arrivalsSince: Schema.NullOr(Schema.Finite) }),
    ),
  )(
    yield* sql`WITH live AS (
        SELECT i.* FROM inventory.native_yard_directory, jsonb_to_recordset(inputs)
          AS i(source text, code text, name text, city text, state text, lat float8, lng float8,
            count int, "inventoryUrl" text)
        WHERE i.count > 0
      ),
      yard_pub AS (
        SELECT source, yard, max(committed_at)::bigint AS checked_at FROM inventory.crawl_publication
        WHERE committed_at IS NOT NULL GROUP BY source, yard
      ),
      source_pub AS (SELECT DISTINCT source FROM yard_pub)
      SELECT live.source, live.code, live.name, live.city, live.state, live.lat, live.lng, live.count,
        live."inventoryUrl", y.email,
        CASE
          WHEN yp.checked_at IS NOT NULL
            OR nullif(c.context #> '{yard,check}', 'null'::jsonb) IS NOT NULL
            OR NULLIF(y.updated_at, 0) IS NOT NULL THEN
            jsonb_build_object('at', GREATEST(yp.checked_at,
              NULLIF(c.context #>> '{yard,check,at}', '')::bigint, NULLIF(y.updated_at, 0)))
          WHEN sp.source IS NOT NULL THEN '{"at":null}'::jsonb
        END AS check,
        CASE WHEN y.code IS NOT NULL THEN jsonb_build_object('name',y.name,'city',y.city,'state',y.state,
          'operator',y.operator,'address',y.address,'postalCode',y.postal_code,'lat',y.lat,'lng',y.lng,
          'websiteUrl',y.website_url,'phone',y.phone) END AS metadata,
        b.established_at::float8 AS "arrivalsSince"
      FROM live
      LEFT JOIN inventory.yard y ON (y.source, y.code) = (live.source, live.code)
      LEFT JOIN inventory.current_yard_context c ON (c.source, c.code) = (live.source, live.code)
      LEFT JOIN yard_pub yp ON (yp.source, yp.yard) = (live.source, live.code)
      LEFT JOIN source_pub sp ON sp.source = live.source
      LEFT JOIN inventory.yard_arrival_baseline b ON (b.source, b.location_code) = (live.source, live.code)
      ORDER BY live.state COLLATE "C", live.name COLLATE "C", live.source COLLATE "C", live.code COLLATE "C"`,
  );

  const [stored] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([
      Schema.Struct({
        retired: SiteDirectory.fields.retired,
        carsPublishedAt: SiteDirectory.fields.carsPublishedAt,
      }),
    ]),
  )(
    yield* sql`SELECT jsonb_build_object('capturedAt', m.captured_at, 'makes', c.make_catalog->'history',
        'models', m.routes->'retired') AS retired,
      greatest(c.last_published_at, (SELECT max(committed_at) FROM inventory.crawl_publication
        WHERE source NOT IN ('upullitne', 'brandywine')))::float8 AS "carsPublishedAt"
      FROM inventory.car_sitemap c JOIN inventory.model_publication m USING (singleton)`,
  );

  const directory: SiteDirectory = {
    publications: facts.publications,
    ownerHidden: facts.ownerHidden,
    baselineAt: facts.baselineAt,
    acceptedAt: facts.acceptedAt,
    yards: yards.map((yard) => ({
      ...yard,
      confirmedAt: facts.yardConfirmedAt.get(`${yard.source}:${yard.code}`) ?? null,
    })),
    ...stored,
  };

  return directory;
});

export const readDirectorySitemaps = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [sitemaps] = yield* Schema.decodeUnknownEffect(Schema.Tuple([DirectorySitemaps]))(
    yield* sql`SELECT
      (SELECT entries FROM inventory.current_directory_sitemap WHERE kind = 'hubs') AS hubs,
      (SELECT entries FROM inventory.current_directory_sitemap WHERE kind = 'makes') AS makes,
      (SELECT entries FROM inventory.current_directory_sitemap WHERE kind = 'chains') AS chains,
      (SELECT legacy_pyp_paths FROM inventory.current_directory_sitemap WHERE kind = 'hubs') AS "legacyPypPaths"`,
  );

  return sitemaps;
});
