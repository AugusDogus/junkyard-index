import { Schema } from "effect";
import { NorthwestPage, northwestHash, type NorthwestControl } from "./documents.ts";
import { NORTHWEST_ORIGIN, northwestBrowsePath } from "./url.ts";
import { NORTHWEST_YARD } from "./yard.ts";

export const NORTHWEST_MAX_CURSOR_BYTES = 16 * 1024 * 1024;
export const NORTHWEST_DAY_MS = 86_400_000;
const natural = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const nullable = Schema.NullOr(natural);

export const NORTHWEST_CENSUS_CONTRACT = northwestHash({
  version: 1,
  yard: NORTHWEST_YARD,
  contract:
    "AK01/legacy-model-graph/all-identity-conflicts-quarantined/one-percent-unrecovered/incremental-model-census-v3",
});

const Model = Schema.Struct({
  key: Schema.NonEmptyString.check(Schema.isMaxLength(2000)),
  count: natural,
  readDay: natural,
  expected: natural,
  lowSince: nullable,
  lowCount: nullable,
  lowRise: nullable,
  ceiling: Schema.NullOr(natural.check(Schema.isGreaterThan(0))),
  ceilingSince: nullable,
  recheck: Schema.Boolean,
  surplusConfirmed: Schema.Boolean,
  confirmed: Schema.Boolean,
  page: NorthwestPage,
});

const TerminalCursor = Schema.Struct({
  source: Schema.Literal("northwest"),
  version: Schema.Literal(1),
  phase: Schema.Literal("complete"),
  census: Schema.Struct({
    contract: Schema.Literal(NORTHWEST_CENSUS_CONTRACT),
    day: natural,
    models: Schema.Array(Model).check(Schema.isBetweenLength(1, 1024)),
  }),
});

export const northwestModelKey = (
  make: Pick<NorthwestControl, "path" | "label">,
  model: Pick<NorthwestControl, "path" | "label">,
) => JSON.stringify([make.path, make.label, model.path, model.label]);

const parseModelKey = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.NonEmptyString,
      Schema.NonEmptyString,
      Schema.NonEmptyString,
      Schema.NonEmptyString,
    ]),
  ),
);

export function northwestTerminalCensus(raw: string) {
  const { census } = Schema.decodeUnknownSync(Schema.fromJsonString(TerminalCursor))(raw, {
    onExcessProperty: "error",
  });

  const paths = new Set<string>();

  for (const model of census.models) {
    const [makePath, makeLabel, modelPath, modelLabel] = parseModelKey(model.key);

    if (
      northwestBrowsePath(makePath, 1) !== makePath ||
      northwestBrowsePath(modelPath, 2) !== modelPath ||
      !modelPath.startsWith(makePath.replace(/\/$/, "") + "/") ||
      paths.has(modelPath) ||
      model.readDay !== census.day ||
      model.expected < model.count ||
      (model.lowSince !== null &&
        (model.lowSince > model.readDay || model.expected === model.count)) ||
      (model.lowSince === null) !== (model.lowCount === null) ||
      (model.lowSince === null) !== (model.lowRise === null) ||
      (model.ceiling !== null && model.ceiling <= model.expected - model.count) ||
      (model.ceiling === null) !== (model.ceilingSince === null) ||
      (model.expected === model.count && !model.surplusConfirmed) ||
      model.page.hash !== northwestHash(model.page.records) ||
      model.page.records.some(
        (record, index) =>
          record.context.make.path !== makePath ||
          record.context.make.label !== makeLabel ||
          record.context.model.path !== modelPath ||
          record.context.model.label !== modelLabel ||
          record.occurrenceId !== modelPath + "#" + index ||
          record.sourceUrl !== NORTHWEST_ORIGIN + modelPath,
      )
    )
      throw new Error(
        "Northwest terminal model has invalid claims, fingerprints or census bounds.",
      );

    paths.add(modelPath);
  }

  return census;
}

export type NorthwestTerminalCensus = ReturnType<typeof northwestTerminalCensus>;
