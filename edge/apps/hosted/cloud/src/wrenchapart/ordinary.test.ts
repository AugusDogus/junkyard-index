import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { walkWrenchApart } from "@junkyard-index/crawlers/wrenchapart-census";
import { Effect, Result, Schema } from "effect";
import { closeOrdinaryWrenchApart } from "./ordinary.ts";
import { WrenchApartManifest } from "./publish.ts";

const day = "2026-11-30";
const startedAt = Date.parse(day + "T09:00:00Z");
const sourceStartedAt = startedAt + 100;
const acceptedAt = startedAt + 1000;
const origin = "https://api.wrenchapart.com";
const digest = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");
const encode = (data: Schema.Json) => Buffer.from(JSON.stringify(data));

function document(path: string, receivedAt: number, value: Schema.Json) {
  const body = encode(value);

  return {
    url: origin + path,
    status: 200,
    contentRange: null,
    link: null,
    receivedAt,
    bytes: body.length,
    sha256: digest(body),
    bodyBase64: body.toString("base64"),
  };
}

function fixture(catalogAt = sourceStartedAt + 20) {
  const identity = { version: 1, day, runId: "fixture-run" };

  const chunk = {
    ...identity,
    afterLocationId: 0,
    locationId: 2,
    directory: document("/locations", sourceStartedAt + 10, [
      { id: 2, name: "Austin", city: "Del Valle", state: "TX", geoLat: 30, geoLng: -97 },
    ]),
    catalog: document("/v1/vehicles?locationId=2", catalogAt, [
      {
        yard: 2,
        vin: "FIXTURE-VIN",
        modelYear: 2015,
        make: { name: "Nissan" },
        model: { name: "Maxima" },
      },
    ]),
  };

  const bytes = gzipSync(encode(chunk));
  const sha256 = digest(bytes);

  const accepted = encode({
    ...identity,
    source: "wrenchapart",
    sourceRunId: "fixture-run:wrenchapart",
    startedAt: sourceStartedAt,
    acceptedAt,
    pages: 1,
    uniqueVehicles: 1,
    vinYardSha256: digest(encode([["FIXTURE-VIN", "2"]])),
    chunks: [{ day, afterLocationId: 0, locationId: 2, sha256 }],
  });

  const control = {
    runId: identity.runId,
    sourceRunId: "fixture-run:wrenchapart",
    startedAt,
    sourceStartedAt,
    commitStartedAt: startedAt + 2000,
    publishedAt: startedAt + 4000,
    pages: 1,
    uniqueVehicles: 1,
  };

  return {
    accepted,
    control,
    bytes,
    read: (key: string, maximum: number) => {
      expect(key).toBe("chunks/2-" + sha256 + ".json.gz");
      expect(bytes.length).toBeLessThan(maximum);

      return Effect.succeed(bytes);
    },
  };
}

test("closes winning response bytes against the accepted source and published parent clocks", async () => {
  const { accepted, control, read } = fixture();

  const result = await Effect.runPromise(
    closeOrdinaryWrenchApart(accepted, digest(accepted), JSON.stringify(control), read),
  );

  const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(WrenchApartManifest))(
    result.manifest,
  );

  expect(manifest.startedAt).toBe(control.startedAt);
  expect(manifest.ordinary).toEqual({
    commitStartedAt: control.commitStartedAt,
    publishedAt: control.publishedAt,
    uniqueVehicles: 1,
    vinYardSha256: digest(encode([["FIXTURE-VIN", "2"]])),
  });

  await Effect.runPromise(
    walkWrenchApart(manifest.responses, (value) =>
      Effect.sync(() => expect(value.vehicles[0]?.vin).toBe("FIXTURE-VIN")),
    ).pipe(Effect.provide(result.reader)),
  );

  const fallback = await Effect.runPromise(
    closeOrdinaryWrenchApart(
      accepted,
      digest(accepted),
      JSON.stringify({ ...control, commitStartedAt: null }),
      read,
    ),
  );

  const manifestWithFallback = Schema.decodeUnknownSync(Schema.fromJsonString(WrenchApartManifest))(
    fallback.manifest,
  );

  expect(manifestWithFallback.ordinary?.commitStartedAt).toBe(startedAt);
  expect(fallback.digest).not.toBe(result.digest);
});

test("withholds mixed run IDs, invented counts, bad clocks and changed archived bytes", async () => {
  const { accepted, control, read, bytes } = fixture();

  for (const candidate of [
    { ...control, runId: "another-run" },
    { ...control, sourceRunId: "another-run:wrenchapart" },
    { ...control, uniqueVehicles: 2 },
    { ...control, publishedAt: control.commitStartedAt - 1 },
    { ...control, commitStartedAt: control.startedAt - 1 },
  ]) {
    const outcome = await Effect.runPromise(
      Effect.result(
        closeOrdinaryWrenchApart(accepted, digest(accepted), JSON.stringify(candidate), read),
      ),
    );

    expect(Result.isFailure(outcome)).toBe(true);
  }

  const corrupt = Buffer.from(bytes);
  corrupt[0] = 0;

  await expect(
    Effect.runPromise(
      closeOrdinaryWrenchApart(accepted, digest(accepted), JSON.stringify(control), () =>
        Effect.succeed(corrupt),
      ),
    ),
  ).rejects.toThrow("differs from its winning receipt");

  const late = fixture(Date.parse("2026-12-01T00:00:00Z"));

  await expect(
    Effect.runPromise(
      closeOrdinaryWrenchApart(
        late.accepted,
        digest(late.accepted),
        JSON.stringify(late.control),
        late.read,
      ),
    ),
  ).rejects.toThrow("timestamps disagree");
});
