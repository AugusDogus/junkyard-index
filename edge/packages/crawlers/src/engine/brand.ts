import { Data } from "effect";
import type {
  KeptVehicleRef,
  KeptYardReason,
  PreservedSliceSummary,
  SecondReadPassedVerdict,
  YardDefinition,
} from "./public.ts";

/**
 * Runtime symbol kept internal to the crawler engine. `public.ts` re-exports
 * only the `YardOutcome` types and CI fences block `sources/` and `platforms/`
 * from importing this module, so a source can never forge an `AcceptedYard`.
 */
const EngineVerifiedBrand: unique symbol = Symbol("EngineVerifiedBrand");

export type YardOutcome = Data.TaggedEnum<{
  readonly AcceptedYard: {
    readonly [EngineVerifiedBrand]: "accepted";
    readonly yard: YardDefinition;
    readonly observedCount: number;
    readonly keptVehicles: readonly KeptVehicleRef[];
    readonly preservedSlices: readonly PreservedSliceSummary[];
    readonly confirmedFromPriorRoster: number;
    readonly waitingForVinCount: number;
    readonly enrichmentOnlyDroppedCount: number;
    readonly unsettledShareRatio: number;
    readonly secondRead: SecondReadPassedVerdict;
  };
  readonly KeptYard: {
    readonly [EngineVerifiedBrand]: "kept";
    readonly code: string;
    readonly reason: KeptYardReason;
    readonly detail: string;
    readonly priorCount: number;
    readonly observedCount: number | null;
  };
}>;

export type AcceptedYard = Extract<YardOutcome, { readonly _tag: "AcceptedYard" }>;

export type KeptYard = Extract<YardOutcome, { readonly _tag: "KeptYard" }>;

const YardOutcomeEnum = Data.taggedEnum<YardOutcome>();

export const VerifiedYardOutcomes = {
  accepted(input: {
    readonly yard: YardDefinition;
    readonly observedCount: number;
    readonly keptVehicles?: readonly KeptVehicleRef[] | undefined;
    readonly preservedSlices: readonly PreservedSliceSummary[];
    readonly confirmedFromPriorRoster?: number | undefined;
    readonly waitingForVinCount?: number | undefined;
    readonly enrichmentOnlyDroppedCount?: number | undefined;
    readonly unsettledShareRatio?: number | undefined;
    readonly secondRead: SecondReadPassedVerdict;
  }): AcceptedYard {
    return YardOutcomeEnum.AcceptedYard({
      [EngineVerifiedBrand]: "accepted",
      yard: input.yard,
      observedCount: input.observedCount,
      keptVehicles: input.keptVehicles ?? [],
      preservedSlices: input.preservedSlices,
      confirmedFromPriorRoster: input.confirmedFromPriorRoster ?? 0,
      waitingForVinCount: input.waitingForVinCount ?? 0,
      enrichmentOnlyDroppedCount: input.enrichmentOnlyDroppedCount ?? 0,
      unsettledShareRatio: input.unsettledShareRatio ?? 0,
      secondRead: input.secondRead,
    });
  },

  kept(input: {
    readonly code: string;
    readonly reason: KeptYardReason;
    readonly detail: string;
    readonly priorCount: number;
    readonly observedCount: number | null;
  }): KeptYard {
    return YardOutcomeEnum.KeptYard({
      [EngineVerifiedBrand]: "kept",
      code: input.code,
      reason: input.reason,
      detail: input.detail,
      priorCount: input.priorCount,
      observedCount: input.observedCount,
    });
  },

  $is: YardOutcomeEnum.$is,
  $match: YardOutcomeEnum.$match,
} as const;
