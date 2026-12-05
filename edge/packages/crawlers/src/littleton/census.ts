import { Effect, Schema, Stream } from "effect";
import { readContext, type LittletonContextDocuments } from "./context.ts";
import { readSearch } from "./search.ts";
import { littletonPairKey } from "./table.ts";
import { littletonRecordIdentity, transformLittletonRecord } from "./vehicle.ts";
import { LITTLETON_YARD } from "./yard.ts";

/** Each winning chunk opens against the four current controls. Only the last chunk closes. */
export type LittletonDocument =
  | { readonly kind: "opening" | "closing"; readonly controls: LittletonContextDocuments }
  | { readonly kind: "search"; readonly body: string };

export class InvalidLittletonCensus extends Schema.TaggedError<InvalidLittletonCensus>()(
  "InvalidLittletonCensus",
  { message: Schema.String },
) {}

type Vehicle = Extract<
  ReturnType<typeof transformLittletonRecord>,
  { status: "available" }
>["vehicle"];

type Context = ReturnType<typeof readContext>;

function directory(context: Context) {
  const stocks = new Map(context.rows.map((row) => [row.stock, row]));
  const required = new Map<string, string[]>();

  for (const row of context.rows) {
    const key = littletonPairKey(row);
    const group = required.get(key);

    if (group) group.push(row.stock);
    else required.set(key, [row.stock]);
  }

  return { context, stocks, required };
}

function checked<A>(read: () => A) {
  return Effect.try({
    try: read,
    catch: (cause) =>
      new InvalidLittletonCensus({
        message: Schema.isSchemaError(cause)
          ? "Littleton response does not match the expected document schema"
          : cause instanceof Error
            ? cause.message
            : "Unreadable Littleton census archive",
      }),
  });
}

/** Consume response bodies in source order so an archive reader can release each one after verification. */
export function replayLittletonCensus<E, R>(documents: Stream.Stream<LittletonDocument, E, R>) {
  return Effect.gen(function* () {
    const vehicles: Vehicle[] = [];
    const observedVins: string[] = [];
    const identities = new Map<string, string>();
    const vins = new Set<string>();
    let source: ReturnType<typeof directory> | undefined;
    let next = 0;
    let chunkQueries = 0;
    let closed = false;
    let rejected = 0;
    let repeats = 0;

    yield* Stream.runForEach(documents, (document) =>
      checked(() => {
        if (closed) throw new Error("Littleton archive continues after closing");

        if (document.kind !== "search") {
          const current = readContext(document.controls);

          if (source && (chunkQueries === 0 || source.context.identity !== current.identity))
            throw new Error("Littleton context changed or previous chunk contained no search");

          if (document.kind === "closing") {
            if (!source || next !== source.context.pairs.length)
              throw new Error("Littleton closed before the final official search");
            closed = true;
          } else {
            if (source && next === source.context.pairs.length)
              throw new Error("Littleton final query must close in the same chunk");
            source ??= directory(current);
            chunkQueries = 0;
          }

          return;
        }

        const pair = source?.context.pairs[next];

        if (!source || !pair || ++chunkQueries > 32)
          throw new Error(
            "Littleton search lacks an opening, exceeds the directory, or exceeds the 32-query chunk limit",
          );
        const records = readSearch(document.body, pair);
        const returned = new Set(records.map((record) => record.stock));
        const required = source.required.get(littletonPairKey(pair));

        if (!required || required.some((stock) => !returned.has(stock)))
          throw new Error("Littleton exact search omitted one of its own official stocks");

        for (const record of records) {
          const row = source.stocks.get(record.stock);
          const native = littletonRecordIdentity(record);

          if (
            !row ||
            row.year !== record.year ||
            (row.row && native.row && row.row !== native.row) ||
            (row.date && native.date && row.date !== native.date)
          )
            throw new Error(
              "Littleton native stock, year, position or set date differs from the official table",
            );
          const identity = JSON.stringify(native);
          const prior = identities.get(record.stock);

          if (prior !== undefined) {
            if (identity !== prior)
              throw new Error("Littleton repeated stock changed between searches");
            repeats++;
            continue;
          }

          identities.set(record.stock, identity);
          const result = transformLittletonRecord(native);
          const vin = result.status === "available" ? result.vehicle.vin : result.vin;

          if (vin && vins.has(vin))
            throw new Error("Littleton distinct stocks claim the same VIN or serial");

          if (vin) vins.add(vin);

          if (result.status === "available") vehicles.push(result.vehicle);
          else {
            rejected++;

            if (vin) observedVins.push(vin);
          }
        }

        next++;
      }),
    );

    return yield* checked(() => {
      if (!closed || !source || identities.size !== source.stocks.size)
        throw new Error("Littleton archive lacks its complete stock union or closing context");

      if (vehicles.length < 359 || rejected / identities.size > 0.1)
        throw new Error(
          "Littleton accepted census misses the 359-vehicle floor or exceeds 10% rejected",
        );

      return {
        yard: LITTLETON_YARD,
        vehicles,
        observedVins,
        queries: next,
        accounting: {
          recordsProcessed: identities.size + repeats,
          recordsRejected: rejected,
          recordsExcluded: repeats,
          duplicateVehicles: 0,
        },
      };
    });
  });
}
