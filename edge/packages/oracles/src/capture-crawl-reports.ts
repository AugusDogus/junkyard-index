import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { CrawlReport } from "@junkyard-index/crawl-evidence";
import { Config, Effect, Redacted, Schema } from "effect";
import { account, ordinaryReportReader } from "./ordinary-report-reader.ts";
import { listCaptureManifest } from "./crawl-capture-manifest.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";

const failure = (message: string) => new CaptureFailed({ message });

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
    const listed = yield* listCaptureManifest(bucket, prefix, from, until, mode !== undefined);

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

    const verified = yield* listCaptureManifest(bucket, prefix, from, until, mode !== undefined);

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
