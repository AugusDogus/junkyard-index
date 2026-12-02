import type { R2 } from "alchemy/Cloudflare";
import { Effect, Schema, Stream } from "effect";
import { HollanderBasicYard } from "@junkyard-index/crawlers/hollander-placement";
import { validateHollanderPage } from "@junkyard-index/crawlers/hollander-page";
import { hollanderBodyLimit, HollanderRow } from "@junkyard-index/crawlers/hollander-roster";
import { HOLLANDER_YARDS } from "@junkyard-index/crawlers/hollander-yards";
import { HollanderDay, HollanderWinner } from "./handoff.ts";
import { digestBytes } from "@junkyard-index/crawlers/hollander-archive";

const bound = hollanderBodyLimit("strickerauto");
const length = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: bound }));
const digest = HollanderWinner.fields.manifestSha256;

export const CardInput = Schema.Struct({
  yard: HollanderBasicYard,
  day: HollanderDay,
  sentAt: Schema.Natural,
  runId: HollanderWinner.fields.runId,
  phase: Schema.Literals(["opening", "closing"]),
  attemptId: HollanderWinner.fields.runId,
  sha256: digest,
  bytes: length,
}).check(Schema.makeFilter((input) => input.bytes <= hollanderBodyLimit(input.yard)));

export type CardInput = typeof CardInput.Type;

const Receipt = Schema.Struct({ key: Schema.String, sha256: digest, bytes: length });

type Receipt = typeof Receipt.Type;

const parsed = Schema.fromJsonString(
  Schema.Struct({
    yard: HollanderBasicYard,
    total: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 25_000 })),
    rows: Schema.Array(HollanderRow).check(Schema.isMinLength(1), Schema.isMaxLength(25_000)),
  }),
);

export function basicPageKey(input: CardInput) {
  return `paired/hollanderstores/${input.day}/${input.runId}/${input.phase}/${input.yard}/${input.attemptId}/${input.sha256}.page.json`;
}

export function basicPageReceipt(input: CardInput, status: number, headers: Pick<Headers, "get">) {
  const bytes = headers.get("x-page-bytes") ?? "";
  const sha256 = headers.get("x-page-sha256");

  if (
    status !== 200 ||
    headers.get("content-type") !== "application/json" ||
    headers.get("content-encoding") !== null ||
    headers.get("content-range") !== null ||
    !/^[1-9]\d*$/.test(bytes) ||
    (headers.get("content-length") !== null && headers.get("content-length") !== bytes)
  )
    throw new Error(
      "Hollander card parser did not return a complete JSON page. Inspect its image and receipt.",
    );

  return Schema.decodeUnknownSync(Receipt)({
    key: basicPageKey(input),
    bytes: Number(bytes),
    sha256,
  });
}

interface ObjectMetadata {
  key: string;
  size: number;
  checksums: { sha256?: ArrayBuffer };
}

export function verifyBasicObject(object: ObjectMetadata | null, receipt: Receipt) {
  const sha256 = object?.checksums.sha256;

  if (
    !sha256 ||
    object?.key !== receipt.key ||
    object.size !== receipt.bytes ||
    Buffer.from(sha256).toString("hex") !== receipt.sha256
  )
    throw new Error(
      "Stored Hollander card page key, size or R2 checksum differs from the parse receipt.",
    );
}

interface PageResponse {
  status: number;
  headers: Pick<Headers, "get">;
  body: AsyncIterable<Uint8Array> | null;
}

export function storeBasicPage(
  bucket: Pick<R2.ReadWriteBucketClient, "put" | "raw">,
  input: CardInput,
  reply: PageResponse,
) {
  return Effect.gen(function* () {
    const receipt = yield* Effect.try(() => basicPageReceipt(input, reply.status, reply.headers));

    if (!reply.body)
      return yield* Effect.fail(new Error("Hollander card parser returned no page body."));

    // The Alchemy R2 binding pipes this stream through a workerd FixedLengthStream.
    // R2 verifies its digest before atomically accepting the immutable object.
    const stream = Stream.fromAsyncIterable(
      reply.body,
      () => new Error("Truncated Hollander card page stream."),
    );

    yield* bucket.put(receipt.key, stream, {
      onlyIf: { etagDoesNotMatch: "*" },
      sha256: receipt.sha256,
      contentLength: receipt.bytes,
      httpMetadata: { contentType: "application/json" },
    });
    const native = yield* bucket.raw;
    const stored = yield* Effect.tryPromise(() => native.head(receipt.key));
    yield* Effect.try(() => verifyBasicObject(stored, receipt));

    return receipt;
  });
}

interface PageReader {
  get(key: string): Promise<(ObjectMetadata & { arrayBuffer(): Promise<ArrayBuffer> }) | null>;
}

interface PageBucket<R> {
  raw: Effect.Effect<PageReader, never, R>;
}

export function loadBasicPage<R>(bucket: PageBucket<R>, input: CardInput, receipt: Receipt) {
  return Effect.gen(function* () {
    const validated = yield* Schema.decodeUnknownEffect(CardInput)(input, {
      onExcessProperty: "error",
    });

    const pinned = yield* Schema.decodeUnknownEffect(Receipt)(receipt, {
      onExcessProperty: "error",
    });

    if (pinned.key !== basicPageKey(validated))
      return yield* Effect.fail(
        new Error("Hollander card page does not belong to this run, phase and raw receipt."),
      );
    const native = yield* bucket.raw;

    return yield* Effect.tryPromise({
      try: async () => {
        const object = await native.get(pinned.key);

        if (!object) throw new Error("Missing normalized Hollander card page.");
        verifyBasicObject(object, pinned);
        const bytes = new Uint8Array(await object.arrayBuffer());

        if (bytes.length !== pinned.bytes || digestBytes(bytes) !== pinned.sha256)
          throw new Error("Hollander card page bytes changed.");

        const page = Schema.decodeUnknownSync(parsed)(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          { onExcessProperty: "error" },
        );

        const yard = HOLLANDER_YARDS.find((candidate) => candidate.code === validated.yard);

        if (!yard) throw new Error("Unknown Hollander Basic Container yard.");
        validateHollanderPage(yard, page);

        return page;
      },
      catch: () =>
        new Error(
          "Could not verify the normalized Hollander card page. Inspect its immutable R2 receipt.",
        ),
    });
  });
}
