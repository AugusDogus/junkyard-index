import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { Effect, Schema } from "effect";
import { CensusPlan } from "../publication/contracts.ts";
import { scopedSourcePrior } from "../publication/baseline.ts";
import { openSourceCensus, stageSourceCensusPart } from "../publication/stage.ts";
import { publishSourceCensus } from "../publication/source.ts";
import { admitHollanderSource } from "../hollander/admit.ts";
import {
  digestBytes,
  observedCardKey,
  parseStreamedRoster,
  readOrdinaryPage,
  type HollanderPiece,
} from "@junkyard-index/crawlers/hollander-archive";
import { witnessByteLimit } from "../hollander/publication-witness.ts";
import { hollanderArchive } from "../hollander/archive.ts";
import { checkPublicationFields } from "../hollander/fields.ts";
import { winningTerminal } from "../hollander/checkpoint.ts";
import { decodeHollanderHandoff, HollanderDay, HollanderWinner } from "../hollander/handoff.ts";
import { hollanderPublication, readHollanderPart } from "../hollander/publication.ts";
import { hollanderDatabase, hollanderReceipts } from "./hollander-bindings.ts";

const invocation = Schema.Struct({ day: HollanderDay });
const strict = { onExcessProperty: "error" } as const;

export class HollanderDaily extends Cloudflare.Workflow<HollanderDaily>()(
  "HollanderDaily",
  { workflowName: "junkyard-index-hollander-daily" },
  Effect.gen(function* () {
    const bucket = yield* hollanderReceipts;
    const database = yield* hollanderDatabase;
    const archive = hollanderArchive(bucket);

    return (raw: typeof invocation.Type) =>
      Effect.gen(function* () {
        const { day } = yield* Schema.decodeUnknownEffect(invocation)(raw, strict);
        const event = yield* Cloudflare.Workflows.WorkflowEvent;
        const step = yield* Cloudflare.Workflows.WorkflowStep;

        if (
          event.instanceId !== "hollanderstores-" + day ||
          Date.parse(day + "T07:00:00Z") > event.timestamp.getTime()
        )
          return yield* Effect.fail("Hollander instance must match its original ingestion day.");

        // Only the independent closer can promote a winning ordinary source checkpoint.
        // The source archive writer cannot write the day pointer or its manifest.
        const winner = yield* step.do({
          name: "winning-ordinary-publication",
          effect: Effect.gen(function* () {
            const bytes = yield* Effect.tryPromise(() =>
              archive.read(`accepted/hollanderstores/${day}/winner.json`, 4096),
            );

            const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);

            const pinned = yield* Schema.decodeUnknownEffect(
              Schema.fromJsonString(HollanderWinner),
            )(text, strict);

            if (pinned.day !== day)
              return yield* Effect.fail(
                "Hollander winning pointer belongs to a different UTC day.",
              );

            return pinned;
          }),
        });

        const witnessKey = `accepted/hollanderstores/${day}/${winner.runId}/${winner.manifestSha256}/publication-witness.json`;

        const witnessSha = yield* step.do({
          name: "historical-publication-witness",
          effect: Effect.tryPromise(async () =>
            digestBytes(await archive.read(witnessKey, witnessByteLimit)),
          ),
        });

        const key = `archive/hollanderstores/${day}/${winner.runId}/manifest/${winner.manifestSha256}`;

        const manifest = yield* Effect.tryPromise(async () =>
          decodeHollanderHandoff(
            await archive.read(key, 2 * 1024 * 1024),
            winner,
            event.timestamp.getTime(),
          ),
        );

        const ordinaryClock = manifest.ordinaryClock;

        if (!ordinaryClock)
          return yield* Effect.fail(
            new Error("Missing accepted Vercel Hollander publication timestamps."),
          );

        const terminal = yield* step.do({
          name: "winning-terminal-cursor",
          effect: Effect.tryPromise(async () => {
            const path = `archive/hollanderstores/${day}/${winner.runId}/checkpoints/${winner.checkpointSha256}`;

            return winningTerminal(await archive.read(path, 2048), winner);
          }),
        });

        const pages = new Map<string, HollanderPiece>();

        for (const roster of manifest.rosters) {
          const ref = yield* step.do({
            name: `parse-${roster.phase}-${roster.yard}`,
            retries: { limit: 2, delay: "5 seconds", backoff: "constant" },
            timeout: "3 minutes",
            effect: Effect.gen(function* () {
              const key = observedCardKey(
                winner.runId,
                roster.startedAt,
                roster.attemptId,
                roster.bytes,
              );

              const raw = yield* bucket.get(key);

              const stream = raw?.readable;

              if (!stream || raw.key !== key || raw.size !== roster.bytes)
                return yield* Effect.fail(
                  new Error("Missing or incomplete archived Hollander card body."),
                );

              return yield* Effect.tryPromise(() =>
                parseStreamedRoster(archive, winner, roster, stream),
              );
            }).pipe(Effect.provide(RuntimeContext.phantom)),
          });

          pages.set(roster.attemptId, ref);
        }

        const plan = yield* step.do({
          name: "admit-complete-source",
          timeout: "10 minutes",
          effect: Effect.tryPromise(async () => {
            const publication = hollanderPublication(winner, archive);

            const fields = checkPublicationFields(
              await archive.read(
                `archive/hollanderstores/${day}/${winner.runId}/fields/${manifest.fieldsSha256}`,
                64 * 1024,
              ),
              manifest.fieldsSha256,
            );

            let prior: number | undefined;

            const verdict = await admitHollanderSource(manifest, archive, {
              stageYard: async (batch) => {
                fields.yard(batch.code, batch.vehicles);
                await publication.stageYard(batch);
              },
              previousLiveCount: async (codes) => {
                const yards = Schema.decodeUnknownSync(CensusPlan.fields.yards)(
                  codes.map((code) => ({ code, disposition: "accepted" })),
                );

                const count = await Effect.runPromise(
                  scopedSourcePrior("hollanderstores", yards).pipe(Effect.provide(database)),
                );

                prior = count;

                return count;
              },
              loadPage: async (roster) => {
                const ref = pages.get(roster.attemptId);

                if (!ref) throw new Error("Missing Hollander durable parse receipt.");

                return readOrdinaryPage(archive, winner, roster, ref);
              },
            });

            if (
              terminal.requests !== verdict.requests.total ||
              terminal.preserved.length !== verdict.preserved.length ||
              verdict.preserved.some((yard, index) => yard.code !== terminal.preserved[index])
            )
              throw new Error(
                "Hollander native winning cursor disagrees with candidate request counts or preserved-yard order.",
              );

            fields.close(verdict.observedVins, terminal.preserved);

            if (prior === undefined) throw new Error("Missing Hollander scoped live baseline.");

            return publication.close(verdict, manifest.startedAt, prior, ordinaryClock);
          }),
        });

        const identity = {
          source: winner.source,
          day,
          runId: winner.runId,
          closureSha256: winner.manifestSha256,
        };

        yield* step.do({
          name: "open-pinned-census",
          effect: openSourceCensus({ ...plan, hollanderWitnessSha256: witnessSha }).pipe(
            Effect.provide(database),
          ),
        });

        for (const [ordinal, sha] of plan.parts.entries()) {
          yield* step.do({
            name: "stage-part-" + ordinal,
            effect: Effect.tryPromise(() => readHollanderPart(winner, archive, ordinal, sha)).pipe(
              Effect.flatMap((part) => stageSourceCensusPart(identity, part)),
              Effect.provide(database),
            ),
          });
        }

        return yield* step.do({
          name: "publish-admitted-census",
          effect: Effect.tryPromise(() => archive.read(witnessKey, witnessByteLimit)).pipe(
            Effect.flatMap((bytes) => publishSourceCensus(identity, bytes)),
            Effect.provide(database),
          ),
        });
      }).pipe(Effect.orDie);
  }),
) {}
