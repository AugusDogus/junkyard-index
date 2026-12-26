import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpServerRequest } from "effect/http";
import {
  readDonorPhoto,
  readDonorPhotoReference,
  storeDonorPhoto,
  storeDonorPhotoReference,
  type DonorPhotoWriter,
} from "./donor-photo-write.ts";

const sampleJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const sampleHash = createHash("sha256").update(sampleJpeg).digest("hex");

function runWrite(pathname: string, body: Uint8Array<ArrayBuffer>, bucket: DonorPhotoWriter) {
  const req = new Request(`https://api.example${pathname}`, {
    method: "PUT",
    body,
  });

  return Effect.runPromise(
    storeDonorPhoto(pathname, bucket).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
    ),
  );
}

test("storeDonorPhoto validates magic bytes and sha256 before writing to R2", async () => {
  const stored = new Map<string, { bytes: Uint8Array; contentType?: string }>();

  const bucket: DonorPhotoWriter = {
    put: (key, value, options) =>
      Effect.sync(() => {
        stored.set(key, {
          bytes: value,
          ...(options?.httpMetadata?.contentType
            ? { contentType: options.httpMetadata.contentType }
            : undefined),
        });
      }),
    get: (key) =>
      Effect.sync(() => {
        const entry = stored.get(key);

        if (!entry) return null;

        return {
          size: entry.bytes.byteLength,
          ...(entry.contentType ? { httpMetadata: { contentType: entry.contentType } } : undefined),
          bytes: () => Effect.succeed(entry.bytes),
          text: () => Effect.succeed(new TextDecoder().decode(entry.bytes)),
        };
      }),
  };

  const ok = await runWrite(`/internal/donor-photos/${sampleHash}`, sampleJpeg, bucket);
  expect(ok.status).toBe(204);
  expect(stored.get(`donor-photos/${sampleHash}`)?.contentType).toBe("image/jpeg");

  const readBack = await Effect.runPromise(
    readDonorPhoto(`/internal/donor-photos/${sampleHash}`, bucket),
  );

  expect(readBack.status).toBe(200);

  const missingPhoto = await Effect.runPromise(
    readDonorPhoto(`/internal/donor-photos/${"1".repeat(64)}`, bucket),
  );

  expect(missingPhoto.status).toBe(404);

  const refKey = createHash("sha256").update("https://yard.example/photo.jpg").digest("hex");

  const putRefReq = new Request(`https://api.example/internal/donor-photo-references/${refKey}`, {
    method: "PUT",
    body: sampleHash,
  });

  const putRef = await Effect.runPromise(
    storeDonorPhotoReference(`/internal/donor-photo-references/${refKey}`, bucket).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(putRefReq),
      ),
    ),
  );

  expect(putRef.status).toBe(204);

  const readRef = await Effect.runPromise(
    readDonorPhotoReference(`/internal/donor-photo-references/${refKey}`, bucket),
  );

  expect(readRef.status).toBe(200);

  const wrongHash = await runWrite(`/internal/donor-photos/${"0".repeat(64)}`, sampleJpeg, bucket);
  expect(wrongHash.status).toBe(400);

  const notImage = new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e]);
  const notImageHash = createHash("sha256").update(notImage).digest("hex");
  const badMagic = await runWrite(`/internal/donor-photos/${notImageHash}`, notImage, bucket);
  expect(badMagic.status).toBe(400);
});
