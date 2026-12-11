import { YardContextInput } from "@junkyard-index/inventory/yard-context";
import { Schema } from "effect";

const fields = YardContextInput.fields;
const text = Schema.NullOr(Schema.String);
const taxon = Schema.Struct({ name: Schema.NonEmptyString, slug: Schema.NonEmptyString });

export const YardTaxon = Schema.Struct({
  ...taxon.fields,
  key: Schema.NonEmptyString,
  models: Schema.Array(taxon),
});

export const YardTaxonomy = Schema.NonEmptyArray(YardTaxon);

const publicPath = Schema.String.check(Schema.isPattern(/^\/junkyards\/[a-z0-9-]+\/[a-z0-9-]+$/u));

const yard = Schema.Struct({
  source: fields.source,
  code: fields.code,
  name: fields.name,
  city: fields.city,
  state: fields.state,
  operator: text,
  lat: fields.lat,
  lng: fields.lng,
  address: text,
  postalCode: text,
  phone: text,
  website: Schema.NullOr(
    Schema.Struct({ kind: Schema.Literals(["yard", "provider"]), href: Schema.NonEmptyString }),
  ),
  mapsUrl: Schema.NonEmptyString,
  appleMapsUrl: Schema.NonEmptyString,
  service: text,
  headline: Schema.String,
  count: fields.count,
  check: fields.check,
  publishedAt: fields.publishedAt,
  departedAt: fields.departedAt,
  path: Schema.Struct({
    slug: Schema.NonEmptyString,
    href: publicPath,
    region: Schema.Struct({
      name: Schema.NonEmptyString,
      slug: Schema.NonEmptyString,
      abbr: Schema.NonEmptyString,
      country: Schema.Literals(["US", "CA"]),
    }),
  }),
  dormant: Schema.NullOr(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("emptied"), since: Schema.String }),
      Schema.Struct({ kind: Schema.Literal("unconfirmed"), since: Schema.String }),
    ]),
  ),
});

export const StoredYardContext = Schema.Struct({
  yard,
  checkedAt: fields.publishedAt,
  checkUnknown: Schema.Boolean,
  nearby: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        href: publicPath,
        name: Schema.String,
        city: Schema.String,
        state: Schema.String,
        count: Schema.Natural,
        miles: Schema.Finite,
      }),
    ),
  ),
  chain: Schema.NullOr(
    Schema.Struct({ name: Schema.String, href: Schema.NonEmptyString, yards: Schema.Natural }),
  ),
});
