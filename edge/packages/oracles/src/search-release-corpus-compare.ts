import type { SearchSpec } from "@junkyard-index/search";
import { isDeepStrictEqual } from "node:util";
import {
  keyOf,
  type RawRequest,
  type rankEvidence,
  type Replayed,
  type rosterEvidence,
  type observedPage,
} from "./search-release-corpus-data.ts";

type Raw = typeof RawRequest.Type;

type Replay = typeof Replayed.Type;

type Input = ReturnType<typeof observedPage>;

type Evidence = ReturnType<typeof rankEvidence>;

type RosterIndex = ReturnType<typeof rosterEvidence>;

// Historical SQL comparisons describe only the physically retained VIN. They
// cannot establish the identities or later ranks of another result page.
export function classifyLead(
  raw: Raw,
  report: Replay,
  spec: SearchSpec,
  recorded: string | null,
  evidence: Evidence,
) {
  if (!recorded || report.firstHitMatches === null) return "absent";
  const key = keyOf(raw);
  const lead = evidence.leads.get(key);
  const measured = evidence.measured.get(key);

  if (lead && (lead.page !== spec.page || lead.sameFirst !== report.firstHitMatches))
    return "contradiction";

  if (!measured) return report.firstHitMatches ? "same" : "unverified";

  if (!isDeepStrictEqual(spec, measured.spec) || recorded !== measured.historic)
    return "unverified";
  const candidate = measured.current;

  if (!candidate) return "unverified";

  if ((candidate.vin === recorded) !== report.firstHitMatches) return "contradiction";

  if (candidate.vin === recorded) return "same";
  const retained = measured.eligible.find((row) => row.vin === recorded);

  if (!retained) return "unverified";
  const at = Date.parse(raw.timestamp);
  const seen = measured.seen.find((row) => row.vin === candidate.vin);

  if (
    lead?.retainedEligible &&
    lead.hasCurrentLead &&
    lead.laterPageZeroArrival &&
    spec.page === 0 &&
    seen &&
    Number(seen.first_seen_at) >= 1000 * (1 + Math.floor(at / 1000)) &&
    candidate.known === retained.known &&
    Number(candidate.arrival_ts) > Number(retained.arrival_ts)
  )
    return "current-arrival";
  const rank = evidence.history.get(key);
  const pair = evidence.pairs.get(key);

  if (
    rank &&
    pair &&
    !spec.terms.length &&
    rank.offset === spec.page * spec.hitsPerPage &&
    rank.tiedAtOffset > 1 &&
    rank.candidateEligible &&
    rank.recordedEligible &&
    rank.candidateRankAtOffset &&
    rank.recordedRankAtOffset &&
    pair.first === recorded &&
    pair.actual === candidate.vin
  )
    return "historical-tie";

  return "unverified";
}

export function agreesWithRoster(
  raw: Raw,
  report: Replay,
  observed: Input,
  ids: readonly string[],
  records: RosterIndex,
) {
  const r = records.get(keyOf(raw));

  if (!r) return false;

  return (
    r.indexed === report.actual &&
    r.scan.n === r.indexed &&
    r.scan.missing === 0 &&
    r.scan.unexpected === 0 &&
    r.retainedOutsideResult === 0 &&
    r.otherAdditions === 0 &&
    r.shared + r.laterArrivals === r.indexed &&
    r.shared + r.departed === r.historical &&
    r.recordedCount === report.expected &&
    r.missingRecordedIds === 0 &&
    r.recordedIds === ids.length &&
    r.countPrecision === observed.precision &&
    r.countPrecision !== "conflicting" &&
    (r.historical === r.recordedCount || r.countPrecision === "estimated") &&
    ids.every((vin) => r.ids.has(vin))
  );
}

// A mismatch between the old page and today's repeatable-read inventory is
// separately identifiable from two differing results in the same observation.
export function compareArchive(raw: Raw, report: Replay, observed: Input) {
  if (
    report.actual !== report.scanned ||
    report.missingEligibleVehicles ||
    report.unexpectedVehicles
  )
    return "membership";

  if (
    report.expected !== Number(raw.requestHitCount) ||
    observed.precision !== report.countPrecision ||
    (report.responseCountMatches !== null) !== Boolean(observed.page) ||
    (report.orderedIdsMatch === true && report.firstHitMatches === false) ||
    (report.orderedIdsMatch !== null && !observed.page) ||
    (observed.page && report.responseCountMatches !== (report.actual === observed.page.nbHits))
  )
    return "conflict";

  if (
    observed.precision === "conflicting" ||
    (observed.page && observed.page.nbHits !== report.expected)
  )
    return "conflict";

  return null;
}
