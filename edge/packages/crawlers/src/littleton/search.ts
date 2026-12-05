import { ordinarySha256 } from "../ordinary-document.ts";
import { Schema, Struct } from "effect";
import { vinplusRecordSchema } from "../vinplus/protocol.ts";
import { bounded } from "./context.ts";
import type { LittletonPair } from "./table.ts";
import { LITTLETON_YARD } from "./yard.ts";

const yardId = "littleton_u_pull_it";

const records = vinplusRecordSchema({
  yardId,
  yardName: LITTLETON_YARD.name,
  sourceSystem: "crush",
  stock: /^STK\d{6}$/,
});

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      success: Schema.Literal(true),
      match_count: Schema.Natural.check(Schema.isLessThanOrEqualTo(10_000)),
      matches: Schema.Array(Schema.Struct(Struct.omit(records.fields, ["recencyAnchor"]))).check(
        Schema.isMaxLength(10_000),
      ),
      search_criteria: Schema.Struct({
        yard_id: Schema.Literal(yardId),
        year_min: Schema.Null,
        year_max: Schema.Null,
        make: Schema.String,
        model: Schema.String,
      }),
    }),
  ),
  { onExcessProperty: "error" },
);

export function requestDigest(pair: LittletonPair) {
  return ordinarySha256(
    JSON.stringify({
      yard_id: yardId,
      year_min: null,
      year_max: null,
      make: pair.make,
      model: pair.model,
      language: "en",
      location_id: null,
    }),
  );
}

export function readSearch(raw: string, pair: LittletonPair) {
  const response = decode(bounded(raw));

  if (response.search_criteria.make !== pair.make || response.search_criteria.model !== pair.model)
    throw new Error("Littleton search criteria differ from the expected official make and model");

  if (
    response.matches.length !== response.match_count ||
    new Set(response.matches.map((r) => r.stock)).size !== response.matches.length
  )
    throw new Error("Littleton search count or stock uniqueness failed");

  return response.matches;
}
