import { Schema } from "effect";

export const YardAuditSnapshot = Schema.Struct({
  auditedAt: Schema.NonEmptyString,
  currentSiteUrl: Schema.NonEmptyString,
  finalUrl: Schema.NonEmptyString,
  httpsWorks: Schema.Boolean,
  protocol: Schema.Literals(["http:", "https:"]),
  hasMobileViewport: Schema.Boolean,
  mobileLoadMs: Schema.Number,
  fcpMs: Schema.NullOr(Schema.Number),
  ttfbMs: Schema.NullOr(Schema.Number),
  transferKB: Schema.Number,
  requestCount: Schema.Number,
  failedRequests: Schema.Number,
  hasJsonLd: Schema.Boolean,
  hasOnSiteInventorySearch: Schema.Boolean,
  stack: Schema.NonEmptyString,
  headlineIssue: Schema.NonEmptyString,
  issues: Schema.Array(Schema.NonEmptyString),
});

export type YardAuditSnapshot = typeof YardAuditSnapshot.Type;

export const YardPreviewVehicle = Schema.Struct({
  vin: Schema.NonEmptyString,
  year: Schema.Number,
  make: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  trim: Schema.NullOr(Schema.String),
  engine: Schema.NullOr(Schema.String),
  transmission: Schema.NullOr(Schema.String),
  color: Schema.NullOr(Schema.String),
  stockNumber: Schema.NullOr(Schema.String),
  imageUrl: Schema.NullOr(Schema.String),
  section: Schema.NullOr(Schema.String),
  row: Schema.NullOr(Schema.String),
  space: Schema.NullOr(Schema.String),
  addedAt: Schema.Number,
  detailsUrl: Schema.NullOr(Schema.String),
});

export type YardPreviewVehicle = typeof YardPreviewVehicle.Type;

export const YardPreviewMakeCount = Schema.Struct({
  make: Schema.NonEmptyString,
  count: Schema.Number,
});

export type YardPreviewMakeCount = typeof YardPreviewMakeCount.Type;

export const YardPreviewYard = Schema.Struct({
  slug: Schema.NonEmptyString,
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  city: Schema.NonEmptyString,
  state: Schema.NonEmptyString,
  address: Schema.NullOr(Schema.String),
  postalCode: Schema.NullOr(Schema.String),
  phone: Schema.NullOr(Schema.String),
  service: Schema.NullOr(Schema.String),
  mapsUrl: Schema.NonEmptyString,
  appleMapsUrl: Schema.NonEmptyString,
  currentWebsiteUrl: Schema.NullOr(Schema.String),
  feedWebsiteUrl: Schema.NullOr(Schema.String),
  activeCount: Schema.Number,
  photoCount: Schema.Number,
  publishedAt: Schema.NullOr(Schema.Number),
  jyiPath: Schema.NonEmptyString,
});

export type YardPreviewYard = typeof YardPreviewYard.Type;

export const YardPreviewReady = Schema.Struct({
  kind: Schema.Literal("ready"),
  yard: YardPreviewYard,
  audit: Schema.NullOr(YardAuditSnapshot),
  topMakes: Schema.Array(YardPreviewMakeCount),
  vehicles: Schema.Array(YardPreviewVehicle),
  matchedCount: Schema.Number,
  serverQueryMs: Schema.Number,
});

export type YardPreviewReady = typeof YardPreviewReady.Type;

export const YardPreviewPayload = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("not-found") }),
  YardPreviewReady,
]);

export type YardPreviewPayload = typeof YardPreviewPayload.Type;
