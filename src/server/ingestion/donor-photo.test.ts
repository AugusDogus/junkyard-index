import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { DonorPhoto, DonorPhotoOversized } from "./donor-photo";
import { DonorPhotoStore } from "./donor-photo-store";

const jpeg = await sharp({
  create: { width: 8, height: 8, channels: 3, background: "red" },
})
  .jpeg()
  .toBuffer();

test("preserves original JPEG bytes independently of their source", async () => {
  const store = DonorPhotoStore.memory();
  const sourceBytes = Buffer.from(jpeg);
  const hash = await store.save(sourceBytes);
  sourceBytes.fill(0);
  expect(hash).toBe(createHash("sha256").update(jpeg).digest("hex"));
  const loaded = await store.load(hash);
  expect(loaded?.bytes).toEqual(jpeg);
  expect(loaded?.mime).toBe("image/jpeg");
  loaded?.bytes.fill(0);
  expect((await store.load(hash))?.bytes).toEqual(jpeg);
});

test("only a lowercase SHA-256 is a photo hash", () => {
  for (const hash of ["../private", "", "F".repeat(64), "a".repeat(65)])
    expect(DonorPhoto.validHash(hash)).toBe(false);
  expect(DonorPhoto.validHash("a".repeat(64))).toBe(true);
});

test.each([
  Buffer.alloc(0),
  Buffer.from("<html>challenge</html>"),
  Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  jpeg.subarray(0, Math.floor(jpeg.length / 2)),
  Buffer.alloc(DonorPhoto.maximumBytes + 1),
])("rejects malformed, truncated and oversized photos", async (bytes) => {
  await expect(DonorPhoto.parse(bytes)).rejects.toThrow();
});

test("preserves native PNG bytes and their actual MIME", async () => {
  const png = await sharp(jpeg).png().toBuffer();
  const store = DonorPhotoStore.memory();
  const hash = await store.save(png);
  const loaded = await store.load(hash);
  expect(loaded?.mime).toBe("image/png");
  expect(loaded?.bytes).toEqual(png);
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
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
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
  ).rejects.toThrow("byte bound");
  expect(cancelled).toBe(true);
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

test("classifies only well-formed byte or pixel overages as oversized", async () => {
  const large = await sharp({
    create: { width: 4001, height: 4000, channels: 3, background: "white" },
  })
    .jpeg()
    .toBuffer();
  const oversized = [
    () => DonorPhoto.parse(large),
    () => DonorPhoto.parse(Buffer.alloc(DonorPhoto.maximumBytes + 1)),
    () =>
      DonorPhoto.read(
        new Response(new Uint8Array(1), {
          headers: {
            "content-type": "image/jpeg",
            "content-length": "6437791",
          },
        }),
      ),
  ];
  for (const photo of oversized)
    expect(await photo().catch((e: unknown) => e)).toBeInstanceOf(
      DonorPhotoOversized,
    );
  const malformed = [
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
