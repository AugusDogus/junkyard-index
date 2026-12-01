import { Option, Schema } from "effect";
import { SearchSpec } from "@junkyard-index/search";
import { SearchLogEntry } from "./search-log-entry.ts";
import { digest } from "./candidate-slot.ts";
import { recordedAnswer, recordedCountPrecision } from "./recorded-answer.ts";

// PostgreSQL json_agg(... ORDER BY vin COLLATE "C")::text uses comma-space separators.
export function searchRosterHash(vins: readonly string[]) {
  const sorted = [...vins].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

  return digest("[" + sorted.map((v) => JSON.stringify(v)).join(", ") + "]");
}

export type CorpusFile = { readonly bytes: string; readonly sha256: string };

export type SearchReleaseCorpusInput = {
  readonly corpus: CorpusFile;
  readonly replay: CorpusFile;
  readonly leads?: CorpusFile | undefined;
  readonly ranks?: CorpusFile | undefined;
  readonly history?: CorpusFile | undefined;
  readonly pairs?: CorpusFile | undefined;
  readonly rosters?: readonly { roster: CorpusFile; receipt: CorpusFile }[] | undefined;
};

export function pinned(file: CorpusFile) {
  if (digest(file.bytes) !== file.sha256)
    throw Error("Historical file differs from its approved fingerprint.");

  return file.bytes;
}

const locator = { timestamp: Schema.String, signature: Schema.String };

type Locator = { readonly timestamp: string; readonly signature: string };

export const keyOf = (row: Locator) => JSON.stringify([row.timestamp, row.signature]);

// An ambiguous physical request cannot borrow measurements from another one.
export function positions<A extends Locator>(rows: readonly A[]) {
  const index = new Map<string, A | null>();

  for (const row of rows) {
    const id = keyOf(row);
    index.set(id, index.has(id) ? null : row);
  }

  return index;
}

const precision = Schema.Literals(["exact", "unknown", "estimated", "conflicting"]);
const natural = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const vin = Schema.NonEmptyString;

const milliseconds = Schema.String.check(
  Schema.isPattern(/^-?\d+$/u),
  Schema.makeFilter((v) => Number.isSafeInteger(Number(v))),
);

export const RawRequest = SearchLogEntry;

export const Replayed = Schema.Struct({
  ...locator,
  expected: natural,
  actual: natural,
  scanned: natural,
  firstHitMatches: Schema.NullOr(Schema.Boolean),
  orderedIdsMatch: Schema.NullOr(Schema.Boolean),
  responseCountMatches: Schema.NullOr(Schema.Boolean),
  countPrecision: precision,
  missingEligibleVehicles: natural,
  unexpectedVehicles: natural,
});

const historicLead = Schema.Struct({
  ...locator,
  page: natural,
  retainedEligible: Schema.Boolean,
  sameFirst: Schema.Boolean,
  hasCurrentLead: Schema.Boolean,
  laterPageZeroArrival: Schema.Boolean,
});

const rankFields = Schema.Struct({
  vin,
  known: Schema.Literals([0, 1]),
  arrival_ts: milliseconds,
});

const observation = Schema.Struct({
  ...locator,
  spec: SearchSpec,
  historic: vin,
  current: Schema.NullOr(rankFields),
  eligible: Schema.Array(rankFields),
  seen: Schema.Array(Schema.Struct({ vin, first_seen_at: milliseconds })),
});

const historic = Schema.Struct({
  ...locator,
  recordedRankAtOffset: Schema.Boolean,
  candidateRankAtOffset: Schema.Boolean,
  recordedEligible: Schema.Boolean,
  candidateEligible: Schema.Boolean,
  offset: natural,
  tiedAtOffset: natural,
});

const archivedPair = Schema.Struct({ ...locator, first: vin, actual: vin });

export function rankEvidence(input: SearchReleaseCorpusInput) {
  const report = input.leads
    ? Schema.decodeUnknownSync(
        Schema.fromJsonString(
          Schema.Struct({
            corpusSha256: Schema.String,
            results: Schema.Array(historicLead),
          }),
        ),
      )(pinned(input.leads))
    : undefined;

  const observations = input.ranks
    ? Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(observation)))(
        pinned(input.ranks),
      )
    : [];

  const past = input.history
    ? Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ results: Schema.Array(historic) })),
      )(pinned(input.history)).results
    : [];

  const pairs = input.pairs
    ? Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(archivedPair)))(
        pinned(input.pairs),
      )
    : [];

  if (report && report.corpusSha256 !== input.corpus.sha256)
    throw Error("Historical comparisons belong to another corpus.");

  return {
    leads: positions(report?.results ?? []),
    measured: positions(observations),
    history: positions(past),
    pairs: positions(pairs),
  };
}

const roster = Schema.Struct({ ...locator, vins: Schema.Array(vin) });

const rosterJudgment = Schema.Struct({
  ...locator,
  historical: natural,
  recordedCount: natural,
  countPrecision: precision,
  indexed: natural,
  shared: natural,
  departed: natural,
  retainedOutsideResult: natural,
  laterArrivals: natural,
  otherAdditions: natural,
  scan: Schema.Struct({ n: natural, missing: natural, unexpected: natural }),
  missingRecordedIds: natural,
  recordedIds: natural,
});

export function rosterEvidence(input: SearchReleaseCorpusInput) {
  const judged = (input.rosters ?? []).map(({ roster: source, receipt }) => {
    const raw = Schema.decodeUnknownSync(Schema.fromJsonString(roster))(pinned(source));
    const result = Schema.decodeUnknownSync(Schema.fromJsonString(rosterJudgment))(pinned(receipt));

    if (keyOf(raw) !== keyOf(result)) throw Error("Roster evidence has a conflicting log locator.");
    const ids = new Set(raw.vins);

    if (raw.vins.length !== ids.size || ids.size !== result.historical)
      throw Error("Historical roster is incomplete or ambiguous.");

    return { ...result, ids };
  });

  return positions(judged);
}

export function observedPage(raw: typeof RawRequest.Type) {
  const result = recordedAnswer(raw.pathname, raw.responseBody);

  return {
    page: Option.getOrUndefined(result),
    precision: recordedCountPrecision(result, raw.requestExhaustiveNbHits),
  };
}
