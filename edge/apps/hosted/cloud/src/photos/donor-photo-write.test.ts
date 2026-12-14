import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpServerRequest } from "effect/http";
import { storeDonorPhoto, type DonorPhotoWriter } from "./donor-photo-write.ts";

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
  };

  const ok = await runWrite(`/internal/donor-photos/${sampleHash}`, sampleJpeg, bucket);
  expect(ok.status).toBe(204);
  expect(stored.get(`donor-photos/${sampleHash}`)?.contentType).toBe("image/jpeg");

  const wrongHash = await runWrite(`/internal/donor-photos/${"0".repeat(64)}`, sampleJpeg, bucket);
  expect(wrongHash.status).toBe(400);

  const notImage = new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e]);
  const notImageHash = createHash("sha256").update(notImage).digest("hex");
  const badMagic = await runWrite(`/internal/donor-photos/${notImageHash}`, notImage, bucket);
  expect(badMagic.status).toBe(400);
});
