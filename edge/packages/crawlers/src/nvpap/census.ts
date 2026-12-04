import { Effect, Schema } from "effect";
import { inventoryVin } from "../inventory-vin.ts";
import { nvpapRecordKey, parseNvpapPage } from "./page.ts";
import { transformNvpapRecord, type NvpapVehicle } from "./vehicle.ts";
import { NVPAP_ORIGIN, NVPAP_YARDS, verifyNvpapContact, type NvpapYardCode } from "./yard.ts";

export class InvalidNvpapCensus extends Schema.TaggedError<InvalidNvpapCensus>()(
  "InvalidNvpapCensus",
  { message: Schema.String },
) {}

export type NvpapRequest =
  | { method: "GET"; target: string }
  | { method: "POST"; target: string; body: string; yard: NvpapYardCode };

function checked<A>(operation: string, parse: () => A) {
  return Effect.try({
    try: parse,
    catch: (cause) =>
      new InvalidNvpapCensus({
        message:
          cause instanceof Error && cause.message.startsWith("Nevada ")
            ? cause.message
            : "Nevada " + operation + " has invalid or incomplete source evidence.",
      }),
  });
}

function text(bytes: Uint8Array, maxChars: number) {
  if (!bytes.length || bytes.length > maxChars * 4 + 3)
    throw Error("Nevada response exceeds its size bound.");

  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** Read one ordinary two-yard census. The caller supplies retained bytes or a
 * durably admitted transport. A failed read ends the census at that request. */
export function readNvpapCensus<E, R>(
  read: (request: NvpapRequest) => Effect.Effect<Uint8Array, E, R>,
) {
  return Effect.gen(function* () {
    const vehicles: NvpapVehicle[] = [];
    const observedVins = new Set<string>();
    const yards = [];

    let pages = 0,
      duplicateVehicles = 0;

    // The ordinary connector resets its emission deduplication on every 16-page checkpoint.
    const seenInChunk = new Set<string>();

    for (const yard of NVPAP_YARDS) {
      const pending = new Set<string>();

      let processed = 0,
        rejected = 0,
        emitted = 0;

      for (let offset = 0; offset < 216; offset++) {
        if (pages % 16 === 0) {
          seenInChunk.clear();
          const contact = yield* read({ method: "GET", target: NVPAP_ORIGIN + "/contact.html" });
          yield* checked("contact directory", () => verifyNvpapContact(text(contact, 500_000)));
        }

        const year = offset === 0 ? 0 : 1886 + offset - 1;
        const target = NVPAP_ORIGIN + "/wp-json/pt1/v1/vehicle-stock";

        const body = new URLSearchParams({
          makes: "0",
          models: "0",
          years: String(year),
          beginDate: "",
          store: yard.code,
        }).toString();

        const bytes = yield* read({ method: "POST", target, body, yard: yard.code });

        const page = yield* checked("yard " + yard.code + " year " + year, () =>
          parseNvpapPage(text(bytes, 2_000_000), yard.code, year),
        );

        pages++;

        const keys = [
          ...page.records.map(nvpapRecordKey),
          ...page.contradictions.map((row) => row.key),
        ];

        if (offset === 0) {
          if (!keys.length)
            return yield* new InvalidNvpapCensus({
              message: "Nevada yard " + yard.code + " has no broad donor controls.",
            });

          for (const key of keys) pending.add(key);
          continue;
        }

        if (keys.length >= 200)
          return yield* new InvalidNvpapCensus({
            message: "Nevada yard " + yard.code + " reached the native cap for year " + year + ".",
          });
        processed += keys.length;

        for (const key of keys) pending.delete(key);

        for (const row of page.contradictions) {
          rejected++;
          const vin = row.vin && inventoryVin(row.vin, String(row.year));

          if (vin) observedVins.add(vin);
        }

        for (const row of page.records) {
          const result = transformNvpapRecord(row, yard);

          if (result.status === "incomplete") {
            rejected++;

            if (result.vin) observedVins.add(result.vin);
          } else {
            emitted++;

            if (seenInChunk.has(result.vehicle.vin)) duplicateVehicles++;
            else {
              seenInChunk.add(result.vehicle.vin);
              vehicles.push(result.vehicle);
            }
          }
        }
      }

      if (pending.size || !emitted || rejected / processed > 0.1)
        return yield* new InvalidNvpapCensus({
          message:
            "Nevada yard " +
            yard.code +
            " failed completion with " +
            pending.size +
            " missing controls and " +
            rejected +
            " rejects out of " +
            processed +
            " records.",
        });
      yards.push({ code: yard.code, processed, rejected, emitted });
    }

    return { yards, pages, vehicles, observedVins: [...observedVins], duplicateVehicles };
  });
}
