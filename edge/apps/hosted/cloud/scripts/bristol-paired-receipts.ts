import { ALSHNED_MAX_BYTES, isBristolDestination } from "@junkyard-index/crawlers/alshned";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";

const natural = Schema.Natural;
const uid = Schema.String.check(Schema.isUUID(4));
const day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const nativeUrl = Schema.String.check(Schema.makeFilter(isBristolDestination));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

const run = Schema.Struct({
  day,
  vercelRun: uid,
  workerRun: Schema.String,
  startedAt: natural,
}).check(
  Schema.makeFilter(
    (r) =>
      r.workerRun === "bristol-" + r.day &&
      Date.parse(r.day + "T00:00:00Z") <= r.startedAt &&
      r.startedAt < Date.parse(r.day + "T00:00:00Z") + 86400000,
  ),
);

export type PairedRun = typeof run.Type;

const observation = Schema.Struct({
  ...run.fields,
  ordinal: natural,
  attempt: uid,
  physicalSender: Schema.Literal("cloudflare"),
  capacity: Schema.Literal("paired"),
  url: nativeUrl,
  finalUrl: nativeUrl,
  status: Schema.Literal(200),
  mime: Schema.Literal("text/html"),
  redirected: Schema.Literal(false),
  partial: Schema.Literal(false),
  challenged: Schema.Literal(false),
  dispatchedAt: natural,
  completedAt: natural,
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: ALSHNED_MAX_BYTES })),
  sha256: digest,
});

export const PairedFixture = Schema.Struct({
  run,
  observations: Schema.NonEmptyArray(observation),
}).check(
  Schema.makeFilter((f) => {
    const seen = new Set<string>();
    let lastCompletion = f.run.startedAt - 2500;

    const end = Math.min(
      f.run.startedAt + 7200000,
      Date.parse(f.run.day + "T00:00:00Z") + 86400000,
    );

    return f.observations.every((o, i) => {
      if (
        o.ordinal !== i ||
        o.day !== f.run.day ||
        o.vercelRun !== f.run.vercelRun ||
        o.workerRun !== f.run.workerRun ||
        o.startedAt !== f.run.startedAt ||
        seen.has(o.attempt) ||
        o.url !== o.finalUrl ||
        o.dispatchedAt < lastCompletion + 2500 ||
        o.completedAt < o.dispatchedAt ||
        o.completedAt >= end ||
        o.completedAt - o.dispatchedAt > 25000
      )
        return false;
      lastCompletion = o.completedAt;
      seen.add(o.attempt);

      return true;
    });
  }),
);

export type PairedFixture = typeof PairedFixture.Type;

class QuarantinedReceipt extends Schema.TaggedError<QuarantinedReceipt>()("QuarantinedReceipt", {
  ordinal: Schema.Int,
  message: Schema.String,
}) {}

// The archive supplies decoded response bytes. Both original HTTP readers receive those bytes.
export function pairResponse(
  fixture: PairedFixture,
  demand: PairedRun,
  ordinal: number,
  url: string,
  opts: RequestInit,
  now: number,
  bytes: Uint8Array<ArrayBuffer>,
  consumer: "vercel" | "cloudflare",
) {
  return Effect.gen(function* () {
    const q = (message: string) => new QuarantinedReceipt({ ordinal, message });
    const slot = fixture.observations[ordinal];
    const headers = new Headers(opts.headers);

    const canonicalGet =
      opts.method === "GET" &&
      opts.redirect === "manual" &&
      opts.body == null &&
      (opts.credentials === undefined || opts.credentials === "omit") &&
      (opts.cache === "no-store" || (consumer === "vercel" && opts.cache === undefined)) &&
      [...headers].length === 2 &&
      headers.get("user-agent") === "JunkyardIndex/1.0" &&
      headers.get("accept") === "text/html";

    if (
      !slot ||
      !canonicalGet ||
      slot.url !== url ||
      slot.vercelRun !== demand.vercelRun ||
      slot.workerRun !== demand.workerRun ||
      slot.day !== demand.day ||
      slot.startedAt !== demand.startedAt
    )
      return yield* q(
        "Paired Bristol demand differs from the closed observation. Preserve prior inventory.",
      );

    const deadline = Math.min(
      demand.startedAt + 7200000,
      Date.parse(demand.day + "T00:00:00Z") + 86400000,
    );

    if (
      !Number.isSafeInteger(now) ||
      now < slot.completedAt ||
      now >= deadline ||
      opts.signal?.aborted
    )
      return yield* q("Paired Bristol receipt is expired, incomplete or its reader timed out.");

    if (
      bytes.byteLength !== slot.bytes ||
      createHash("sha256").update(bytes).digest("hex") !== slot.sha256
    )
      return yield* q("Paired Bristol response bytes differ from the closed receipt.");

    return new Response(bytes, {
      status: slot.status,
      headers: { "content-type": slot.mime, "content-length": String(bytes.byteLength) },
    });
  });
}
