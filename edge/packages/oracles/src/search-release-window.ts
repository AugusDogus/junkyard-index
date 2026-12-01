import { Effect, Schema } from "effect";
import type { CandidateHourInput } from "./candidate-witness-hour.ts";
import { HOUR_MS, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { CaptureFailed } from "./private-capture.ts";
import {
  judgeSearchReleaseCorpus,
  type SearchReleaseCorpusInput,
} from "./search-release-corpus.ts";
import { pinned, searchRosterHash, type CorpusFile } from "./search-release-corpus-data.ts";
import { readCorpusRun } from "./search-release-corpus-run.ts";
import { evaluateSearchGoldens, type SearchReleaseGoldenInput } from "./search-release-golden.ts";
import { observeReleaseWindow } from "./search-release-observed.ts";
import type { ReleaseObservedPage } from "./search-release-observed-page.ts";

import { compareReleasePage, ReleaseScopeProof } from "./search-release-page.ts";
import { corpusCoverage, type DailyAnswer } from "./search-release-daily.ts";

type ReleaseObservedDay = Effect.Success<ReturnType<typeof observeReleaseWindow>>["days"][number];

export type SearchReleaseDayInput = {
  readonly corpus?: SearchReleaseCorpusInput | undefined;
  readonly corpusRun?: CorpusFile | undefined;
  readonly goldens?: SearchReleaseGoldenInput | undefined;
};

type Input = {
  readonly hours: readonly (CandidateHourInput | null)[];
  readonly approvedVersions: readonly string[];
  readonly scopes?: readonly CorpusFile[] | undefined;
  readonly days: readonly [SearchReleaseDayInput, SearchReleaseDayInput];
};

const releasePageKey = (physicalSha256: string, ordinal: number) => physicalSha256 + "/" + ordinal;

function scopeIndex(files: readonly CorpusFile[]) {
  return Effect.try({
    try: () => {
      const index = new Map<string, ReleaseScopeProof | null>();
      const decode = Schema.decodeUnknownSync(Schema.fromJsonString(ReleaseScopeProof));

      for (const file of files) {
        const proof = decode(pinned(file), { onExcessProperty: "error" });
        const key = releasePageKey(proof.physicalSha256, proof.ordinal);
        index.set(key, index.has(key) ? null : proof);
      }

      return index;
    },
    catch: () =>
      new CaptureFailed({
        message:
          "Invalid scoped release evidence. Verify the raw roster, locator and custody fingerprint.",
      }),
  });
}

function judgePage(
  page: ReleaseObservedPage,
  scopes: ReadonlyMap<string, ReleaseScopeProof | null>,
) {
  const key = releasePageKey(page.physicalSha256, page.ordinal);
  const proof = scopes.get(key);

  const decision =
    proof === null
      ? { state: "unknown" as const, reason: "ambiguous-scope-proof" }
      : compareReleasePage(page, proof);

  const source = proof?.observed.vins ?? page.observedPage.orderedVins;

  return {
    page,
    ...decision,
    sourceSize: source.length,
    sourceEligibleSha256: decision.state === "pass" ? searchRosterHash(source) : null,
  };
}

type Page = ReturnType<typeof judgePage>;

function measuredAnswers(pages: readonly Page[], from: number, to: number) {
  const answers: DailyAnswer[] = [];

  for (const { page, state, sourceSize, sourceEligibleSha256 } of pages) {
    const c = page.candidate;

    if (
      c.status !== "measured" ||
      state !== "pass" ||
      sourceEligibleSha256 === null ||
      c.startedAt < from ||
      c.finishedAt >= to
    )
      continue;
    answers.push({
      requestKey: c.measurement.requestSha256,
      workerVersion: c.workerVersion,
      at: c.measurement.startedAt,
      nbHits: c.measurement.result.nbHits,
      orderedVins: c.measurement.result.hits.map((h) => h.objectID),
      eligibleSha256: c.comparison.independent.sha256,
      source: {
        nbHits: sourceSize,
        eligibleSha256: sourceEligibleSha256,
        orderedVins: page.observedPage.orderedVins,
      },
      state: "passed",
    });
  }

  return answers;
}

function missingSource(d: ReleaseObservedDay) {
  return (
    d.missingBuyerHours.length +
    d.absentSourceHours.length +
    d.archiveGapHours.length +
    d.hoursWithoutArchivedBatches.length +
    d.collectorRefusals +
    d.incompleteSubmissionsOrPages +
    d.ambiguousBatches +
    d.unmatchedBatches +
    d.truncatedOrInsufficientBatches +
    d.omittedTrustedPages +
    d.unobservedPanelBatches +
    d.unscopedArchiveBatches +
    Number(!d.completeNonemptyPages)
  );
}

function differentMasters([a, b]: Input["days"]) {
  return Boolean(
    (a.corpus && b.corpus && a.corpus.corpus.sha256 !== b.corpus.corpus.sha256) ||
    (a.goldens && b.goldens && a.goldens.legacy.sha256 !== b.goldens.legacy.sha256),
  );
}

export function judgeSearchRelease(input: Input) {
  return Effect.gen(function* () {
    const observed = yield* observeReleaseWindow(input.hours, input.approvedVersions);
    const scopes = yield* scopeIndex(input.scopes ?? []);
    const pages = observed.pages.map((p) => judgePage(p, scopes));

    const days = yield* Effect.forEach(observed.days, (d) =>
      Effect.gen(function* () {
        const evidence = input.days[d.day],
          from = d.start,
          to = from + 24 * HOUR_MS;

        const dayPages = pages.filter((r) => r.page.backendAt >= from && r.page.backendAt < to);
        const live = measuredAnswers(pages, from, to);

        const corpus = evidence.corpus
          ? yield* judgeSearchReleaseCorpus(evidence.corpus)
          : undefined;

        const run = yield* readCorpusRun(
          evidence.corpusRun,
          corpus?.corpusSha256 ?? "",
          input.approvedVersions,
          from,
          to,
        );

        const golden = yield* evaluateSearchGoldens(evidence.goldens, input.approvedVersions);
        const measuredVersions = new Set(live.map((m) => m.workerVersion));

        const goldenOffDay = golden.rows.filter(
          (r) =>
            !r.candidateAt ||
            !r.workerVersion ||
            !measuredVersions.has(r.workerVersion) ||
            Date.parse(r.candidateAt) < from ||
            Date.parse(r.candidateAt) >= to,
        ).length;

        const observedRun = run.filter((m) => measuredVersions.has(m.workerVersion));
        const census = corpusCoverage(corpus, [...live, ...observedRun], run, measuredVersions);
        const untestedRunVersions = run.length - observedRun.length;

        const currentGoldenVersions = new Set(
          golden.rows
            .filter(
              (r) =>
                r.state === "passed" &&
                r.candidateAt &&
                Date.parse(r.candidateAt) >= from &&
                Date.parse(r.candidateAt) < to,
            )
            .map((r) => r.workerVersion),
        );

        const missingGoldenVersions = [...measuredVersions].filter(
          (v) => !currentGoldenVersions.has(v),
        ).length;

        const sourceGaps = missingSource(d);

        // Hour 23 closes at midnight. Its scheduled successor measurement belongs
        // to that receipt while its real Worker clock stays on the next UTC day.
        const stale = dayPages.filter(
          ({ page }) =>
            page.candidate.status === "measured" &&
            page.candidate.finishedAt >= to &&
            !(page.hour === d.day * 24 + 23 && page.candidate.finishedAt < to + HOUR_MS),
        ).length;

        const failed =
          census.failed + golden.failed + dayPages.filter((p) => p.state === "fail").length;

        const unknown =
          census.unknown +
          golden.unknown +
          goldenOffDay +
          sourceGaps +
          stale +
          untestedRunVersions +
          missingGoldenVersions +
          dayPages.filter((p) => p.state === "unknown").length +
          Number(!live.length) +
          Number(differentMasters(input.days));

        const state = failed ? "fail" : unknown ? "unknown" : "pass";

        return {
          day: new Date(from).toISOString().slice(0, 10),
          state,
          failed,
          unknown,
          source: d,
          sourceGaps,
          liveWorkerVersions: [...measuredVersions],
          staleMeasurements: stale,
          corpus: census,
          goldens: {
            passed: golden.passed,
            failed: golden.failed,
            unknown: golden.unknown,
            outsideDailyEvidence: goldenOffDay,
          },
          pages: dayPages.map(({ page, state, reason }) => ({
            hour: page.hour,
            record: page.record,
            ordinal: page.ordinal,
            state,
            reason,
          })),
        };
      }),
    );

    const gatedDays = days.filter((d) => d.state === "pass").length;

    return {
      windowStart: new Date(WINDOW_START).toISOString(),
      gatedDays,
      state: days.some((d) => d.state === "fail") ? "fail" : gatedDays === 2 ? "pass" : "unknown",
      days,
    };
  });
}
