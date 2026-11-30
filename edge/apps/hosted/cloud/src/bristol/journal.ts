import { createHash } from "node:crypto";
import { RuntimeContext } from "alchemy";
import type { R2 } from "alchemy/Cloudflare";
import { Effect, Schema } from "effect";
import { ALSHNED_MAX_BYTES } from "@junkyard-index/crawlers/alshned";
import { ReceiptUnavailable } from "@junkyard-index/crawlers/bristol-census";
import type { DocumentJournal } from "./live-document.ts";
import { Observation } from "./transport.ts";

const Intent = Schema.Struct({
  id: Schema.String.check(Schema.isUUID(4)),
  url: Schema.NonEmptyString,
});

const digest = (body: string) => createHash("sha256").update(body).digest("hex");

const Metadata = Schema.Struct({
  ...Intent.fields,
  digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  observation: Observation,
});

export function documentJournal(
  bucket: R2.ReadWriteBucketClient,
  day: string,
  ordinal: number,
  url: string,
): DocumentJournal {
  const prefix = `live/bristol/${day}/${ordinal}`;
  const intentKey = prefix + "/intent.json";
  const receiptKey = prefix + "/receipt";
  const fail = (message: string) => new ReceiptUnavailable({ ordinal, url, message });

  const intent = Effect.gen(function* () {
    const id = crypto.randomUUID();

    const created = yield* bucket.put(intentKey, JSON.stringify({ id, url }), {
      onlyIf: { etagDoesNotMatch: "*" },
    });

    if (created) return id;
    const held = yield* bucket.get(intentKey);

    if (!held || held.size > 4096) return yield* fail("Bristol intent missing or oversized.");

    const saved = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Intent))(
      yield* held.text(),
    );

    if (saved.url !== url) return yield* fail("Bristol ordinal already belongs to another URL.");

    return saved.id;
  }).pipe(
    Effect.provide(RuntimeContext.phantom),
    Effect.mapError(() =>
      fail("Could not verify Bristol intent. Inspect its immutable ordinal before retrying."),
    ),
  );

  const prior: DocumentJournal["prior"] = (id) =>
    Effect.gen(function* () {
      const object = yield* bucket.get(receiptKey);

      if (!object) return null;

      if (object.size > ALSHNED_MAX_BYTES) return yield* fail("Bristol receipt oversized.");

      const meta = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Metadata))(
        object.customMetadata?.receipt,
      );

      const bytes = yield* object.bytes();

      const html = yield* Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
        catch: () => fail("Bristol receipt is not valid UTF-8."),
      });

      const { outcome, rejection } = meta.observation;
      const accepted = rejection === null;
      const hasBody = html.length > 0;

      if (
        meta.id !== id ||
        meta.url !== url ||
        digest(html) !== meta.digest ||
        accepted !== hasBody ||
        (accepted && !(outcome.kind === "response" && outcome.status === 200 && !outcome.challenge))
      )
        return yield* fail("Bristol receipt identity, body or observation changed.");

      return { observation: meta.observation, html };
    }).pipe(
      Effect.provide(RuntimeContext.phantom),
      Effect.mapError(() =>
        fail("Could not verify stored Bristol receipt. Retain its charged attempt."),
      ),
    );

  const save: DocumentJournal["save"] = (id, received) =>
    Effect.gen(function* () {
      const receipt = JSON.stringify({
        id,
        url,
        digest: digest(received.html),
        observation: received.observation,
      });

      const created = yield* bucket.put(receiptKey, received.html, {
        onlyIf: { etagDoesNotMatch: "*" },
        customMetadata: { receipt },
      });

      if (!created)
        return yield* fail("Bristol receipt already exists. Replay its recorded observation.");
    }).pipe(
      Effect.provide(RuntimeContext.phantom),
      Effect.mapError(() =>
        fail(`Could not store Bristol response for ${id}. Reconcile before another send.`),
      ),
    );

  return { intent, prior, save };
}
