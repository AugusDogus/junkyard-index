import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { isHollanderBasicYard } from "./placement.ts";
import { hollanderCensus } from "./census.ts";
import { collectHollanderPage } from "./census-page.ts";
import type { HollanderPage } from "./roster.ts";
import { prepareHollanderMakes, type HollanderMakeStore } from "./makes.ts";
import { vpicPost, rosterPost, receiveHollanderPost, type HollanderTransport } from "./request.ts";

type Admission = Parameters<typeof hollanderCensus>[0];

type Yard = Parameters<Admission["readOpening"]>[0];

type Phase = "opening" | "closing";

type SavedMakes = { key: string; values: readonly (string | null)[] };

type SavedRoster = { key: string; capturedAt: number; page: HollanderPage };

const validRun = Schema.is(Schema.String.check(Schema.isUUID(4)));

interface Source extends Pick<
  Admission,
  "nowYear" | "previousAcceptedCount" | "previousLiveCount" | "stageYard"
> {
  transport: HollanderTransport;
  makeStore: HollanderMakeStore;
  readBasicRoster?: (
    phase: Phase,
    request: ReturnType<typeof rosterPost>,
    signal: AbortSignal,
  ) => Promise<HollanderPage>;
  runId: string;
  startedAt: number;
  closedAt?: number;
  // Completed workflow steps return the original immutable receipt. A failed
  // step may only acquire another physical request through the shared budget.
  captureMakes: (key: string, load: () => Promise<SavedMakes>) => Promise<SavedMakes>;
  capture: (key: string, load: () => Promise<SavedRoster>) => Promise<SavedRoster>;
}

export function runHollanderSource(input: Source) {
  return Effect.scoped(
    Effect.gen(function* () {
      const signal = yield* Effect.abortSignal;
      const saved = new Map<string, number>();
      let makes: ReadonlyMap<string, string | null> = new Map();

      const read = (yard: Yard) =>
        Effect.runPromise(
          collectHollanderPage(yard, (page) =>
            receiveHollanderPost(rosterPost(yard, page), input.transport, signal),
          ),
          { signal },
        );

      const capture = async (phase: Phase, yard: Yard) => {
        if (!validRun(input.runId))
          throw new Error("Hollander census requires a UUIDv4 run identifier.");
        const key = [input.runId, phase, yard.code].join("/");
        const openedAt = saved.get(yard.code);

        const receipt = await input.capture(key, async () => {
          if (input.closedAt !== undefined)
            throw new Error("Archived Hollander replay requires its saved roster.");

          if (phase === "opening" && openedAt !== undefined)
            throw new Error("Required Hollander opening receipt is missing.");

          const page =
            isHollanderBasicYard(yard.code) && input.readBasicRoster
              ? await input.readBasicRoster(phase, rosterPost(yard, 1), signal)
              : await read(yard);

          return { key, capturedAt: Date.now(), page };
        });

        if (
          receipt.key !== key ||
          !Number.isSafeInteger(receipt.capturedAt) ||
          receipt.capturedAt < input.startedAt ||
          receipt.capturedAt > (input.closedAt ?? Date.now()) ||
          (openedAt !== undefined &&
            (phase === "opening" ? receipt.capturedAt !== openedAt : receipt.capturedAt < openedAt))
        )
          throw new Error("Hollander receipt has a different run, phase, yard or capture time.");

        if (phase === "opening") saved.set(yard.code, receipt.capturedAt);

        return receipt.page;
      };

      return yield* hollanderCensus({
        ...input,
        readOpening: (yard) => capture("opening", yard),
        prepareMakes: async (missing, native) => {
          makes = await prepareHollanderMakes(
            missing,
            native,
            input.makeStore,
            (vins) => receiveHollanderPost(vpicPost(vins), input.transport, signal),
            async (purpose, vins, load) => {
              const digest = createHash("sha256").update(vins.join(";")).digest("hex");
              const key = [input.runId, "makes", purpose, digest].join("/");

              const receipt = await input.captureMakes(key, async () => {
                if (input.closedAt !== undefined)
                  throw new Error("Archived Hollander replay requires its saved make lookup.");

                return { key, values: await load() };
              });

              if (receipt.key !== key)
                throw new Error("Hollander make receipt belongs to a different run or batch.");

              return receipt.values;
            },
          );
        },
        readClosing: (yard) => capture("closing", yard),
        decodedMake: (vin) => makes.get(vin),
      });
    }),
  );
}
