import { Effect, Schema } from "effect";
import {
  evidenceControls,
  evidenceRecords,
  parseEvidence,
  SavedUrgiisDocument,
  taskUrl,
  type UrgiisTask,
  type UrgiisEvidence,
} from "./evidence.ts";
import type { UrgiisControl, UrgiisModelPage } from "./record.ts";
import type { UrgiisTenant } from "./tenant.ts";

export { SavedUrgiisDocument } from "./evidence.ts";

class InvalidUrgiisCensus extends Schema.TaggedError<InvalidUrgiisCensus>()("InvalidUrgiisCensus", {
  reason: Schema.Literals(["invalid", "capped-model"]),
  url: Schema.String,
  message: Schema.String,
}) {}

class CappedUrgiisModel extends Error {}

const document = Schema.is(SavedUrgiisDocument);

/** These model spellings can publish a legitimate empty page for populated bins.
 * The complete tenant still has a 1% ceiling on advertised, unreachable donors. */
function brokenRoute(model: UrgiisControl) {
  const slug = model.path.split("/").filter(Boolean).at(-1) ?? "";

  return /[&.(]/.test(model.label) || /(?:(?:^|_)-and(?:_|$)|[&.(]|%26|%2e|%28)/i.test(slug);
}

type Coverage = { advertised: number; unreachable: number };

function countCoverage(coverage: Coverage, model: UrgiisControl, rows: number) {
  coverage.advertised += model.count;

  if (rows === 0 && brokenRoute(model)) coverage.unreachable += model.count;
}

function closingDrift(before: readonly UrgiisControl[], after: readonly UrgiisControl[]) {
  if (before.length !== after.length) throw new Error("Published directory changed during closing");
  let drift = 0;

  for (const [i, control] of after.entries()) {
    const opening = before[i];

    if (opening?.path !== control.path || opening.label !== control.label)
      throw new Error("Published directory path, order or label changed during closing");
    drift += Math.abs(control.count - opening.count);
  }

  return drift;
}

export function checkUrgiisModel(model: UrgiisControl, rows: number) {
  if (rows === 0 && model.count >= 2 && (model.count >= 500 || !brokenRoute(model)))
    throw new Error(
      `IIS model ${model.path} advertises ${model.count} donors but returned no cards; a fresh read is required`,
    );

  if (rows === 30 && model.count > 30)
    throw new CappedUrgiisModel(
      `Possible native 30-card truncation at ${model.path}: the directory advertises ${model.count} donors. Preserve this yard until complete model evidence is available.`,
    );
}

/** Consume one full native census, including fresh, ordered closing controls. */
export function readUrgiisCensus(
  tenant: UrgiisTenant,
  next: () => Promise<SavedUrgiisDocument | undefined>,
) {
  return readUrgiisEvidenceCensus(tenant, async (task) => {
    const raw = await next();

    if (raw === undefined) return undefined;

    if (!task) throw new Error("Unexpected saved IIS response after the closing directories");

    if (!document(raw)) throw new Error("Missing or malformed saved IIS response");

    return parseEvidence(tenant, task, raw);
  });
}

/** Run the same ownership, closure and completeness checks for fresh reads and
 * previously parsed, immutable receipts. EOF is an explicit read in both modes. */
export function readUrgiisEvidenceCensus(
  tenant: UrgiisTenant,
  next: (task?: UrgiisTask) => Promise<UrgiisEvidence | undefined>,
) {
  return Effect.gen(function* () {
    let responses = 0;
    let bytes = 0;

    const read = <A>(task: UrgiisTask, parse: (receipt: UrgiisEvidence) => A) => {
      const url = taskUrl(tenant, task);

      return Effect.tryPromise({
        try: async () => {
          const row = await next(task);

          if (!row)
            throw new Error(`Missing or malformed saved IIS response at ordinal ${responses + 1}`);

          if (row.url !== url || row.kind !== task.kind)
            throw new Error("Saved IIS receipt differs from the expected request URL or kind");
          responses++;
          bytes += row.bytes;

          return parse(row);
        },
        catch: (cause) =>
          new InvalidUrgiisCensus({
            reason: cause instanceof CappedUrgiisModel ? "capped-model" : "invalid",
            url,
            message: cause instanceof Error ? cause.message : "Cannot read saved IIS response",
          }),
      });
    };

    const owner = () => read({ kind: "owner" }, () => undefined);
    yield* owner();
    const opening = yield* read({ kind: "makes" }, evidenceControls);
    const arrivals = yield* read({ kind: "arrivals" }, evidenceRecords);
    const menus: { make: UrgiisControl; models: readonly UrgiisControl[] }[] = [];

    for (const make of opening) {
      const models = yield* read({ kind: "menu", make }, evidenceControls);
      menus.push({ make, models });
    }

    const pages: UrgiisModelPage[] = [];
    const rowCounts = new Map<string, number>();
    let enumerationSize = 0;
    const openingCoverage = { advertised: 0, unreachable: 0 };

    for (const { make, models } of menus) {
      for (const model of models) {
        const records = yield* read({ kind: "model", model }, (receipt) => {
          const rows = evidenceRecords(receipt);
          checkUrgiisModel(model, rows.length);

          return rows;
        });

        pages.push({ make, model, records });
        rowCounts.set(model.path, records.length);
        enumerationSize += records.length;
        countCoverage(openingCoverage, model, records.length);
      }
    }

    const fail = (message: string) =>
      new InvalidUrgiisCensus({
        reason: "invalid",
        url: new URL(tenant.makesPath, tenant.origin).href,
        message,
      });

    const checkCoverage = (coverage: Coverage) =>
      coverage.unreachable * 100 > coverage.advertised
        ? Effect.fail(
            fail(
              `${coverage.unreachable}/${coverage.advertised} advertised donors are platform-unreachable; maximum is 1%`,
            ),
          )
        : Effect.void;

    yield* checkCoverage(openingCoverage);
    const limit = Math.max(3, Math.floor(enumerationSize * 0.01));
    yield* owner();

    const makeDrift = yield* read({ kind: "makes" }, (receipt) =>
      closingDrift(opening, evidenceControls(receipt)),
    );

    if (makeDrift > limit)
      return yield* fail(`Make badges changed by ${makeDrift}, above the limit ${limit}`);
    let modelDrift = 0;
    const closingCoverage = { advertised: 0, unreachable: 0 };

    for (const { make, models } of menus) {
      yield* read({ kind: "menu", make }, (receipt) => {
        const closing = evidenceControls(receipt);
        modelDrift += closingDrift(models, closing);

        if (modelDrift > limit)
          throw new Error(`Model badges changed by ${modelDrift}, above the limit ${limit}`);

        for (const [i, control] of closing.entries()) {
          const initial = models[i];
          const rows = rowCounts.get(control.path);

          if (!initial || rows === undefined)
            throw new Error("Missing opening evidence for " + control.path);
          checkUrgiisModel(control, rows);
          const growth = control.count - initial.count;

          if (growth > 0 && (control.count >= 500 || rows + growth >= 500))
            throw new Error(
              "Growing model may cross the native 500-card boundary at " + control.path,
            );

          countCoverage(closingCoverage, control, rows);
        }
      });
    }

    yield* checkCoverage(closingCoverage);

    const trailing = yield* Effect.tryPromise({
      try: () => next(),
      catch: (cause) =>
        fail(
          cause instanceof Error ? cause.message : "Failed to finish reading the saved IIS census",
        ),
    });

    if (trailing !== undefined)
      return yield* fail("Unexpected saved IIS response after the closing directories");

    return {
      pages,
      arrivals,
      makes: opening.length,
      responses,
      bytes,
      badgeDrift: { makes: makeDrift, models: modelDrift },
      platformUnreachable: closingCoverage.unreachable,
      advertised: closingCoverage.advertised,
    };
  });
}
