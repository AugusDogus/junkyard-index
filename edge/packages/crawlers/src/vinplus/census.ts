import { Context, Effect, Schema } from "effect";
import { VinplusRejected } from "./error.ts";
import { VINPLUS_MINIMUM_INVENTORY, VINPLUS_TENANTS } from "./roster.ts";
import { vinplusSnapshot } from "./snapshot.ts";
import {
  traverseVinplusYard,
  VINPLUS_MAX_YARD_REQUESTS,
  type VinplusControl,
} from "./traversal.ts";

export const VINPLUS_MAX_REQUESTS = 2048;
export const VINPLUS_MAX_DOCUMENT_BYTES = 4 * 1024 * 1024;
const VINPLUS_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export class VinplusReceiptUnavailable extends Schema.TaggedError<VinplusReceiptUnavailable>()(
  "VinplusReceiptUnavailable",
  { yard: Schema.String, ordinal: Schema.Natural, message: Schema.String },
) {}

export class VinplusDocuments extends Context.Service<
  VinplusDocuments,
  {
    read: (
      ordinal: number,
      control: VinplusControl,
    ) => Effect.Effect<string, VinplusReceiptUnavailable>;
  }
>()("@junkyard-index/VinplusDocuments") {}

const rejected = (message: string, retryable = false) =>
  new VinplusRejected({ message, retryable });

const check = <A>(yard: string, operation: () => A) =>
  Effect.try({
    try: operation,
    catch: (cause) =>
      cause instanceof VinplusRejected
        ? cause
        : rejected(`${yard}: ${cause instanceof Error ? cause.message : String(cause)}`),
  });

const validEpoch = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 }),
);

export function runVinplusCensus(startedAt: number, previousAcceptedCount: number | null) {
  return Effect.gen(function* () {
    yield* Schema.decodeUnknownEffect(validEpoch)(startedAt);

    const previous = yield* Schema.decodeUnknownEffect(Schema.NullOr(Schema.Natural))(
      previousAcceptedCount,
    );

    const documents = yield* VinplusDocuments;
    const byVin = new Map<string, string>();
    const observedVins = new Set<string>();
    const rejectedPresence: { vin: string; locationCode: string }[] = [];

    const accounting = {
      recordsProcessed: 0,
      recordsRejected: 0,
      recordsExcluded: 0,
      duplicateVehicles: 0,
    };

    const vehicles: ReturnType<typeof vinplusSnapshot>["vehicles"] = [];
    const warnings: string[] = [];
    let controls = 0;
    let bytes = 0;

    for (const tenant of VINPLUS_TENANTS) {
      const { code } = tenant.yard;
      const delivered = { bodies: 0 };
      const run = traverseVinplusYard(tenant, delivered);
      let next = run.next();

      while (!next.done) {
        if (delivered.bodies >= VINPLUS_MAX_YARD_REQUESTS || controls >= VINPLUS_MAX_REQUESTS)
          return yield* rejected(`${code}: VinPlus cumulative request limit reached.`, true);

        const control = next.value;
        const body = yield* documents.read(delivered.bodies, control);
        const size = Buffer.byteLength(body);

        if (!size || size > VINPLUS_MAX_DOCUMENT_BYTES || bytes + size > VINPLUS_MAX_RESPONSE_BYTES)
          return yield* rejected(
            `${code}: VinPlus response exceeds its document or cumulative byte bound.`,
          );

        bytes += size;
        controls++;
        delivered.bodies++;
        next = yield* check(code, () => run.next(body));
      }

      const { records, warnings: yardWarnings } = next.value;
      const snapshot = yield* check(code, () => vinplusSnapshot(tenant, records, startedAt));

      for (const vehicle of snapshot.vehicles) {
        const prior = byVin.get(vehicle.vin);

        if (prior !== undefined)
          return yield* rejected(
            `VinPlus VIN appears in both ${prior} and ${code}. Inspect the conflicting stocks.`,
          );

        byVin.set(vehicle.vin, code);
        vehicles.push(vehicle);
      }

      for (const vin of new Set(snapshot.observedVins)) {
        observedVins.add(vin);
        rejectedPresence.push({ vin, locationCode: code });
      }

      accounting.recordsProcessed += snapshot.accounting.recordsProcessed;
      accounting.recordsRejected += snapshot.accounting.recordsRejected;
      accounting.duplicateVehicles += snapshot.accounting.duplicateVehicles;
      warnings.push(...yardWarnings);
    }

    if (
      vehicles.length < VINPLUS_MINIMUM_INVENTORY ||
      (previous !== null && vehicles.length < Math.floor(previous * 0.5)) ||
      accounting.recordsRejected / accounting.recordsProcessed > 0.1 ||
      accounting.duplicateVehicles / accounting.recordsProcessed > 0.25 ||
      vehicles.length + accounting.recordsRejected + accounting.duplicateVehicles !==
        accounting.recordsProcessed
    )
      return yield* rejected(
        `VinPlus accepted ${vehicles.length} from ${accounting.recordsProcessed}. The source floor, drift limit or donor accounting failed.`,
      );

    return {
      vehicles,
      observedVins: [...observedVins].sort(),
      rejectedPresence,
      yards: VINPLUS_TENANTS.map((tenant) => tenant.yard),
      accounting,
      warnings,
      controls,
      bytes,
    };
  });
}
