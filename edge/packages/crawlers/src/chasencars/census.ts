import { Context, Effect, Schema } from "effect";
import {
  CHASENCARS_OWNER,
  CHASENCARS_YARD_URL,
  CHASENCARS_CATALOG,
  CHASENCARS_YARD,
} from "./yard.ts";
import { readChaseCatalog, readChaseOwner, readChaseYard } from "./documents.ts";
import { chaseSnapshot } from "./snapshot.ts";

export class ChaseReceiptUnavailable extends Schema.TaggedError<ChaseReceiptUnavailable>()(
  "ChaseReceiptUnavailable",
  { ordinal: Schema.Int, url: Schema.String, message: Schema.String },
) {}

export class RejectedChaseCensus extends Schema.TaggedError<RejectedChaseCensus>()(
  "RejectedChaseCensus",
  { message: Schema.String },
) {}

export class ChaseDocuments extends Context.Service<
  ChaseDocuments,
  {
    read: (ordinal: number, url: string) => Effect.Effect<string, ChaseReceiptUnavailable>;
  }
>()("@junkyard-index/ChaseDocuments") {}

export function runChaseCensus(previousAcceptedCount: number | null) {
  return Effect.gen(function* () {
    const previous = yield* Schema.decodeUnknownEffect(
      Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    )(previousAcceptedCount);

    const reader = yield* ChaseDocuments;

    yield* readChaseOwner(yield* reader.read(0, CHASENCARS_OWNER));
    yield* readChaseYard(yield* reader.read(1, CHASENCARS_YARD_URL));
    const opening = yield* readChaseCatalog(yield* reader.read(2, CHASENCARS_CATALOG));
    const closing = yield* readChaseCatalog(yield* reader.read(3, CHASENCARS_CATALOG));

    if (JSON.stringify(opening) !== JSON.stringify(closing))
      return yield* new RejectedChaseCensus({
        message:
          "Tulsa inventory changed between opening and closing. Replay a new complete census.",
      });
    yield* readChaseYard(yield* reader.read(4, CHASENCARS_YARD_URL));
    yield* readChaseOwner(yield* reader.read(5, CHASENCARS_OWNER));

    const snapshot = chaseSnapshot(opening, previous);

    if (snapshot.errors.length)
      return yield* new RejectedChaseCensus({ message: snapshot.errors.join(". ") });

    return {
      vehicles: snapshot.vehicles,
      rejections: snapshot.rejected,
      observedVins: snapshot.observedVins,
      accounting: snapshot.accounting,
      yards: [CHASENCARS_YARD],
    };
  }).pipe(
    Effect.timeoutOrElse({
      duration: "3 minutes",
      orElse: () =>
        Effect.fail(
          new RejectedChaseCensus({
            message:
              "Tulsa census exceeded its three-minute deadline. Retain the last accepted inventory.",
          }),
        ),
    }),
  );
}
