import { Schema } from "effect";

export const strickerWorkflowName = "junkyard-index-rewrite-stricker-synthetic-canary";
export const strickerInstanceId = "stricker-synthetic-12456-v1";
export const StrickerInvocation = Schema.Struct({ mode: Schema.Literal("synthetic") });

export const StrickerResult = Schema.Struct({
  status: Schema.Literal("passed"),
  yard: Schema.Literal("strickerauto"),
  source: Schema.Literal("hollanderstores"),
  synthetic: Schema.Literal(true),
  bodyBytes: Schema.Literal(47_899_239),
  rows: Schema.Literal(12_456),
  emitted: Schema.Literal(12_330),
  protected: Schema.Literal(126),
  rosterPosts: Schema.Literal(126),
  elapsedMs: Schema.Natural,
});
