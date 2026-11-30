import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { parseHollanderRoster, type HollanderPage, HollanderRow } from "./roster.ts";
import { hollanderDestination, type HollanderYard } from "./yards.ts";

export class InvalidHollanderCensus extends Schema.TaggedError<InvalidHollanderCensus>()(
  "InvalidHollanderCensus",
  {
    kind: Schema.Literals(["capture", "admission", "all-drift"]),
    message: Schema.String,
  },
) {}

const isPage = Schema.is(
  Schema.Struct({
    yard: Schema.String,
    total: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 25_000 })),
    rows: Schema.Array(HollanderRow).check(Schema.isMinLength(1), Schema.isMaxLength(25_000)),
  }),
);

export function validateHollanderPage(yard: HollanderYard, page: HollanderPage) {
  if (
    !isPage(page) ||
    page.yard !== yard.code ||
    !Number.isSafeInteger(page.total) ||
    page.total < 1 ||
    page.total > 25_000 ||
    page.rows.length !== page.total
  )
    throw new Error("Incomplete or mismatched Hollander opening/closing roster for " + yard.code);
  const seen = new Set<string>();

  for (const row of page.rows) {
    if (!hollanderDestination(row.url, yard) || seen.has(row.url))
      throw new Error("Hollander Stores repeated or foreign destination within " + yard.code);
    seen.add(row.url);
  }
}

// Fingerprint the ordering and the full native rows without retaining one
// source-wide row array. An opening receipt cannot change between passes.
export function hollanderPageFingerprint(page: HollanderPage) {
  const hash = createHash("sha256");
  hash.update(JSON.stringify([page.yard, page.total]));
  let bytes = Buffer.byteLength(JSON.stringify({ yard: page.yard, total: page.total, rows: [] }));

  for (const [index, row] of page.rows.entries()) {
    const native = JSON.stringify(row);
    hash.update("\n");
    hash.update(native);
    bytes += Buffer.byteLength(native) + Number(index > 0);
  }

  return { digest: hash.digest("hex"), bytes };
}

export function collectHollanderPage(
  yard: HollanderYard,
  readNativePage: (page: number) => Promise<string>,
) {
  return Effect.gen(function* () {
    const rows: HollanderRow[] = [];
    const seen = new Set<string>();
    let expected: number | undefined;

    for (let number = 1; ; number++) {
      const raw = yield* Effect.tryPromise({
        try: () => readNativePage(number),
        catch: (cause) =>
          new InvalidHollanderCensus({
            kind: "capture",
            message:
              cause instanceof Error ? cause.message : "Failed to read Hollander native page",
          }),
      });

      const slice = yield* parseHollanderRoster(yard, raw, number);

      if (slice.yard !== yard.code || (expected !== undefined && slice.total !== expected))
        return yield* new InvalidHollanderCensus({
          kind: "capture",
          message: "Hollander Stores published total or supplier changed between list pages",
        });
      expected = slice.total;

      for (const row of slice.rows) {
        if (seen.has(row.url))
          return yield* new InvalidHollanderCensus({
            kind: "capture",
            message: "Hollander Stores repeated a destination between list pages",
          });
        seen.add(row.url);
        rows.push(row);
      }

      if (slice.nextPage === null) {
        if (rows.length !== expected)
          return yield* new InvalidHollanderCensus({
            kind: "capture",
            message: "Incomplete Hollander page sequence for " + yard.code,
          });

        return { yard: yard.code, total: expected, rows } satisfies HollanderPage;
      }

      if (slice.nextPage !== number + 1 || rows.length !== number * 20 || rows.length >= expected)
        return yield* new InvalidHollanderCensus({
          kind: "capture",
          message: "Hollander inventory continuation does not match the published row total",
        });
    }
  });
}
