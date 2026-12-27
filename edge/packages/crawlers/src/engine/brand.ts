import { Data } from "effect";
import type {
  KeptVehicleRef,
  KeptYardReason,
  PreservedSliceSummary,
  SecondReadPassedVerdict,
  YardDefinition,
} from "./public.ts";

/**
 * Runtime symbol kept internal to the crawler engine. `public.ts` imports only
 * its type and dependency-cruiser blocks `sources/` and `platforms/` from
 * importing this module, making it impossible for a source to forge an
 * `AcceptedYard`.
 */
export const EngineVerifiedBrand: unique symbol = Symbol("EngineVerifiedBrand");

export type VerifiedYardOutcome = Data.TaggedEnum<{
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

const YardOutcomeEnum = Data.taggedEnum<VerifiedYardOutcome>();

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
  }): Extract<VerifiedYardOutcome, { readonly _tag: "AcceptedYard" }> {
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
  }): Extract<VerifiedYardOutcome, { readonly _tag: "KeptYard" }> {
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
