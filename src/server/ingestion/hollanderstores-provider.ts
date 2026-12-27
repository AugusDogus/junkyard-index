import { Effect } from "effect";
import {
  streamHollanderstoresInventory,
  type HollanderstoresOptions,
} from "./hollanderstores-connector";
import {
  cachedHollanderstoresMakes,
  loadHollanderstoresMakes,
  type HollanderstoresMakeCache,
} from "./hollanderstores-make-cache";

const MAX_PROCESS_VIN_MAKES = 100_000;
const processVinMakes = new Map<string, string>();

function createMemoryMakeCache(
  seeded?: Readonly<Record<string, string>>,
): HollanderstoresMakeCache {
  if (seeded) {
    for (const [vin, make] of Object.entries(seeded)) {
      if (
        processVinMakes.size < MAX_PROCESS_VIN_MAKES ||
        processVinMakes.has(vin)
      ) {
        processVinMakes.set(vin, make);
      }
    }
  }
  return {
    read: (vins) =>
      Effect.sync(() =>
        vins.map((vin) => seeded?.[vin] ?? processVinMakes.get(vin) ?? null),
      ),
    write: (makes) =>
      Effect.sync(() => {
        for (const [vin, make] of Object.entries(makes)) {
          if (
            processVinMakes.size >= MAX_PROCESS_VIN_MAKES &&
            !processVinMakes.has(vin)
          ) {
            const oldest = processVinMakes.keys().next().value;
            if (oldest !== undefined) processVinMakes.delete(oldest);
          }
          processVinMakes.set(vin, make);
        }
      }),
  };
}

/** Step-only transport wiring. Never import into workflow-side cursor modules. */
export function streamHollanderstoresInventoryFromProvider<E, R>(
  options: Omit<
    HollanderstoresOptions<E, R>,
    "decodeBatch" | "loadKnownMakes"
  > & {
    cachedMakes?: Readonly<Record<string, string>>;
  },
) {
  const { cachedMakes, ...rest } = options;
  const cache: HollanderstoresMakeCache = createMemoryMakeCache(cachedMakes);
  return streamHollanderstoresInventory({
    ...rest,
    decodeBatch: (vins) => loadHollanderstoresMakes(vins, cache),
    loadKnownMakes: (vins) => cachedHollanderstoresMakes(vins, cache),
  });
}
