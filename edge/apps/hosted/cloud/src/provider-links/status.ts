import { Result, Schema } from "effect";

const Evidence = Schema.Struct({
  via: Schema.Literals(["http", "browser"]),
  finalUrl: Schema.NullOr(Schema.String),
  status: Schema.NullOr(Schema.Int),
  matched: Schema.Array(Schema.Literals(["vin", "stock", "year-make-model"])),
  excerpt: Schema.String,
});

const Failure = Schema.Literals([
  "http_status",
  "soft_404",
  "generic_homepage",
  "off_site",
  "wrong_vehicle",
  "vehicle_missing",
  "search_page_missing",
  "no_provider_link",
]);

const Inconclusive = Schema.Literals([
  "challenge",
  "blocked",
  "rate_limited",
  "timeout",
  "network",
  "browser_unavailable",
  "unconfirmed",
]);

const Verdict = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("pass"), evidence: Evidence }),
  Schema.Struct({ outcome: Schema.Literal("fail"), reason: Failure, evidence: Evidence }),
  Schema.Struct({
    outcome: Schema.Literal("inconclusive"),
    reason: Inconclusive,
    evidence: Evidence,
  }),
]);

const rowFields = { vin: Schema.String, locationCode: Schema.String, locationName: Schema.String };

const SourceResult = Schema.Struct({
  source: Schema.NonEmptyString,
  outcome: Schema.Literals(["pass", "partial", "degraded", "fail", "inconclusive", "skipped"]),
  detail: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("checked"),
      samples: Schema.Array(
        Schema.Struct({
          ...rowFields,
          kind: Schema.Literals(["inventory", "manual-search"]),
          href: Schema.String,
          verdict: Verdict,
        }),
      ),
      unlinked: Schema.Array(Schema.Struct(rowFields)),
    }),
    Schema.Struct({
      kind: Schema.Literal("skipped"),
      reason: Schema.Literals(["hidden", "no_live_vehicles", "intentionally_unlinked"]),
    }),
    Schema.Struct({ kind: Schema.Literal("unreadable"), error: Schema.String }),
  ]),
});

export type SourceResult = typeof SourceResult.Type;

export const RecordedSource = Schema.Struct({
  ...SourceResult.fields,
  streak: Schema.Int.check(Schema.isGreaterThan(0)),
  since: Schema.DateFromString,
  checkedAt: Schema.DateFromString,
});

export type RecordedSource = typeof RecordedSource.Type;

// Old or damaged sample evidence does not erase the recorded source outcome.
export const storedSource = Schema.Struct({ ...RecordedSource.fields, detail: Schema.Unknown });

export function readDetail(value: (typeof storedSource.Type)["detail"]): RecordedSource["detail"] {
  const decoded = Schema.decodeUnknownResult(RecordedSource.fields.detail)(value);

  return Result.isSuccess(decoded)
    ? decoded.success
    : { kind: "unreadable", error: decoded.failure.message.slice(0, 500) };
}

export function evaluate(sources: readonly RecordedSource[], now: Date) {
  const failing: string[] = [];
  const partial: string[] = [];
  const notChecked: string[] = [];
  const degraded: { source: string; runs: number }[] = [];
  const inconclusive: { source: string; runs: number }[] = [];
  let latest: Date | null = null;

  for (const row of sources) {
    if (!latest || row.checkedAt > latest) latest = row.checkedAt;

    if (now.getTime() - row.checkedAt.getTime() > 30 * 3600_000) notChecked.push(row.source);
    else if (row.outcome === "fail") failing.push(row.source);
    else if (row.outcome === "partial") partial.push(row.source);
    else if (row.outcome === "degraded" && row.streak >= 2)
      degraded.push({ source: row.source, runs: row.streak });
    else if (row.outcome === "inconclusive" && row.streak >= 3)
      inconclusive.push({ source: row.source, runs: row.streak });
  }

  const overdue = sources.length === notChecked.length;
  const unhealthy = overdue || failing.length > 0 || inconclusive.length > 0 || degraded.length > 0;

  return {
    status: unhealthy ? "unhealthy" : "healthy",
    checkedAt: latest?.toISOString() ?? null,
    overdue,
    failing,
    inconclusive,
    degraded,
    partial,
    notChecked,
    sources,
  };
}
