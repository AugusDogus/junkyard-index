import { asc, sql } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import { z } from "zod";
import { providerLinkCheck } from "~/schema";
import type { LinkFailure, LinkVerdict } from "./provider-link-check";
import type { SourcePlan } from "./provider-link-sample";

/** A source's outcome for one run. */
export type SourceOutcome = (typeof providerLinkCheck.$inferSelect)["outcome"];

type SkipReason = Extract<SourcePlan, { status: "skipped" }>["reason"];

/** One checked link and its verdict, as stored. */
export type SampleResult = {
  readonly vin: string;
  readonly locationCode: string;
  readonly locationName: string;
  readonly kind: "inventory" | "manual-search";
  readonly href: string;
  readonly verdict: LinkVerdict;
};

/** A sampled live vehicle whose row shows no usable provider link. */
export type UnlinkedRow = {
  readonly vin: string;
  readonly locationCode: string;
  readonly locationName: string;
};

export type SourceDetail =
  | {
      readonly kind: "checked";
      readonly samples: readonly SampleResult[];
      readonly unlinked: readonly UnlinkedRow[];
    }
  | { readonly kind: "skipped"; readonly reason: SkipReason };

/** One source's result from a run, before it is recorded. */
export type SourceResult = {
  readonly source: string;
  readonly outcome: SourceOutcome;
  readonly detail: SourceDetail;
};

/** A recorded row. `unreadable` means its JSON no longer parses; the
 * outcome column still holds. */
export type StoredSourceCheck = {
  readonly source: string;
  readonly outcome: SourceOutcome;
  readonly streak: number;
  readonly since: Date;
  readonly checkedAt: Date;
  readonly detail:
    | SourceDetail
    | { readonly kind: "unreadable"; readonly error: string };
};

/** A run older than this means the daily monitor stopped. */
const OVERDUE_MS = 30 * 60 * 60 * 1000;
/** Runs in a row a source may stay inconclusive before the status fails. */
const INCONCLUSIVE_RUNS_LIMIT = 3;
/** Runs in a row a source may stay degraded before the status fails. */
const DEGRADED_RUNS_LIMIT = 2;

/** Failures that say the link itself is broken, not that a car sold:
 * `wrong_vehicle` and `vehicle_missing` are the lenient ones. */
const STRUCTURAL_FAILURES: ReadonlySet<LinkFailure> = new Set([
  "http_status",
  "soft_404",
  "generic_homepage",
  "off_site",
  "search_page_missing",
  "no_provider_link",
]);

const evidenceSchema = z.object({
  via: z.enum(["http", "browser"]),
  finalUrl: z.string().nullable(),
  status: z.number().nullable(),
  matched: z.array(z.enum(["vin", "stock", "year-make-model"])),
  excerpt: z.string(),
});
const verdictSchema: z.ZodType<LinkVerdict> = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("pass"), evidence: evidenceSchema }),
  z.object({
    outcome: z.literal("fail"),
    reason: z.enum([
      "http_status",
      "soft_404",
      "generic_homepage",
      "off_site",
      "wrong_vehicle",
      "vehicle_missing",
      "search_page_missing",
      "no_provider_link",
    ]),
    evidence: evidenceSchema,
  }),
  z.object({
    outcome: z.literal("inconclusive"),
    reason: z.enum([
      "challenge",
      "blocked",
      "rate_limited",
      "timeout",
      "network",
      "browser_unavailable",
      "unconfirmed",
    ]),
    evidence: evidenceSchema,
  }),
]);
const detailSchema: z.ZodType<SourceDetail> = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("checked"),
    samples: z.array(
      z.object({
        vin: z.string(),
        locationCode: z.string(),
        locationName: z.string(),
        kind: z.enum(["inventory", "manual-search"]),
        href: z.string(),
        verdict: verdictSchema,
      }),
    ),
    unlinked: z.array(
      z.object({
        vin: z.string(),
        locationCode: z.string(),
        locationName: z.string(),
      }),
    ),
  }),
  z.object({
    kind: z.literal("skipped"),
    reason: z.enum(["hidden", "no_live_vehicles", "intentionally_unlinked"]),
  }),
]);

/**
 * A source's outcome from its checked links and its `unlinked` rows (which
 * count as structural failures):
 * - `fail`: nothing passed and at least two samples failed, or all did.
 * - `degraded`: a structural failure (a broken link, not a sold car) beside
 *   a pass or among inconclusive samples; fails the status on its second
 *   run in a row, so one broken tenant or yard is not hidden by the others.
 * - `partial`: a pass beside only sold-car failures (`wrong_vehicle`,
 *   `vehicle_missing`); listed, never failing.
 * - `inconclusive`: nothing passed and nothing (or one sold car) failed.
 */
function aggregate(
  verdicts: readonly LinkVerdict[],
  unlinked = 0,
): SourceOutcome {
  const total = verdicts.length + unlinked;
  if (total === 0) return "skipped";
  const passed = verdicts.some((verdict) => verdict.outcome === "pass");
  const failures = verdicts.flatMap((verdict) =>
    verdict.outcome === "fail" ? [verdict.reason] : [],
  );
  const failed = failures.length + unlinked;
  const structural =
    unlinked +
    failures.filter((reason) => STRUCTURAL_FAILURES.has(reason)).length;
  if (!passed && (failed >= 2 || failed === total)) return "fail";
  if (structural > 0) return "degraded";
  if (passed) return failed > 0 ? "partial" : "pass";
  return "inconclusive";
}

/**
 * Writes each source's row in one statement: a source whose outcome is the
 * same as its last run's adds one to its streak and keeps `since`;
 * otherwise both restart. `runAt` identifies the run: writing the same run
 * again (a retried step) leaves the streak and `since` as they are. About
 * one row written per source.
 */
async function record(
  database: LibSQLDatabase,
  results: readonly SourceResult[],
  runAt: Date,
): Promise<void> {
  const now = runAt;
  if (results.length === 0) return;
  await database
    .insert(providerLinkCheck)
    .values(
      results.map((result) => ({
        source: result.source,
        outcome: result.outcome,
        streak: 1,
        since: now,
        checkedAt: now,
        samples: JSON.stringify(result.detail),
      })),
    )
    .onConflictDoUpdate({
      target: providerLinkCheck.source,
      set: {
        streak: sql`case when ${providerLinkCheck.checkedAt} = excluded.checked_at then ${providerLinkCheck.streak} when ${providerLinkCheck.outcome} = excluded.outcome then ${providerLinkCheck.streak} + 1 else 1 end`,
        since: sql`case when ${providerLinkCheck.checkedAt} = excluded.checked_at or ${providerLinkCheck.outcome} = excluded.outcome then ${providerLinkCheck.since} else excluded.since end`,
        outcome: sql`excluded.outcome`,
        checkedAt: sql`excluded.checked_at`,
        samples: sql`excluded.samples`,
      },
    });
}

function parseDetail(text: string): StoredSourceCheck["detail"] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return {
      kind: "unreadable",
      error: `samples is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const parsed = detailSchema.safeParse(json);
  return parsed.success
    ? parsed.data
    : { kind: "unreadable", error: parsed.error.message.slice(0, 500) };
}

/** Every recorded row (one per source, about 100), by source. */
async function load(database: LibSQLDatabase): Promise<StoredSourceCheck[]> {
  const rows = await database
    .select()
    .from(providerLinkCheck)
    .orderBy(asc(providerLinkCheck.source));
  return rows.map((row) => ({
    source: row.source,
    outcome: row.outcome,
    streak: row.streak,
    since: row.since,
    checkedAt: row.checkedAt,
    detail: parseDetail(row.samples),
  }));
}

export type ProviderLinkReport = {
  readonly status: "healthy" | "unhealthy";
  /** The newest run's time, or null before the first. */
  readonly checkedAt: string | null;
  readonly overdue: boolean;
  readonly failing: readonly string[];
  readonly inconclusive: readonly { source: string; runs: number }[];
  readonly degraded: readonly { source: string; runs: number }[];
  readonly partial: readonly string[];
  /** Sources with a row older than the overdue window: no longer checked. */
  readonly notChecked: readonly string[];
  readonly sources: readonly StoredSourceCheck[];
};

/**
 * Unhealthy when a source checked in the last 30 hours failed, has been
 * degraded two runs in a row or inconclusive three, or no run finished in 30 hours (the
 * daily monitor stopped). A row older than that belongs to a source no
 * longer checked and is only listed.
 */
function evaluate(
  rows: readonly StoredSourceCheck[],
  now: Date,
): ProviderLinkReport {
  const newest = rows.reduce<Date | null>(
    (latest, row) =>
      latest === null || row.checkedAt > latest ? row.checkedAt : latest,
    null,
  );
  const fresh = (row: StoredSourceCheck) =>
    now.getTime() - row.checkedAt.getTime() <= OVERDUE_MS;
  const current = rows.filter(fresh);
  const overdue = current.length === 0;
  const failing = current
    .filter((row) => row.outcome === "fail")
    .map((row) => row.source);
  const inconclusive = current
    .filter(
      (row) =>
        row.outcome === "inconclusive" && row.streak >= INCONCLUSIVE_RUNS_LIMIT,
    )
    .map((row) => ({ source: row.source, runs: row.streak }));
  const degraded = current
    .filter(
      (row) => row.outcome === "degraded" && row.streak >= DEGRADED_RUNS_LIMIT,
    )
    .map((row) => ({ source: row.source, runs: row.streak }));
  return {
    status:
      overdue ||
      failing.length > 0 ||
      inconclusive.length > 0 ||
      degraded.length > 0
        ? "unhealthy"
        : "healthy",
    checkedAt: newest?.toISOString() ?? null,
    overdue,
    failing,
    inconclusive,
    degraded,
    partial: current
      .filter((row) => row.outcome === "partial")
      .map((row) => row.source),
    notChecked: rows.filter((row) => !fresh(row)).map((row) => row.source),
    sources: rows,
  };
}

export const ProviderLinkStatus = {
  aggregate,
  record,
  load,
  evaluate,
  httpStatus(report: ProviderLinkReport): 200 | 503 {
    return report.status === "healthy" ? 200 : 503;
  },
} as const;
