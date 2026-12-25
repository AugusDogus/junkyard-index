import { Effect } from "effect";
import { hollanderstoresSeed } from "./hollanderstores-client";

/** A decode batch answered from the audited make seed. */
export const hollanderstoresSeedDecode = (vins: readonly string[]) =>
  Effect.succeed(
    Object.fromEntries(
      vins.map((vin) => [vin, hollanderstoresSeed[vin] ?? null]),
    ),
  );
