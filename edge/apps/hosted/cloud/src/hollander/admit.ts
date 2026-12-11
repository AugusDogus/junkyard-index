import { Effect, Schema } from "effect";
import { runHollanderSource } from "@junkyard-index/crawlers/hollander-source";
import type { HollanderPage } from "@junkyard-index/crawlers/hollander-roster";
import { type HollanderArchive, verifiedBytes } from "@junkyard-index/crawlers/hollander-archive";
import { type HollanderHandoff, type HollanderRosterReceipt } from "./handoff.ts";
import { rawBodyKey } from "@junkyard-index/crawlers/hollander-archive";

type Source = Parameters<typeof runHollanderSource>[0];

const values = Schema.Array(Schema.NullOr(Schema.String)).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(50),
);

interface Admission extends Pick<Source, "previousLiveCount" | "stageYard"> {
  loadPage: (receipt: HollanderRosterReceipt) => Promise<HollanderPage>;
}

export async function admitHollanderSource(
  handoff: HollanderHandoff,
  archive: HollanderArchive,
  { loadPage, previousLiveCount, stageYard }: Admission,
) {
  const { day, runId, startedAt } = handoff;
  const rosters = new Map(handoff.rosters.map((r) => [[runId, r.phase, r.yard].join("/"), r]));
  let nextBatch = 0;

  const unexpected = async (): Promise<never> => {
    throw new Error("Winning Hollander run lacks an immutable receipt. Restore its capture.");
  };

  const result = await Effect.runPromise(
    runHollanderSource({
      runId,
      startedAt,
      closedAt: handoff.closedAt,
      nowYear: new Date(startedAt).getUTCFullYear(),
      previousAcceptedCount: null,
      previousLiveCount,
      stageYard,
      transport: unexpected,
      makeStore: { read: unexpected, write: unexpected },
      capture: async (key) => {
        const receipt = rosters.get(key);

        if (!receipt) throw new Error("Missing Hollander run/phase/yard receipt: " + key);

        return { key, capturedAt: receipt.finishedAt, page: await loadPage(receipt) };
      },
      captureMakes: async (key) => {
        const ref = handoff.makes[nextBatch++];

        if (!ref || key !== [runId, "makes", ref.purpose, ref.membersSha256].join("/"))
          throw new Error("Ordered Hollander make receipt does not belong to the admitted run.");

        const body = await verifiedBytes(archive, {
          ...ref,
          key: rawBodyKey(day, runId, ref.sha256),
        });

        const text = new TextDecoder("utf-8", { fatal: true }).decode(body);

        return { key, values: Schema.decodeUnknownSync(Schema.fromJsonString(values))(text) };
      },
    }),
  );

  if (nextBatch !== handoff.makes.length)
    throw new Error("Hollander manifest contains unused make receipts.");

  return result;
}
