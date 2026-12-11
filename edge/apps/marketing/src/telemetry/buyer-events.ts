import { Schema } from "effect";

const VitalMetric = Schema.Literals(["LCP", "CLS", "INP", "FCP", "TTFB"]);
const VitalRating = Schema.Literals(["good", "needs-improvement", "poor"]);

const count = Schema.Natural;

export const BuyerEvent = Schema.Union([
  Schema.Struct({
    event: Schema.Literal("landing_search_submitted"),
    properties: Schema.Struct({
      source_page: Schema.Literal("home"),
      submit_source: Schema.Literal("typed"),
      query_length: count,
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("search_completed"),
    properties: Schema.Struct({
      query_length: count,
      result_count: count.check(Schema.isGreaterThan(0)),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("search_empty"),
    properties: Schema.Struct({ query_length: count, result_count: Schema.Literal(0) }),
  }),
  Schema.Struct({
    event: Schema.Literal("web_vital"),
    properties: Schema.Struct({
      metric: VitalMetric,
      rating: VitalRating,
      value: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      route: Schema.Literals(["/", "/search"]),
      browser: Schema.Literals(["safari", "chrome", "firefox", "edge", "samsung", "other"]),
      device: Schema.Literals(["phone", "tablet", "desktop"]),
    }),
  }),
]);

export type BuyerEvent = typeof BuyerEvent.Type;
