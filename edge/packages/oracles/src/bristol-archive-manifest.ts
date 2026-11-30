import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { Digest } from "./bristol-projection-contract.ts";
import { sha256 } from "./bristol-ledger-projection.ts";
import { CrawlCapture } from "./crawl-traffic-summary.ts";
import { dailyCaptureLimits } from "./crawl-capture-budget.ts";
import { CaptureFailed } from "./private-capture.ts";

const pages = Schema.Natural.check(
  Schema.isBetween({ minimum: 1, maximum: dailyCaptureLimits.listPagesPerPass }),
);

const Manifest = Schema.Struct({
  version: Schema.Literal(1),
  capturedAt: Schema.String,
  bucket: Schema.String.check(
    Schema.isPattern(/^junkyard-index-rewrite-crawlreports-parallel-[a-z0-9]+$/u),
  ),
  prefix: Schema.Literal("v1/vercel/"),
  from: Schema.String,
  until: Schema.String,
  objects: Schema.Natural.check(Schema.isLessThanOrEqualTo(dailyCaptureLimits.selectedObjects)),
  objectBytes: Schema.Natural.check(Schema.isLessThanOrEqualTo(dailyCaptureLimits.selectedBytes)),
  firstListPages: pages,
  secondListPages: pages,
  manifestSha256: Digest,
  rawSha256: Digest,
  readPermission: Schema.Literal("object-read-only"),
  matchedManifests: Schema.Literal(2),
});

const strict = { onExcessProperty: "error" } as const;
const fail = (message: string) => new CaptureFailed({ message });

// Runs at the data owner. Check the two-pass receipt against the actual
// archived bodies. CrawlEvidence stores JSON.stringify(decodedReport) in R2.
export function readBristolArchive(raw: string, receipt: string, expectedBucket: string) {
  return Effect.gen(function* () {
    const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))(
      receipt,
      strict,
    );

    if (manifest.bucket !== expectedBucket || manifest.rawSha256 !== sha256(raw))
      return yield* fail("The R2 archive differs from the pinned bucket or digest.");

    const capture = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CrawlCapture))(
      raw,
      strict,
    );

    const from = Date.parse(manifest.from),
      until = Date.parse(manifest.until),
      capturedAt = Date.parse(manifest.capturedAt);

    if (
      capture.stack !== "vercel" ||
      capture.from !== manifest.from ||
      capture.until !== manifest.until ||
      !Number.isFinite(from) ||
      !Number.isFinite(until) ||
      until <= from ||
      !Number.isFinite(capturedAt) ||
      capturedAt < until ||
      capture.reports.length !== manifest.objects
    )
      return yield* fail(
        "The selection window, close time, stack, or report count differs from the R2 receipt.",
      );
    const objects = [];
    let size = 0;

    for (const { report, etag, uploadedAt } of capture.reports) {
      const body = JSON.stringify(report),
        length = Buffer.byteLength(body);

      const checksum = createHash("md5").update(body).digest("hex");

      if (etag !== '"' + checksum + '"' && etag !== checksum)
        return yield* fail("An archived object's single-part ETag differs from its body.");
      size += length;
      objects.push([
        `v1/${report.stack}/${report.source}/${report.id}.json`,
        uploadedAt,
        etag,
        length,
      ]);
    }

    if (
      size !== manifest.objectBytes ||
      sha256(JSON.stringify(objects)) !== manifest.manifestSha256
    )
      return yield* fail(
        "The independently reconstructed archive listing or byte count differs from the verified R2 listing.",
      );

    return { capture, manifestSha256: manifest.manifestSha256, rawSha256: manifest.rawSha256 };
  });
}
