import { yardTaxonomy } from "@junkyard-index/inventory/car-catalog";
import { projectDirectory } from "@junkyard-index/inventory/directory-catalog";
import { YardContextInput } from "@junkyard-index/inventory/yard-context";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { readSourcePublicationFacts } from "../search-visibility.ts";
import { YardTaxon } from "../yard/stored-context.ts";
import type { CarCounts } from "./car-counts.ts";
import { DirectorySitemaps } from "./site-directory.ts";

const Inputs = Schema.Tuple([Schema.Struct({ inputs: Schema.Array(YardContextInput) })]);

/** Every yard of the directory. It has yards with live cars that no page lists, such as a paused source's. */
export const readDirectoryYards = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [{ inputs }] = yield* Schema.decodeUnknownEffect(Inputs)(
    yield* sql`SELECT inputs FROM inventory.native_yard_directory WHERE singleton`,
  );

  return inputs;
});

/**
 * The make and model names yard pages use, and the directory sitemaps, as of a publication.
 * `counts` must cover every yard with live cars, because the commonest spelling names a make.
 */
export const directoryNames = Effect.fnUntraced(function* (
  yards: Effect.Success<typeof readDirectoryYards>,
  counts: CarCounts,
  committedAt: number,
) {
  const facts = yield* readSourcePublicationFacts(committedAt);
  const excluded = new Set([...facts.hidden, "upullitne", "brandywine"]);

  return {
    // Decoded to leave out the counts, or the names would be a new version every night.
    taxonomy: yield* Schema.decodeUnknownEffect(Schema.Array(YardTaxon))(
      yardTaxonomy(counts.models(), excluded, facts.hiddenYardKeys),
    ),
    sitemaps: yield* Schema.decodeUnknownEffect(DirectorySitemaps)(
      projectDirectory({ ...facts, yards, counts: counts.makes() }),
    ),
  };
});
