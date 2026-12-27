import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { HttpServerRequest } from "effect/http";
import {
  DONOR_PHOTOS_LIFECYCLE_RULES,
  MIRRORED_PHOTO_R2_PREFIX,
  MIRRORED_PHOTO_RETENTION_SECONDS,
} from "./bucket.ts";
import {
  readDonorPhoto,
  readDonorPhotoReference,
  readMirroredPhoto,
  storeDonorPhoto,
  storeDonorPhotoReference,
  storeMirroredPhoto,
  type DonorPhotoWriter,
} from "./donor-photo-write.ts";
import { preservedPhotoResponse } from "./photo-response.ts";

const sampleJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const sampleHash = createHash("sha256").update(sampleJpeg).digest("hex");

function makeMemoryBucket() {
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

  return { stored, bucket };
}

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

function runMirroredWrite(
  pathname: string,
  body: Uint8Array<ArrayBuffer>,
  bucket: DonorPhotoWriter,
) {
  const req = new Request(`https://api.example${pathname}`, {
    method: "PUT",
    body,
  });

  return Effect.runPromise(
    storeMirroredPhoto(pathname, bucket).pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
    ),
  );
}

test("storeDonorPhoto validates magic bytes and sha256 before writing to R2", async () => {
  const { stored, bucket } = makeMemoryBucket();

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

test("DonorPhotos lifecycle rule matches ONLY mirrored-photos/ (150 days) and never touches donor-photos/ bounty proofs", async () => {
  expect(DONOR_PHOTOS_LIFECYCLE_RULES).toHaveLength(1);
  const rule = DONOR_PHOTOS_LIFECYCLE_RULES[0];
  expect(rule?.prefix).toBe("mirrored-photos/");
  expect(MIRRORED_PHOTO_R2_PREFIX).toBe("mirrored-photos/");
  expect(MIRRORED_PHOTO_RETENTION_SECONDS).toBe(12_960_000);
  expect(rule?.deleteObjectsTransition.condition).toEqual({
    type: "Age",
    maxAge: 150 * 24 * 60 * 60,
  });

  const mirroredKey = `mirrored-photos/2026-12/${sampleHash}`;
  const bountyProofKey = `donor-photos/${sampleHash}`;

  expect(DONOR_PHOTOS_LIFECYCLE_RULES.some((r) => mirroredKey.startsWith(r.prefix))).toBe(true);
  expect(DONOR_PHOTOS_LIFECYCLE_RULES.some((r) => bountyProofKey.startsWith(r.prefix))).toBe(false);

  // Verify month-bucketed mirrored write/read and public /api/inventory-photos/m/YYYY-MM/<hash>
  // coexist cleanly alongside permanent /api/inventory-photos/<hash> bounty proof reads.
  const { stored, bucket } = makeMemoryBucket();

  const permWrite = await runWrite(`/internal/donor-photos/${sampleHash}`, sampleJpeg, bucket);
  expect(permWrite.status).toBe(204);

  const mirWrite = await runMirroredWrite(
    `/internal/mirrored-photos/2026-12/${sampleHash}`,
    sampleJpeg,
    bucket,
  );

  expect(mirWrite.status).toBe(204);
  expect(stored.has(`mirrored-photos/2026-12/${sampleHash}`)).toBe(true);
  expect(stored.has(`donor-photos/${sampleHash}`)).toBe(true);

  const badMonth = await runMirroredWrite(
    `/internal/mirrored-photos/2026-13/${sampleHash}`,
    sampleJpeg,
    bucket,
  );

  expect(badMonth.status).toBe(400);

  const mirRead = await Effect.runPromise(
    readMirroredPhoto(`/internal/mirrored-photos/2026-12/${sampleHash}`, bucket),
  );

  expect(mirRead.status).toBe(200);

  const readBucket = {
    get: (key: string) => bucket.get?.(key) ?? Effect.succeed(null),
  };

  const publicPerm = await Effect.runPromise(
    preservedPhotoResponse(`/api/inventory-photos/${sampleHash}`, readBucket).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request(`https://junkyardindex.com/api/inventory-photos/${sampleHash}`),
        ),
      ),
    ),
  );

  expect(publicPerm.status).toBe(200);

  const publicMir = await Effect.runPromise(
    preservedPhotoResponse(`/api/inventory-photos/m/2026-12/${sampleHash}`, readBucket).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request(`https://junkyardindex.com/api/inventory-photos/m/2026-12/${sampleHash}`),
        ),
      ),
    ),
  );

  expect(publicMir.status).toBe(200);

  const publicBadMonth = await Effect.runPromise(
    preservedPhotoResponse(`/api/inventory-photos/m/2026-00/${sampleHash}`, readBucket).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request(`https://junkyardindex.com/api/inventory-photos/m/2026-00/${sampleHash}`),
        ),
      ),
    ),
  );

  expect(publicBadMonth.status).toBe(404);
});
