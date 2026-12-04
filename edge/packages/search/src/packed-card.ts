import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// Stored positions are part of the database format. Use a new column for a new layout.
export const packedCardV1Fields = [
  "row",
  "vin",
  "make",
  "trim",
  "year",
  "color",
  "model",
  "space",
  "state",
  "engine",
  "source",
  "_geoloc",
  "section",
  "imageUrl",
  "objectID",
  "partsUrl",
  "isMissing",
  "pricesUrl",
  "stateAbbr",
  "yardTypes",
  "detailsUrl",
  "sourceMake",
  "arrivalDate",
  "sourceModel",
  "stockNumber",
  "locationCity",
  "locationCode",
  "locationName",
  "transmission",
  "availableDate",
  "firstSighting",
  "missingSinceAt",
  "availableDateTs",
  "missingRunCount",
  "yardServiceType",
  "arrivalDateKnown",
] as const;

export const addPackedSearchCards = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE search.vehicle ADD COLUMN packed_card_v1 jsonb`;
  yield* sql`CREATE FUNCTION search.pack_vehicle_card_v1() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.card ?& TG_ARGV AND NEW.card - TG_ARGV = '{}'::jsonb THEN
        SELECT jsonb_agg(NEW.card -> field ORDER BY position) INTO NEW.packed_card_v1
        FROM unnest(TG_ARGV) WITH ORDINALITY AS fields(field, position);
      ELSE
        NEW.packed_card_v1 := NULL;
      END IF;
      RETURN NEW;
    END
  $$`;

  // PostgreSQL requires literal arguments in CREATE TRIGGER.
  const fields = packedCardV1Fields.map((field) => `'${field}'`).join(", ");

  yield* sql`CREATE TRIGGER pack_vehicle_card_v1 BEFORE INSERT OR UPDATE OF card, packed_card_v1
    ON search.vehicle FOR EACH ROW EXECUTE FUNCTION search.pack_vehicle_card_v1(${sql.literal(fields)})`;
});
