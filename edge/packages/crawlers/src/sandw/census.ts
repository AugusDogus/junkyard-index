import { Effect, Schema } from "effect";
import { parseSandwOwner, parseSandwScope } from "./pages.ts";
import { parseSandwInventory, requiredRows } from "./report.ts";
import { optionalKeys, sandwSnapshot, validateSandwSnapshot } from "./snapshot.ts";
import { SANDW_CENSUS_REQUESTS, SANDW_YARD } from "./yard.ts";

export class SandwError extends Schema.TaggedError<SandwError>()("SandwError", {
  operation: Schema.String,
  message: Schema.String,
}) {}

function checked<A>(operation: string, f: () => A) {
  return Effect.try({
    try: f,
    catch: (cause) =>
      new SandwError({
        operation,
        message:
          cause instanceof Schema.SchemaError
            ? "Invalid S&W report fields."
            : cause instanceof Error
              ? cause.message
              : "Invalid S&W census evidence.",
      }),
  });
}

// The archive reader and the budgeted transport use an ordinal because URL alone
// cannot distinguish the opening and closing copies of the same response.
export function runSandwCensus<E, R>(
  previous: number | null,
  read: (url: string, ordinal: number) => Effect.Effect<Uint8Array, E, R>,
) {
  return Effect.gen(function* () {
    if (previous !== null && (!Number.isSafeInteger(previous) || previous < 0))
      return yield* new SandwError({
        operation: "previous inventory",
        message: "Expected a nonnegative previous inventory count.",
      });

    const text = Effect.fnUntraced(function* (ordinal: 0 | 1 | 2 | 3 | 4) {
      const bytes = yield* read(SANDW_CENSUS_REQUESTS[ordinal], ordinal);

      return yield* checked("response " + ordinal, () => {
        if (!bytes.length || bytes.length > 2 * 1024 * 1024)
          throw new Error("S&W response is empty or exceeds 2 MiB.");

        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      });
    });

    const owner = yield* text(0);
    yield* checked("opening owner", () => parseSandwOwner(owner));
    const scope = yield* text(1);
    yield* checked("inventory scope", () => parseSandwScope(scope));
    const raw = yield* text(2);
    const opening = yield* checked("opening report", () => parseSandwInventory(raw));
    const last = yield* text(3);

    const closing = yield* checked("closing report", () => {
      const report = parseSandwInventory(last);

      const before = requiredRows(opening),
        after = requiredRows(report);

      if (
        opening.status !== report.status ||
        opening.lastSyncedAt !== report.lastSyncedAt ||
        before.length !== after.length ||
        before.some((row, i) => row !== after[i])
      )
        throw new Error("S&W closing report changed its version, identities or multiplicities.");

      return report;
    });

    const closingOwner = yield* text(4);
    yield* checked("closing owner", () => parseSandwOwner(closingOwner));

    return yield* checked("closed inventory", () => {
      const result = sandwSnapshot(opening),
        end = sandwSnapshot(closing);

      validateSandwSnapshot(result, previous);
      validateSandwSnapshot(end, previous);
      const closed = new Map(end.vehicles.map((v) => [v.vin, v]));

      for (const v of result.vehicles) {
        const other = closed.get(v.vin);

        if (!other) throw new Error("S&W closing inventory lost an accepted VIN.");

        for (const k of optionalKeys) if (v[k] !== other[k]) v[k] = null;
      }

      return {
        ...result,
        yard: SANDW_YARD,
        status: opening.status,
        lastSyncedAt: opening.lastSyncedAt,
      };
    });
  });
}
