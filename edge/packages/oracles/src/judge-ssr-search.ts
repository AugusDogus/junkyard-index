import { compareSsrAnswer } from "./ssr-answer.ts";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { HourlyReport } from "./hourly-shadow-verdict.ts";
import { LogSlice, unionLogSlices } from "./hourly-shadow-log.ts";
import { logInterval, HOUR_MS, WINDOW_START, EXPIRES } from "./hourly-shadow-inputs.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { compareConfirmedPages } from "./hourly-shadow-candidate.ts";
import { isWholeObservedPage, matchSsrPages, SsrArchive } from "./ssr-observed-pages.ts";

const fail = (message: string) => new CaptureFailed({ message });

const read = <S extends Schema.ConstraintDecoder<unknown>>(file: string, schema: S) =>
  Effect.gen(function* () {
    const contents = yield* Effect.tryPromise({
      try: () => Bun.file(file).text(),
      catch: () => fail("Missing original private evidence at " + file),
    });

    const value = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(contents).pipe(
      Effect.mapError(() => fail("Invalid private evidence in " + file)),
    );

    return { value, digest: createHash("sha256").update(contents).digest("hex") };
  });

await Effect.runPromise(
  Effect.gen(function* () {
    const [ssr, directory, output] = process.argv.slice(2);

    if (!ssr || !directory || !output)
      return yield* fail(
        "Pass the original private server export, the hourly evidence directory and a new private report filename.",
      );
    const archive = yield* read(ssr, SsrArchive);

    const slices = [],
      covered = [];

    for (let index = 0; index < 48; index++) {
      const prefix = join(directory, String(index).padStart(2, "0") + "-");

      const slice = yield* read(prefix + "logs.json", LogSlice),
        report = yield* read(prefix + "report.json", HourlyReport);

      const interval = logInterval(index),
        closed = WINDOW_START + (index + 1) * HOUR_MS;

      if (
        report.value.index !== index ||
        report.value.logsSha256 !== slice.digest ||
        Date.parse(slice.value.from) !== interval.from ||
        Date.parse(slice.value.to) !== interval.to ||
        Date.parse(slice.value.capturedAt) < closed ||
        Date.parse(slice.value.capturedAt) >= EXPIRES
      )
        return yield* fail(
          "Hourly physical search archive fails its original report binding at hour " + index,
        );
      slices.push(slice.value);
      covered.push(
        !slice.value.pageLimitReached &&
          slice.value.logs.some((r) => Date.parse(r.timestamp) <= interval.from) &&
          slice.value.logs.some((r) => Date.parse(r.timestamp) >= interval.to),
      );
    }

    const logs = unionLogSlices(slices);
    const matches = matchSsrPages(archive.value, logs, covered);

    const hours = yield* Effect.forEach(archive.value.hours, (original, hour) =>
      Effect.gen(function* () {
        const packets = matches.filter((m) => m.hour === hour);

        const pages = packets
          .filter((m) => m.reason === "confirmed")
          .flatMap((m) =>
            m.batch.pages.filter(isWholeObservedPage).map((p) => ({
              record: m.record,
              ordinal: p.ordinal,
              page: p,
              logRow: m.logRow,
              hidden: [...m.batch.grant.hiddenSources].sort(),
            })),
          );

        const result = yield* compareConfirmedPages(pages, hour);

        const outcomes = pages.map((p) => {
          const comparison = result.comparisons.find(
            (c) => c.record === p.record && c.ordinal === p.ordinal && c.logRow === p.logRow,
          );

          return {
            record: p.record,
            ordinal: p.ordinal,
            logRow: p.logRow,
            ...compareSsrAnswer(
              p.page,
              result.status === "candidate-checkpoint-stable",
              comparison,
            ),
          };
        });

        const lostPages = original.records.reduce(
          (lost, r) =>
            lost + (r.batch.kind === "paired" ? r.batch.invalidPages + r.batch.oversized : 1),
          0,
        );

        const outsidePanel = original.records.reduce(
          (outside, r) => outside + (r.batch.kind === "paired" ? r.batch.outsidePanel : 0),
          0,
        );

        return {
          lostPages,
          outsidePanel,
          hour,
          capacity: original.capacity,
          records: original.records.length,
          matches: packets.map((m) => ({
            record: m.record,
            reason: m.reason,
            logRow: m.logRow,
            reviewedPages: m.batch.pages.length,
          })),
          outcomes,
          result,
        };
      }),
    );

    const days = [0, 1].map((day) => {
      const observations = hours.slice(day * 24, (day + 1) * 24);
      const outcomes = observations.flatMap((h) => h.outcomes);

      return {
        day,
        reviewedPages: observations.reduce(
          (n, h) => n + h.matches.reduce((v, m) => v + m.reviewedPages, 0),
          0,
        ),
        missingEvidence: observations.reduce((n, h) => n + h.lostPages, 0),
        outsidePanel: observations.reduce((n, h) => n + h.outsidePanel, 0),
        nonemptyMatchingPages: outcomes.filter(
          (o) => o.status === "observed-page-matches" && o.returned > 0,
        ).length,
        checkedPages: outcomes.filter((o) => o.status === "observed-page-matches").length,
        completeMatchingRosters: outcomes.filter((o) => o.wholeQuery).length,
        unexplainedDifferences: outcomes.filter(
          (o) =>
            o.status === "unexplained-difference" || o.status === "independent-roster-difference",
        ).length,
        capacityLoss: observations.reduce((n, h) => n + h.capacity, 0),
      };
    });

    yield* publishCapture(
      output,
      JSON.stringify({
        version: 1,
        sourceSha256: archive.digest,
        hours,
        days,
        exactHistoricalQueryableGeneration: "unverified",
        coverage: "signed-in-server-physical-pages",
        browserViews: "unobserved",
      }),
    );
    yield* Effect.logInfo("Signed-in SSR observed search comparison", { days });

    if (
      days.some(
        (d) =>
          d.unexplainedDifferences ||
          !d.nonemptyMatchingPages ||
          d.missingEvidence ||
          d.checkedPages < d.reviewedPages ||
          d.capacityLoss,
      ) ||
      covered.includes(false)
    )
      return yield* fail(
        "Signed-in search has missing coverage or measured differences. Inspect the private report.",
      );
  }),
);
