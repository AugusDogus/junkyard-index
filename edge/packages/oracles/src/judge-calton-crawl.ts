import {
  CaltonDocuments,
  CaltonReceiptUnavailable,
  runCaltonCensus,
} from "@junkyard-index/crawlers/calton-census";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CaptureFailed } from "./private-capture.ts";

const capture = "parallel-pa-md-wv/maps-native-frontier53";
const independent = "parallel-al-ms-la/calton-reference77-legacy01";
const capturedAt = new Date("2026-11-13T00:00:00Z");
const url = Schema.URLFromString;
const bytes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2 * 1024 * 1024 }));
const hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

const CaptureIndex = Schema.fromJsonString(
  Schema.Struct({ url, bytes, sha256: hash, bodyFile: Schema.String, receiptFile: Schema.String }),
);

const Receipt = Schema.fromJsonString(
  Schema.Struct({
    url,
    bytes,
    sha256: hash,
    state: Schema.Literal("completed"),
    httpCode: Schema.Literal(200),
    curlExit: Schema.Literal(0),
    startedAt: Schema.DateTimeUtcFromString,
    completedAt: Schema.DateTimeUtcFromString,
  }),
);

const ExpectedDonors = Schema.fromJsonString(
  Schema.Array(
    Schema.StructWithRest(
      Schema.Struct({ vin: Schema.NonEmptyString, make: Schema.NonEmptyString }),
      [Schema.Record(Schema.String, Schema.Json)],
    ),
  ),
);

const ObservedVins = Schema.fromJsonString(Schema.Array(Schema.NonEmptyString));

const expectedAccounting = {
  recordsProcessed: 12888,
  recordsRejected: 331,
  duplicateVehicles: 8,
  recordsExcluded: 0,
};

const sha256 = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");

function readFile(path: string) {
  return Effect.tryPromise({
    try: () => Bun.file(path).bytes(),
    catch: () => new CaptureFailed({ message: "Missing Calton archive file " + path }),
  });
}

function pinnedText(path: string, digest: string) {
  return Effect.gen(function* () {
    const raw = yield* readFile(path);

    if (sha256(raw) !== digest)
      return yield* new CaptureFailed({ message: "Calton reference digest changed at " + path });

    return new TextDecoder().decode(raw);
  });
}

function capturePath(root: string, recordedPath: string, file: "body.raw" | "receipt.json") {
  const marker = capture + "/";
  const at = recordedPath.lastIndexOf(marker);
  const relative = recordedPath.slice(at + marker.length);

  return at >= 0 &&
    /^(?:(?:calton-census|calton-recovery)\/)?request\d+\/(?:body\.raw|receipt\.json)$/.test(
      relative,
    ) &&
    relative.endsWith("/" + file)
    ? join(root, capture, relative)
    : null;
}

function readReceipt(root: string, target: typeof CaptureIndex.Type) {
  return Effect.gen(function* () {
    const body = capturePath(root, target.bodyFile, "body.raw");
    const evidence = capturePath(root, target.receiptFile, "receipt.json");

    if (!body || !evidence)
      return yield* new CaptureFailed({
        message: "Calton capture index paths are outside the response archive.",
      });

    const original = yield* Schema.decodeUnknownEffect(Receipt)(
      new TextDecoder().decode(yield* readFile(evidence)),
    );

    if (
      original.url.href !== target.url.href ||
      original.bytes !== target.bytes ||
      original.sha256 !== target.sha256 ||
      original.startedAt.epochMilliseconds < capturedAt.getTime() ||
      original.completedAt.epochMilliseconds < original.startedAt.epochMilliseconds ||
      original.completedAt.epochMilliseconds >= capturedAt.getTime() + 86_400_000
    )
      return yield* new CaptureFailed({
        message: "Calton original receipt disagrees with the capture index.",
      });

    const raw = yield* readFile(body);

    if (raw.byteLength !== target.bytes || sha256(raw) !== target.sha256)
      return yield* new CaptureFailed({
        message: "Calton archived response bytes disagree with the original receipt.",
      });

    return new TextDecoder().decode(raw);
  }).pipe(
    Effect.mapError(
      (cause) => new CaltonReceiptUnavailable({ url: target.url.href, message: cause.message }),
    ),
  );
}

await Effect.runPromise(
  Effect.gen(function* () {
    const root = process.argv[2];

    if (!root)
      return yield* new CaptureFailed({
        message: "Pass the original Calton provider qualification coverage directory.",
      });

    const started = performance.now();

    const rows = yield* pinnedText(
      join(root, capture, "final-source-pages.jsonl"),
      "576093d67064458a7371e105cf7f6272fc649602457fcfe14640c584ba6c12ff",
    );

    const requests = yield* Effect.forEach(rows.trimEnd().split("\n"), (line) =>
      Schema.decodeUnknownEffect(CaptureIndex)(line),
    );

    const byUrl = new Map(requests.map((request) => [request.url.href, request]));

    if (byUrl.size !== 679 || requests.length !== byUrl.size)
      return yield* new CaptureFailed({
        message: "Calton archive requires 679 distinct complete source responses.",
      });

    const census = yield* runCaltonCensus(capturedAt, null).pipe(
      Effect.provideService(CaltonDocuments, {
        read: (destination) => {
          const request = byUrl.get(destination);

          return request
            ? readReceipt(root, request)
            : Effect.fail(
                new CaltonReceiptUnavailable({
                  url: destination,
                  message: "No response exists for this native control.",
                }),
              );
        },
      }),
    );

    const expected = yield* Schema.decodeUnknownEffect(ExpectedDonors)(
      yield* pinnedText(
        join(root, independent, "canonical-candidates.json"),
        "06a13be760364dc7d1bfbb444d2febf7507f838ce3af6122e5c10b941099b40c",
      ),
    );

    const observed = yield* Schema.decodeUnknownEffect(ObservedVins)(
      yield* pinnedText(
        join(root, independent, "rejected-observed-vins.json"),
        "458c0c1e06ca0cc73faad442d0e8e01bd89639e2ec6b3ef35b1d135e978f7dbc",
      ),
    );

    // The independent November 13 reference predates these two display aliases.
    // Pin their present values from Junkyard Index 564e6ffc2515.
    const makeAliases = new Map([
      ["American Motors", "AMC"],
      ["Mercedes", "Mercedes-Benz"],
    ]);

    const expectedByVin = new Map(
      expected.map((vehicle) => [
        vehicle.vin,
        { ...vehicle, make: makeAliases.get(vehicle.make) ?? vehicle.make },
      ]),
    );

    const differences = census.vehicles.filter(
      (vehicle) => !isDeepStrictEqual(vehicle, expectedByVin.get(vehicle.vin)),
    ).length;

    if (
      census.evidence.requests !== byUrl.size ||
      expectedByVin.size !== expected.length ||
      census.vehicles.length !== expected.length ||
      differences ||
      !isDeepStrictEqual(census.accounting, expectedAccounting) ||
      !isDeepStrictEqual(census.observedVins, [...observed].sort())
    )
      return yield* new CaptureFailed({
        message: `Calton replay disagrees with independent evidence. Expected ${expected.length} rows, reconstructed ${census.vehicles.length}, ${differences} differed across fields.`,
      });

    console.log(
      JSON.stringify({
        captureDay: capturedAt.toISOString().slice(0, 10),
        ...census.evidence,
        vehicles: census.vehicles.length,
        fieldsPerVehicle: Object.keys(census.vehicles[0] ?? {}).length,
        differences,
        makeAliasesApplied: expected.filter(({ make }) => makeAliases.has(make)).length,
        observedVins: census.observedVins.length,
        ...census.accounting,
        elapsedMs: Math.round(performance.now() - started),
      }),
    );
  }),
);
