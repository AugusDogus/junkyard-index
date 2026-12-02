import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { replayPullNSaveArchive } from "./archive.ts";
import { InvalidPullNSaveCensus } from "./census.ts";
import { PULLNSAVE_CATALOG, PULLNSAVE_SELECTOR } from "./yard.ts";

export const PULLNSAVE_ORDINARY_LIMIT = 16 * 1024 * 1024;

const maximumBody = 2 * 1024 * 1024;
const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const epoch = Schema.Natural.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
const clock = Schema.Struct({ commitStartedAt: epoch, publishedAt: epoch });
const uuid = Schema.String.check(Schema.isUUID(4));

const Response = Schema.Struct({
  url: Schema.Literals([PULLNSAVE_CATALOG, PULLNSAVE_SELECTOR]),
  method: Schema.Literals(["GET", "POST"]),
  requestBody: Schema.NullOr(Schema.String.check(Schema.isMaxLength(100))),
  status: Schema.Literal(200),
  sentAt: epoch,
  receivedAt: epoch,
  finishedAt: epoch,
  sha256: digest,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maximumBody })),
  body: Schema.String.check(Schema.isMaxLength(Math.ceil(maximumBody / 3) * 4)),
});

const Chunk = Schema.Struct({
  page: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 })),
  status: Schema.Literals(["paused", "complete"]),
  responses: Schema.Array(Response).check(Schema.isBetweenLength(2, 11)),
});

const ordinary = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    source: Schema.Literal("pullnsave"),
    runId: uuid,
    startedAt: epoch,
    ordinaryClock: clock,
    accepted: Schema.Struct({
      pages: Schema.Natural,
      vehicles: Schema.Natural,
      processed: Schema.Natural,
      rejected: Schema.Natural,
      rosterSha256: digest,
    }),
    chunks: Schema.Array(Chunk).check(Schema.isBetweenLength(1, 100)),
  }),
);

export const PullNSaveOrdinaryRelease = Schema.Struct({
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  runId: uuid,
  closureSha256: digest,
  ordinaryClock: clock,
});

const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const fail = (message: string) => new InvalidPullNSaveCensus({ message });

export const replayPullNSaveOrdinary = Effect.fnUntraced(function* (
  release: typeof PullNSaveOrdinaryRelease.Type,
  bytes: Uint8Array,
) {
  if (bytes.length > PULLNSAVE_ORDINARY_LIMIT || hash(bytes) !== release.closureSha256)
    return yield* fail("Pull-N-Save ordinary archive does not match the approved body and digest.");

  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => fail("Pull-N-Save ordinary archive contains invalid UTF-8."),
  });

  const run = yield* Schema.decodeUnknownEffect(ordinary)(text, { onExcessProperty: "error" });
  const { source, runId, startedAt, ordinaryClock, chunks, accepted } = run;
  const { commitStartedAt, publishedAt } = ordinaryClock;

  if (
    release.runId !== runId ||
    release.day !== new Date(startedAt).toISOString().slice(0, 10) ||
    commitStartedAt !== release.ordinaryClock.commitStartedAt ||
    publishedAt !== release.ordinaryClock.publishedAt ||
    commitStartedAt < startedAt ||
    publishedAt < commitStartedAt
  )
    return yield* fail("Pull-N-Save archive does not describe the selected accepted ordinary run.");
  const bodies = new Map<string, string>();
  const responses = [];
  let cursor = 1;
  let time = startedAt;

  for (const [index, chunk] of chunks.entries()) {
    const final = index === chunks.length - 1;

    if (
      chunk.page !== cursor ||
      chunk.status !== (final ? "complete" : "paused") ||
      (!final && chunk.responses.length !== 11)
    )
      return yield* fail(
        "Pull-N-Save native chunk order does not match the winning ordinary cursor.",
      );
    cursor += chunk.responses.length - 1;

    for (const { body, sentAt, receivedAt, finishedAt, ...receipt } of chunk.responses) {
      if (
        sentAt < time ||
        sentAt > receivedAt ||
        receivedAt > finishedAt ||
        finishedAt > commitStartedAt
      )
        return yield* fail(
          "Pull-N-Save physical response is out of order or outside the published ordinary window.",
        );
      time = finishedAt;

      const last = bodies.get(receipt.sha256);

      if (last !== undefined && last !== body)
        return yield* fail(
          "Two Pull-N-Save receipts share a digest but disagree on their archived body.",
        );
      bodies.set(receipt.sha256, body);
      responses.push(receipt);
    }
  }

  const manifest = new TextEncoder().encode(
    JSON.stringify({ source, runId, startedAt, responses }),
  );

  const result = yield* replayPullNSaveArchive(manifest, hash(manifest), (sha256, bytes) => {
    const body = bodies.get(sha256);

    if (!body || body.length !== Math.ceil(bytes / 3) * 4)
      return Promise.reject(new Error("Missing or oversized Pull-N-Save body."));
    const decoded = Buffer.from(body, "base64");

    if (decoded.toString("base64") !== body)
      return Promise.reject(new Error("Pull-N-Save body encoding is not canonical base64."));

    return Promise.resolve(decoded);
  });

  const roster = [...result.vehicles]
    .sort((a, b) => (a.vin < b.vin ? -1 : a.vin > b.vin ? 1 : 0))
    .map(({ vin, locationCode }) => [vin, locationCode]);

  if (
    result.pages !== accepted.pages ||
    result.vehicles.length !== accepted.vehicles ||
    result.accounting.recordsProcessed - result.accounting.recordsExcluded !== accepted.processed ||
    result.accounting.recordsRejected !== accepted.rejected ||
    hash(JSON.stringify(roster)) !== accepted.rosterSha256
  )
    return yield* fail(
      "Pull-N-Save native inventory or accounting differs from the accepted ordinary cursor.",
    );

  return { ...result, closureSha256: release.closureSha256, ordinaryClock };
});
