import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import {
  MAX_SINGLE_CATALOG_MANIFEST_BYTES,
  SingleCatalogRelease,
  InvalidSingleCatalog,
  singleCatalogManifestKey,
} from "@junkyard-index/crawlers/single-catalog-ordinary";
import { Effect, Schema } from "effect";
import {
  MAX_MULTI_YARD_MANIFEST_BYTES,
  MultiYardRelease,
  InvalidMultiYardCensus,
  multiYardManifestKey,
} from "@junkyard-index/crawlers/multi-yard-ordinary";
import {
  multiYardPublicationIdentity,
  prepareMultiYardPublication,
} from "../single-catalog/multi-yard.ts";
import {
  singleCatalogPublicationIdentity,
  prepareSingleCatalogPublication,
} from "../single-catalog/publication.ts";
import {
  openSourceCensus,
  previousSourceCensus,
  previousSourceYardCounts,
  publishSourceCensus,
  readSourceCensusPlan,
  stageSourceCensusPart,
} from "../publication/source.ts";
import { connectRequestDatabase } from "./database.ts";

const shared = { stack: "junkyard-index-rewrite", stage: "parallel" };
const invalid = (message: string) => new InvalidSingleCatalog({ message });

const CatalogRelease = Schema.Union([SingleCatalogRelease, MultiYardRelease]);

type CatalogRelease = typeof CatalogRelease.Type;

const multiYard = (release: CatalogRelease): release is MultiYardRelease =>
  release.source === "byot" || release.source === "ipullupull";

export class SingleCatalogDaily extends Cloudflare.Workflow<SingleCatalogDaily>()(
  "SingleCatalogDaily",
  Effect.gen(function* () {
    const receipts = yield* Cloudflare.R2.Bucket.ref("CrawlReceipts", shared);

    const bucket = yield* Cloudflare.R2.ReadBucket(receipts).pipe(
      Effect.provide(Cloudflare.R2.ReadBucketBinding),
    );

    const database = yield* connectRequestDatabase(
      yield* Cloudflare.Hyperdrive.Connection.ref("DatabaseConnection", shared),
    );

    return (input: CatalogRelease) =>
      Effect.gen(function* () {
        const release = yield* Schema.decodeUnknownEffect(CatalogRelease)(input, {
          onExcessProperty: "error",
        });

        const event = yield* Cloudflare.Workflows.WorkflowEvent;

        if (event.instanceId !== `${release.source}-${release.day}-${release.candidateRunId}`)
          return yield* invalid(
            "Catalog Workflow instance must identify its sealed day and candidate run.",
          );

        const step = yield* Cloudflare.Workflows.WorkflowStep;

        const id = multiYard(release)
          ? multiYardPublicationIdentity(release)
          : singleCatalogPublicationIdentity(release);

        const prior = yield* step.do({
          name: "previous-accepted",
          effect: Effect.gen(function* () {
            const existing = yield* readSourceCensusPlan(id);

            if (existing) return { kind: "retry" as const, accepted: existing.priorAccepted };
            const previous = yield* previousSourceCensus(id.source);

            return {
              kind: "first" as const,
              accepted: previous.accepted,
              publishedAt: previous.publishedAt,
              yards: release.source === "byot" ? yield* previousSourceYardCounts(id.source) : [],
            };
          }).pipe(Effect.provide(database)),
        });

        const { manifest, parts, evidence, previousPublishedAt, predecessorYards } =
          yield* Effect.gen(function* () {
            const isMulti = multiYard(release);

            const manifestKey = isMulti
              ? multiYardManifestKey(release)
              : singleCatalogManifestKey(release);

            const maximumBytes = isMulti
              ? MAX_MULTI_YARD_MANIFEST_BYTES
              : MAX_SINGLE_CATALOG_MANIFEST_BYTES;

            const object = yield* bucket.get(manifestKey);

            if (!object || object.size < 1 || object.size > maximumBytes)
              return yield* invalid(
                "Catalog archive lacks its sealed legacy publication manifest.",
              );

            const bytes = yield* object.bytes();

            if (bytes.length !== object.size)
              return yield* invalid("Catalog manifest length differs from R2 metadata.");

            const read = (key: string, size: number) =>
              Effect.gen(function* () {
                const body = yield* bucket.get(key);

                if (!body || body.size !== size)
                  return yield* invalid(
                    "Catalog R2 archive lacks an ordinary response of the sealed length.",
                  );

                return yield* body.bytes();
              }).pipe(
                Effect.mapError((cause) =>
                  invalid("Read ordinary catalog response: " + cause.message),
                ),
                Effect.provide(RuntimeContext.phantom),
              );

            if (multiYard(release))
              return yield* prepareMultiYardPublication(
                prior.accepted,
                release,
                bytes,
                (key, size) =>
                  read(key, size).pipe(
                    Effect.mapError(({ message }) => new InvalidMultiYardCensus({ message })),
                  ),
              );

            const single = yield* prepareSingleCatalogPublication(
              prior.accepted,
              release,
              bytes,
              read,
            );

            return { ...single, predecessorYards: null };
          }).pipe(Effect.provide(RuntimeContext.phantom));

        if (prior.kind === "first" && prior.publishedAt !== previousPublishedAt)
          return yield* invalid(
            "Catalog candidate baseline publication time differs from the sealed legacy predecessor.",
          );

        if (
          prior.kind === "first" &&
          predecessorYards &&
          (prior.yards.length !== predecessorYards.length ||
            predecessorYards.some(
              ({ code, accepted }) =>
                prior.yards.find((yard) => yard.code === code)?.accepted !== accepted,
            ))
        )
          return yield* invalid(
            "BYOT candidate per-yard baseline differs from the sealed ordinary predecessor.",
          );

        yield* step.do({
          name: "open",
          effect: openSourceCensus(manifest).pipe(Effect.provide(database)),
        });

        for (const part of parts)
          yield* step.do({
            name: "stage-" + part.ordinal,
            effect: stageSourceCensusPart(id, part).pipe(Effect.provide(database)),
          });

        const published = yield* step.do({
          name: "publish",
          effect: publishSourceCensus(id).pipe(Effect.provide(database)),
        });

        return { ...published, evidence };
      }).pipe(Effect.orDie);
  }),
) {}
