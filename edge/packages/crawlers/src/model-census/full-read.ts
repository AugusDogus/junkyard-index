import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";

export const modelDigest = <A>(value: A) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const count = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const identity = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

export const PriorModelCensus = Schema.Struct({
  day: count,
  models: Schema.Array(
    Schema.Struct({
      key: Schema.NonEmptyString.check(Schema.isMaxLength(2000)),
      count,
      expected: count,
      ceiling: Schema.NullOr(count),
      confirmed: Schema.Boolean,
      surplusConfirmed: Schema.Boolean,
      recheck: Schema.Boolean,
      cards: count,
      identity,
    }),
  ).check(Schema.isMaxLength(1024)),
});

export type PriorModelCensus = typeof PriorModelCensus.Type;

export class InvalidModelCensus extends Schema.TaggedError<InvalidModelCensus>()(
  "InvalidModelCensus",
  { message: Schema.String },
) {}

export type ModelCensusReader = (url: string) => Effect.Effect<string, InvalidModelCensus>;

export const verifyModelDocument = <A>(parse: () => A) =>
  Effect.try({
    try: parse,
    catch: (cause) =>
      new InvalidModelCensus({
        message: cause instanceof Error ? cause.message : "Invalid native model-census document.",
      }),
  });

interface Control {
  path: string;
  label: string;
  count: number;
}

interface ModelPage {
  records: readonly object[];
}

type ModelParser<ControlType extends Control, Page extends ModelPage> = {
  origin: string;
  parseMenu: (raw: string, make: ControlType) => ControlType[];
  parseModel: (raw: string, make: ControlType, model: ControlType) => Page;
};

export const readModelGraph = Effect.fnUntraced(function* <
  ControlType extends Control,
  Page extends ModelPage,
>(parser: ModelParser<ControlType, Page>, makes: readonly ControlType[], read: ModelCensusReader) {
  const menus = [];

  for (const make of makes) {
    const raw = yield* read(parser.origin + make.path);
    const models = yield* verifyModelDocument(() => parser.parseMenu(raw, make));

    menus.push({ make, models });
  }

  const entries = [];

  for (const { make, models } of menus) {
    for (const model of models) {
      const url = parser.origin + model.path;
      const raw = yield* read(url);
      const page = yield* verifyModelDocument(() => parser.parseModel(raw, make, model));
      const key = JSON.stringify([make.path, make.label, model.path, model.label]);

      entries.push({ key, make, model, page, url });
    }
  }

  if (!entries.length || new Set(entries.map(({ url }) => url)).size !== entries.length)
    return yield* new InvalidModelCensus({
      message: "Published model graph is empty or repeats a physical model route.",
    });

  return { menus, entries };
});

type ModelEntry<Page extends ModelPage> = {
  key: string;
  model: Pick<Control, "count">;
  page: Page;
};

/** The full-read specialization of the ordinary shared model census rules. */
export function measureFullModelCensus<Page extends ModelPage>(
  entries: readonly ModelEntry<Page>[],
  prior: PriorModelCensus,
  today: number,
  identity: (page: Page) => string,
  triggers: ReadonlySet<string> = new Set(),
) {
  const previous = new Map(prior.models.map((entry) => [entry.key, entry]));
  const age = today - prior.day;

  if (
    age < 0 ||
    previous.size !== prior.models.length ||
    prior.models.some(({ expected, count }) => expected < count)
  )
    throw Error("Invalid previously accepted model census baseline.");

  let published = 0;
  let badgeCoverage = 0;
  let priorCards = 0;
  let priorCoverage = 0;
  const closing = [];

  for (const [index, entry] of entries.entries()) {
    const { key, page, model } = entry;
    const count = model.count;
    const listed = page.records.length;
    const before = previous.get(key);

    published += count;
    badgeCoverage += Math.min(count, listed);

    if (before && age < 6) {
      const reference = Math.max(0, before.cards + Math.min(0, count - before.count));
      priorCards += reference;
      priorCoverage += Math.min(reference, listed);
    }

    const floor =
      count + Math.max(before ? before.expected - before.count : 0, before?.ceiling ?? 0);

    const daily =
      age <= 1 &&
      before &&
      before.count === count &&
      (before.cards >= before.expected || before.confirmed) &&
      before.surplusConfirmed &&
      !triggers.has(key) &&
      !before.recheck;

    if ((listed !== count || listed < floor) && !(daily && before.identity === identity(page)))
      closing.push(index);
  }

  return { closing, published, badgeCoverage, priorCards, priorCoverage };
}

export function closeFullModelCensus<Page extends ModelPage>(
  entries: readonly ModelEntry<Page>[],
  prior: PriorModelCensus,
  today: number,
  identity: (page: Page) => string,
  badgeFloor = 0.95,
  triggers: ReadonlySet<string> = new Set(),
) {
  const { closing, published, badgeCoverage, priorCards, priorCoverage } = measureFullModelCensus(
    entries,
    prior,
    today,
    identity,
    triggers,
  );

  if (badgeCoverage < Math.ceil(published * badgeFloor))
    throw Error(
      "Native model cards are below the " +
        Math.round(badgeFloor * 100) +
        "% published badge coverage floor.",
    );

  if (priorCoverage < Math.ceil(priorCards * 0.97))
    throw Error("Native model cards are below the 97% prior accepted census floor.");

  return {
    closing,
    fingerprint: modelDigest(
      entries.map(({ key, model, page }) => [key, model.count, modelDigest(page)]),
    ),
  };
}
