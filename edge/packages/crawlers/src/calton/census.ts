import { Context, Effect, Schema } from "effect";
import { readCaltonDirectory, readCaltonPage } from "./documents.ts";
import { CALTON_MAX_BODY_BYTES, CALTON_ORIGIN, caltonOwnedUrl } from "./html.ts";
import { caltonObservation, caltonSnapshot } from "./snapshot.ts";
import { CALTON_MINIMUM_INVENTORY, CALTON_YARD } from "./yard.ts";

const root = CALTON_ORIGIN + "/";
const directory = CALTON_ORIGIN + "/parts/";
const maximumRequests = 2048;
const maximumBytes = 256 * 1024 * 1024;

export class CaltonReceiptUnavailable extends Schema.TaggedError<CaltonReceiptUnavailable>()(
  "CaltonReceiptUnavailable",
  { url: Schema.String, message: Schema.String },
) {}

export class RejectedCaltonCensus extends Schema.TaggedError<RejectedCaltonCensus>()(
  "RejectedCaltonCensus",
  { message: Schema.String },
) {}

export class CaltonDocuments extends Context.Service<
  CaltonDocuments,
  { read: (url: string) => Effect.Effect<string, CaltonReceiptUnavailable> }
>()("@junkyard-index/CaltonDocuments") {}

const Day = Schema.Date;
const PreviousCount = Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));

export function runCaltonCensus(capturedAt: Date, previousAcceptedCount: number | null) {
  return Effect.gen(function* () {
    const captured = yield* Schema.decodeUnknownEffect(Day)(capturedAt);
    const previous = yield* Schema.decodeUnknownEffect(PreviousCount)(previousAcceptedCount);
    const documents = yield* CaltonDocuments;
    const seen = new Set<string>();
    let bytes = 0;

    const read = (url: string) =>
      Effect.gen(function* () {
        if (seen.has(url) || seen.size >= maximumRequests)
          return yield* new RejectedCaltonCensus({
            message:
              "Calton control repeats a requested destination or exceeds the 2,048-request graph limit.",
          });
        seen.add(url);
        const raw = yield* documents.read(url);
        const size = Buffer.byteLength(raw);
        bytes += size;

        if (!size || size > CALTON_MAX_BODY_BYTES || bytes > maximumBytes)
          return yield* new RejectedCaltonCensus({
            message: "Calton response is empty or exceeds the native body or census size limit.",
          });

        return raw;
      });

    const arrivals = yield* readCaltonPage(yield* read(root), {
      kind: "arrivals",
      sourceUrl: root,
    });

    if (arrivals.continuationControls.length)
      return yield* new RejectedCaltonCensus({
        message: "Calton arrivals expose unread inventory continuation.",
      });

    const makes = yield* readCaltonDirectory(yield* read(directory), {
      kind: "makes",
      sourceUrl: directory,
    });

    if (makes.continuationControls.length)
      return yield* new RejectedCaltonCensus({
        message: "Calton make directory exposes unread inventory continuation.",
      });

    const makesByLength = makes.controls
      .map(({ label }) => label)
      .sort((left, right) => right.length - left.length);

    const latestModelYear = captured.getUTCFullYear() + 1;

    const observations = arrivals.records.map((record) =>
      caltonObservation(record, makesByLength, latestModelYear),
    );

    let models = 0;
    let advertisedCards = 0;
    let observedBadgeCards = 0;
    let modelCountDisagreements = 0;

    for (const make of makes.controls) {
      const makeUrl = caltonOwnedUrl(make.literal);

      if (!makeUrl)
        return yield* new RejectedCaltonCensus({
          message: "Calton make menu destination is outside the owned site.",
        });

      const menu = yield* readCaltonDirectory(yield* read(makeUrl.href), {
        kind: "models",
        sourceUrl: makeUrl.href,
        make,
      });

      if (menu.continuationControls.length)
        return yield* new RejectedCaltonCensus({
          message: "Calton model menu exposes unread inventory continuation.",
        });

      for (const model of menu.controls) {
        const modelUrl = caltonOwnedUrl(model.literal);

        if (!modelUrl)
          return yield* new RejectedCaltonCensus({
            message: "Calton model destination is outside the owned site.",
          });

        const page = yield* readCaltonPage(yield* read(modelUrl.href), {
          kind: "model",
          sourceUrl: modelUrl.href,
          make,
          model,
        });

        if (page.continuationControls.length)
          return yield* new RejectedCaltonCensus({
            message: "Calton donor page exposes unread inventory continuation.",
          });

        for (const record of page.records)
          observations.push(caltonObservation(record, makesByLength, latestModelYear));
        models++;
        advertisedCards += model.count;
        observedBadgeCards += Math.min(model.count, page.records.length);

        if (model.count !== page.records.length) modelCountDisagreements++;
      }
    }

    if (!advertisedCards || observedBadgeCards / advertisedCards < 0.95)
      return yield* new RejectedCaltonCensus({
        message: "Calton model cards cover less than 95% of native model badges.",
      });

    const snapshot = yield* Effect.try({
      try: () => caltonSnapshot(observations),
      catch: (cause) =>
        new RejectedCaltonCensus({
          message: cause instanceof Error ? cause.message : "Calton donor reconciliation failed.",
        }),
    });

    const { vehicles, accounting } = snapshot;

    if (
      vehicles.length < CALTON_MINIMUM_INVENTORY ||
      (previous !== null && vehicles.length < previous * 0.5) ||
      accounting.recordsRejected / observations.length > 0.1 ||
      accounting.duplicateVehicles / observations.length > 0.25 ||
      vehicles.length + accounting.recordsRejected + accounting.duplicateVehicles !==
        observations.length
    )
      return yield* new RejectedCaltonCensus({
        message:
          "Calton inventory failed the complete-source volume, retention or donor accounting checks. Retain prior inventory and inspect the captured graph.",
      });

    return {
      ...snapshot,
      yards: [CALTON_YARD],
      evidence: {
        requests: seen.size,
        bytes,
        makes: makes.controls.length,
        models,
        arrivals: arrivals.records.length,
        advertisedCards,
        observedBadgeCards,
        modelCountDisagreements,
      },
    };
  });
}
