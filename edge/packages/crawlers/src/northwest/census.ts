import { Effect, Schema } from "effect";
import {
  type NorthwestControl,
  type NorthwestPage,
  northwestHash,
  parseNorthwestDirectory,
  parseNorthwestModel,
  parseNorthwestRoot,
} from "./documents.ts";
import { type NorthwestTerminalCensus, northwestModelKey } from "./predecessor.ts";
import { northwestSnapshot } from "./snapshot.ts";
import { NORTHWEST_ORIGIN } from "./url.ts";
import { NORTHWEST_MAKES, NORTHWEST_ROOT } from "./yard.ts";

export const NORTHWEST_MAX_REQUESTS = 1600;

export class InvalidNorthwestArchive extends Schema.TaggedError<InvalidNorthwestArchive>()(
  "InvalidNorthwestArchive",
  { message: Schema.String },
) {}

export const invalidNorthwest = (message: string) => new InvalidNorthwestArchive({ message });

const inspect = <A>(name: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) => invalidNorthwest("Northwest " + name + ": " + String(cause)),
  });

type ModelVisit = {
  make: NorthwestControl;
  model: NorthwestControl;
  page: NorthwestPage;
};

function verifyCoverage(
  models: readonly ModelVisit[],
  previous: NorthwestTerminalCensus | null,
  day: number,
) {
  const baseline = new Map(previous?.models.map((model) => [model.key, model]));
  const replaying = previous !== null && day - previous.day < 6;
  let advertised = 0;
  let covered = 0;
  let replayReference = 0;
  let replayCovered = 0;

  for (const { make, model, page } of models) {
    const listed = page.records.length;
    advertised += model.count;
    covered += Math.min(model.count, listed);
    const before = baseline.get(northwestModelKey(make, model));

    if (before && replaying) {
      const target = Math.max(
        0,
        before.page.records.length + Math.min(0, model.count - before.count),
      );

      replayReference += target;
      replayCovered += Math.min(target, listed);
    }
  }

  if (covered < Math.ceil(advertised * 0.95) || replayCovered < Math.ceil(replayReference * 0.97))
    throw new Error(
      `model coverage failed: badge ${covered}/${advertised}, replay ${replayCovered}/${replayReference}`,
    );

  return { advertised, covered, replayReference, replayCovered };
}

function closingReads(
  models: readonly ModelVisit[],
  previous: NorthwestTerminalCensus | null,
  day: number,
) {
  const baseline = new Map(previous?.models.map((model) => [model.key, model]));

  return models.filter(({ make, model, page }) => {
    const before = baseline.get(northwestModelKey(make, model));

    const floor =
      model.count + (before ? Math.max(before.expected - before.count, before.ceiling ?? 0) : 0);

    const listed = page.records.length;

    if (listed === model.count && listed >= floor) return false;

    // Every model was read above. Daily reads may repeat a previously
    // confirmed identity; count changes, gaps and short reads close again.
    const confirmedDaily =
      previous !== null &&
      day - previous.day <= 1 &&
      before &&
      before.count === model.count &&
      (before.page.records.length >= before.expected || before.confirmed) &&
      before.surplusConfirmed &&
      !before.recheck;

    return !confirmedDaily || before.page.hash !== page.hash;
  });
}

export function runNorthwestCensus(
  day: number,
  previous: NorthwestTerminalCensus | null,
  read: (ordinal: number, url: string) => Effect.Effect<string, InvalidNorthwestArchive>,
) {
  return Effect.gen(function* () {
    if (!Number.isSafeInteger(day) || day < 0 || (previous && previous.day > day))
      return yield* invalidNorthwest("Northwest census day precedes its accepted baseline.");

    let requests = 0;

    const readPage = <A>(url: string, parse: (text: string) => A) =>
      Effect.gen(function* () {
        if (requests >= NORTHWEST_MAX_REQUESTS)
          return yield* invalidNorthwest("Northwest census would exceed its 1600-read ceiling.");
        const text = yield* read(requests++, url);

        return yield* inspect(url, () => parse(text));
      });

    const directory = (raw: string) => parseNorthwestDirectory(raw, "makes");

    const owner = yield* readPage(NORTHWEST_ROOT, parseNorthwestRoot);
    const makes = yield* readPage(NORTHWEST_MAKES, directory);
    const menus = new Map<NorthwestControl, readonly NorthwestControl[]>();

    for (const make of makes) {
      const models = yield* readPage(NORTHWEST_ORIGIN + make.path, (raw) =>
        parseNorthwestDirectory(raw, "models", make),
      );

      menus.set(make, models);
    }

    const models: ModelVisit[] = [];
    const modelPaths = new Set<string>();
    let missingDonors = 0;

    for (const [make, menu] of menus) {
      missingDonors += Math.max(0, make.count - menu.reduce((sum, model) => sum + model.count, 0));

      for (const model of menu) {
        if (modelPaths.size >= 1024 || modelPaths.has(model.path))
          return yield* invalidNorthwest(
            "Northwest model graph is oversized or repeats a destination.",
          );
        modelPaths.add(model.path);

        const page = yield* readPage(NORTHWEST_ORIGIN + model.path, (raw) =>
          parseNorthwestModel(raw, make, model),
        );

        missingDonors += Math.max(0, model.count - page.records.length);
        models.push({ make, model, page });
      }
    }

    const closingOwner = yield* readPage(NORTHWEST_ROOT, parseNorthwestRoot);
    const closingDirectory = yield* readPage(NORTHWEST_MAKES, directory);

    if (closingOwner !== owner || northwestHash(closingDirectory) !== northwestHash(makes))
      return yield* invalidNorthwest("Northwest closing ownership or make directory changed.");

    const closing = closingReads(models, previous, day);

    for (const { make, model, page } of closing) {
      const repeated = yield* readPage(NORTHWEST_ORIGIN + model.path, (raw) =>
        parseNorthwestModel(raw, make, model),
      );

      if (repeated.hash !== page.hash)
        return yield* invalidNorthwest("Northwest closing model changed: " + model.path);
    }

    const coverage = yield* inspect("coverage", () => verifyCoverage(models, previous, day));

    const result = yield* inspect("donor assessment", () =>
      northwestSnapshot(models.flatMap(({ page }) => page.records)),
    );

    if (missingDonors > result.accounting.recordsProcessed * 0.01)
      return yield* invalidNorthwest("Northwest unrecovered advertised donors exceed 1%.");

    return {
      ...result,
      modelsSha256: northwestHash(
        models.map(({ make, model, page }) => [
          northwestModelKey(make, model),
          model.count,
          page.hash,
        ]),
      ),
      evidence: {
        requests,
        makes: makes.length,
        models: models.length,
        modelConfirmations: closing.length,
        missingDonors,
        ...coverage,
      },
    };
  });
}
