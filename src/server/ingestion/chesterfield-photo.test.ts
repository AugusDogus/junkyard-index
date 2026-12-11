import {
  CrawlTraffic,
  crawlTraffic,
  crawlYardForOrigin,
} from "./crawl-traffic";
import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import sharp from "sharp";
import {
  chesterfieldPhotoEvidence,
  chesterfieldPhotoIdentity,
  preserveChesterfieldPhoto,
} from "./chesterfield-photo";
import { DonorPhoto } from "./donor-photo";
import { DonorPhotoStore } from "./donor-photo-store";

const originalFetch = globalThis.fetch;
function respond(
  handler: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>,
) {
  globalThis.fetch = Object.assign(handler, {
    preconnect: originalFetch.preconnect,
  });
}
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const token = (pur: string, message: string, exp: string | null) =>
  Buffer.from(JSON.stringify({ _rails: { pur, message, exp } })).toString(
    "base64url",
  ) +
  "--" +
  "a".repeat(40);
const reference = (exp = "2026-11-12T07:00:00Z") =>
  "https://api.yardsmartapp.com/rails/active_storage/representations/redirect/" +
  token("blob_id", "native-blob-message", exp) +
  "/" +
  token("variation", "native-variation-message", null) +
  "/image.jpg";
const jpeg = await sharp({
  create: { width: 8, height: 8, channels: 3, background: "green" },
})
  .jpeg()
  .toBuffer();
const gate = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect;

test("retains native signatures through the verified redirect and preserves source bytes", async () => {
  const raw = reference();
  const s3 =
    "https://cap-uploads-production.s3.amazonaws.com/native-object?X-Amz-Signature=published";
  const requests: string[] = [];
  respond(async (input, init) => {
    expect(crawlYardForOrigin(new URL(String(input)).origin)).toBe("Fort Lee");
    requests.push(String(input));
    expect(init?.redirect).toBe("manual");
    return requests.length === 1
      ? new Response(null, { status: 302, headers: { location: s3 } })
      : new Response(new Uint8Array(jpeg), {
          headers: { "content-type": "image/jpeg" },
        });
  });
  const store = DonorPhotoStore.memory();
  const photo = await crawlTraffic.run(new CrawlTraffic(), () =>
    Effect.runPromise(preserveChesterfieldPhoto(raw, store, gate, "Fort Lee")),
  );
  expect(requests).toEqual([raw, s3]);
  if (photo.status !== "preserved") throw new Error("Expected a stored photo");
  expect((await store.load(photo.hash))?.bytes).toEqual(jpeg);
});

test("compares stable blob identity without changing published expiry signatures", () => {
  expect(chesterfieldPhotoIdentity(reference())).toBe("native-blob-message");
  expect(chesterfieldPhotoIdentity(reference("2026-11-13T07:00:00Z"))).toBe(
    "native-blob-message",
  );
  for (const raw of [
    reference() + "?unsigned=1",
    reference().replace("https:", "http:"),
    reference().replace("api.yardsmartapp.com", "user@api.yardsmartapp.com"),
    reference().replace("representations/redirect", "blobs/redirect"),
  ])
    expect(chesterfieldPhotoIdentity(raw)).toBeNull();
  expect(
    chesterfieldPhotoIdentity(
      reference().replace("image.jpg", "17919925666431451120448470428927.jpg"),
    ),
  ).toBe("native-blob-message");
});

test.each([
  "http://api.yardsmartapp.com/image.jpg",
  "https://cap-uploads-production.s3.amazonaws.com.evil.example/image.jpg",
  "https://api.yardsmartapp.com:8443/image.jpg",
  "https://user:password@api.yardsmartapp.com/image.jpg",
  "http://127.0.0.1/private",
])(
  "refuses redirect outside the verified HTTPS hosts: %s",
  async (location) => {
    let requests = 0;
    respond(async () => {
      requests++;
      return new Response(null, { status: 302, headers: { location } });
    });
    await expect(
      Effect.runPromise(
        preserveChesterfieldPhoto(reference(), DonorPhotoStore.memory(), gate),
      ),
    ).rejects.toThrow("unverified");
    expect(requests).toBe(1);
  },
);

test("fails expired references without synthesizing or fetching replacement URLs", async () => {
  let requests = 0;
  let writes = 0;
  respond(async () => {
    requests++;
    return new Response("expired", { status: 404 });
  });
  await expect(
    Effect.runPromise(
      preserveChesterfieldPhoto(
        reference(),
        {
          ...DonorPhotoStore.memory(),
          async save() {
            writes++;
            return "a".repeat(64);
          },
          async load() {
            return null;
          },
        },
        gate,
      ),
    ),
  ).rejects.toThrow("complete HTTP 200 JPEG");
  expect(requests).toBe(1);
  expect(writes).toBe(0);
});

test("bounds redirect loops", async () => {
  let requests = 0;
  respond(async () => {
    requests++;
    return new Response(null, {
      status: 302,
      headers: { location: reference() },
    });
  });
  await expect(
    Effect.runPromise(
      preserveChesterfieldPhoto(reference(), DonorPhotoStore.memory(), gate),
    ),
  ).rejects.toThrow("four");
  expect(requests).toBe(4);
});

test("reuses an unchanged published photo across fresh runs and fetches a changed URL", async () => {
  let requests = 0;
  respond(async () => {
    requests++;
    return new Response(new Uint8Array(jpeg), {
      headers: { "content-type": "image/jpeg" },
    });
  });
  const store = DonorPhotoStore.memory();
  const first = await Effect.runPromise(
    preserveChesterfieldPhoto(reference(), store, gate),
  );
  const second = await Effect.runPromise(
    preserveChesterfieldPhoto(reference(), store, gate),
  );
  expect(second).toEqual(first);
  expect(requests).toBe(1);
  await Effect.runPromise(
    preserveChesterfieldPhoto(reference("2026-11-18T07:00:00Z"), store, gate),
  );
  expect(requests).toBe(2);
});

test("native evidence records provider bytes only within the archive's photo limit", async () => {
  const original = await DonorPhoto.parse(jpeg);
  expect(chesterfieldPhotoEvidence(original)).toEqual({
    kind: "image",
    bytes: jpeg,
    mime: "image/jpeg",
    decoded: original.hash,
  });
  // Above 16 MP but within 4 MB: the stored copy is a downscale, while the
  // evidence is still the provider's exact response.
  const wide = await sharp({
    create: { width: 4100, height: 4000, channels: 3, background: "white" },
  })
    .jpeg()
    .toBuffer();
  const downscaled = await DonorPhoto.parse(wide);
  expect(downscaled.kind).toBe("downscaled");
  const evidence = chesterfieldPhotoEvidence(downscaled);
  expect(evidence?.bytes).toEqual(wide);
  expect(evidence?.decoded).toBe(DonorPhoto.source(downscaled).hash);
  // The private archive rejects photo bodies above 4,000,000 bytes, so a
  // larger source is never sent; that chunk keeps no receipt.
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
  expect(dense.length).toBeGreaterThan(4_000_000);
  expect(chesterfieldPhotoEvidence(await DonorPhoto.parse(dense))).toBeNull();
});
