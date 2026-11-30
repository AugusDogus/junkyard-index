import { Schema } from "effect";

const release = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9._-]{1,100}$/u));

export const SentrySettings = Schema.Union([
  Schema.Struct({
    environment: Schema.Literal("verification"),
    release,
    dsn: Schema.String.check(Schema.isPattern(/^http:\/\/synthetic@127\.0\.0\.1:\d{1,5}\/1$/u)),
  }),
  Schema.Struct({
    environment: Schema.Literal("production"),
    release,
    dsn: Schema.String.check(
      Schema.isPattern(/^https:\/\/[a-f0-9]{32}@o\d+\.ingest(?:\.[a-z]+)?\.sentry\.io\/\d+$/u),
    ),
  }),
]);
