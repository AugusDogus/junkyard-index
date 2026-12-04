import { Effect, Schema } from "effect";
import { inventoryVin } from "../inventory-vin.ts";
import { check, get, InvalidPublicVinplusCensus, post, type ReadControl } from "./controls.ts";
import {
  parsePipesConfig,
  parsePipesDirections,
  parsePipesInventory,
  parsePipesOwner,
  parsePipesSearch,
  pipesPairs,
  pipesQuery,
  pipesRecordHash,
  PIPES_MAX_STOCKS,
  type PipesPair,
  type PipesRecord,
} from "./pipes-parser.ts";
import { classifyPipesInventory } from "./pipes-snapshot.ts";
import {
  PIPES_CONFIG_URL,
  PIPES_DIRECTIONS_URL,
  PIPES_INVENTORY_URL,
  PIPES_ORIGIN,
  PIPES_SEARCH_URL,
  PIPES_YARD,
} from "./pipes-yard.ts";

const native = (make: string) =>
  post(
    PIPES_INVENTORY_URL,
    new URLSearchParams({ VehicleMake: make, VehicleModel: "" }).toString(),
  );

function context<E, R>(read: ReadControl<E, R>) {
  return Effect.gen(function* () {
    const ownerBody = yield* read(get(PIPES_ORIGIN + "/"));
    const owner = yield* check(() => parsePipesOwner(ownerBody));
    const inventory = yield* read(native(""));
    const menu = yield* check(() => parsePipesInventory(inventory, null));
    const directionsBody = yield* read(get(PIPES_DIRECTIONS_URL));
    const directions = yield* check(() => parsePipesDirections(directionsBody));
    const configBody = yield* read(get(PIPES_CONFIG_URL));
    const config = yield* check(() => parsePipesConfig(configBody));

    return { owner, menu, directions, config };
  });
}

function query<E, R>(read: ReadControl<E, R>, pair: PipesPair) {
  return Effect.gen(function* () {
    const raw = yield* read(post(PIPES_SEARCH_URL, JSON.stringify(pipesQuery(pair))));

    return yield* check(() => parsePipesSearch(raw, pair));
  });
}

function same(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export class PipesInventoryLag extends Schema.TaggedError<PipesInventoryLag>()(
  "PipesInventoryLag",
  {
    processed: Schema.Natural,
    rejected: Schema.Natural,
    nativeOnly: Schema.Natural,
    apiOnly: Schema.Natural,
    invalid: Schema.Natural,
  },
) {
  override get message() {
    return `Pipes rejected ${this.rejected} of ${this.processed} stocks. The two inventories disagree on ${this.nativeOnly + this.apiOnly} stocks.`;
  }
}

export function readPipesCensus<E, R>(read: ReadControl<E, R>) {
  return Effect.gen(function* () {
    const opening = yield* context(read);
    const { makes } = opening.menu;
    const pages = [];

    for (const make of makes) {
      const raw = yield* read(native(make));
      const page = yield* check(() => parsePipesInventory(raw, make));

      if (!same(page.makes, makes))
        return yield* new InvalidPublicVinplusCensus({
          message: "Pipes opening native make directory changed.",
        });
      pages.push({ make, rows: page.rows });
    }

    const rows = pages.flatMap(({ rows }) => rows);
    const pairs = yield* check(() => pipesPairs(rows));
    const byStock = new Map(rows.flatMap((row) => (row.stock ? [[row.stock, row] as const] : [])));
    const records = new Map<string, PipesRecord>();
    const vinStocks = new Map<string, string>();
    const selectors = new Map<PipesPair, string[]>();

    if (byStock.size !== rows.filter(({ stock }) => stock !== null).length)
      return yield* new InvalidPublicVinplusCensus({
        message: "Pipes native stock repeats across make pages.",
      });

    for (const pair of pairs) {
      const response = yield* query(read, pair);
      selectors.set(pair, response.map(pipesRecordHash));

      for (const record of response) {
        const prior = records.get(record.stock);
        const original = byStock.get(record.stock);

        const vin = Schema.is(Schema.String)(record.vin)
          ? inventoryVin(record.vin, String(original ? (original.year ?? "") : record.year))
          : null;

        const previousStock = vin ? vinStocks.get(vin) : undefined;

        if (
          (prior && pipesRecordHash(prior) !== pipesRecordHash(record)) ||
          (previousStock && previousStock !== record.stock)
        )
          return yield* new InvalidPublicVinplusCensus({
            message: "Pipes stock or VIN identity changed across selectors.",
          });

        if (!prior) records.set(record.stock, record);

        if (vin) vinStocks.set(vin, record.stock);
      }
    }

    if (
      rows.length + [...records.keys()].filter((stock) => !byStock.has(stock)).length >
      PIPES_MAX_STOCKS
    )
      return yield* new InvalidPublicVinplusCensus({
        message: "Pipes census exceeds the bounded stock union.",
      });

    for (const { make, rows } of pages) {
      const raw = yield* read(native(make));
      const closing = yield* check(() => parsePipesInventory(raw, make));

      if (!same(closing.makes, makes) || JSON.stringify(closing.rows) !== JSON.stringify(rows))
        return yield* new InvalidPublicVinplusCensus({
          message: "Pipes closing native rows or make directory changed.",
        });
    }

    for (const pair of [pairs[0], pairs.at(-1)]) {
      if (!pair)
        return yield* new InvalidPublicVinplusCensus({
          message: "Pipes has no native selectors to close.",
        });
      const response = yield* query(read, pair);

      if (!same(selectors.get(pair) ?? [], response.map(pipesRecordHash)))
        return yield* new InvalidPublicVinplusCensus({
          message: "Pipes closing VinPlus selectors changed their records.",
        });
    }

    const closing = yield* context(read);

    if (JSON.stringify(closing) !== JSON.stringify(opening))
      return yield* new InvalidPublicVinplusCensus({
        message: "Pipes closing owner, menu or VinPlus location changed.",
      });
    const result = yield* check(() => classifyPipesInventory(rows, records));

    if (!result.vehicles.length || result.invalid / result.processed > 0.1)
      return yield* new InvalidPublicVinplusCensus({
        message: "Pipes census failed its complete inventory quality limit.",
      });

    if (result.rejected / result.processed > 0.1)
      return yield* new PipesInventoryLag({
        processed: result.processed,
        rejected: result.rejected,
        nativeOnly: result.nativeOnly,
        apiOnly: result.quarantined,
        invalid: result.invalid,
      });

    return {
      yards: [PIPES_YARD],
      vehicles: result.vehicles,
      observedVins: result.observedVins,
      presence: result.observedVins.map((vin) => ({ vin, locationCode: PIPES_YARD.code })),
      accounting: {
        accepted: result.vehicles.length,
        processed: result.processed,
        rejected: result.rejected,
        duplicates: 0,
      },
    };
  });
}
