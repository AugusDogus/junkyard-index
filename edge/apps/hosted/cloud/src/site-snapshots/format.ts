import { createHash } from "node:crypto";
import { MakeBoard } from "@junkyard-index/inventory/car-catalog";
import { ChainPages } from "@junkyard-index/inventory/chain-directory";
import { LandingPage } from "@junkyard-index/inventory/landing-page";
import { MakePages } from "@junkyard-index/inventory/make-pages";
import { MakeRoutes } from "@junkyard-index/inventory/make-route";
import { ModelDetail } from "@junkyard-index/inventory/model-detail";
import { ModelRoutes } from "@junkyard-index/inventory/model-route";
import { RegionPages } from "@junkyard-index/inventory/region-directory";
import { Schema } from "effect";
import { CarSitemap } from "../car-sitemap.ts";

/** Change the version with any change to what an object holds. The deploy fills the new prefix. */
const PREFIX = "site-snapshots/v2/";

const objectKey = Schema.NonEmptyString;
const link = Schema.Struct({ name: Schema.NonEmptyString, href: Schema.NonEmptyString });

/** The objects a run writes once each, and what each one holds. */
const objects = {
  /** State, city, chain and pricing pages. */
  directory: Schema.Struct({ regions: RegionPages, chains: ChainPages }),
  /** The home page and the map. */
  landing: LandingPage,
  /** The list of makes, and the links other pages show. */
  overview: Schema.Struct({
    board: MakeBoard,
    topModels: Schema.Array(
      Schema.Struct({ title: Schema.String, href: Schema.String, count: Schema.Int }),
    ),
    browse: Schema.Struct({ regions: Schema.Array(link), makes: Schema.Array(link) }),
  }),
  carSitemap: CarSitemap,
  /** Where other spellings of a make or model, and former car pages, lead. */
  routes: Schema.Struct({ makes: MakeRoutes, models: ModelRoutes }),
};

export type SiteObjects = {
  readonly [Name in keyof typeof objects]: (typeof objects)[Name]["Type"];
};

/**
 * Make and model pages share a fixed number of objects. One object per page would be thousands of
 * writes a run, which is what this storage charges for.
 */
const SHARDS = 256;

const CarShard = Schema.Struct({
  makes: Schema.Array(MakePages.value),
  models: Schema.Array(ModelDetail),
});

export type CarShard = typeof CarShard.Type;

/** Names the current site-wide pages, all built in one run from one yard index. */
export const SiteIndex = Schema.Struct({
  /** The yard publication the pages show. */
  revision: Schema.String,
  /** The deployment they were built for: when it began. */
  release: Schema.Finite,
  /** The pages' own clock: what they call stale, and "this week". */
  builtAt: Schema.Finite,
  /** The clock of model pages, which moves only when a label can change. */
  carsAt: Schema.Finite,
  objects: Schema.Struct({
    directory: objectKey,
    landing: objectKey,
    overview: objectKey,
    carSitemap: objectKey,
    routes: objectKey,
  }),
  /** By shard number. */
  cars: Schema.Array(objectKey),
});

export type SiteIndex = typeof SiteIndex.Type;

const decoder = <S extends Schema.Decoder<unknown>>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));

export const SiteSnapshotFormat = {
  indexKey: PREFIX + "index.json",
  /** Held by the run that is building, so a slow run is not started twice. */
  claimKey: PREFIX + "claim.json",
  /** What runs that failed had already written. No index names these objects yet. */
  unpublishedKey: PREFIX + "unpublished.json",
  /** Objects waiting to be deleted. No page reads it. */
  retiredKey: PREFIX + "retired.json",
  folder: (name: string) => PREFIX + name,
  shards: SHARDS,
  shardOf: (path: string) => createHash("sha256").update(path).digest().readUInt32BE(0) % SHARDS,
  decodeIndex: decoder(SiteIndex),
  decodeDirectory: decoder(objects.directory),
  decodeLanding: decoder(objects.landing),
  decodeOverview: decoder(objects.overview),
  decodeCarSitemap: decoder(objects.carSitemap),
  decodeRoutes: decoder(objects.routes),
  decodeCars: decoder(CarShard),
} as const;
