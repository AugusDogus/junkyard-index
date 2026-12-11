import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import sharp from "sharp";
import { DonorPhoto, DonorPhotoOversized } from "./donor-photo";
import { donorPhotoResponse } from "./donor-photo-response";
import { DonorPhotoStore } from "./donor-photo-store";

const jpeg = await sharp({
  create: { width: 8, height: 8, channels: 3, background: "red" },
})
  .jpeg()
  .toBuffer();
const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
// Shaped like Utah Ogden A035669 (Dec 10): a 5712x4284 phone photo above
// both storage bounds.
const phone = await sharp({
  create: {
    width: 5712,
    height: 4284,
    channels: 3,
    background: "gray",
    noise: { type: "gaussian", mean: 128, sigma: 16 },
  },
})
  .jpeg({ quality: 80 })
  .toBuffer();
const flat = (
  width: number,
  height: number,
  background: string | { r: number; g: number; b: number; alpha: number },
  channels: 3 | 4 = 3,
) => sharp({ create: { width, height, channels, background } });

test("downscales a 24 MP JPEG above both bounds and addresses the stored bytes", async () => {
  expect(phone.length).toBeGreaterThan(DonorPhoto.maximumBytes);
  const photo = await DonorPhoto.parse(phone);
  const metadata = await sharp(photo.bytes).metadata();
  expect(photo.mime).toBe("image/jpeg");
  expect(metadata.format).toBe("jpeg");
  expect([metadata.width, metadata.height]).toEqual([2560, 1920]);
  expect(photo.bytes.length).toBeLessThanOrEqual(DonorPhoto.maximumBytes);
  expect(photo.hash).toBe(sha256(photo.bytes));
  const source = DonorPhoto.source(photo);
  expect(photo.kind).toBe("downscaled");
  expect(source.hash).toBe(sha256(phone));
  expect(source.bytes.equals(phone)).toBe(true);
  expect(source.mime).toBe("image/jpeg");
});

test("re-crawling the same oversized photo stores the same bytes under the same hash", async () => {
  const store = DonorPhotoStore.memory();
  const [first, second] = await Promise.all([
    DonorPhoto.parse(phone),
    DonorPhoto.parse(Buffer.from(phone)),
  ]);
  expect(second.hash).toBe(first.hash);
  expect(second.bytes.equals(first.bytes)).toBe(true);
  expect(await store.save(phone)).toBe(first.hash);
  // A stored downscale is within bounds, so reading it back never re-encodes.
  expect(await store.save(first.bytes)).toBe(first.hash);
  expect((await store.load(first.hash))?.bytes.equals(first.bytes)).toBe(true);
  const response = await donorPhotoResponse(first.hash, store);
  expect(sha256(new Uint8Array(await response.arrayBuffer()))).toBe(first.hash);
});

test("downscales a byte-oversized JPEG below the pixel bound without enlarging it", async () => {
  const dense = await sharp({
    create: {
      width: 2000,
      height: 1500,
      channels: 3,
      background: "gray",
      noise: { type: "gaussian", mean: 128, sigma: 60 },
    },
  })
    .jpeg({ quality: 100 })
    .toBuffer();
  expect(dense.length).toBeGreaterThan(DonorPhoto.maximumBytes);
  const photo = await DonorPhoto.parse(dense);
  const metadata = await sharp(photo.bytes).metadata();
  expect([metadata.width, metadata.height]).toEqual([2000, 1500]);
  expect(photo.bytes.length).toBeLessThanOrEqual(DonorPhoto.maximumBytes);
});

test("applies EXIF orientation before discarding source metadata", async () => {
  const rotated = await flat(6000, 4000, "white")
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const metadata = await sharp(
    (await DonorPhoto.parse(rotated)).bytes,
  ).metadata();
  expect([metadata.width, metadata.height]).toEqual([1707, 2560]);
  expect(metadata.orientation ?? 1).toBe(1);
});

test("keeps sources that differ only in metadata distinct after downscaling", async () => {
  // Same pixels, plus a JPEG comment segment after the SOI marker.
  const comment = Buffer.from("re-uploaded by the yard");
  const length = Buffer.alloc(2);
  length.writeUInt16BE(comment.length + 2);
  const twin = Buffer.concat([
    phone.subarray(0, 2),
    Buffer.from([0xff, 0xfe]),
    length,
    comment,
    phone.subarray(2),
  ]);
  const [first, second] = await Promise.all([
    DonorPhoto.parse(phone),
    DonorPhoto.parse(twin),
  ]);
  expect(DonorPhoto.source(second).hash).not.toBe(
    DonorPhoto.source(first).hash,
  );
  expect(second.hash).not.toBe(first.hash);
  expect(
    (await sharp(first.bytes).metadata()).exif?.toString("latin1"),
  ).toContain(DonorPhoto.source(first).hash);
});

test("keeps PNG only when an oversized source has alpha", async () => {
  const translucent = await flat(
    5000,
    4000,
    { r: 0, g: 0, b: 255, alpha: 0.5 },
    4,
  )
    .png()
    .toBuffer();
  const kept = await DonorPhoto.parse(translucent);
  const metadata = await sharp(kept.bytes).metadata();
  expect(kept.mime).toBe("image/png");
  expect([metadata.format, metadata.hasAlpha]).toEqual(["png", true]);
  expect([metadata.width, metadata.height]).toEqual([2560, 2048]);
  const opaque = await DonorPhoto.parse(
    await flat(5000, 4000, "blue").png().toBuffer(),
  );
  expect(opaque.mime).toBe("image/jpeg");
  expect(DonorPhoto.source(opaque).mime).toBe("image/png");
  expect((await sharp(opaque.bytes).metadata()).format).toBe("jpeg");
});

test("re-encodes an opaque RGBA PNG as JPEG", async () => {
  const rgba = await flat(5000, 4000, { r: 0, g: 0, b: 255, alpha: 1 }, 4)
    .png()
    .toBuffer();
  expect((await sharp(rgba).metadata()).hasAlpha).toBe(true);
  const photo = await DonorPhoto.parse(rgba);
  expect(photo.mime).toBe("image/jpeg");
  expect((await sharp(photo.bytes).metadata()).format).toBe("jpeg");
});

test("rejects a truncated oversized JPEG instead of storing a partial downscale", async () => {
  const truncated = phone.subarray(0, Math.floor(phone.length / 2));
  const error = await DonorPhoto.parse(truncated).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(DonorPhotoOversized);
});

test("skips sources beyond the decode and download guards as typed oversized photos", async () => {
  const huge = await flat(10_001, 10_000, "white").jpeg().toBuffer();
  const skipped = [
    () => DonorPhoto.parse(huge),
    () => DonorPhoto.parse(Buffer.alloc(DonorPhoto.maximumSourceBytes + 1)),
    () =>
      DonorPhoto.read(
        new Response(new Uint8Array(1), {
          headers: {
            "content-type": "image/jpeg",
            "content-length": String(DonorPhoto.maximumSourceBytes + 1),
          },
        }),
      ),
  ];
  for (const photo of skipped)
    expect(await photo().catch((e: unknown) => e)).toBeInstanceOf(
      DonorPhotoOversized,
    );
});

test("skips a well-formed image above sharp's default pixel limit as oversized", async () => {
  // 20000x15000 8-bit grayscale of zeros: 300 MP in about 290 KB.
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])));
    return Buffer.concat([length, Buffer.from(type), data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(20_000, 0);
  ihdr.writeUInt32BE(15_000, 4);
  ihdr[8] = 8;
  const gray = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.alloc(20_001 * 15_000))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  expect(gray.length).toBeLessThan(DonorPhoto.maximumBytes);
  const error = await DonorPhoto.parse(gray).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(DonorPhotoOversized);
  expect(error instanceof DonorPhotoOversized && error.bound).toBe("pixels");
});

test("skips a photo that still exceeds the byte bound after the lower-quality pass", async () => {
  const noisy = await sharp({
    create: {
      width: 2560,
      height: 2048,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0.5 },
      noise: { type: "gaussian", mean: 128, sigma: 80 },
    },
  })
    .png({ compressionLevel: 1 })
    .toBuffer();
  expect(noisy.length).toBeLessThanOrEqual(DonorPhoto.maximumSourceBytes);
  const error = await DonorPhoto.parse(noisy).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(DonorPhotoOversized);
  expect(error instanceof DonorPhotoOversized && error.bound).toBe("encoded");
}, 30_000);

test("in-bound photos keep their original bytes and identity", async () => {
  const photo = await DonorPhoto.parse(jpeg);
  expect(photo.kind).toBe("original");
  expect(DonorPhoto.source(photo)).toBe(photo);
  expect(photo.bytes.equals(jpeg)).toBe(true);
});

test("preserves original JPEG bytes and serves them independently of their source", async () => {
  const store = DonorPhotoStore.memory();
  const sourceBytes = Buffer.from(jpeg);
  const hash = await store.save(sourceBytes);
  sourceBytes.fill(0);
  const response = await donorPhotoResponse(hash, store);
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer()).equals(jpeg)).toBe(true);
  expect(hash).toBe(createHash("sha256").update(jpeg).digest("hex"));
  expect(response.headers.get("content-type")).toBe("image/jpeg");
  expect(response.headers.get("cache-control")).toContain("immutable");
  expect(response.headers.get("etag")).toBe(`"${hash}"`);
  const loaded = await store.load(hash);
  loaded?.bytes.fill(0);
  expect((await store.load(hash))?.bytes).toEqual(jpeg);
});

test("invalid hashes never reach the store and absent photos return 404", async () => {
  let reads = 0;
  const store: DonorPhotoStore = {
    ...DonorPhotoStore.memory(),
    save: async () => {
      throw new Error("not used");
    },
    load: async () => {
      reads++;
      return null;
    },
  };
  for (const hash of ["../private", "", "F".repeat(64), "a".repeat(65)])
    expect((await donorPhotoResponse(hash, store)).status).toBe(404);
  expect(reads).toBe(0);
  expect((await donorPhotoResponse("a".repeat(64), store)).status).toBe(404);
  expect(reads).toBe(1);
});

test("unavailable storage never redirects to the provider or returns an image-shaped success", async () => {
  const response = await donorPhotoResponse("a".repeat(64), {
    ...DonorPhotoStore.memory(),
    save: async () => {
      throw new Error("not used");
    },
    load: async () => {
      throw new Error("offline");
    },
  });
  expect(response.status).toBe(503);
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("cache-control")).toBe("no-store");
});

test.each([
  Buffer.alloc(0),
  Buffer.from("<html>challenge</html>"),
  Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  jpeg.subarray(0, Math.floor(jpeg.length / 2)),
  Buffer.alloc(DonorPhoto.maximumBytes + 1),
])("rejects malformed and truncated photos", async (bytes) => {
  await expect(DonorPhoto.parse(bytes)).rejects.toThrow();
});

test("preserves native PNG bytes and serves their actual MIME", async () => {
  const png = await sharp(jpeg).png().toBuffer();
  const store = DonorPhotoStore.memory();
  const hash = await store.save(png);
  const response = await donorPhotoResponse(hash, store);
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(Buffer.from(await response.arrayBuffer()).equals(png)).toBe(true);
  expect(hash).toBe(createHash("sha256").update(png).digest("hex"));
  expect(
    (
      await DonorPhoto.read(
        new Response(new Uint8Array(png), {
          headers: { "content-type": "image/png" },
        }),
      )
    ).mime,
  ).toBe("image/png");
});

test("rejects unsupported formats", async () => {
  const webp = await sharp(jpeg).webp().toBuffer();
  await expect(DonorPhoto.parse(webp)).rejects.toThrow("JPEG or PNG");
});

test("bounds streamed bodies even when Content-Length is missing", async () => {
  let cancelled = false;
  let streamed = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      streamed += 1_000_001;
      controller.enqueue(new Uint8Array(1_000_001));
    },
    cancel() {
      cancelled = true;
    },
  });
  await expect(
    DonorPhoto.read(
      new Response(stream, {
        headers: { "content-type": "image/jpeg" },
      }),
    ),
  ).rejects.toThrow("download bound");
  expect(cancelled).toBe(true);
  expect(streamed).toBeLessThanOrEqual(
    DonorPhoto.maximumSourceBytes + 1_000_001,
  );
});

test("accepts a complete JPEG and rejects partial or misleading responses", async () => {
  const headers = {
    "content-type": "image/jpeg",
    "content-length": String(jpeg.length),
  };
  expect(
    (await DonorPhoto.read(new Response(new Uint8Array(jpeg), { headers })))
      .bytes,
  ).toEqual(jpeg);
  for (const response of [
    new Response(new Uint8Array(jpeg), { status: 206, headers }),
    new Response(new Uint8Array(jpeg), {
      headers: { ...headers, "content-range": "bytes 0-99/200" },
    }),
    new Response(new Uint8Array(jpeg), {
      headers: { ...headers, "content-type": "image/png" },
    }),
    new Response(new Uint8Array(jpeg), {
      headers: { ...headers, "content-length": "3" },
    }),
    new Response(new Uint8Array(jpeg), {
      headers: { ...headers, "content-length": "NaN" },
    }),
  ])
    await expect(DonorPhoto.read(response)).rejects.toThrow();
});

test("never classifies malformed bodies as oversized", async () => {
  const malformed = [
    () => DonorPhoto.parse(Buffer.alloc(DonorPhoto.maximumBytes + 1)),
    () => DonorPhoto.parse(Buffer.from("<html>challenge</html>")),
    () =>
      DonorPhoto.read(
        new Response("<html>challenge</html>", {
          headers: { "content-type": "text/html" },
        }),
      ),
  ];
  for (const photo of malformed)
    expect(await photo().catch((e: unknown) => e)).not.toBeInstanceOf(
      DonorPhotoOversized,
    );
});
