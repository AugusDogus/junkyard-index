import { SearchCard } from "@junkyard-index/inventory/search-card";
import { Schema } from "effect";

export const PersonalInviteSegment = Schema.Literals([1, 2, 3, 4]);

export type PersonalInviteSegment = typeof PersonalInviteSegment.Type;

export const PersonalInviteOrigin = Schema.Struct({
  lat: Schema.Number,
  lng: Schema.Number,
});

export const PersonalInviteReady = Schema.Struct({
  kind: Schema.Literal("ready"),
  segment: PersonalInviteSegment,
  firstName: Schema.NullOr(Schema.String),
  isPaid: Schema.Boolean,
  mode: Schema.Literals(["saved-search", "local-zip", "network"]),
  focusLabel: Schema.NullOr(Schema.String),
  exactMatchesZero: Schema.Boolean,
  radiusMiles: Schema.NullOr(Schema.Number),
  origin: Schema.NullOr(PersonalInviteOrigin),
  searchHref: Schema.String,
  matchCount: Schema.Number,
  networkVehicles: Schema.Number,
  networkYards: Schema.Number,
  cards: Schema.Array(SearchCard),
});

export type PersonalInviteReady = typeof PersonalInviteReady.Type;

export const PersonalInvitePayload = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("invalid") }),
  PersonalInviteReady,
]);

export type PersonalInvitePayload = typeof PersonalInvitePayload.Type;
