import { Data } from "effect";
import type { KeptVehicleRef, KeptYardReason, YardDefinition } from "./public.ts";

const EngineVerifiedBrand: unique symbol = Symbol("EngineVerifiedBrand");

export type YardOutcome = Data.TaggedEnum<{
  readonly AcceptedYard: {
    readonly [EngineVerifiedBrand]: "accepted";
    readonly yard: YardDefinition;
    readonly observedCount: number;
    readonly keptVehicles: readonly KeptVehicleRef[];
    readonly confirmedFromPriorRoster: number;
    readonly waitingForVinCount: number;
    readonly enrichmentOnlyDroppedCount: number;
    readonly unsettledShareRatio: number;
    readonly duplicateCount: number;
    readonly rejectedCount: number;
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

const Enum = Data.taggedEnum<YardOutcome>();

export const VerifiedYardOutcomes = {
  accepted: (input: Omit<AcceptedYard, "_tag" | typeof EngineVerifiedBrand>): AcceptedYard =>
    Enum.AcceptedYard({ [EngineVerifiedBrand]: "accepted", ...input }),

  kept: (input: Omit<KeptYard, "_tag" | typeof EngineVerifiedBrand>): KeptYard =>
    Enum.KeptYard({ [EngineVerifiedBrand]: "kept", ...input }),

  $is: Enum.$is,
  $match: Enum.$match,
} as const;
