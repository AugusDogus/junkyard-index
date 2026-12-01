import { isDeepStrictEqual } from "node:util";
import type { Effect } from "effect";
import type { readCorpusRun } from "./search-release-corpus-run.ts";
import type { judgeSearchReleaseCorpus } from "./search-release-corpus.ts";

type Corpus = Effect.Success<ReturnType<typeof judgeSearchReleaseCorpus>>;

type Run = Effect.Success<ReturnType<typeof readCorpusRun>>;

export type DailyAnswer = Omit<Run[number], "reason"> & {
  source?: { nbHits: number; eligibleSha256: string; orderedVins: readonly string[] };
};

function matchedAnswer(
  expected: NonNullable<Corpus["rows"][number]["response"]>,
  measured: DailyAnswer,
) {
  if (measured.state !== "passed" || !expected.eligibleSha256) return false;

  // A qualified page has separately proved any source-to-replay membership churn
  // and every changed visible rank. It can link the fixed answer to either point.
  return [measured, measured.source].some(
    (answer) =>
      answer &&
      expected.nbHits === answer.nbHits &&
      expected.eligibleSha256 === answer.eligibleSha256 &&
      isDeepStrictEqual(expected.orderedVins, answer.orderedVins),
  );
}

export function corpusCoverage(
  corpus: Corpus | undefined,
  daily: readonly DailyAnswer[],
  run: Run,
  versions: ReadonlySet<string>,
) {
  const absent =
    corpus?.rows.filter((row) => {
      if (row.state !== "passed") return false;
      const expected = row.response;

      if (!expected || !row.requestKey || !versions.size) return true;

      return [...versions].some(
        (version) =>
          !daily.some(
            (measured) =>
              measured.workerVersion === version &&
              measured.requestKey === row.requestKey &&
              matchedAnswer(expected, measured),
          ),
      );
    }).length ?? 0;

  // A dedicated replay is part of the supplied evidence. A good response from
  // another observation cannot erase a missing scope or an independent SQL loss.
  const invalidRun = run.filter(
    (m) =>
      m.state === "unknown" ||
      (m.state === "passed" &&
        !corpus?.rows.some(
          (r) =>
            r.requestKey === m.requestKey && r.response !== null && matchedAnswer(r.response, m),
        )),
  ).length;

  return {
    archived: corpus?.archivedRequests ?? 0,
    replayable: corpus?.replayable ?? 0,
    historicalPassed: corpus?.passed ?? 0,
    historicalUnknown: corpus?.unknown ?? 0,
    unavailableSourceRows: corpus?.unavailableSourceRows ?? 0,
    unboundDailyAnswers: absent,
    unexplainedRunAnswers: invalidRun,
    failed: (corpus?.failed ?? 0) + run.filter((m) => m.state === "failed").length,
    unknown:
      (corpus?.unknown ?? 0) +
      (corpus?.unavailableSourceRows ?? 0) +
      absent +
      invalidRun +
      Number(!corpus?.replayable),
    reasons:
      corpus?.rows.map(({ logTimestamp, signature, kind, state, reason }) => ({
        logTimestamp,
        signature,
        kind,
        state,
        reason,
      })) ?? [],
  };
}
