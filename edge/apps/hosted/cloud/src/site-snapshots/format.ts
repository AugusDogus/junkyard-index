import { ChainPages } from "@junkyard-index/inventory/chain-directory";
import { RegionPages } from "@junkyard-index/inventory/region-directory";
import { Schema } from "effect";

/** Change the version with any change to what an object holds. The deploy fills the new prefix. */
const PREFIX = "site-snapshots/v1/";

const DirectoryPages = Schema.Struct({ regions: RegionPages, chains: ChainPages });

export type DirectoryPages = typeof DirectoryPages.Type;

/** Names the current site-wide pages, all built in one run from one yard index. */
export const SiteIndex = Schema.Struct({
  /** The yard publication the pages show. */
  revision: Schema.String,
  /** The deployment they were built for: when it began. */
  release: Schema.Finite,
  /** The pages' own clock: what they call stale, and "this week". */
  builtAt: Schema.Finite,
  /** State, city and chain pages. */
  directory: Schema.NonEmptyString,
});

export type SiteIndex = typeof SiteIndex.Type;

export const SiteSnapshotFormat = {
  indexKey: PREFIX + "index.json",
  /** Held by the run that is building, so a slow run is not started twice. */
  claimKey: PREFIX + "claim.json",
  /** Objects waiting to be deleted. No page reads it. */
  retiredKey: PREFIX + "retired.json",
  folder: (name: string) => PREFIX + name,
  decodeIndex: Schema.decodeUnknownEffect(Schema.fromJsonString(SiteIndex)),
  decodeDirectory: Schema.decodeUnknownEffect(Schema.fromJsonString(DirectoryPages)),
} as const;
