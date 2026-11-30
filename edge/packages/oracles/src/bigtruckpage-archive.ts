import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { CaptureFailed } from "./private-capture.ts";

const keys = ["native05", "native15", "native16", "native17", "native19", "native20", "native21"];
const seller = "https://bigtruckpage.com/sellers/misiuk-motors-llc";
const catalog = seller + "/dismantling-trucks";

const urls = [
  seller,
  catalog,
  catalog + "?page=2",
  catalog + "?page=3",
  catalog,
  catalog + "?page=2",
  catalog + "?page=3",
];

const directory = "parallel-il-mo-ks/mo-specialty-rv56";
const nativeReference = "parallel-ny-nj-de/misiuk-canonical45/closing-oracle";
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const failure = (message: string) => new CaptureFailed({ message });

const contents = (file: string) =>
  Effect.tryPromise({
    try: () => Bun.file(file).bytes(),
    catch: () => failure("Cannot read the private BigTruckPage archive file " + file),
  });

const utf8 = (bytes: Uint8Array) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => failure("BigTruckPage archive contains invalid UTF-8."),
  });

export const readTruckJson = <S extends Schema.Top>(file: string, schema: S) =>
  contents(file).pipe(
    Effect.flatMap(utf8),
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
  );

const pin = { bytes: Schema.Int, sha256: Schema.String };

const Receipt = Schema.Struct({
  ...pin,
  url: Schema.String,
  finalUrl: Schema.String,
  method: Schema.Literal("GET"),
  status: Schema.Literal(200),
  redirectUrl: Schema.Null,
  curlExitCode: Schema.Literal(0),
  curlError: Schema.Literal(""),
  runnerError: Schema.Null,
  httpResponseReceived: Schema.Literal(true),
  bodyComplete: Schema.Literal(true),
});

const object = Schema.Record(Schema.String, Schema.Json);

const Native = Schema.Struct({
  records: Schema.Array(object).check(Schema.isBetweenLength(48, 48)),
});

const Rejects = Schema.Array(
  Schema.Struct({
    nativeListingId: Schema.String,
    row: Schema.Int,
    inventoryVin: Schema.String,
    canonical: Schema.Null,
  }),
);

const Manifest = Schema.Struct({
  sourceProfile: Schema.Literal(seller),
  sourceCatalog: Schema.Literal(catalog),
  acceptedRequiredUnique: Schema.Literal(48),
  actualRequiredRejects: Schema.Literal(2),
  pageRows: Schema.Tuple([Schema.Literal(20), Schema.Literal(20), Schema.Literal(10)]),
  stableAllPagesByteIdentical: Schema.Literal(true),
  nativePhysicalTuple: Schema.Struct({
    name: Schema.String,
    address: Schema.String,
    phone: Schema.String,
    matchedThirdPartyBusinessPoint: Schema.Struct({
      latitude: Schema.Number,
      longitude: Schema.Number,
    }),
  }),
});

export const loadTruckArchive = (root: string) =>
  Effect.gen(function* () {
    const independent = join(root, "parent-bigtruckpage-independent01");
    const rawPins = yield* contents(join(independent, "input-pins.json"));

    if (sha256(rawPins) !== "37810632e6de59e7e228d9be584fa6834a1df4146f1dfcf46152475f5b34d471")
      return yield* failure("BigTruckPage independent input manifest digest changed.");

    const { pins } = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(
        Schema.Struct({
          pins: Schema.Array(Schema.Struct({ ...pin, file: Schema.String })),
        }),
      ),
    )(yield* utf8(rawPins));

    const verified = (name: string, original: string) =>
      Effect.gen(function* () {
        const file = "inputs/" + name;
        const expected = pins.find((p) => p.file === file);

        if (!expected) return yield* failure("Missing independent pin for " + file);

        const copy = yield* contents(join(independent, file));
        const raw = yield* contents(join(root, original));

        if (
          ![copy, raw].every(
            (bytes) => bytes.length === expected.bytes && sha256(bytes) === expected.sha256,
          )
        )
          return yield* failure(
            "BigTruckPage archived bytes disagree with the independent pin for " + file,
          );

        return { raw, expected };
      });

    const json = <S extends Schema.Top>(name: string, original: string, schema: S) =>
      verified(name, original).pipe(
        Effect.flatMap(({ raw }) => utf8(raw)),
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
      );

    const native = yield* json(
      "oracle.json",
      join(nativeReference, "canonical-reference.json"),
      Native,
    );

    const rejects = yield* json(
      "required-rejects.json",
      join(nativeReference, "required-rejects.json"),
      Rejects,
    );

    const manifest = yield* json(
      "capture-manifest-final.json",
      join(directory, "capture-manifest-final.json"),
      Manifest,
    );

    const documents = yield* Effect.forEach(keys, (key, ordinal) =>
      Effect.gen(function* () {
        const path = join(root, directory, key);
        const { raw, expected } = yield* verified(key + ".body", join(directory, key + ".body"));
        const receipt = yield* readTruckJson(path + ".receipt.json", Receipt);
        const headers = yield* utf8(yield* contents(path + ".headers"));
        const lengths = [...headers.matchAll(/^content-length:\s*(\d+)\s*$/gim)];
        const types = [...headers.matchAll(/^content-type:\s*([^\r\n]+)$/gim)];
        const url = urls[ordinal];

        if (
          !url ||
          receipt.url !== url ||
          receipt.finalUrl !== url ||
          receipt.bytes !== expected.bytes ||
          receipt.sha256 !== expected.sha256 ||
          !/^HTTP\/2 200\s*\r?\n/.test(headers) ||
          lengths.length !== 1 ||
          Number(lengths[0]?.[1]) !== raw.length ||
          types.length !== 1 ||
          types[0]?.[1]?.trim() !== "text/html; charset=utf-8" ||
          /^(?:location|content-range):/im.test(headers)
        )
          return yield* failure(
            "BigTruckPage HTTP receipt does not establish a complete native document for " + key,
          );

        return { url, html: yield* utf8(raw), bytes: raw.length };
      }),
    );

    return { native, rejects, manifest, documents };
  });
