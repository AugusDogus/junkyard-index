import { Option, Schema } from "effect";

const GeoCountry = Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u));
const GeoRegion = Schema.String.check(Schema.isPattern(/^[A-Z0-9]{1,4}$/u));

const EdgeGeoEnvelope = Schema.Struct({
  cf: Schema.Struct({
    country: Schema.optionalKey(GeoCountry),
    regionCode: Schema.optionalKey(GeoRegion),
  }),
});

export interface EdgeGeo {
  readonly country?: string;
  readonly region?: string;
}

export const decodeEdgeGeoEnvelope = Schema.decodeUnknownOption(EdgeGeoEnvelope);

export function extractEdgeGeo(envelope: Option.Option<typeof EdgeGeoEnvelope.Type>): EdgeGeo {
  if (Option.isNone(envelope)) return {};

  return {
    ...(envelope.value.cf.country ? { country: envelope.value.cf.country } : undefined),
    ...(envelope.value.cf.regionCode ? { region: envelope.value.cf.regionCode } : undefined),
  };
}
