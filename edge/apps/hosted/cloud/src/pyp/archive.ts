import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import {
  PypDailyError,
  PypDayManifest,
  type PypVehicle,
  runPypDaily,
} from "@junkyard-index/crawlers/pyp-daily";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

export const PypReplay = Schema.Struct({
  day: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  runId: Schema.String.check(Schema.isUUID(4), Schema.isPattern(/^[a-f0-9-]+$/)),
  manifestSha256: digest,
});

const piece = Schema.Struct({ key: Schema.NonEmptyString, sha256: digest, bytes: Schema.Natural });

const canonicalPage = Schema.Struct({
  manifestSha256: digest,
  ordinal: Schema.Natural,
  yard: Schema.NonEmptyString,
  page: Schema.Natural,
  raw: Schema.Natural,
  vehicles: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(500)),
});

type Piece = typeof piece.Type;

type PageEntry = {
  ordinal: number;
  yard: string;
  page: number;
  raw: number;
  vehicles: number;
  piece: Piece;
};

export interface PypArchiveStore {
  read: (key: string, maxBytes: number) => Effect.Effect<Uint8Array, PypDailyError>;
  create: (key: string, body: string) => Effect.Effect<boolean, PypDailyError>;
}

type PageStep = (
  name: string,
  work: Effect.Effect<Piece, PypDailyError>,
) => Effect.Effect<Piece, PypDailyError>;

const sha = (body: Uint8Array | string) => createHash("sha256").update(body).digest("hex");

const fail = (message: string) => new PypDailyError({ message });

function verifiedBytes(store: PypArchiveStore, ref: Piece) {
  return Effect.gen(function* () {
    const bytes = yield* store.read(ref.key, ref.bytes);

    if (bytes.byteLength !== ref.bytes || sha(bytes) !== ref.sha256)
      return yield* fail(
        "PYP staged bytes conflict at " + ref.key + ". Restore the pinned object.",
      );

    return bytes;
  });
}

function immutable(store: PypArchiveStore, key: string, body: string) {
  return Effect.gen(function* () {
    const ref = { key, bytes: Buffer.byteLength(body), sha256: sha(body) };

    if (!(yield* store.create(key, body))) yield* verifiedBytes(store, ref);

    return ref;
  });
}

function loadManifest(store: PypArchiveStore, key: string, expected: string) {
  return Effect.gen(function* () {
    const bytes = yield* store.read(key, 16 * 1024 * 1024);

    if (sha(bytes) !== expected) return yield* fail("PYP input manifest differs from its SHA-256.");

    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => fail("PYP input manifest contains invalid UTF-8."),
    });

    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PypDayManifest), {
      onExcessProperty: "error",
    })(text).pipe(
      Effect.mapError(() => fail("Invalid PYP input manifest. Restore the source-owned close.")),
    );
  });
}

export function replayPypArchive(
  input: typeof PypReplay.Type,
  instanceId: string,
  store: PypArchiveStore,
  step: PageStep,
) {
  return Effect.gen(function* () {
    const replay = yield* Schema.decodeUnknownEffect(PypReplay, { onExcessProperty: "error" })(
      input,
    ).pipe(
      Effect.mapError(() =>
        fail("Invalid PYP Workflow input. Supply the source day, run UUID and manifest SHA-256."),
      ),
    );

    const { day, runId, manifestSha256 } = replay;
    const start = Date.parse(day + "T00:00:00Z");

    if (
      !Number.isFinite(start) ||
      new Date(start).toISOString().slice(0, 10) !== day ||
      instanceId !== "pyp-" + day + "-" + runId
    )
      return yield* fail("PYP instance ID must match its valid source UTC day and run UUID.");

    const archive = "archive/pyp/" + day + "/" + runId;
    const prefix = "staging/pyp/" + day + "/" + runId;

    const manifest = yield* loadManifest(
      store,
      archive + "/manifest/" + manifestSha256,
      manifestSha256,
    );

    if (manifest.day !== day || manifest.runId !== runId)
      return yield* fail("PYP manifest belongs to a different source run or UTC day.");

    yield* immutable(store, prefix + "/manifest-claim.json", JSON.stringify(replay));

    const locations: Piece[] = [];
    const pages: PageEntry[] = [];
    const expectedPages = manifest.chunks.flatMap((chunk) => chunk.pages);
    const staged = new Map<number, readonly PypVehicle[]>();

    const summary = yield* runPypDaily(manifest, {
      read: (ref) => store.read(archive + "/bodies/" + ref.sha256, ref.bytes),
      stageYards: (chunk, yards) =>
        Effect.gen(function* () {
          const receipt = yield* immutable(
            store,
            prefix + "/yards/" + chunk + ".json",
            JSON.stringify(yards),
          );

          locations.push(receipt);
        }),
      stagePage: (ordinal, yard, page, vehicles) =>
        Effect.gen(function* () {
          const expected = expectedPages[ordinal];

          if (!expected || expected.yard !== yard || expected.page !== page)
            return yield* fail("Canonical PYP page differs from its archived yard or page number.");

          staged.set(ordinal, vehicles);
        }),
      step: (ordinal, work) =>
        Effect.gen(function* () {
          const expected = expectedPages[ordinal];

          if (!expected) return yield* fail("Unexpected PYP page checkpoint " + ordinal + ".");

          const saved = yield* step(
            "pyp-page-" + ordinal,
            Effect.gen(function* () {
              const result = yield* work;
              const output = staged.get(ordinal);

              if (!output || output.length !== result.vehicles)
                return yield* fail("PYP page checkpoint lacks its canonical rows.");

              const ref = yield* immutable(
                store,
                prefix + "/pages/" + ordinal + ".json",
                JSON.stringify({
                  manifestSha256,
                  ordinal,
                  yard: expected.yard,
                  page: expected.page,
                  raw: result.raw,
                  vehicles: output,
                }),
              );

              staged.delete(ordinal);

              return ref;
            }),
          );

          const ref = yield* Schema.decodeUnknownEffect(piece, { onExcessProperty: "error" })(
            saved,
          ).pipe(Effect.mapError(() => fail("Invalid durable PYP page checkpoint.")));

          if (ref.key !== prefix + "/pages/" + ordinal + ".json")
            return yield* fail("Durable PYP page checkpoint belongs to a different source page.");

          const bytes = yield* verifiedBytes(store, ref);

          const text = yield* Effect.try({
            try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
            catch: () => fail("Invalid UTF-8 canonical PYP page at " + ref.key),
          });

          const checked = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(canonicalPage), {
            onExcessProperty: "error",
          })(text).pipe(Effect.mapError(() => fail("Invalid canonical PYP page at " + ref.key)));

          if (
            checked.manifestSha256 !== manifestSha256 ||
            checked.ordinal !== ordinal ||
            checked.page !== expected.page ||
            checked.yard !== expected.yard
          )
            return yield* fail("Canonical PYP page does not belong to its source receipt.");

          const counts = { raw: checked.raw, vehicles: checked.vehicles.length };
          pages.push({ ordinal, yard: expected.yard, page: expected.page, ...counts, piece: ref });

          return counts;
        }),
    });

    if (
      pages.length !== expectedPages.length ||
      pages.length !== summary.pages ||
      locations.length !== manifest.chunks.length ||
      locations.length !== summary.chunks
    )
      return yield* fail(
        "PYP closure lacks a staged page or directory. Restore the complete source run.",
      );

    const result = yield* immutable(
      store,
      prefix + "/result.json",
      JSON.stringify({
        version: 1,
        manifestSha256,
        summary,
        locations,
        pages,
      }),
    );

    return { ...summary, manifestSha256, result };
  });
}
