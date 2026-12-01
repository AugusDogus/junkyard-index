import { PullapartCanonicalVehicle } from "@junkyard-index/crawlers/pullapart-vehicle";
import { Effect } from "effect";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { decodeLines, failReplay, openReplay } from "./pullapart-replay-files.ts";
import {
  groupVehicles,
  openLivePair,
  yardCodes,
  type Membership,
} from "./pullapart-yard-evidence.ts";

const smokePair = Effect.fnUntraced(function* (directory: string, pin: string) {
  const archive = yield* openReplay(directory, pin);
  const rows = yield* decodeLines(yield* archive.read("current.ndjson"), PullapartCanonicalVehicle);
  const groups = yield* groupVehicles(rows, archive.manifest.current.totalByYard);

  if (rows.length !== archive.manifest.current.total)
    return yield* failReplay("Public replay source row count differs from its manifest.");

  return { day: null, legacyRunId: null, candidateRunId: null, old: groups, candidate: groups };
});

function diffYards(old: Membership, candidate: Membership) {
  return yardCodes.map((code) => {
    const before = old.get(code) ?? new Set<string>();
    const after = candidate.get(code) ?? new Set<string>();
    const missing = [...before].filter((vin) => !after.has(vin)).sort();
    const extra = [...after].filter((vin) => !before.has(vin)).sort();
    const countDelta = after.size - before.size;

    return {
      summary: {
        code,
        legacy: before.size,
        candidate: after.size,
        countDelta,
        missing: missing.length,
        extra: extra.length,
        withinOnePercent: 100 * Math.abs(countDelta) <= before.size,
      },
      missing,
      extra,
    };
  });
}

export const judgeYardCounts = Effect.fnUntraced(function* (
  mode: "smoke" | "live",
  directory: string,
  pin: string,
  output: string,
) {
  const pair =
    mode === "live" ? yield* openLivePair(directory, pin) : yield* smokePair(directory, pin);

  const comparison = diffYards(pair.old, pair.candidate);
  const yards = comparison.map((y) => y.summary);
  const overOnePercent = yards.filter((y) => !y.withinOnePercent).length;

  const identity = {
    source: "pullapart",
    mode,
    day: pair.day,
    legacyRunId: pair.legacyRunId,
    candidateRunId: pair.candidateRunId,
    manifestSha256: pin,
  };

  yield* publishCapture(
    output,
    JSON.stringify({
      ...identity,
      yards: comparison.map((y) => ({ ...y.summary, missingVins: y.missing, extraVins: y.extra })),
    }),
  );

  return {
    ...identity,
    yards,
    overOnePercent,
    pairedLiveDays: mode === "live" ? 1 : 0,
    passingLiveDays: mode === "live" && !overOnePercent ? 1 : 0,
  };
});

if (import.meta.main) {
  const [mode, directory, pin, output] = process.argv.slice(2);

  const program = Effect.gen(function* () {
    if ((mode !== "live" && mode !== "smoke") || !directory || !pin || !output)
      return yield* failReplay(
        "Pass live or smoke, the evidence directory, independently retained manifest SHA-256 and a new private VIN diff filename.",
      );
    const report = yield* judgeYardCounts(mode, directory, pin, output);
    console.log(JSON.stringify(report));

    if (report.overOnePercent > 0) process.exitCode = 2;
  });

  await Effect.runPromise(
    program.pipe(
      Effect.catch((e) =>
        Effect.sync(() => {
          console.error(
            e instanceof CaptureFailed
              ? e.message
              : "Invalid Pull-A-Part inventory evidence. Check source schemas and file hashes.",
          );
          process.exitCode = 1;
        }),
      ),
    ),
  );
}
