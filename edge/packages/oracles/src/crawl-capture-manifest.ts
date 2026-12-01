import { Effect, Schema } from "effect";
import { dailyCaptureLimit } from "./crawl-capture-budget.ts";
import { CaptureFailed } from "./private-capture.ts";

const failure = (message: string) => new CaptureFailed({ message });

const maxKeys = 1000;

const ObjectEntry = Schema.Struct({
  key: Schema.NonEmptyString,
  lastModified: Schema.String,
  eTag: Schema.NonEmptyString,
  size: Schema.Natural,
});

const Listing = Schema.Struct({
  contents: Schema.optional(Schema.Array(ObjectEntry).check(Schema.isMaxLength(maxKeys))),
  keyCount: Schema.Natural.check(Schema.isLessThanOrEqualTo(maxKeys)),
  isTruncated: Schema.Boolean,
  nextContinuationToken: Schema.optional(Schema.NonEmptyString),
});

export function listCaptureManifest(
  bucket: Pick<Bun.S3Client, "list">,
  prefix: string,
  from: number,
  until: number,
  bounded: boolean,
) {
  return Effect.gen(function* () {
    const entries = [];
    const cursors = new Set<string>();
    let continuationToken: string | undefined;
    let pages = 0;
    let bytes = 0;

    do {
      pages++;

      if (bounded && dailyCaptureLimit(pages, entries.length, bytes))
        return yield* failure(
          "Daily capture exceeded its listing budget. Inspect the immutable prefix and partition the reads before retrying.",
        );
      const options: Bun.S3ListObjectsOptions = { prefix, maxKeys };

      if (continuationToken) options.continuationToken = continuationToken;

      const response = yield* Effect.tryPromise({
        try: () => bucket.list(options),
        catch: () => failure("Could not list crawl reports. Check the scoped R2 read credentials."),
      });

      const page = yield* Schema.decodeUnknownEffect(Listing)(response);
      const objects = page.contents ?? [];

      if (objects.length !== page.keyCount) return yield* failure("Incomplete R2 listing page.");

      for (const entry of objects) {
        const uploaded = Date.parse(entry.lastModified);

        if (!Number.isFinite(uploaded) || !entry.key.startsWith(prefix))
          return yield* failure("R2 returned an invalid report timestamp or key.");

        if (uploaded >= from && uploaded < until) {
          entries.push(entry);
          bytes += entry.size;
          const exceeded = bounded ? dailyCaptureLimit(pages, entries.length, bytes) : null;

          if (exceeded)
            return yield* failure(
              `Daily capture exceeded its ${exceeded} budget. No additional report bodies will be fetched. Inspect the manifest before retrying.`,
            );
        }
      }

      continuationToken = page.nextContinuationToken;

      if (
        page.isTruncated !== Boolean(continuationToken) ||
        (continuationToken && cursors.has(continuationToken))
      )
        return yield* failure("R2 returned a missing or repeated pagination cursor.");

      if (continuationToken) cursors.add(continuationToken);
    } while (continuationToken);

    if (new Set(entries.map((entry) => entry.key)).size !== entries.length)
      return yield* failure("Duplicate crawl report key in R2 listing.");

    return { entries, pages, bytes };
  });
}
