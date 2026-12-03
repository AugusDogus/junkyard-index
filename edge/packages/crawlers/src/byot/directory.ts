import { Schema } from "effect";
import { hashJson } from "../multi-yard/read.ts";
import directory from "./directory.json";

/** Native year-specific model lists captured 2026-11-15. Manufacturer groups
 * share directory lists, but Jeep search requires its own make, including the
 * Chrysler/AMC names absent from Jeep's directory. See the qualification runbook. */
const Query = Schema.Struct({ make: Schema.NonEmptyString, model: Schema.NonEmptyString });

export const BYOT_QUERIES = Schema.decodeUnknownSync(Schema.NonEmptyArray(Query))(directory, {
  onExcessProperty: "error",
});

export const BYOT_QUERY_KEYS = BYOT_QUERIES.map(hashJson);
const BYOT_ORIGIN = "https://api.byotautoparts.com";

export function byotSearchUrl(code: string, index: number): string {
  const query = BYOT_QUERIES[index];

  if (!query) throw new Error(`BYOT search index ${index} is outside the qualified directory`);

  return (
    BYOT_ORIGIN +
    "/search/vehicles?" +
    new URLSearchParams({ location: code, ...query, source: "website" })
  );
}

export const BYOT_ARRIVALS_URL =
  BYOT_ORIGIN + "/inventory/yard/vehicles/recent-arrivals?limit=5000";
