import { isDeepStrictEqual } from "node:util";
import type { Effect } from "effect";
import type { BuyerHour } from "./boat-window-buyer.ts";
import { candidatePosition, type inspectCandidateHour } from "./candidate-witness-hour.ts";
import type { CandidateWitness } from "./candidate-witness-receipt.ts";
import type { CandidateRequest } from "./hourly-candidate-plan.ts";
import type { ArchivedLog } from "./shadow-log-page.ts";
import type { ObservedPage, PairedSubmission } from "./shadow-observation-page.ts";

type Inspected = NonNullable<Effect.Success<ReturnType<typeof inspectCandidateHour>>>;

type Comparison = CandidateWitness["candidate"]["comparisons"][number];

type Refusal = CandidateWitness["candidate"]["unavailable"][number]["reason"];

type Unavailable =
  | Refusal
  | "supplement-missing"
  | "comparison-missing"
  | "physical-row-differs"
  | "relay-digest-unconfirmed"
  | "measurement-outside-snapshot"
  | "candidate-checkpoint-changed"
  | "candidate-unavailable"
  | "no-supported-replay";

type ReleaseCandidate =
  | { status: "unknown"; reason: Unavailable }
  | {
      status: "measured";
      request: Pick<CandidateRequest, "spec" | "hidden">;
      comparison: Comparison;
      measurement: CandidateWitness["measured"][number];
      before: NonNullable<CandidateWitness["candidate"]["before"]>;
      after: NonNullable<CandidateWitness["candidate"]["after"]>;
      workerVersion: string;
      startedAt: number;
      finishedAt: number;
      archivedAt: number;
    };

export type ReleaseObservedPage = {
  hour: number;
  record: number;
  ordinal: number;
  logRow: number;
  receivedAt: number;
  sentAt: number;
  backendAt: number;
  buyerSha256: string;
  physicalSha256: string;
  observedPage: typeof ObservedPage.Type;
  grant: NonNullable<(typeof PairedSubmission.Type)["grant"]>;
  source: BuyerHour["source"];
  candidate: ReleaseCandidate;
};

const unknown = (reason: Unavailable): ReleaseCandidate => ({ status: "unknown", reason });
const locator = (r: { record: number; ordinal: number }) => r.record + "/" + r.ordinal;

export function releaseCandidatePages(hour: Inspected | null) {
  if (!hour) return () => unknown("supplement-missing");
  const { candidate, witness, requests } = hour;
  const compared = new Map(candidate.comparisons.map((row) => [locator(row), row]));
  const measured = new Map(witness.measured.map((m) => [m.slot, m]));
  const unavailable = new Map(candidate.unavailable.map((row) => [locator(row), row]));

  return (record: number, ordinal: number, physical: typeof ArchivedLog.Type): ReleaseCandidate => {
    const key = locator({ record, ordinal });
    const row = compared.get(key);

    if (!row) {
      const refusal = unavailable.get(key);

      if (refusal && isDeepStrictEqual(hour.logs[refusal.logRow], physical))
        return unknown(refusal.reason);

      return unknown(
        candidate.status === "candidate-checkpoint-stable"
          ? "comparison-missing"
          : candidate.status,
      );
    }

    if (!isDeepStrictEqual(hour.logs[row.logRow], physical)) return unknown("physical-row-differs");

    if (!hour.confirmed.has(candidatePosition(row))) return unknown("relay-digest-unconfirmed");

    if (candidate.status !== "candidate-checkpoint-stable" || !candidate.before || !candidate.after)
      return unknown("candidate-checkpoint-changed");

    const measurement = measured.get(row.slot),
      request = requests[row.slot];

    if (!measurement || !request) return unknown("comparison-missing");

    if (measurement.startedAt < witness.startedAt || measurement.finishedAt > witness.finishedAt)
      return unknown("measurement-outside-snapshot");

    return {
      status: "measured",
      comparison: row,
      measurement,
      request: { spec: request.spec, hidden: request.hidden },
      before: candidate.before,
      after: candidate.after,
      workerVersion: witness.workerVersion,
      startedAt: witness.startedAt,
      finishedAt: witness.finishedAt,
      archivedAt: witness.archivedAt,
    };
  };
}
