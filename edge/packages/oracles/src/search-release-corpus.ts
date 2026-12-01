import { Effect, Schema } from "effect";
import { requestDigest } from "./candidate-slot.ts";
import { CaptureFailed } from "./private-capture.ts";
import { recordedFirstHit } from "./recorded-first-hit.ts";
import { parseRecordedRequest } from "./replay-request.ts";
import {
  keyOf,
  positions,
  pinned,
  RawRequest,
  Replayed,
  rankEvidence,
  searchRosterHash,
  rosterEvidence,
  observedPage,
  type SearchReleaseCorpusInput,
} from "./search-release-corpus-data.ts";
import { agreesWithRoster, classifyLead, compareArchive } from "./search-release-corpus-compare.ts";
import type { SearchSpec } from "@junkyard-index/search";

const captured = Schema.fromJsonString(Schema.Array(RawRequest));
const replayed = Schema.fromJsonString(Schema.Struct({ results: Schema.Array(Replayed) }));

function read(input: SearchReleaseCorpusInput) {
  const data = Schema.decodeUnknownSync(captured)(pinned(input.corpus));
  const archive = Schema.decodeUnknownSync(replayed)(pinned(input.replay));
  const eligible = data.filter((row) => row.disposition === "replayable");

  const rows = positions(eligible),
    replay = positions(archive.results);

  if ([...replay.keys()].some((key) => !rows.has(key)))
    throw Error("A historical replay describes a different corpus.");

  return {
    eligible,
    data,
    rows,
    replay,
    ranks: rankEvidence(input),
    rosters: rosterEvidence(input),
  };
}

type Raw = typeof RawRequest.Type;

type Evidence = ReturnType<typeof read>;

type CorpusState = "passed" | "failed" | "unknown";

type CorpusResponse = {
  nbHits: number;
  orderedVins: readonly string[];
  eligibleSha256: string | null;
};

const point = (
  state: CorpusState,
  reason: string,
  kind = "none",
  response: CorpusResponse | null = null,
) => ({ state, reason, kind, response });

function assess(raw: Raw, spec: SearchSpec | undefined, inputs: Evidence) {
  const key = keyOf(raw);
  const report = inputs.replay.get(key);

  if (
    !spec ||
    !Number.isFinite(Date.parse(raw.timestamp)) ||
    !inputs.rows.get(key) ||
    !report ||
    !raw.requestHitCount ||
    !/^\d+$/u.test(raw.requestHitCount)
  )
    return point("unknown", "unavailable-request-or-comparison");
  const observed = observedPage(raw);
  const contradicted = compareArchive(raw, report, observed);

  if (contradicted) return point("failed", contradicted);
  const page = observed.page;
  const prefix = recordedFirstHit(raw.pathname, raw.responseBody);
  const first = prefix ?? page?.hits[0]?.objectID ?? null;
  const ids = page ? page.hits.map((hit) => hit.objectID) : first === null ? [] : [first];
  const lead = classifyLead(raw, report, spec, first, inputs.ranks);

  if (
    lead === "contradiction" ||
    (page && prefix !== null && page.hits[0]?.objectID !== prefix) ||
    new Set(ids).size !== ids.length
  )
    return point("failed", "inconsistent-page", lead);

  const reconciled = agreesWithRoster(raw, report, observed, ids, inputs.rosters);

  if (report.actual !== report.expected && !reconciled)
    return point("unknown", "missing-historical-eligibility", lead);

  if (!page) return point("unknown", "missing-recorded-page", lead);

  const fullRosterOnPage =
    ids.length === page.nbHits &&
    (page.nbHits === 0 || spec.page === 0) &&
    observed.precision === "exact";

  if (!fullRosterOnPage && !reconciled)
    return point("unknown", "missing-historical-eligibility", lead);

  const targetLength = Math.min(
    spec.hitsPerPage,
    Math.max(0, report.actual - spec.page * spec.hitsPerPage),
  );

  const roster = inputs.rosters.get(key);

  const response = (orderedVins: readonly string[]): CorpusResponse => {
    const complete = orderedVins.length === report.actual && (spec.page === 0 || !report.actual);

    const stableRoster =
      reconciled &&
      roster &&
      roster.shared === roster.historical &&
      roster.shared === report.actual;

    return {
      nbHits: report.actual,
      orderedVins,
      eligibleSha256: complete
        ? searchRosterHash(orderedVins)
        : stableRoster
          ? searchRosterHash([...roster.ids])
          : null,
    };
  };

  if (report.orderedIdsMatch === true && ids.length !== targetLength)
    return point("failed", "candidate-page-length", lead);

  if (!report.orderedIdsMatch) {
    // A historical tie or a newer replacement corroborates a full recorded
    // single-result page. A first-hit receipt cannot certify multi-VIN order.
    if (
      report.orderedIdsMatch === false &&
      spec.hitsPerPage === 1 &&
      ids.length === 1 &&
      targetLength === 1 &&
      (lead === "historical-tie" || (lead === "current-arrival" && !spec.terms.length))
    ) {
      const current = inputs.ranks.measured.get(key)?.current;

      if (current)
        return point("passed", "verified-single-result-replacement", lead, response([current.vin]));
    }

    return point("unknown", "missing-page-or-order-proof", lead);
  }

  if (
    ids.length !==
      Math.min(spec.hitsPerPage, Math.max(0, page.nbHits - spec.page * spec.hitsPerPage)) &&
    observed.precision === "exact"
  )
    return point("unknown", "missing-recorded-page", lead);

  return point("passed", "complete-recorded-page", lead, response(ids));
}

export { type SearchReleaseCorpusInput };

export function judgeSearchReleaseCorpus(input: SearchReleaseCorpusInput) {
  return Effect.gen(function* () {
    const archive = yield* Effect.try({
      try: () => read(input),
      catch: () =>
        new CaptureFailed({
          message:
            "A historical search source is incomplete, inconsistent or unbound. Verify the corpus, replay, rank and roster captures.",
        }),
    });

    const rows = yield* Effect.forEach(archive.eligible, (raw) =>
      Effect.gen(function* () {
        const spec = yield* parseRecordedRequest(raw.pathname, raw.requestBody).pipe(
          Effect.catch(() => Effect.succeed(undefined)),
        );

        const outcome = assess(raw, spec, archive);
        const requestKey = spec ? requestDigest({ spec, hidden: [] }) : null;

        return { logTimestamp: raw.timestamp, signature: raw.signature, requestKey, ...outcome };
      }),
    );

    // Request material belongs to the capture window in this baseline. The
    // observer's separate, timestamped request receipts establish live coverage.
    const unavailableSourceRows = archive.data.filter(
      (r) =>
        r.disposition !== "replayable" &&
        r.disposition !== "other-endpoint" &&
        r.disposition !== "unsuccessful",
    ).length;

    return {
      corpusSha256: input.corpus.sha256,
      archivedRequests: archive.data.length,
      replayable: archive.eligible.length,
      observedAt: null,
      workerVersion: null,
      live: false,
      passed: rows.filter((r) => r.state === "passed").length,
      failed: rows.filter((r) => r.state === "failed").length,
      unknown: rows.filter((r) => r.state === "unknown").length,
      unavailableSourceRows,
      rows,
    };
  });
}
