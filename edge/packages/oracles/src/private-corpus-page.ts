import { IngestionSource } from "@junkyard-index/inventory/source";
import { Schema } from "effect";
import { digest, WorkerPage } from "./candidate-slot.ts";
import { PublicVin } from "./shadow-observation-page.ts";

const publicHit = Schema.Struct({ objectID: PublicVin, source: IngestionSource });

const inventoryHit = Schema.Struct({
  objectID: Schema.NonEmptyString,
  vin: Schema.NonEmptyString,
  source: IngestionSource,
  locationCode: Schema.NonEmptyString,
  year: Schema.Int,
}).check(Schema.makeFilter((hit) => hit.objectID === hit.vin && !Schema.is(PublicVin)(hit.vin)));

const privatePage = Schema.fromJsonString(
  Schema.Struct({
    nbHits: WorkerPage.fields.nbHits,
    hits: Schema.Array(Schema.Union([publicHit, inventoryHit])).check(
      Schema.isMaxLength(1000),
      Schema.makeFilter((hits) => new Set(hits.map((hit) => hit.objectID)).size === hits.length),
    ),
  }),
);

export function readPrivateCorpusPage(bytes: string, inventoryIdentities: readonly string[]) {
  const page = Schema.decodeUnknownSync(privatePage)(bytes);
  const remaining = new Set(inventoryIdentities);

  if (!remaining.size || remaining.size !== inventoryIdentities.length)
    throw Error("Expected distinct published inventory fingerprints for the private search page.");

  for (const hit of page.hits) {
    if (
      "vin" in hit &&
      !remaining.delete(digest(JSON.stringify([hit.vin, hit.source, hit.locationCode, hit.year])))
    )
      throw Error("The returned listing has no matching inventory identity.");
  }

  if (remaining.size)
    throw Error("The inventory witness contains a listing outside the returned page.");

  return page;
}
