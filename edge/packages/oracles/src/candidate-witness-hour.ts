import { isDeepStrictEqual } from "node:util";
import { Effect, Schema } from "effect";
import { CandidateWitness } from "./candidate-witness-receipt.ts";
import {
  digest,
  encodeCandidateReply,
  requestDigest,
  sealedCandidatePlan,
} from "./candidate-slot.ts";
import { EXPIRES, HOUR_MS, WINDOW_START } from "./hourly-shadow-inputs.ts";
import { CaptureFailed } from "./private-capture.ts";

export type CandidateHourInput = {
  buyer: string;
  supplement?: string | undefined;
  slotDigests?: readonly (string | null)[] | undefined;
};

const fail = (message: string) => new CaptureFailed({ message });
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CandidateWitness));

export const candidatePosition = (r: { record: number; ordinal: number; logRow: number }) =>
  [r.record, r.ordinal, r.logRow].join("/");

const sha = /^[a-f0-9]{64}$/u;

export function inspectCandidateHour(
  input: CandidateHourInput,
  index: number,
  approvedVersions: ReadonlySet<string>,
) {
  return Effect.gen(function* () {
    if (
      input.slotDigests &&
      (input.slotDigests.length !== 16 || input.slotDigests.some((d) => d !== null && !sha.test(d)))
    )
      return yield* fail("The candidate slot ledger is not 16 source-owned digests.");

    const bytes = input.supplement;

    if (bytes === undefined) return null;

    const data = yield* Effect.try({
      try: () => {
        if (
          Buffer.byteLength(bytes) > 8 * 1024 * 1024 ||
          JSON.stringify(JSON.parse(bytes)) !== bytes
        )
          throw Error();

        return decode(bytes, { onExcessProperty: "error" });
      },
      catch: () => fail("Invalid candidate supplement schema or byte size."),
    });

    if (!approvedVersions.has(data.workerVersion))
      return yield* fail("Candidate supplement identifies a Worker outside the approved versions.");
    const { candidate, measured } = data;

    const { hour, plan, archivedAt } = yield* sealedCandidatePlan(
      input.buyer,
      data.buyerSha256,
      index,
      data.startedAt,
      data.workerVersion,
    );

    const closedAt = WINDOW_START + (index + 1) * HOUR_MS;

    if (
      data.index !== index ||
      candidate.hourIndex !== index ||
      data.archivedAt !== archivedAt ||
      data.finishedAt < data.startedAt ||
      data.finishedAt >= EXPIRES ||
      data.delayFromHourCloseMs !== data.startedAt - closedAt ||
      data.crossedNextHourClose !== data.finishedAt >= closedAt + HOUR_MS ||
      candidate.matchedPages !== plan.matchedPages ||
      candidate.unmatchedOrPartialPages !== plan.unmatchedOrPartialPages
    )
      return yield* fail(
        "Candidate supplement disagrees with its sealed hour, Worker version or clocks.",
      );

    const stable = candidate.status === "candidate-checkpoint-stable",
      changed = candidate.status === "candidate-checkpoint-changed";

    if (stable || changed) {
      if (
        !data.readerSurface ||
        !candidate.before ||
        !candidate.after ||
        stable !== isDeepStrictEqual(candidate.before, candidate.after)
      )
        return yield* fail("Candidate status disagrees with its checkpoint tuples.");
    } else if (candidate.before || candidate.after || candidate.comparisons.length)
      return yield* fail("Unmeasured candidate supplement contains stable comparisons.");

    const measuredBySlot = new Map(measured.map((m) => [m.slot, m]));
    const challenges = new Set(measured.map((m) => m.challenge));

    if (measuredBySlot.size !== measured.length || challenges.size > 1)
      return yield* fail("Candidate measurement reused a slot or mixed snapshot challenges.");
    let corroboratedSlots = 0;
    const independentlyRead = new Set<number>();

    for (const m of measured) {
      const req = plan.requests[m.slot];

      const bytes = encodeCandidateReply({
        version: 1,
        windowStart: WINDOW_START,
        index,
        buyerSha256: data.buyerSha256,
        workerVersion: data.workerVersion,
        ...m,
      });

      if (digest(bytes) !== m.receiptSha256 || m.elapsedMs !== m.result.elapsedMs)
        return yield* fail("The measured page differs from its recorded Worker response digest.");

      if (
        !req ||
        requestDigest(req) !== m.requestSha256 ||
        m.startedAt < archivedAt ||
        m.finishedAt < m.startedAt ||
        m.finishedAt >= EXPIRES
      )
        return yield* fail("Candidate measurement has an invalid sealed request or clock.");
      const actual = input.slotDigests?.[m.slot];

      if (actual !== undefined && actual !== null) {
        if (m.receiptSha256 !== actual)
          return yield* fail(
            "The candidate response digest conflicts with the project relay ledger.",
          );
        corroboratedSlots++;
        independentlyRead.add(m.slot);
      }
    }

    const refs = new Map(
      plan.requests.flatMap((request, slot) =>
        request.references.map(
          (r) => [candidatePosition(r), { slot, ref: r, hidden: request.hidden }] as const,
        ),
      ),
    );

    const seen = new Set<string>(),
      confirmed = new Set<string>();

    for (const c of candidate.comparisons) {
      const key = candidatePosition(c),
        row = refs.get(key),
        m = row && measuredBySlot.get(row.slot);

      if (!row || !m || seen.has(key))
        return yield* fail("Candidate comparison has no unique measured source reference.");
      seen.add(key);

      if (independentlyRead.has(row.slot)) confirmed.add(key);
      const observed = row.ref.page;
      const vins = m.result.hits.map((hit) => hit.objectID);
      const excluded = m.result.hits.filter((hit) => row.hidden.includes(hit.source)).length;

      const currentIds = new Set(vins),
        oldIds = new Set(observed.orderedVins);

      const agrees =
        !c.independent.missing &&
        !c.independent.unexpected &&
        c.candidateCount === c.independent.n &&
        c.workerMatchesSqlPage &&
        !c.workerReturnedExcluded;

      if (
        c.observedCount !== observed.total ||
        c.observedPrecision !== observed.countPrecision ||
        c.slot !== row.slot ||
        c.candidateCount !== m.result.nbHits ||
        c.elapsedMs !== m.elapsedMs ||
        vins.length > Math.min(observed.effectiveHitsPerPage, c.candidateCount) ||
        c.workerReturnedExcluded !== excluded ||
        c.orderedPageMatches !== isDeepStrictEqual(vins, observed.orderedVins) ||
        c.missingFromPage !== observed.orderedVins.filter((id) => !currentIds.has(id)).length ||
        c.extraOnPage !== vins.filter((id) => !oldIds.has(id)).length ||
        c.currentEligibilityAgrees !== agrees
      )
        return yield* fail(
          "Candidate page, count or cohort evidence contradicts its archived inputs.",
        );
    }

    return {
      candidate,
      witness: data,
      requests: plan.requests,
      logs: hour.logs.logs,
      confirmed,
      corroboratedSlots,
      measured: measured.length,
      late: data.crossedNextHourClose,
    };
  });
}
