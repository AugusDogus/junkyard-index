import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { CrawlReport } from "@junkyard-index/crawl-evidence";
import { Config, Effect, Redacted, Schema } from "effect";
import { account, ordinaryReportReader } from "./ordinary-report-reader.ts";
import { dailyCaptureLimit } from "./crawl-capture-budget.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";

const failure = (message: string) => new CaptureFailed({ message });

const ObjectEntry = Schema.Struct({
  key: Schema.NonEmptyString,
  lastModified: Schema.String,
  eTag: Schema.NonEmptyString,
  size: Schema.Natural,
});

const Listing = Schema.Struct({
  contents: Schema.optional(Schema.Array(ObjectEntry)),
  keyCount: Schema.Natural,
  isTruncated: Schema.Boolean,
  nextContinuationToken: Schema.optional(Schema.NonEmptyString),
});

function manifest(
  bucket: Bun.S3Client,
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
      const options: Bun.S3ListObjectsOptions = { prefix, maxKeys: 1000 };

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

await Effect.runPromise(
  Effect.gen(function* () {
    const [stack, start, end, output, mode, ...extra] = process.argv.slice(2);

    const from = Date.parse(start ?? ""),
      until = Date.parse(end ?? "");

    if (
      !output ||
      extra.length > 0 ||
      (mode !== undefined && mode !== "--bounded" && mode !== "--ordinary-window") ||
      (mode === "--ordinary-window" && (stack !== "vercel" || until - from > 87_200_000)) ||
      (stack !== "vercel" && stack !== "cloudflare") ||
      !Number.isFinite(from) ||
      !Number.isFinite(until) ||
      from >= until ||
      until > Date.now() ||
      from % 1000 ||
      until % 1000
    )
      return yield* failure(
        "Pass a stack, past UTC upload interval on whole-second boundaries, and a new private output path.",
      );
    const bucketName = yield* Config.String("CRAWL_REPORT_BUCKET");

    if (!/^junkyard-index-rewrite-crawlreports-parallel-[a-z0-9]+$/u.test(bucketName))
      return yield* failure("Use the CrawlReports bucket from the parallel Alchemy stack.");

    const bucket =
      mode === "--ordinary-window"
        ? yield* ordinaryReportReader(bucketName)
        : new Bun.S3Client({
            region: "auto",
            endpoint: `https://${account}.r2.cloudflarestorage.com`,
            bucket: bucketName,
            accessKeyId: Redacted.value(yield* Config.Redacted("CRAWL_S3_ACCESS_KEY")),
            secretAccessKey: Redacted.value(yield* Config.Redacted("CRAWL_S3_SECRET")),
            sessionToken: Redacted.value(yield* Config.Redacted("CRAWL_S3_SESSION")),
          });

    const prefix = `v1/${stack}/`;
    const listed = yield* manifest(bucket, prefix, from, until, mode !== undefined);

    const reports = yield* Effect.forEach(
      listed.entries,
      (entry) =>
        Effect.gen(function* () {
          const bytes = yield* Effect.tryPromise({
            try: () => bucket.file(entry.key).arrayBuffer(),
            catch: () =>
              failure(
                `Could not read listed crawl report ${entry.key}. Renew access and repeat the capture.`,
              ),
          });

          const data = Buffer.from(bytes);

          if (
            data.length !== entry.size ||
            createHash("md5").update(data).digest("hex") !== entry.eTag.replace(/^"|"$/gu, "")
          )
            return yield* failure(
              `Crawl report size or single-part ETag differs for ${entry.key}.`,
            );

          const report = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CrawlReport))(
            data.toString("utf8"),
            { onExcessProperty: "error" },
          );

          if (entry.key !== `v1/${report.stack}/${report.source}/${report.id}.json`)
            return yield* failure("Stored report identity differs from its R2 key.");

          return { uploadedAt: entry.lastModified, etag: entry.eTag, report };
        }),
      { concurrency: 8 },
    );

    const verified = yield* manifest(bucket, prefix, from, until, mode !== undefined);

    if (!isDeepStrictEqual(listed.entries, verified.entries))
      return yield* failure(
        "The crawl report manifest changed during capture. Retry with the same interval.",
      );

    const raw = JSON.stringify({
      stack,
      from: new Date(from).toISOString(),
      until: new Date(until).toISOString(),
      reports,
    });

    yield* publishCapture(output, raw);

    if (mode === "--ordinary-window") {
      const digest = (v: string) => createHash("sha256").update(v).digest("hex");

      const receipts = listed.entries.map((entry) => [
        entry.key,
        entry.lastModified,
        entry.eTag,
        entry.size,
      ]);

      yield* publishCapture(
        output + ".manifest.json",
        JSON.stringify({
          version: 1,
          capturedAt: new Date().toISOString(),
          bucket: bucketName,
          prefix,
          from: new Date(from).toISOString(),
          until: new Date(until).toISOString(),
          objects: reports.length,
          objectBytes: listed.bytes,
          firstListPages: listed.pages,
          secondListPages: verified.pages,
          manifestSha256: digest(JSON.stringify(receipts)),
          rawSha256: digest(raw),
          readPermission: "object-read-only",
          matchedManifests: 2,
        }),
      );
    }

    yield* Effect.logInfo("Captured immutable crawl reports", {
      reports: reports.length,
      sources: new Set(reports.map((item) => item.report.source)).size,
    });
  }),
);
