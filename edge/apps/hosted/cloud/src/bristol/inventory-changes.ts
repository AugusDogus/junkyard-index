import type { runBristolCensus } from "@junkyard-index/crawlers/bristol-census";
import type { Effect } from "effect";
import { keepsBristolVin } from "./owners.ts";

type Census = Effect.Success<ReturnType<typeof runBristolCensus>>;

export type ClosedBristol = {
  readonly vehicles: ReadonlyArray<Census["vehicles"][number]>;
  readonly observedVins: ReadonlyArray<string>;
  readonly yards: ReadonlyArray<Census["yards"][number]>;
};

export const bristolPublication = {
  source: "alshned",
  code: "bristol",
  keepsOwner: keepsBristolVin,
} as const;
