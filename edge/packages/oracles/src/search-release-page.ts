import { isDeepStrictEqual } from "node:util";
import { Schema } from "effect";
import { PublicVin } from "./shadow-observation-page.ts";
import { searchRosterHash } from "./search-release-corpus-data.ts";
import type { ReleaseObservedPage } from "./search-release-observed-page.ts";

const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

// These are the production searchable attributes used by the ranking policy.
// Equal raw inputs are a sufficient peer proof; a different fingerprint is
// inconclusive for phrase, typo and attribute ranking.
const rankFields = Schema.Struct({
  vin: PublicVin,
  make: Schema.String,
  model: Schema.String,
  sourceModel: Schema.NullOr(Schema.String),
  aliases: Schema.Array(Schema.String),
  color: Schema.NullOr(Schema.String),
  year: Schema.NullOr(Schema.Int),
  known: Schema.Boolean,
  arrival: Schema.Int,
});

const roster = Schema.Struct({
  at: Schema.Int,
  rank: Schema.Array(rankFields).check(
    Schema.makeFilter((rows) => new Set(rows.map((r) => r.vin)).size === rows.length),
  ),
  // With an estimated count, a scoped archived roster can establish true membership.
  vins: Schema.Array(PublicVin).check(
    Schema.makeFilter((rows) => new Set(rows).size === rows.length),
  ),
});

export const ReleaseScopeProof = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("published-search-rosters"),
  buyerSha256: sha,
  physicalSha256: sha,
  requestSha256: sha,
  receiptSha256: sha,
  ordinal: Schema.Natural,
  observed: roster,
  replay: roster,
});

export type ReleaseScopeProof = typeof ReleaseScopeProof.Type;

function scoreFields(v: typeof rankFields.Type) {
  return [v.make, v.model, v.sourceModel, v.aliases, v.color, v.year];
}

type Measured = Extract<ReleaseObservedPage["candidate"], { status: "measured" }>;

function sameRank(a: typeof rankFields.Type, b: typeof rankFields.Type, terms: readonly string[]) {
  return (
    a.known === b.known &&
    a.arrival === b.arrival &&
    (!terms.length || isDeepStrictEqual(scoreFields(a), scoreFields(b)))
  );
}

function proofApplies(page: ReleaseObservedPage, c: Measured, proof: ReleaseScopeProof) {
  return (
    proof.buyerSha256 === page.buyerSha256 &&
    proof.physicalSha256 === page.physicalSha256 &&
    proof.ordinal === page.ordinal &&
    proof.requestSha256 === c.measurement.requestSha256 &&
    proof.receiptSha256 === c.measurement.receiptSha256 &&
    proof.observed.at === page.backendAt &&
    proof.replay.at === c.startedAt
  );
}

export function compareReleasePage(page: ReleaseObservedPage, proof?: ReleaseScopeProof) {
  const c = page.candidate;
  const decision = (state: "pass" | "fail" | "unknown", reason: string) => ({ state, reason });

  if (c.status !== "measured") return decision("unknown", c.reason);

  const comparison = c.comparison,
    result = c.measurement.result;

  if (!comparison.currentEligibilityAgrees)
    return decision("fail", "candidate-differs-from-independent-sql");

  const archived = page.observedPage,
    history = archived.orderedVins,
    fresh = result.hits.map((h) => h.objectID);

  const offset = c.request.spec.page * c.request.spec.hitsPerPage;

  if (fresh.length !== Math.min(c.request.spec.hitsPerPage, Math.max(0, result.nbHits - offset)))
    return decision("fail", "candidate-page-is-incomplete");

  if (proof && !proofApplies(page, c, proof))
    return decision("unknown", "roster-belongs-to-different-evidence");

  const source =
    proof?.observed.vins ??
    (offset === 0 && archived.countPrecision === "exact" && history.length === archived.total
      ? history
      : undefined);

  if (!source) return decision("unknown", "request-time-membership-is-unverified");
  const expected = c.comparison.independent;
  const ids = new Set(source);

  if (!history.every((v) => ids.has(v)))
    return decision("unknown", "source-roster-conflicts-with-archived-page");

  if (archived.countPrecision === "exact" && source.length !== archived.total)
    return decision("unknown", "source-roster-conflicts-with-archived-count");

  if (archived.countPrecision === "unknown" && source.length !== archived.total)
    return decision("unknown", "count-precision-is-unverified");

  if (history.length !== Math.min(c.request.spec.hitsPerPage, Math.max(0, source.length - offset)))
    return decision("unknown", "historical-page-is-incomplete");
  const target = proof?.replay.vins ?? source;
  const targetIds = new Set(target);

  if (target.length !== expected.n || searchRosterHash(target) !== expected.sha256) {
    // The independent candidate query and new inventory can agree with each other
    // despite an omitted source vehicle. The complete source receipt supplies scope.
    return decision(
      "fail",
      proof ? "candidate-roster-differs-from-source-at-replay" : "historical-membership-differs",
    );
  }

  if (!fresh.every((v) => targetIds.has(v)))
    return decision("fail", "candidate-page-outside-eligible-roster");

  if (fresh.length !== history.length || fresh.some((v, i) => v !== history[i])) {
    if (!proof) return decision("unknown", "source-rank-evidence-missing");

    const ranks = [proof.observed, proof.replay].map(
      (snapshot) => new Map(snapshot.rank.map((r) => [r.vin, r])),
    );

    // Published rank evidence is query- and time-specific. Distinct checkpoints
    // can establish an inventory transition without explaining a displayed rank.
    for (const [i, v] of fresh.entries()) {
      const prior = history[i];

      if (v === prior) continue;

      if (
        !prior ||
        !ids.has(v) ||
        !targetIds.has(prior) ||
        !ranks.every((rows) => {
          const a = rows.get(prior),
            b = rows.get(v);

          return Boolean(a && b && sameRank(a, b, c.request.spec.terms));
        })
      )
        return decision("unknown", "candidate-order-or-page-change-unexplained");
    }

    if (fresh.length !== history.length)
      return decision("unknown", "candidate-page-boundary-change-unexplained");

    return decision("pass", "request-time-ranking-peers");
  }

  return decision(
    "pass",
    source !== target && searchRosterHash(source) !== searchRosterHash(target)
      ? "source-validated-inventory-transition"
      : "complete-page-and-roster",
  );
}
