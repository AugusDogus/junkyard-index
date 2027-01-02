import { createHash } from "node:crypto";
import type { ContactField } from "@junkyard-index/crawlers/engine/public";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { RuntimeContext } from "alchemy";
import { Effect, Option, Schema } from "effect";
import type { OpsWebhookInput } from "../telemetry/ops-webhook.ts";
import type { ChunkContactCheck, IngestionDay } from "./contracts.ts";
import type { HandoffBucket } from "./handoff-store.ts";

/**
 * Tells Back Office when a yard's own site shows an address, phone, email or map
 * link that differs from ours. The yard's cars publish either way, and a person
 * corrects our details. Each difference is sent once, and again only when it
 * changes or comes back.
 */
export type YardContactsWebhook = Extract<
  OpsWebhookInput,
  { readonly event: "ingestion.yard_contact_changed" }
>;

const State = Schema.Struct({
  version: Schema.Literal(1),
  /** Digest of the differences last sent for each yard. */
  reported: Schema.Record(Schema.String, Schema.String),
});

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(State));

const LABELS: Readonly<Record<ContactField, string>> = {
  address: "address",
  city: "city",
  state: "state",
  postalCode: "ZIP",
  phone: "phone",
  email: "email",
  mapUrl: "map link",
};

const digestOf = (value: readonly ChunkContactCheck[] | ChunkContactCheck["changes"]) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const summarize = (
  source: string,
  day: string,
  yards: YardContactsWebhook["data"]["yards"],
): string =>
  `The ${source} site shows different contact details on ${day}. ${yards
    .map(
      ({ name, changes }) =>
        `${name}: ${changes
          .map(({ field, ours, theirs }) => `${LABELS[field]} ours "${ours}", theirs "${theirs}"`)
          .join("; ")}.`,
    )
    .join(" ")} This does not hold back any cars.`;

export const reportYardContacts = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly checks: readonly ChunkContactCheck[];
  readonly bucket: HandoffBucket;
  readonly send: (input: YardContactsWebhook) => Effect.Effect<boolean>;
}) {
  const { source, day, checks, bucket, send } = params;
  const key = `contact-notices/v1/${source}.json`;
  const stored = yield* bucket.get(key);
  const before = stored === null ? Option.none() : decodeState(yield* stored.text());
  const reported = new Map(Object.entries(Option.isSome(before) ? before.value.reported : {}));
  const due: ChunkContactCheck[] = [];
  let cleared = false;

  for (const check of checks) {
    if (check.changes.length === 0) {
      cleared = reported.delete(check.yard) || cleared;
      continue;
    }

    const digest = digestOf(check.changes);

    if (reported.get(check.yard) === digest) continue;

    reported.set(check.yard, digest);
    due.push(check);
  }

  if (due.length === 0 && !cleared) return false;

  const delivered =
    due.length > 0 &&
    (yield* send({
      event: "ingestion.yard_contact_changed",
      key: `${source}:${digestOf(due).slice(0, 12)}`,
      data: { source, day, summary: summarize(source, day, due), yards: due },
    }));

  // Saved only once it arrived, so a message that failed is sent again.
  if (delivered || due.length === 0)
    yield* bucket.put(
      key,
      JSON.stringify({
        version: 1,
        reported: Object.fromEntries(reported),
      } satisfies typeof State.Type),
      { httpMetadata: { contentType: "application/json" } },
    );

  return delivered;
}, Effect.provide(RuntimeContext.phantom));
