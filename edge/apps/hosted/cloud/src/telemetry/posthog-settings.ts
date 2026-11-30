import { Schema } from "effect";

export const PostHogSettings = Schema.Union([
  Schema.Struct({
    environment: Schema.Literal("verification"),
    host: Schema.String.check(Schema.isPattern(/^http:\/\/127\.0\.0\.1:\d{1,5}$/u)),
    token: Schema.Literal("phc_testlocal"),
    release: Schema.NonEmptyString,
  }),
  Schema.Struct({
    environment: Schema.Literal("production"),
    host: Schema.Literals(["https://us.i.posthog.com", "https://eu.i.posthog.com"]),
    token: Schema.String.check(Schema.isPattern(/^phc_[a-zA-Z0-9]{20,100}$/u)),
    release: Schema.NonEmptyString,
  }),
]);
