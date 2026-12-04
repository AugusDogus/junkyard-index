import { Schema } from "effect";
import { FENIX_YARD_CODES } from "./yards.ts";

const yard = Schema.Literals(FENIX_YARD_CODES);
const order = Schema.Literals(["DESC", "ASC"]);
const field = Schema.String.check(Schema.isMaxLength(300));
const id = Schema.String.check(Schema.isPattern(/^(?:\d{1,20}|STK\d{6})$/u));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const pageNumber = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999 }));

const record = Schema.Struct({
  id,
  datePlacedInYard: field,
  make: field,
  model: field,
  year: field,
  row: field,
  vin: field,
  stock: field,
  location: field,
  photoUrl: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4096))),
});

const check = Schema.Struct({ yard, order, page: pageNumber, hash: digest });

export type FenixRecord = typeof record.Type;

export const FenixTerminal = Schema.fromJsonString(
  Schema.Struct({
    phase: Schema.Literal("complete"),
    entries: Schema.Array(Schema.Struct({ yard, record })).check(Schema.isMaxLength(30_000)),
    pages: Schema.Array(
      Schema.Struct({
        ...check.fields,
        lastPage: pageNumber,
        ids: Schema.Array(id).check(Schema.isBetweenLength(1, 50)),
      }),
    ).check(Schema.isMaxLength(6000)),
    verified: Schema.Array(yard).check(Schema.isBetweenLength(4, 4)),
    checks: Schema.Array(check).check(Schema.isBetweenLength(16, 16)),
  }),
);
