import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import {
  WrenchApartArchiveError,
  WrenchApartBodies,
  WrenchApartResponses,
} from "@junkyard-index/crawlers/wrenchapart-census";
import { Effect, Layer, Schema } from "effect";
import { CensusPlan } from "../publication/contracts.ts";
import { censusPartDigest } from "../publication/digest.ts";
import { WrenchApartManifest } from "./publish.ts";

const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const day = CensusPlan.fields.day;
const key = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/));
const sourceRunKey = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}:wrenchapart$/));
const count = CensusPlan.fields.expected.fields.unique;
const epoch = CensusPlan.fields.startedAt;

const reference = Schema.Struct({
  day,
  afterLocationId: count,
  locationId: count,
  sha256,
});

const accepted = Schema.Struct({
  version: Schema.Literal(1),
  source: Schema.Literal("wrenchapart"),
  day,
  runId: key,
  sourceRunId: sourceRunKey,
  startedAt: epoch,
  acceptedAt: epoch,
  pages: count,
  uniqueVehicles: count,
  vinYardSha256: sha256,
  chunks: Schema.NonEmptyArray(reference),
});

const control = Schema.Struct({
  runId: key,
  sourceRunId: sourceRunKey,
  startedAt: epoch,
  sourceStartedAt: epoch,
  commitStartedAt: Schema.NullOr(epoch),
  publishedAt: epoch,
  pages: count,
  uniqueVehicles: count,
});

const Document = Schema.Struct({
  ...WrenchApartResponses.value.fields.directory.fields,
  receivedAt: epoch,
  bodyBase64: Schema.String,
});

const chunk = Schema.Struct({
  version: Schema.Literal(1),
  day,
  runId: key,
  afterLocationId: count,
  locationId: count,
  directory: Document,
  catalog: Document,
});

const maxChunkBytes = 22_000_000;
const maxReceiptBytes = 65_536;
const strict = { onExcessProperty: "error" } as const;
const hash = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");
const fail = (message: string) => new WrenchApartArchiveError({ message });

function openChunk(bytes: Uint8Array, digest: string) {
  return Effect.gen(function* () {
    if (!bytes.length || bytes.length > maxChunkBytes || hash(bytes) !== digest)
      return yield* fail("The compressed Wrench-A-Part chunk differs from its winning receipt.");

    const text = yield* Effect.try({
      try: () =>
        new TextDecoder("utf-8", { fatal: true }).decode(
          gunzipSync(bytes, { maxOutputLength: maxChunkBytes }),
        ),
      catch: () => fail("Cannot decompress the winning Wrench-A-Part chunk within its size limit."),
    });

    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(chunk))(text, strict);
  });
}

function document(record: typeof Document.Type) {
  return Effect.gen(function* () {
    const { bodyBase64, receivedAt, ...receipt } = record;
    const bytes = Buffer.from(bodyBase64, "base64");

    if (bytes.length !== receipt.bytes || hash(bytes) !== receipt.sha256)
      return yield* fail("The retained Wrench-A-Part body differs from its response receipt.");

    return { receipt, receivedAt, bytes };
  });
}

type ReadChunk = (
  pathname: string,
  maxBytes: number,
) => Effect.Effect<Uint8Array, WrenchApartArchiveError>;

/** Join authenticated winning legacy objects to the separately read parent publication row. */
export const closeOrdinaryWrenchApart = Effect.fnUntraced(function* (
  acceptedBytes: Uint8Array,
  acceptedSha256: string,
  controlJson: string,
  readChunk: ReadChunk,
) {
  if (acceptedBytes.length > maxReceiptBytes || hash(acceptedBytes) !== acceptedSha256)
    return yield* fail("The Wrench-A-Part acceptance bytes differ from the approved digest.");

  const a = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(accepted))(
    new TextDecoder().decode(acceptedBytes),
    strict,
  );

  const c = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(control))(controlJson, strict);
  const claim = c.commitStartedAt ?? c.startedAt;
  const midnight = Date.parse(a.day + "T00:00:00Z");

  if (
    c.runId !== a.runId ||
    a.sourceRunId !== `${a.runId}:wrenchapart` ||
    c.sourceRunId !== a.sourceRunId ||
    c.sourceStartedAt !== a.startedAt ||
    c.startedAt > a.startedAt ||
    new Date(c.startedAt).toISOString().slice(0, 10) !== a.day ||
    a.acceptedAt < a.startedAt ||
    c.publishedAt < Math.max(claim, a.acceptedAt) ||
    claim < c.startedAt ||
    c.pages !== a.pages ||
    c.uniqueVehicles !== a.uniqueVehicles ||
    a.chunks.length !== a.pages
  )
    return yield* fail(
      "The accepted source and published parent clocks, identity or counts disagree.",
    );

  const paths = new Map<string, { pathname: string; digest: string }>();
  const responses: Array<(typeof WrenchApartResponses.Type)[number]> = [];
  let cursor = 0;
  let lastTime = a.startedAt;

  for (const ref of a.chunks) {
    if (ref.day !== a.day || ref.afterLocationId !== cursor || ref.locationId <= cursor)
      return yield* fail("The winning Wrench-A-Part cursor chain has a gap or wrong UTC day.");

    const pathname = `chunks/${ref.locationId}-${ref.sha256}.json.gz`;
    const raw = yield* openChunk(yield* readChunk(pathname, maxChunkBytes), ref.sha256);

    if (
      raw.day !== a.day ||
      raw.runId !== a.runId ||
      raw.afterLocationId !== cursor ||
      raw.locationId !== ref.locationId
    )
      return yield* fail(
        "The retained Wrench-A-Part chunk does not bind its winning run and cursor.",
      );

    const directory = yield* document(raw.directory);
    const catalog = yield* document(raw.catalog);

    if (
      directory.receivedAt < lastTime ||
      catalog.receivedAt < directory.receivedAt ||
      catalog.receivedAt > a.acceptedAt ||
      catalog.receivedAt >= midnight + 86_400_000
    )
      return yield* fail("The Wrench-A-Part response timestamps disagree with the winning crawl.");

    for (const { receipt } of [directory, catalog])
      paths.set(receipt.sha256, { pathname, digest: ref.sha256 });
    responses.push({ directory: directory.receipt, catalog: catalog.receipt });
    cursor = ref.locationId;
    lastTime = catalog.receivedAt;
  }

  const manifest = yield* Schema.decodeUnknownEffect(WrenchApartManifest)({
    source: a.source,
    day: a.day,
    runId: a.runId,
    startedAt: c.startedAt,
    ordinary: {
      commitStartedAt: claim,
      publishedAt: c.publishedAt,
      uniqueVehicles: c.uniqueVehicles,
      vinYardSha256: a.vinYardSha256,
    },
    responses,
  });

  const reader = Layer.succeed(WrenchApartBodies, {
    read: ({ sha256 }) => {
      const stored = paths.get(sha256);

      if (!stored)
        return Effect.fail(fail("The requested Wrench-A-Part body is not in the winning archive."));

      return Effect.gen(function* () {
        const raw = yield* openChunk(
          yield* readChunk(stored.pathname, maxChunkBytes),
          stored.digest,
        ).pipe(
          Effect.mapError(() => fail("The winning Wrench-A-Part chunk changed before replay.")),
        );

        const item = raw.directory.sha256 === sha256 ? raw.directory : raw.catalog;

        return (yield* document(item)).bytes;
      });
    },
  });

  return { manifest: JSON.stringify(manifest), digest: censusPartDigest(manifest), reader };
});
