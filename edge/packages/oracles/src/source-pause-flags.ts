import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";
import { CaptureFailed } from "./private-capture.ts";

const prefix = "ingestion-source-";
const Variant = Schema.Struct({ type: Schema.Literal("variant"), variantId: Schema.String });

const NoTargets = Schema.Record(Schema.String, Schema.Unknown).check(
  Schema.makeFilter((targets) => Object.keys(targets).length === 0),
);

const StaticFlag = Schema.Struct({
  slug: Schema.String,
  kind: Schema.Literal("boolean"),
  state: Schema.Literal("active"),
  variants: Schema.Array(Schema.Struct({ id: Schema.String, value: Schema.Boolean })),
  environments: Schema.Struct({
    production: Schema.Struct({
      active: Schema.Boolean,
      reuse: Schema.Struct({ active: Schema.Literal(false) }),
      rules: Schema.Tuple([]),
      targets: Schema.optionalKey(NoTargets),
      fallthrough: Variant,
      pausedOutcome: Variant,
    }),
  }),
});

export const FlagPage = Schema.Struct({
  data: Schema.Array(
    Schema.StructWithRest(Schema.Struct({ slug: Schema.String }), [
      Schema.Record(Schema.String, Schema.Unknown),
    ]),
  ),
  pagination: Schema.Struct({ next: Schema.NullOr(Schema.NonEmptyString) }),
});

// A conditional flag cannot establish the single production value required by crawl admission.
export const readPausedFlags = (flags: typeof FlagPage.Type.data) =>
  Effect.gen(function* () {
    const sources = new Set<IngestionSource>();
    const paused: IngestionSource[] = [];

    for (const value of flags) {
      if (!value.slug.startsWith(prefix)) continue;

      const invalid = () =>
        new CaptureFailed({
          message: `Vercel flag ${value.slug} has unknown production behavior. Check its production configuration before retrying.`,
        });

      const flag = yield* Schema.decodeUnknownEffect(StaticFlag)(value).pipe(
        Effect.mapError(invalid),
      );

      const source = yield* Schema.decodeUnknownEffect(IngestionSource)(
        flag.slug.slice(prefix.length),
      ).pipe(Effect.mapError(invalid));

      const production = flag.environments.production;
      const outcome = production.active ? production.fallthrough : production.pausedOutcome;
      const matches = flag.variants.filter((variant) => variant.id === outcome.variantId);
      const [match] = matches;

      if (sources.has(source) || matches.length !== 1 || !match) return yield* invalid();
      sources.add(source);

      if (!match.value) paused.push(source);
    }

    return paused;
  });
