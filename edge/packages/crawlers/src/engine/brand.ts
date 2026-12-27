import { Data } from "effect";
import type {
  KeptVehicleRef,
  KeptYardReason,
  PreservedSliceSummary,
  SecondReadPassedVerdict,
  YardDefinition,
} from "./public.ts";

const EngineVerifiedBrand: unique symbol = Symbol("EngineVerifiedBrand");
const CompleteReadBrand: unique symbol = Symbol("CompleteReadBrand");

/**
 * Opaque proof token that ONLY `proveCompleteRead` can construct. Required to
 * mint `AcceptedYard` and certify which prior VINs were proved gone.
 */
export interface CompleteRead {
  readonly [CompleteReadBrand]: "complete-read";
  readonly yardCode: string;
  readonly completePartKeys: ReadonlySet<string>;
  readonly provedGoneVins: readonly string[];
  readonly priorCarListMissing: boolean;
  readonly unsettledShareRatio: number;
  readonly secondRead: SecondReadPassedVerdict;
}

export interface CompleteReadEvidence {
  readonly yard: YardDefinition;
  readonly pagesCompleted: number;
  readonly hasCarsOrConfirmedEmpty: boolean;
  readonly secondRead: SecondReadPassedVerdict;
  readonly completePartKeys: ReadonlySet<string>;
  readonly candidateGoneVins: readonly string[];
  readonly priorCarListMissing: boolean;
  readonly unsettledShareRatio: number;
  readonly maxUnsettledRatio: number;
  readonly unsettledHoldReason: "unreadable-slice-cap-exceeded" | "unsettled-share-cap-exceeded";
  readonly totalsError: string | null;
  readonly crossYardConflict: boolean;
  readonly totalCoverage: number;
}

/** Single authority that enforces Rule B & Rule C and mints `CompleteRead`. */
export function proveCompleteRead(
  e: CompleteReadEvidence,
):
  | { readonly ok: true; readonly proof: CompleteRead }
  | { readonly ok: false; readonly reason: KeptYardReason; readonly detail: string } {
  const code = e.yard.code;

  if (e.pagesCompleted <= 0) {
    return { ok: false, reason: "no-pages-visited", detail: `No page completed for ${code}.` };
  }

  if (e.crossYardConflict) {
    return {
      ok: false,
      reason: "cross-yard-vin-conflict",
      detail: `Yard ${code} shares a valid VIN with another yard.`,
    };
  }

  if (e.unsettledShareRatio > e.maxUnsettledRatio) {
    return {
      ok: false,
      reason: e.unsettledHoldReason,
      detail: `Unsettled share for ${code} is ${(e.unsettledShareRatio * 100).toFixed(1)}%, exceeding 30% cap.`,
    };
  }

  if (!e.hasCarsOrConfirmedEmpty) {
    return {
      ok: false,
      reason: "unreadable-opening",
      detail: `Yard ${code} produced 0 cars without confirmed-empty signal.`,
    };
  }

  if (e.totalsError !== null) {
    return { ok: false, reason: "claimed-total-mismatch", detail: e.totalsError };
  }

  if (e.totalCoverage < e.yard.initialMinimumCount) {
    return {
      ok: false,
      reason: "below-minimum-floor",
      detail: `Yard ${code} coverage ${e.totalCoverage} is below floor ${e.yard.initialMinimumCount}.`,
    };
  }

  return {
    ok: true,
    proof: {
      [CompleteReadBrand]: "complete-read",
      yardCode: code,
      completePartKeys: e.completePartKeys,
      provedGoneVins: e.priorCarListMissing ? [] : e.candidateGoneVins,
      priorCarListMissing: e.priorCarListMissing,
      unsettledShareRatio: e.unsettledShareRatio,
      secondRead: e.secondRead,
    },
  };
}

export type YardOutcome = Data.TaggedEnum<{
  readonly AcceptedYard: {
    readonly [EngineVerifiedBrand]: "accepted";
    readonly proof: CompleteRead;
    readonly yard: YardDefinition;
    readonly observedCount: number;
    readonly keptVehicles: readonly KeptVehicleRef[];
    readonly provedGoneVins: readonly string[];
    readonly priorCarListMissing: boolean;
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
  accepted: (input: {
    readonly proof: CompleteRead;
    readonly yard: YardDefinition;
    readonly observedCount: number;
    readonly keptVehicles?: readonly KeptVehicleRef[] | undefined;
    readonly preservedSlices: readonly PreservedSliceSummary[];
    readonly confirmedFromPriorRoster?: number | undefined;
    readonly waitingForVinCount?: number | undefined;
    readonly enrichmentOnlyDroppedCount?: number | undefined;
  }): AcceptedYard =>
    YardOutcomeEnum.AcceptedYard({
      [EngineVerifiedBrand]: "accepted",
      proof: input.proof,
      yard: input.yard,
      observedCount: input.observedCount,
      keptVehicles: input.keptVehicles ?? [],
      provedGoneVins: input.proof.provedGoneVins,
      priorCarListMissing: input.proof.priorCarListMissing,
      preservedSlices: input.preservedSlices,
      confirmedFromPriorRoster: input.confirmedFromPriorRoster ?? 0,
      waitingForVinCount: input.waitingForVinCount ?? 0,
      enrichmentOnlyDroppedCount: input.enrichmentOnlyDroppedCount ?? 0,
      unsettledShareRatio: input.proof.unsettledShareRatio,
      secondRead: input.proof.secondRead,
    }),

  kept: (input: {
    readonly code: string;
    readonly reason: KeptYardReason;
    readonly detail: string;
    readonly priorCount: number;
    readonly observedCount: number | null;
  }): KeptYard => YardOutcomeEnum.KeptYard({ [EngineVerifiedBrand]: "kept", ...input }),

  $is: YardOutcomeEnum.$is,
  $match: YardOutcomeEnum.$match,
} as const;
