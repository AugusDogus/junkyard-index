import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { PypDailyError, PypDayManifest } from "@junkyard-index/crawlers/pyp-daily";
import {
  type CensusPart,
  CensusPlan,
  CensusVehicle,
  CensusYard,
} from "../publication/contracts.ts";
import { censusPartDigest } from "../publication/digest.ts";
import { sourceQuality } from "../publication/source-policy.ts";
import { PypReplay, type PypArchiveStore } from "./archive.ts";

const hash = PypReplay.fields.manifestSha256;
const uuid = PypReplay.fields.runId;
const count = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));
const clock = count.check(Schema.isLessThanOrEqualTo(8_640_000_000_000_000));
const piece = Schema.Struct({ key: Schema.NonEmptyString, bytes: count, sha256: hash });
const strict = { onExcessProperty: "error" } as const;
const fail = (message: string) => new PypDailyError({ message });

export const PypPublication = Schema.Struct({
  ...PypReplay.fields,
  candidateRunId: uuid,
  resultSha256: hash,
  startedAt: clock,
  ordinaryClock: Schema.Struct({ commitStartedAt: clock, publishedAt: clock }),
  predecessor: Schema.Struct({ publishedAt: clock, accepted: count }),
  accepted: count,
  processed: count,
  rejected: Schema.Literal(0),
  duplicates: count,
  pages: count,
});

export type PypPublication = typeof PypPublication.Type;

const index = Schema.Struct({
  version: Schema.Literal(1),
  manifestSha256: hash,
  summary: Schema.Struct({
    source: Schema.Literal("pyp"),
    day: PypReplay.fields.day,
    runId: uuid,
    yards: count,
    chunks: count,
    pages: count,
    raw: count,
    vehicles: count,
    liveGateDays: Schema.Literal(0),
  }),
  locations: Schema.NonEmptyArray(piece),
  pages: Schema.NonEmptyArray(
    Schema.Struct({
      ordinal: count,
      yard: Schema.NonEmptyString,
      page: count,
      raw: count,
      vehicles: count,
      piece,
    }),
  ),
});

const pageBody = Schema.Struct({
  manifestSha256: hash,
  ordinal: count,
  yard: Schema.NonEmptyString,
  page: count,
  raw: count,
  vehicles: Schema.Array(CensusVehicle).check(Schema.isMaxLength(500)),
});

type Read = PypArchiveStore["read"];

function readJson<A, I>(
  read: Read,
  key: string,
  sha: string,
  max: number,
  schema: Schema.Codec<A, I>,
  exact?: number,
) {
  return Effect.gen(function* () {
    const bytes = yield* read(key, max);

    if (
      bytes.byteLength > max ||
      (exact !== undefined && bytes.byteLength !== exact) ||
      createHash("sha256").update(bytes).digest("hex") !== sha
    )
      return yield* fail(
        "PYP publication object differs from its independently pinned bytes at " + key,
      );

    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => fail("Invalid UTF-8 at " + key),
    });

    return yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(schema),
      strict,
    )(text).pipe(Effect.mapError(() => fail("PYP publication object failed its schema at " + key)));
  });
}

export function openPypArchive(release: PypPublication, read: Read) {
  return Effect.gen(function* () {
    const prefix = "staging/pyp/" + release.day + "/" + release.runId;

    const result = yield* readJson(
      read,
      prefix + "/result.json",
      release.resultSha256,
      4 * 1024 * 1024,
      index,
    );

    const native = yield* readJson(
      read,
      "archive/pyp/" + release.day + "/" + release.runId + "/manifest/" + release.manifestSha256,
      release.manifestSha256,
      16 * 1024 * 1024,
      PypDayManifest,
    );

    const { summary } = result;
    const { commitStartedAt, publishedAt } = release.ordinaryClock;

    if (
      release.runId === release.candidateRunId ||
      native.day !== release.day ||
      native.runId !== release.runId ||
      native.startedAt !== release.startedAt ||
      native.closedAt < native.startedAt ||
      native.closedAt > commitStartedAt ||
      native.chunks.length !== summary.chunks ||
      release.duplicates !== release.processed - release.accepted ||
      release.predecessor.publishedAt >= release.startedAt ||
      new Date(release.startedAt).toISOString().slice(0, 10) !== release.day ||
      commitStartedAt < release.startedAt ||
      publishedAt < commitStartedAt ||
      result.manifestSha256 !== release.manifestSha256 ||
      summary.runId !== release.runId ||
      summary.day !== release.day ||
      summary.chunks !== result.locations.length ||
      summary.pages !== result.pages.length ||
      summary.pages !== release.pages ||
      summary.vehicles !== release.processed ||
      release.accepted > release.processed ||
      result.locations.some((ref, i) => ref.key !== prefix + "/yards/" + i + ".json")
    )
      return yield* fail(
        "PYP replay result disagrees with the accepted ordinary run, clocks or source accounting.",
      );

    const last = result.locations[result.locations.length - 1];

    if (!last) return yield* fail("PYP replay has no final directory.");

    const yards = yield* readJson(
      read,
      last.key,
      last.sha256,
      4 * 1024 * 1024,
      Schema.Array(CensusYard),
      last.bytes,
    );

    const codes = yards.map((y) => y.code).sort();

    if (
      codes.length !== summary.yards ||
      codes.length < 20 ||
      new Set(codes).size !== codes.length ||
      yards.some((y) => y.source !== "pyp")
    )
      return yield* fail("PYP replay directory differs from the sealed store roster.");

    let yard = 0,
      page = 0,
      raw = 0,
      processed = 0;

    for (const [i, entry] of result.pages.entries()) {
      if (
        entry.ordinal !== i ||
        entry.yard !== codes[yard] ||
        entry.page !== page ||
        entry.raw > 500 ||
        entry.vehicles > entry.raw ||
        entry.piece.key !== prefix + "/pages/" + i + ".json"
      )
        return yield* fail(
          "PYP publication is missing an ordered store page or has invalid row counts.",
        );
      raw += entry.raw;
      processed += entry.vehicles;

      if (entry.raw === 500) page++;
      else {
        yard++;
        page = 0;
      }
    }

    if (
      yard !== codes.length ||
      page !== 0 ||
      raw !== summary.raw ||
      processed !== summary.vehicles
    )
      return yield* fail(
        "PYP publication lacks a terminal page or its final raw and processed counts differ.",
      );

    const part = (ordinal: number) =>
      Effect.gen(function* () {
        const entry = result.pages[ordinal];

        if (!entry) return yield* fail("PYP publication requested an unknown page ordinal.");
        const ref = entry.piece;

        const body = yield* readJson(
          read,
          ref.key,
          ref.sha256,
          32 * 1024 * 1024,
          pageBody,
          ref.bytes,
        );

        if (
          body.manifestSha256 !== release.manifestSha256 ||
          body.ordinal !== ordinal ||
          body.page !== entry.page ||
          body.yard !== entry.yard ||
          body.raw !== entry.raw ||
          body.vehicles.length !== entry.vehicles ||
          body.vehicles.some((v) => v.source !== "pyp" || v.locationCode !== entry.yard)
        )
          return yield* fail("PYP canonical rows disagree with their sealed store page.");

        return {
          ordinal,
          yards: ordinal === 0 ? yards : [],
          vehicles: body.vehicles,
          observed: body.vehicles.map(({ vin, locationCode }) => ({ vin, locationCode })),
          raw: body.raw,
          processed: body.vehicles.length,
          rejected: 0,
        } satisfies CensusPart;
      });

    return { part, codes, raw };
  });
}

export const pypCensusIdentity = (release: PypPublication) => ({
  source: "pyp" as const,
  day: release.day,
  runId: release.candidateRunId,
  closureSha256: createHash("sha256").update(JSON.stringify(release)).digest("hex"),
});

export function preparePypCensus(
  release: PypPublication,
  archive: Effect.Success<ReturnType<typeof openPypArchive>>,
) {
  return Effect.gen(function* () {
    const first = yield* archive.part(0);
    const hashes = [censusPartDigest(first)];

    for (let i = 1; i < release.pages; i++) hashes.push(censusPartDigest(yield* archive.part(i)));

    const manifest = yield* Schema.decodeUnknownEffect(CensusPlan)({
      ...pypCensusIdentity(release),
      startedAt: release.startedAt,
      ordinaryClock: release.ordinaryClock,
      priorAccepted: release.predecessor.accepted,
      previousPublishedAt: release.predecessor.publishedAt,
      parts: hashes,
      yards: archive.codes.map((code) => ({ code, disposition: "accepted" })),
      expected: {
        raw: archive.raw,
        processed: release.processed,
        rejected: 0,
        unique: release.accepted,
      },
    });

    const problem = sourceQuality(manifest, null);

    if (problem) return yield* fail(problem);

    return manifest;
  });
}
