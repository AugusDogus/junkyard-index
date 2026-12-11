import { Context, Effect, Schema } from "effect";
import { PRATT_ARRIVALS, PRATT_MAKES, PRATT_ORIGIN } from "./html.ts";
import {
  parsePrattArrivals,
  parsePrattDirectory,
  parsePrattModel,
  parsePrattOwner,
  type PrattPage,
} from "./parser.ts";
import { PrattError, PrattResult } from "./result.ts";
import { prattModelRequestPath } from "./route.ts";
import {
  prattModels,
  prattSnapshot,
  validatePrattSnapshot,
  type PrattModelMenu,
} from "./snapshot.ts";
import { PRATT_CONTRACT, PRATT_YARD } from "./yard.ts";

export const PRATT_MAX_DOCUMENTS = 1_024;
export const PRATT_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const PRATT_MAX_BYTES = 128 * 1024 * 1024;

export class PrattDocuments extends Context.Service<
  PrattDocuments,
  { read: (url: string, ordinal: number) => Effect.Effect<string, PrattError> }
>()("@junkyard-index/PrattDocuments") {}

export { PrattError };

const unwrap = <A>(result: PrattResult<A>) =>
  result.ok ? Effect.succeed(result.value) : Effect.fail(result.error);

export function runPrattCensus(previousAcceptedCount: number | null) {
  return Effect.gen(function* () {
    const previous = yield* Schema.decodeUnknownEffect(Schema.NullOr(Schema.Natural))(
      previousAcceptedCount,
    );

    const documents = yield* PrattDocuments;
    const reads = new Set<string>();
    let bytes = 0;

    const read = Effect.fnUntraced(function* (url: string) {
      if (
        reads.has(url) ||
        reads.size >= PRATT_MAX_DOCUMENTS ||
        bytes > PRATT_MAX_BYTES - PRATT_MAX_BODY_BYTES
      )
        return yield* PrattResult.error(
          "native source graph",
          "Repeated response or source receipt budget exhausted.",
        );

      const raw = yield* documents.read(url, reads.size);
      const size = Buffer.byteLength(raw);

      if (!size || size > PRATT_MAX_BODY_BYTES)
        return yield* PrattResult.error("native response", "Empty or oversized retained HTML.");

      reads.add(url);
      bytes += size;

      return raw;
    });

    yield* unwrap(parsePrattOwner(yield* read(PRATT_ORIGIN + "/"), PRATT_YARD));
    const arrivals = yield* unwrap(parsePrattArrivals(yield* read(PRATT_ARRIVALS)));
    const makes = yield* unwrap(parsePrattDirectory(yield* read(PRATT_MAKES), { kind: "makes" }));
    const menus: PrattModelMenu[] = [];

    for (const make of makes) {
      const models = yield* unwrap(
        parsePrattDirectory(yield* read(PRATT_ORIGIN + make.path), { kind: "models", make }),
      );

      if (make.count && !models.length)
        return yield* PrattResult.error("advertised make", make.path + " is badged but empty.");

      menus.push({ make, models });
    }

    const pages: PrattPage[] = [];

    for (const scope of prattModels(menus)) {
      const path = prattModelRequestPath(scope.model.path);
      const page = yield* unwrap(parsePrattModel(yield* read(PRATT_ORIGIN + path), scope));

      if (page.nativeEmpty && scope.model.count)
        return yield* PrattResult.error("advertised model", path + " is badged but empty.");

      pages.push(page);
    }

    const snapshot = yield* unwrap(
      PrattResult.boundary("source census", () =>
        prattSnapshot(pages, arrivals, menus, PRATT_CONTRACT),
      ),
    );

    yield* unwrap(validatePrattSnapshot(snapshot, PRATT_CONTRACT, previous));

    return {
      yards: [PRATT_YARD],
      vehicles: snapshot.vehicles,
      observedVins: snapshot.observedVins,
      accounting: snapshot.accounting,
      evidence: {
        requests: reads.size,
        bytes,
        makes: makes.length,
        models: pages.length,
        arrivals: arrivals.records.length,
      },
    };
  });
}
