import { Schema } from "effect";

// UTC day is floor(request dispatch time in Unix milliseconds / 86_400_000).
// An unanswered dispatch counts against the host budget. A cache hit does not.
const Host = Schema.String.check(
  Schema.isMaxLength(253),
  Schema.isPattern(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
  ),
);

const identifier = /^[a-zA-Z0-9_-]{1,128}$/;
const Identifier = Schema.String.check(Schema.isPattern(identifier));

const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));

function acceptsYard(source: string, yard: string) {
  if (identifier.test(yard)) return true;

  if (source === "chesterfield") return yard === "Fort Lee";

  if (source === "tearapart") return yard === "SALT LAKE CITY";

  return source === "autorecycler" && yard.startsWith("ario:") && isUuid(yard.slice(5));
}

const Outcome = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("response"),
    status: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
    challenge: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("unanswered") }),
  Schema.Struct({ kind: Schema.Literal("cached") }),
]);

const timing = Schema.Tuple([Schema.Natural, Schema.NullOr(Schema.Natural)]);

export const CrawlReport = Schema.Struct({
  id: Schema.String.check(Schema.isUUID(4)),
  stack: Schema.Literals(["vercel", "cloudflare"]),
  source: Identifier,
  rows: Schema.Array(
    Schema.Struct({
      utcDay: Schema.Natural.check(Schema.isLessThanOrEqualTo(100_000)),
      yard: Schema.optional(Schema.NonEmptyString.check(Schema.isMaxLength(128))),
      host: Host,
      row52TargetSha256: Schema.optionalKey(
        Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
      ),
      transport: Schema.Literals(["http", "browser"]),
      outcome: Outcome,
      timing: Schema.optionalKey(timing),
      count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 })),
    }),
  ).check(Schema.isBetweenLength(1, 256)),
}).check(
  Schema.makeFilter(({ source, rows }) =>
    rows.every((row) => {
      if (row.yard !== undefined && !acceptsYard(source, row.yard)) return false;

      if (
        row.row52TargetSha256 !== undefined &&
        (row.host !== "api.row52.com" || row.transport !== "http" || row.outcome.kind === "cached")
      )
        return false;

      if (!row.timing) return true;
      const [sentAt, finishedAt] = row.timing;

      return (
        ((source === "alshned" && row.yard === "bristol" && row.host === "alshnedauto.com") ||
          (source === "chasencars" && row.yard === "tulsa" && row.host === "chasencarsauto.com")) &&
        row.transport === "http" &&
        row.count === 1 &&
        row.outcome.kind !== "cached" &&
        Math.floor(sentAt / 86_400_000) === row.utcDay &&
        (finishedAt === null || finishedAt >= sentAt)
      );
    }),
  ),
);

export const decodeReport = Schema.decodeUnknownEffect(CrawlReport, { onExcessProperty: "error" });
